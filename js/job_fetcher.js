/* =============================================================================
 * job_fetcher.js — Browser port of utils/job_fetcher.py.
 *
 * Ranks the curated job list against a role title using IDF-weighted token
 * overlap, then filters by country, location and work arrangement.
 * ========================================================================== */

const JobFetcher = (() => {
  'use strict';

  const { JOBS, INDEED_DOMAINS, LINKEDIN_GEO_IDS, COUNTRY_ALIASES } = DATA;

  const TOKEN_RE = /[^a-z0-9+#.]+/g;
  const STOPWORDS = new Set(['and', 'the', 'for', 'with', 'our', 'core', 'team']);

  const SKILLS_WEIGHT = 0.30;
  const PHRASE_BONUS = 2.5;
  const SENIORITY_BONUS = 0.25;

  const SENIORITY_HINTS = {
    junior: 'Entry-Level',
    associate: 'Entry-Level',
    trainee: 'Entry-Level',
    graduate: 'Entry-Level',
    senior: 'Senior',
    lead: 'Senior',
    principal: 'Senior',
    head: 'Senior',
  };

  const DEFAULT_INDEED_DOMAIN = 'www.indeed.com';
  const LIVE_TIMEOUT_MS = 5000;
  const LIVE_CACHE_TTL_MS = 300000;
  const liveCache = new Map();

  const GENERIC_ROLE_TOKENS = new Set([
    'engineer', 'developer', 'manager', 'analyst', 'specialist', 'executive',
    'associate', 'officer', 'assistant', 'consultant', 'coordinator', 'lead',
    'senior', 'junior', 'staff', 'head', 'worker', 'operator', 'supervisor',
    'technician', 'representative', 'advisor', 'administrator', 'clerk',
  ]);

  const JOBICY_GEO_MAP = {
    India: 'india',
    'United States': 'usa',
    'United Kingdom': 'uk',
    Canada: 'canada',
    Australia: 'australia',
    Germany: 'germany',
    France: 'france',
    Netherlands: 'netherlands',
    Spain: 'spain',
    Italy: 'italy',
    Poland: 'poland',
    Singapore: 'singapore',
    'United Arab Emirates': 'uae',
    Japan: 'japan',
    Brazil: 'brazil',
    Mexico: 'mexico',
    'New Zealand': 'new-zealand',
    Ireland: 'ireland',
    Switzerland: 'switzerland',
  };

  const ADZUNA_COUNTRY_CODES = {
    India: 'in',
    'United Kingdom': 'gb',
    'United States': 'us',
    Canada: 'ca',
    Australia: 'au',
    'New Zealand': 'nz',
    Germany: 'de',
    France: 'fr',
    Netherlands: 'nl',
    Poland: 'pl',
    Brazil: 'br',
    Mexico: 'mx',
    'South Africa': 'za',
    Singapore: 'sg',
    Switzerland: 'ch',
    Italy: 'it',
    Spain: 'es',
  };

  const WORLDWIDE_MARKERS = ['worldwide', 'anywhere', 'global', 'international'];
  const INDIA_EXCLUSIONS = ['us only', 'usa only', 'u.s. only', 'uk only', 'eu/uk', 'eu only', 'europe only', 'canada only', 'australia only'];

  /** Lowercases and splits text into comparison tokens, dropping stopwords. */
  function tokens(text) {
    return String(text == null ? '' : text)
      .toLowerCase()
      .split(TOKEN_RE)
      .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  }

  /** Builds the IDF table over job titles. */
  function titleIdf(jobs) {
    const n = jobs.length;
    const docFreq = new Map();
    jobs.forEach((job) => {
      new Set(tokens(job.job_title)).forEach((tok) => {
        docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
      });
    });
    const idf = new Map();
    docFreq.forEach((df, tok) => {
      idf.set(tok, Math.log(1 + n / df));
    });
    return idf;
  }

  const IDF = titleIdf(JOBS);
  const MAX_IDF = Math.log(1 + JOBS.length);

  /** Scores one opening against a role title. */
  function scoreJob(job, roleTokens, rolePhrase, desiredLevel) {
    const titleTokens = new Set(tokens(job.job_title));
    const skillTokens = new Set(tokens(job.skills_required));

    let score = 0;
    roleTokens.forEach((tok) => {
      const weight = IDF.has(tok) ? IDF.get(tok) : MAX_IDF;
      if (titleTokens.has(tok)) {
        score += weight;
      } else if (skillTokens.has(tok)) {
        score += SKILLS_WEIGHT * weight;
      }
    });

    if (score <= 0) {
      return 0;
    }

    // Whole role name present in the title, e.g. "Data Analyst" in
    // "Business Data Analyst". Matches the Python behaviour, which tests the
    // phrase against the joined title tokens.
    if (rolePhrase && tokens(job.job_title).join(' ').includes(rolePhrase)) {
      score += PHRASE_BONUS * MAX_IDF;
    }

    if (desiredLevel && String(job.experience_level || '').toLowerCase().includes(desiredLevel.toLowerCase())) {
      score += SENIORITY_BONUS * MAX_IDF;
    }

    return score;
  }

  /** Normalises a country name, resolving abbreviations like "UAE" or "UK". */
  function countryKey(country) {
    if (!country) {
      return '';
    }
    const cleaned = String(country).replace(/\s+/g, ' ').trim();
    const known = Object.keys(INDEED_DOMAINS).find((c) => c.toLowerCase() === cleaned.toLowerCase());
    if (known) {
      return known;
    }
    return COUNTRY_ALIASES[cleaned.toLowerCase()] || cleaned;
  }

  /** Builds live LinkedIn and Indeed search URLs for a role in a country. */
  function buildSearchLinks(jobTitle, location, country) {
    const query = encodeURIComponent(`${jobTitle} ${location || ''}`.trim());
    const key = countryKey(country || 'India');
    const indeedDomain = INDEED_DOMAINS[key] || DEFAULT_INDEED_DOMAIN;
    const geoId = LINKEDIN_GEO_IDS[key] || '';

    let linkedin = `https://www.linkedin.com/jobs/search/?keywords=${query}`;
    if (geoId) {
      linkedin += `&geoId=${geoId}`;
    }
    return {
      linkedin,
      indeed: `https://${indeedDomain}/jobs?q=${query}`,
    };
  }

  /** Copies a job record and attaches live search URLs. */
  function withSearchLinks(job, fallbackTitle, country) {
    const copy = { ...job };
    const links = buildSearchLinks(job.job_title || fallbackTitle, job.location, job.country || country);
    copy.live_search_linkedin = links.linkedin;
    copy.live_search_indeed = links.indeed;
    return copy;
  }

  /**
   * Fetches openings for a role, best match first.
   *
   * `countryFilter` restricts results to that market ("All"/null means no
   * restriction). `country` is the market the live search links point at.
   */
  function fetchJobsForRole(roleTitle, options) {
    const opts = options || {};
    const locationFilter = opts.locationFilter || null;
    const workTypeFilter = opts.workTypeFilter || null;
    const countryFilter = opts.countryFilter || null;
    const country = opts.country || 'India';
    const limit = opts.limit || 5;

    const roleTokens = tokens(roleTitle);
    const rolePhrase = roleTokens.join(' ');
    const desiredLevel = Object.keys(SENIORITY_HINTS).find((tok) => roleTokens.includes(tok))
      ? SENIORITY_HINTS[Object.keys(SENIORITY_HINTS).find((tok) => roleTokens.includes(tok))]
      : null;

    const countryMatches = (job) => {
      if (!countryFilter || countryFilter.toLowerCase() === 'all') {
        return true;
      }
      return countryKey(job.country).toLowerCase() === countryKey(countryFilter).toLowerCase();
    };
    const locationMatches = (job) =>
      !locationFilter || String(job.location || '').toLowerCase().includes(locationFilter.toLowerCase());
    const workTypeMatches = (job) => {
      if (!workTypeFilter || workTypeFilter.toLowerCase() === 'all') {
        return true;
      }
      return String(job.work_type || '').toLowerCase().includes(workTypeFilter.toLowerCase());
    };

    const scored = [];
    JOBS.forEach((job, position) => {
      if (!countryMatches(job) || !locationMatches(job) || !workTypeMatches(job)) {
        return;
      }
      const score = scoreJob(job, roleTokens, rolePhrase, desiredLevel);
      if (score > 0) {
        scored.push({ score, position, job });
      }
    });

    if (scored.length) {
      scored.sort((a, b) => b.score - a.score || a.position - b.position);
      return scored.slice(0, limit).map((s) => withSearchLinks(s.job, roleTitle, country));
    }

    // No scored matches — fall back to leading openings honouring the filters.
    const fallback = [];
    for (const job of JOBS) {
      if (!workTypeMatches(job) || !locationMatches(job) || !countryMatches(job)) {
        continue;
      }
      fallback.push(withSearchLinks(job, roleTitle, country));
      if (fallback.length >= limit) {
        break;
      }
    }
    return fallback;
  }

  /** Groups openings by each ranked role. */
  function fetchAllRankedJobs(topRoles, options) {
    const opts = options || {};
    const limitPerRole = opts.limitPerRole || 3;
    const results = {};
    topRoles.forEach((role) => {
      const title = role.title || '';
      results[title] = fetchJobsForRole(title, { ...opts, limit: limitPerRole });
    });
    return results;
  }

  /* ── Live public API fetching (CORS-friendly JSON + Adzuna + fallback) ── */

  function cleanText(value) {
    if (value == null) return '';
    return String(value)
      .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function safeHttpUrl(url) {
    const text = String(url || '').trim();
    return /^https?:\/\//i.test(text) ? text : '#';
  }

  function formatDate(raw) {
    if (raw == null || raw === '') return '';
    if (typeof raw === 'number' || /^\d+$/.test(String(raw).trim())) {
      const d = new Date(Number(raw) * 1000);
      return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
    }
    const m = String(raw).trim().match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : String(raw).slice(0, 16);
  }

  function formatSalary(minVal, maxVal, currency, period) {
    const cur = cleanText(currency);
    const lo = minVal != null && minVal !== '' && Number(minVal) > 0 ? Number(minVal) : null;
    const hi = maxVal != null && maxVal !== '' && Number(maxVal) > 0 ? Number(maxVal) : null;
    if (lo == null && hi == null) return 'Not disclosed';
    const fmt = (n) => (n >= 100 ? Math.round(n).toLocaleString('en-US') : String(n));
    const span = lo != null && hi != null && hi !== lo
      ? `${cur} ${fmt(lo)}–${fmt(hi)}`.trim()
      : `${cur} ${fmt(lo != null ? lo : hi)}`.trim();
    const per = cleanText(period).toLowerCase();
    return per && !['yearly', 'annual', 'year'].includes(per) ? `${span}/${per}` : span;
  }

  async function fetchJsonWithTimeout(url) {
    if (typeof fetch !== 'function') return null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), LIVE_TIMEOUT_MS) : null;
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller ? controller.signal : undefined,
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (_err) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function liveCountryScore(jobCountry, jobLocation, targetCountry, jobTitle) {
    if (!targetCountry || targetCountry.toLowerCase() === 'all') return 0;
    const targetCanon = countryKey(targetCountry).toLowerCase();
    const haystack = `${jobCountry || ''} ${jobLocation || ''}`.toLowerCase();
    const titleLow = String(jobTitle || '').toLowerCase();

    if (targetCanon === 'india' && INDIA_EXCLUSIONS.some((ex) => haystack.includes(ex) || titleLow.includes(ex))) {
      return null;
    }
    if (haystack.includes(targetCanon)) return 1.5;
    for (const [alias, canon] of Object.entries(COUNTRY_ALIASES)) {
      if (canon.toLowerCase() === targetCanon && new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(haystack)) {
        return 1.5;
      }
    }
    if (targetCanon === 'india' && (haystack.includes('apac') || haystack.includes('asia'))) return 0.6;
    if (WORLDWIDE_MARKERS.some((m) => haystack.includes(m))) return 0.2;
    if (haystack.trim() === 'remote' || haystack.trim() === 'remote job') return 0.1;
    return null;
  }

  async function fetchJobicy(roleTitle, targetCountry) {
    const allToks = tokens(roleTitle);
    const nonGeneric = allToks.filter((t) => !GENERIC_ROLE_TOKENS.has(t));
    const tag = encodeURIComponent(nonGeneric[0] || allToks[0] || '');
    const canon = countryKey(targetCountry);
    const geo = targetCountry && targetCountry.toLowerCase() !== 'all' ? JOBICY_GEO_MAP[canon] : null;

    const urls = [];
    if (geo && tag) urls.push(`https://jobicy.com/api/v2/remote-jobs?count=50&geo=${encodeURIComponent(geo)}&tag=${tag}`);
    urls.push(tag ? `https://jobicy.com/api/v2/remote-jobs?count=50&tag=${tag}` : 'https://jobicy.com/api/v2/remote-jobs?count=50');

    const raw = [];
    for (const url of urls) {
      const data = await fetchJsonWithTimeout(url);
      if (data && Array.isArray(data.jobs)) {
        raw.push(...data.jobs);
        if (raw.length >= 20) break;
      }
    }

    return raw.map((item) => {
      const geoText = cleanText(item.jobGeo) || 'Worldwide';
      const skills = Array.isArray(item.jobIndustry) && item.jobIndustry.length
        ? item.jobIndustry.map(cleanText).filter(Boolean).join(', ')
        : (cleanText(item.jobLevel) || 'See listing');
      const jtype = cleanText(item.jobType).toLowerCase();
      return {
        id: `JOBICY-${item.id || ''}`,
        job_title: cleanText(item.jobTitle),
        company: cleanText(item.companyName) || 'Unknown Company',
        location: geoText,
        work_type: jtype.includes('hybrid') ? 'Hybrid' : 'Remote',
        experience_level: cleanText(item.jobLevel) || 'Any',
        salary_range: formatSalary(item.salaryMin, item.salaryMax, item.salaryCurrency, item.salaryPeriod),
        skills_required: skills,
        apply_url: safeHttpUrl(item.url),
        description: cleanText(item.jobExcerpt),
        source: 'Jobicy',
        country: geoText,
        posted_date: formatDate(item.pubDate),
        is_live: true,
      };
    });
  }

  async function fetchArbeitnow() {
    const data = await fetchJsonWithTimeout('https://www.arbeitnow.com/api/job-board-api');
    if (!data || !Array.isArray(data.data)) return [];
    return data.data.slice(0, 150).map((item) => {
      const isRemote = Boolean(item.remote);
      const loc = cleanText(item.location) || (isRemote ? 'Remote' : 'Europe');
      const tags = Array.isArray(item.tags) ? item.tags.map(cleanText).filter(Boolean) : [];
      return {
        id: `ARB-${cleanText(item.slug).slice(0, 24)}`,
        job_title: cleanText(item.title),
        company: cleanText(item.company_name) || 'Unknown Company',
        location: loc,
        work_type: isRemote ? 'Remote' : 'On-site',
        experience_level: 'Any',
        salary_range: 'Not disclosed',
        skills_required: tags.length ? tags.join(', ') : 'See listing',
        apply_url: safeHttpUrl(item.url),
        description: cleanText(item.description).slice(0, 240),
        source: 'Arbeitnow',
        country: isRemote ? 'Worldwide' : loc,
        posted_date: formatDate(item.created_at),
        is_live: true,
      };
    });
  }

  async function fetchRemotive(roleTitle) {
    const data = await fetchJsonWithTimeout(
      `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(roleTitle)}&limit=20`,
    );
    if (!data || !Array.isArray(data.jobs)) return [];
    return data.jobs.map((item) => {
      const loc = cleanText(item.candidate_required_location) || 'Worldwide';
      const tags = Array.isArray(item.tags) ? item.tags.map(cleanText).filter(Boolean) : [];
      return {
        id: `REM-${item.id || ''}`,
        job_title: cleanText(item.title),
        company: cleanText(item.company_name) || 'Unknown Company',
        location: loc,
        work_type: 'Remote',
        experience_level: 'Any',
        salary_range: cleanText(item.salary) || 'Not disclosed',
        skills_required: tags.length ? tags.slice(0, 8).join(', ') : (cleanText(item.category) || 'See listing'),
        apply_url: safeHttpUrl(item.url),
        description: cleanText(item.description).slice(0, 240),
        source: 'Remotive',
        country: loc,
        posted_date: formatDate(item.publication_date),
        is_live: true,
      };
    });
  }

  async function fetchAdzuna(roleTitle, targetCountry, appId, appKey) {
    const canon = targetCountry && targetCountry.toLowerCase() !== 'all' ? countryKey(targetCountry) : 'India';
    const cc = ADZUNA_COUNTRY_CODES[canon] || 'in';
    let url = null;
    if (appId && appKey) {
      url =
        `https://api.adzuna.com/v1/api/jobs/${cc}/search/1` +
        `?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}` +
        `&results_per_page=15&what=${encodeURIComponent(roleTitle)}&content-type=application/json`;
    } else if (typeof window !== 'undefined' && window.location && /^https?:/i.test(window.location.protocol)) {
      url = `/api/adzuna?role=${encodeURIComponent(roleTitle)}&country=${encodeURIComponent(cc)}`;
    }
    if (!url) return [];

    const data = await fetchJsonWithTimeout(url);
    if (!data || !Array.isArray(data.results)) return [];
    const currency = cc === 'in' ? 'INR' : '';
    return data.results.map((item) => {
      const title = cleanText(item.title);
      const desc = cleanText(item.description);
      const hay = `${title} ${desc}`.toLowerCase();
      return {
        id: `ADZ-${item.id || ''}`,
        job_title: title,
        company: cleanText(item.company && item.company.display_name) || 'Company via Adzuna',
        location: cleanText(item.location && item.location.display_name) || canon,
        work_type: hay.includes('remote') ? 'Remote' : (hay.includes('hybrid') ? 'Hybrid' : 'On-site'),
        experience_level: 'Any',
        salary_range: formatSalary(item.salary_min, item.salary_max, currency, ''),
        skills_required: cleanText(item.category && item.category.label) || 'See full description',
        apply_url: safeHttpUrl(item.redirect_url),
        description: desc.slice(0, 240),
        source: 'Adzuna',
        country: canon,
        posted_date: formatDate(item.created),
        is_live: true,
      };
    });
  }

  async function gatherLivePool(roleTitle, targetCountry, adzunaAppId, adzunaAppKey) {
    const key = `${roleTitle.toLowerCase().trim()}|${countryKey(targetCountry).toLowerCase()}|${Boolean(adzunaAppId)}`;
    const now = Date.now();
    const cached = liveCache.get(key);
    if (cached && now - cached.ts < LIVE_CACHE_TTL_MS) {
      return cached.jobs;
    }

    const requests = [
      fetchAdzuna(roleTitle, targetCountry, adzunaAppId, adzunaAppKey),
      fetchJobicy(roleTitle, targetCountry),
      fetchArbeitnow(),
      fetchRemotive(roleTitle),
    ];

    const settled = await Promise.allSettled(requests);
    const pool = [];
    settled.forEach((r) => {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        pool.push(...r.value);
      }
    });

    const seen = new Set();
    const deduped = [];
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    pool.forEach((job) => {
      const nt = norm(job.job_title);
      const k = `${nt}|${norm(job.company)}`;
      if (!nt || seen.has(k)) return;
      seen.add(k);
      deduped.push(job);
    });

    if (deduped.length) {
      liveCache.set(key, { ts: now, jobs: deduped });
    }
    return deduped;
  }

  function scoreLiveRelevance(job, roleTokens, rolePhrase, desiredLevel, idfTable, maxIdfVal) {
    const titleToks = new Set(tokens(job.job_title));
    if (!titleToks.size) return 0;
    const skillToks = new Set(tokens(job.skills_required));
    const allJobToks = new Set([...titleToks, ...skillToks]);

    const distinctive = roleTokens.filter((t) => !GENERIC_ROLE_TOKENS.has(t));
    const phraseHit = Boolean(rolePhrase && tokens(job.job_title).join(' ').includes(rolePhrase));

    if (distinctive.length) {
      if (!phraseHit && !distinctive.some((t) => titleToks.has(t))) return 0;
    } else if (!roleTokens.every((t) => titleToks.has(t))) {
      return 0;
    }

    if (roleTokens.length >= 2 && !phraseHit) {
      const matchedCount = roleTokens.filter((t) => allJobToks.has(t)).length;
      if (matchedCount < 2) return 0;
    }

    // Score using dynamic IDF over combined pool
    let score = 0;
    roleTokens.forEach((tok) => {
      const w = idfTable.has(tok) ? idfTable.get(tok) : maxIdfVal;
      if (titleToks.has(tok)) score += w;
      else if (skillToks.has(tok)) score += SKILLS_WEIGHT * w;
    });
    if (score <= 0) return 0;
    if (phraseHit) score += PHRASE_BONUS * maxIdfVal;
    if (desiredLevel && String(job.experience_level || '').toLowerCase().includes(desiredLevel.toLowerCase())) {
      score += SENIORITY_BONUS * maxIdfVal;
    }
    return score;
  }

  /**
   * Fetches live openings from public CORS-enabled APIs (Jobicy, Arbeitnow,
   * Remotive + optional Adzuna) and falls back to the local curated dataset.
   */
  async function fetchLiveJobsForRole(roleTitle, options) {
    const opts = options || {};
    const locationFilter = opts.locationFilter || null;
    const workTypeFilter = opts.workTypeFilter || null;
    const countryFilter = opts.countryFilter || null;
    const country = opts.country || 'India';
    const limit = opts.limit || 6;
    const appId = String(opts.adzunaAppId || '').trim();
    const appKey = String(opts.adzunaAppKey || '').trim();

    const targetMarket = countryFilter && countryFilter.toLowerCase() !== 'all' ? countryFilter : country;
    const livePool = await gatherLivePool(roleTitle, targetMarket, appId, appKey);
    const combined = [...livePool, ...JOBS];
    const dynIdf = titleIdf(combined);
    const dynMaxIdf = Math.log(1 + Math.max(1, combined.length));

    const roleTokens = tokens(roleTitle);
    const rolePhrase = roleTokens.join(' ');
    const levelTok = Object.keys(SENIORITY_HINTS).find((tok) => roleTokens.includes(tok));
    const desiredLevel = levelTok ? SENIORITY_HINTS[levelTok] : null;

    const scoredLive = [];
    livePool.forEach((job, position) => {
      if (locationFilter && !String(job.location || '').toLowerCase().includes(locationFilter.toLowerCase())) return;
      if (workTypeFilter && workTypeFilter.toLowerCase() !== 'all') {
        if (!String(job.work_type || '').toLowerCase().includes(workTypeFilter.toLowerCase())) return;
      }
      const cNudge = liveCountryScore(job.country, job.location, countryFilter || 'All', job.job_title);
      if (cNudge == null) return;
      const rel = scoreLiveRelevance(job, roleTokens, rolePhrase, desiredLevel, dynIdf, dynMaxIdf);
      if (rel <= 0) return;
      scoredLive.push({ score: rel + cNudge * dynMaxIdf, position, job });
    });

    scoredLive.sort((a, b) => {
      const diff = Math.round((b.score - a.score) * 10000);
      if (diff !== 0) return diff;
      const da = Number(String(a.job.posted_date || '').replace(/-/g, '')) || 0;
      const db = Number(String(b.job.posted_date || '').replace(/-/g, '')) || 0;
      if (db !== da) return db - da;
      return a.position - b.position;
    });

    const results = [];
    const seenKeys = new Set();
    scoredLive.slice(0, limit).forEach((s) => {
      const k = `${String(s.job.job_title || '').toLowerCase()}|${String(s.job.company || '').toLowerCase()}`;
      seenKeys.add(k);
      results.push(withSearchLinks(s.job, roleTitle, country));
    });

    const liveCount = results.length;
    if (results.length < limit) {
      const fallback = fetchJobsForRole(roleTitle, {
        locationFilter,
        workTypeFilter,
        countryFilter,
        country,
        limit,
      });
      for (const job of fallback) {
        const k = `${String(job.job_title || '').toLowerCase()}|${String(job.company || '').toLowerCase()}`;
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        results.push({ ...job, is_live: false, posted_date: '' });
        if (results.length >= limit) break;
      }
    }

    return {
      jobs: results,
      stats: { liveCount, sampleCount: results.length - liveCount },
    };
  }

  return {
    tokens,
    countryKey,
    buildSearchLinks,
    fetchJobsForRole,
    fetchLiveJobsForRole,
    fetchAllRankedJobs,
    totalJobs: JOBS.length,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = JobFetcher;
}

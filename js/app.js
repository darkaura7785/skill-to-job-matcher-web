/* =============================================================================
 * app.js — Controller for the web-hosted build.
 *
 * Owns the DOM, the tab routing, and the flow from profile input through to
 * ranked roles and job openings. The scoring itself lives in matcher.js and
 * job_fetcher.js so this file stays purely about presentation.
 * ========================================================================== */

(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  /** Candidate state held in memory for the life of the page. */
  const state = {
    skills: new Set(),
    resumeSkills: [],
    education: 'Not Specified',
    degreeField: '',
    experience: 0,
    internship: 0,
    ranked: [],
  };

  const SAMPLE_RESUME = `Rohit Sharma
Senior Staff Nurse
Mumbai Maharashtra

EXPERIENCE
Staff Nurse - Fortis Hospital, Mumbai              Mar 2019 - Present
Registered Nurse - Apex Healthcare                Jun 2016 - Feb 2019
Nursing Intern - City Care Centre                 Jan 2016 - May 2016

EDUCATION
B.Sc Nursing - University of Mumbai               2013 - 2016
Higher Secondary (12th)                            2011 - 2013

SKILLS
Patient Care, First Aid, Medical Records, Vital Signs Monitoring, Infection Control,
IV Administration, Emergency Response, Health Assessment, Teamwork, MS Office
`;

  /* ── Boot ────────────────────────────────────────────────────────────── */
  function boot() {
    populateEducation();
    populateCountryList();
    populateMarketFilter();
    loadSavedApiKeys();
    renderSkillPicker();
    wireEvents();
    syncExpUI(Number($('#inputExp').value) || 0);
    positionTabPill();
  }

  function loadSavedApiKeys() {
    if (typeof localStorage === 'undefined') return;
    try {
      const id = localStorage.getItem('adzuna_app_id') || '';
      const key = localStorage.getItem('adzuna_app_key') || '';
      if (id && $('#adzunaAppId')) $('#adzunaAppId').value = id;
      if (key && $('#adzunaAppKey')) $('#adzunaAppKey').value = key;
    } catch (_err) {
      // ignore storage access issues
    }
  }

  /* ── Population of selects ───────────────────────────────────────────── */
  function populateEducation() {
    const sel = $('#inputEdu');
    sel.innerHTML = '';
    const levels = DATA.EDUCATION_ORDER || DATA.EDUCATION_OPTIONS;
    levels.forEach((level) => {
      const opt = document.createElement('option');
      opt.value = level;
      opt.textContent = level;
      if (level === "Bachelor's Degree") {
        opt.selected = true;
        state.education = level;
      }
      sel.appendChild(opt);
    });
  }

  function populateCountryList() {
    const sel = $('#inputCountry');
    if (!sel) return;
    sel.innerHTML = '';
    const intl = DATA.SUPPORTED_COUNTRIES.filter((c) => c !== 'India');
    intl.forEach((c) => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      if (c === 'United Arab Emirates') opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function populateMarketFilter() {
    const sel = $('#filterMarket');
    sel.innerHTML = '';
    const all = document.createElement('option');
    all.value = 'All';
    all.textContent = 'All markets';
    sel.appendChild(all);
    DATA.SUPPORTED_COUNTRIES.forEach((c) => {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      sel.appendChild(opt);
    });
  }

  /* ── Event wiring ────────────────────────────────────────────────────── */
  /* ── Sliding controls & navbar ───────────────────────────────────────── */
  function positionTabPill() {
    const active = $('.tab.is-active');
    const pill = $('.tabs__pill');
    if (!active || !pill) return;
    const idx = active.dataset.tab === 'manual' ? 1 : 0;
    pill.style.transform = `translateX(${idx * 100}%)`;
  }

  function tierForYears(yrs) {
    if (yrs <= 0) return 'fresher';
    if (yrs <= 2.5) return 'junior';
    if (yrs <= 5.5) return 'mid';
    return 'senior';
  }

  function positionSegPill(btn) {
    const seg = $('#expSeg');
    const pill = seg && seg.querySelector('.seg__pill');
    if (!seg || !pill || !btn) return;
    pill.style.width = `${btn.offsetWidth}px`;
    pill.style.transform = `translateX(${btn.offsetLeft - 3}px)`;
  }

  function syncExpUI(years) {
    const num = Math.max(0, Math.min(20, Number(years) || 0));
    const readout = $('#expReadout');
    if (readout) readout.textContent = `${num} yrs`;
    const tier = tierForYears(num);
    let activeBtn = null;
    $$('#expSeg .seg__btn').forEach((btn) => {
      const on = btn.dataset.tier === tier;
      btn.classList.toggle('is-active', on);
      if (on) activeBtn = btn;
    });
    requestAnimationFrame(() => positionSegPill(activeBtn));
  }

  function wireEvents() {
    // Mobile navbar drawer
    const navBtn = $('#btnNavToggle');
    const drawer = $('#mobileNav');
    if (navBtn && drawer) {
      navBtn.addEventListener('click', () => {
        const open = navBtn.getAttribute('aria-expanded') === 'true';
        navBtn.setAttribute('aria-expanded', String(!open));
        drawer.hidden = open;
      });
      $$('.mobile-drawer__link').forEach((link) => {
        link.addEventListener('click', () => {
          navBtn.setAttribute('aria-expanded', 'false');
          drawer.hidden = true;
        });
      });
    }

    // Active navbar link highlight
    $$('.navbar__link').forEach((link) => {
      link.addEventListener('click', () => {
        $$('.navbar__link').forEach((l) => l.classList.toggle('is-active', l === link));
      });
    });

    // Tabs
    $$('.tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Experience segmented selector & range slider sync
    $$('#expSeg .seg__btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const yrs = Number(btn.dataset.years) || 0;
        $('#inputExp').value = yrs;
        syncExpUI(yrs);
      });
    });
    $('#inputExp').addEventListener('input', (e) => {
      syncExpUI(e.target.value);
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', () => {
        positionTabPill();
        positionSegPill($('#expSeg .seg__btn.is-active'));
      });
    }

    // Resume text
    let debounce;
    $('#resumeText').addEventListener('input', (e) => {
      clearTimeout(debounce);
      const value = e.target.value;
      debounce = setTimeout(() => analyseResume(value), 320);
    });

    $('#btnSample').addEventListener('click', () => {
      $('#resumeText').value = SAMPLE_RESUME;
      analyseResume(SAMPLE_RESUME);
    });

    $('#btnClearResume').addEventListener('click', () => {
      $('#resumeText').value = '';
      $('#resumeFile').value = '';
      setUploadStatus('No file chosen.');
      analyseResume('');
    });

    // Resume file upload (PDF / DOCX / CSV / TXT)
    $('#resumeFile').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) {
        return;
      }
      setUploadStatus(`Reading ${file.name}…`, '');
      const result = await DocParser.extractText(file);
      if (result.error) {
        setUploadStatus(`Could not read ${file.name}: ${result.error}`, 'is-error');
        return;
      }
      if (!result.text.trim()) {
        setUploadStatus(`${file.name} contains no readable text.`, 'is-error');
        return;
      }
      $('#resumeText').value = result.text;
      setUploadStatus(`Loaded ${file.name} (${result.kind.toUpperCase()}, ${result.text.trim().split(/\s+/).length} words).`, 'is-ok');
      analyseResume(result.text);
    });

    // Manual skill picker
    $('#skillSearch').addEventListener('input', (e) => renderSkillPicker(e.target.value.trim().toLowerCase()));
    $('#btnClearSkills').addEventListener('click', () => {
      state.skills.clear();
      renderSkillPicker();
      updateSkillCount();
    });

    // Scope toggle
    $('#inputScope').addEventListener('change', (e) => {
      const international = e.target.value === 'international';
      $('#countryField').hidden = !international;
    });

    // Education
    $('#inputEdu').addEventListener('change', (e) => {
      state.education = e.target.value;
    });

    // Analyse
    $('#btnAnalyse').addEventListener('click', runMatch);

    // Reset
    $('#btnReset').addEventListener('click', resetAll);

    // Job filters
    $('#filterRole').addEventListener('change', renderJobs);
    $('#filterWorkType').addEventListener('change', renderJobs);
    $('#filterMarket').addEventListener('change', renderJobs);
    const apiBtn = $('#btnApplyApi');
    if (apiBtn) {
      apiBtn.addEventListener('click', () => {
        if (typeof localStorage !== 'undefined') {
          try {
            localStorage.setItem('adzuna_app_id', ($('#adzunaAppId') && $('#adzunaAppId').value.trim()) || '');
            localStorage.setItem('adzuna_app_key', ($('#adzunaAppKey') && $('#adzunaAppKey').value.trim()) || '');
          } catch (_err) {
            // ignore
          }
        }
        renderJobs();
      });
    }
  }

  function switchTab(name) {
    $$('.tab').forEach((btn) => {
      const on = btn.dataset.tab === name;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', String(on));
    });
    $$('.tab-panel').forEach((panel) => {
      panel.classList.toggle('is-active', panel.dataset.panel === name);
    });
    positionTabPill();
  }

  /* ── Resume analysis ─────────────────────────────────────────────────── */
  function setUploadStatus(message, className) {
    const el = $('#uploadStatus');
    el.textContent = message;
    el.className = `upload__status${className ? ` ${className}` : ''}`;
  }

  function analyseResume(text) {
    if (!text.trim()) {
      state.resumeSkills = [];
      $('#mSkills').textContent = '0';
      $('#mExp').textContent = '0';
      $('#mIntern').textContent = '0';
      $('#mEdu').textContent = '—';
      $('#degreeField').textContent = '';
      $('#resumeTags').innerHTML = '<span class="muted">No skills detected yet.</span>';
      return;
    }

    const parsed = ResumeParser.parseText(text);

    state.resumeSkills = parsed.skills;
    state.experience = parsed.experience_years;
    state.internship = parsed.internship_months;
    state.education = parsed.education;
    state.degreeField = parsed.degree_field;

    $('#mSkills').textContent = parsed.skills.length;
    $('#mExp').textContent = parsed.experience_years;
    $('#mIntern').textContent = parsed.internship_months;
    $('#mEdu').textContent = parsed.education;
    $('#degreeField').innerHTML = parsed.degree_field
      ? `Degree field detected: <strong>${escapeHtml(parsed.degree_field)}</strong>`
      : '';

    // Mirror the parsed values into the shared inputs.
    $('#inputExp').value = parsed.experience_years;
    syncExpUI(parsed.experience_years);
    $('#inputIntern').value = parsed.internship_months;
    if ($('#inputEdu').querySelector(`option[value="${cssEscape(parsed.education)}"]`)) {
      $('#inputEdu').value = parsed.education;
    }

    const tags = $('#resumeTags');
    if (parsed.skills.length) {
      tags.innerHTML = parsed.skills
        .map((s) => `<span class="tag tag--matched">${escapeHtml(s)}</span>`)
        .join('');
    } else {
      tags.innerHTML = '<span class="muted">No skills matched the taxonomy. Try the Manual Entry tab.</span>';
    }

    // Seed the manual picker with what the resume found, so the candidate
    // can top it up rather than start from scratch.
    state.skills = new Set(parsed.skills);
    renderSkillPicker();
    updateSkillCount();
  }

  /* ── Skill picker ────────────────────────────────────────────────────── */
  function renderSkillPicker(filter) {
    const host = $('#skillPicker');
    const query = filter || '';
    const list = query
      ? DATA.ALL_SKILLS.filter((s) => s.toLowerCase().includes(query))
      : DATA.ALL_SKILLS;

    if (!list.length) {
      host.innerHTML = '<span class="muted">No skill matches that filter.</span>';
      return;
    }

    host.innerHTML = list
      .map((s) => {
        const on = state.skills.has(s) ? ' is-on' : '';
        return `<span class="tag tag--chip${on}" data-skill="${escapeHtml(s)}">${escapeHtml(s)}</span>`;
      })
      .join('');

    $$('.tag--chip', host).forEach((chip) => {
      chip.addEventListener('click', () => {
        const skill = chip.dataset.skill;
        if (state.skills.has(skill)) {
          state.skills.delete(skill);
        } else {
          state.skills.add(skill);
        }
        chip.classList.toggle('is-on');
        updateSkillCount();
      });
    });
  }

  function updateSkillCount() {
    $('#skillCount').textContent = `${state.skills.size} selected`;
  }

  /* ── Matching ────────────────────────────────────────────────────────── */
  function runMatch() {
    const skills = [...state.skills];
    if (!skills.length) {
      alert('Select or paste at least one skill so there is something to match against.');
      return;
    }

    const age = Number($('#inputAge').value) || 0;
    const gender = $('#inputGender').value;
    const scope = $('#inputScope').value;
    const country = scope === 'international' ? ($('#inputCountry').value.trim() || 'India') : 'India';
    const experience = Number($('#inputExp').value) || 0;
    const internship = Number($('#inputIntern').value) || 0;
    const education = $('#inputEdu').value;

    state.ranked = Matcher.rankTopRoles({
      userSkills: skills,
      userExperience: experience,
      userEducation: education,
      internshipMonths: internship,
      userAge: age,
      userGender: gender,
      topN: 4,
    });

    // Scoring basis caption
    const bits = [`<strong>${experience} yrs</strong> experience`];
    if (internship > 0) {
      bits.push(`<strong>${internship} months</strong> internship (40 % credit)`);
    }
    bits.push(`Education: ${escapeHtml(education)}`);
    if (age > 0) {
      bits.push(`Age: ${age}`);
    }
    if (gender !== 'neutral') {
      bits.push(`Gender: ${escapeHtml(gender)}`);
    }
    bits.push(`Market: ${escapeHtml(country)}`);
    $('#scoringBasis').innerHTML = `Scoring basis: ${bits.join(' &nbsp;|&nbsp; ')}`;

    renderRoles();
    populateRoleFilter();
    renderJobs();

    $('#results').hidden = false;
    $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderRoles() {
    const host = $('#roleGrid');
    host.innerHTML = state.ranked
      .map((role, idx) => {
        const score = role.compatibility_score;
        const cls = score >= 75 ? 'high' : score >= 50 ? 'mid' : 'low';
        const ageDot = role.age_score >= 0.9 ? '' : role.age_score >= 0.4 ? '--warn' : '--low';
        const genderDot = role.gender_score >= 0.9 ? '' : '--warn';

        const matched = role.matched_skills.length
          ? role.matched_skills.map((s) => `<span class="tag tag--matched">${escapeHtml(s)}</span>`).join('')
          : '<span class="muted">None</span>';

        const missing = role.missing_skills.length
          ? role.missing_skills.map((s) => `<span class="tag tag--missing">${escapeHtml(s)}</span>`).join('')
          : '<span class="muted">All core skills covered!</span>';

        return `
        <article class="role-card" style="animation-delay:${idx * 70}ms">
          <div class="role-card__head">
            <div>
              <div class="role-card__rank">RANK #${idx + 1} &nbsp;•&nbsp; ${escapeHtml(role.category)}</div>
              <h3 class="role-card__title">${escapeHtml(role.title)}</h3>
            </div>
            <span class="score-badge score-badge--${cls}">${score}% Match</span>
          </div>
          <p class="role-card__desc">${escapeHtml(role.description)}</p>
          <div class="role-card__meta">
            <span>Typical salary (India): <strong>₹${escapeHtml(String(role.typical_salary_lpa))} LPA</strong></span>
            <span>Min. experience: <strong>${role.min_experience} yr(s)</strong></span>
            <span>Required skills: <strong>${role.matched_required_count}/${role.required_skills_count}</strong></span>
          </div>
          <div class="progress"><div class="progress__fill" data-width="${score}"></div></div>
          <div class="role-card__section">
            <div class="role-card__label">Matched skills</div>
            <div class="tag-cloud">${matched}</div>
          </div>
          <div class="role-card__section">
            <div class="role-card__label">Recommended skills to learn</div>
            <div class="tag-cloud">${missing}</div>
          </div>
          <div class="role-card__section">
            <div class="role-card__label">Suitability factors</div>
            <div class="factors">
              <span class="factor"><i class="factor__dot ${ageDot}"></i>Age fit ${role.age_score}</span>
              <span class="factor"><i class="factor__dot ${genderDot}"></i>Gender fit ${role.gender_score}</span>
              <span class="factor">Demand ${escapeHtml(role.physical_demand)}</span>
            </div>
          </div>
        </article>`;
      })
      .join('');

    // Animate the progress bars in after layout.
    requestAnimationFrame(() => {
      $$('.progress__fill', host).forEach((fill) => {
        fill.style.width = `${fill.dataset.width}%`;
      });
    });
  }

  function populateRoleFilter() {
    const sel = $('#filterRole');
    sel.innerHTML = '';
    state.ranked.forEach((role) => {
      const opt = document.createElement('option');
      opt.value = role.title;
      opt.textContent = role.title;
      sel.appendChild(opt);
    });
  }

  /* ── Jobs ────────────────────────────────────────────────────────────── */
  let jobRenderSeq = 0;

  async function renderJobs() {
    const host = $('#jobList');
    const statusEl = $('#jobStatus');
    const role = $('#filterRole').value;
    const workType = $('#filterWorkType').value;
    const market = $('#filterMarket').value;
    const scope = $('#inputScope').value;
    const country = scope === 'international' ? ($('#inputCountry').value.trim() || 'India') : 'India';
    const adzunaAppId = ($('#adzunaAppId') && $('#adzunaAppId').value.trim()) || '';
    const adzunaAppKey = ($('#adzunaAppKey') && $('#adzunaAppKey').value.trim()) || '';

    if (!role) {
      host.innerHTML = '<div class="empty">Run a match first to see openings.</div>';
      return;
    }

    const seq = ++jobRenderSeq;
    if (statusEl) statusEl.textContent = `Searching live current openings for ${role}…`;
    host.innerHTML = '<div class="empty">Fetching live openings from public job feeds…</div>';

    const { jobs, stats } = await JobFetcher.fetchLiveJobsForRole(role, {
      workTypeFilter: workType,
      countryFilter: market === 'All' ? null : market,
      country,
      limit: 6,
      adzunaAppId,
      adzunaAppKey,
    });

    if (seq !== jobRenderSeq) return;

    if (statusEl) {
      statusEl.textContent = `Showing ${stats.liveCount} live API opening(s) and ${stats.sampleCount} curated sample fallback(s).`;
    }

    if (!jobs.length) {
      host.innerHTML = `<div class="empty">No openings found for “${escapeHtml(role)}”${
        market !== 'All' ? ` in ${escapeHtml(market)}` : ''
      } with a ${escapeHtml(workType.toLowerCase())} arrangement.</div>`;
      return;
    }

    host.innerHTML = jobs
      .map((job, idx) => {
        const isLive = Boolean(job.is_live);
        const src = escapeHtml(job.source || (isLive ? 'Live' : 'Sample'));
        const badge = isLive
          ? `<span class="source-badge source-badge--live">LIVE • ${src}</span>`
          : `<span class="source-badge source-badge--sample">SAMPLE • ${src}</span>`;
        const posted = job.posted_date ? `<span>Posted: ${escapeHtml(job.posted_date)}</span>` : '';
        const applyHref = /^https?:\/\//i.test(String(job.apply_url || '')) ? job.apply_url : '#';
        return `
      <article class="job-card" style="animation-delay:${idx * 55}ms">
        <div>
          <div class="job-card__title">${escapeHtml(job.job_title)}${badge}</div>
          <div class="job-card__meta">
            <span>${escapeHtml(job.company)}</span>
            <span>${escapeHtml(job.location)}</span>
            <span>${escapeHtml(job.work_type)}</span>
            <span>${escapeHtml(job.salary_range)}</span>
            <span>${escapeHtml(job.country)}</span>
            ${posted}
          </div>
          <div class="job-card__skills"><strong>Skills / Tags:</strong> ${escapeHtml(job.skills_required)}</div>
        </div>
        <div class="job-card__actions">
          <a class="link-btn" href="${escapeAttr(applyHref)}" target="_blank" rel="noopener">Apply Now</a>
          <a class="link-btn link-btn--alt" href="${escapeAttr(job.live_search_linkedin)}" target="_blank" rel="noopener">LinkedIn</a>
          <a class="link-btn link-btn--alt" href="${escapeAttr(job.live_search_indeed)}" target="_blank" rel="noopener">Indeed</a>
        </div>
      </article>`;
      })
      .join('');
  }

  /* ── Reset ───────────────────────────────────────────────────────────── */
  function resetAll() {
    state.skills.clear();
    state.resumeSkills = [];
    state.ranked = [];
    state.experience = 0;
    state.internship = 0;
    state.education = 'Not Specified';

    $('#resumeText').value = '';
    $('#resumeFile').value = '';
    setUploadStatus('No file chosen.');
    $('#inputAge').value = 0;
    $('#inputGender').value = 'neutral';
    $('#inputScope').value = 'domestic';
    $('#countryField').hidden = true;
    $('#inputExp').value = 0;
    syncExpUI(0);
    $('#inputIntern').value = 0;
    $('#inputEdu').value = 'Not Specified';
    $('#skillSearch').value = '';
    $('#results').hidden = true;
    $('#roleGrid').innerHTML = '';
    $('#jobList').innerHTML = '';
    $('#filterRole').innerHTML = '';
    $('#filterMarket').value = 'All';

    analyseResume('');
    renderSkillPicker();
    updateSkillCount();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ── Escaping helpers ────────────────────────────────────────────────── */
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeAttr(value) {
    return escapeHtml(value);
  }

  function cssEscape(value) {
    return String(value).replace(/["\\]/g, '\\$&');
  }

  /* ── Go ──────────────────────────────────────────────────────────────── */
  document.addEventListener('DOMContentLoaded', () => {
    boot();
  });
})();

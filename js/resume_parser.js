/* =============================================================================
 * resume_parser.js — Client-side resume text analysis.
 *
 * Port of the regex layer in models/keyword_extractor.py. It works on plain
 * text; the binary formats (PDF, DOCX, CSV) are unpacked by doc_parser.js
 * before the text reaches this module.
 * ========================================================================== */

const ResumeParser = (() => {
  'use strict';

  const { ALL_SKILLS, TAXONOMY_RAW, CANONICAL_SKILL_MAP, EDUCATION_PATTERNS, DEGREE_FIELD_PATTERNS } = DATA;

  const MONTHS = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
    september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
  };

  const INTERNSHIP_MARKERS =
    /\b(intern(?:ship)?|trainee|apprentice|industrial\s+training|summer\s+project|winter\s+project)\b/gi;

  /**
   * Section headings, in the order they are tested.  Mirrors
   * _SECTION_PATTERNS in models/keyword_extractor.py.
   */
  const SECTION_PATTERNS = [
    ['internship', /^\s*(?:\w+\s+){0,2}internships?(?:\s+experience)?\s*:?\s*$/i],
    ['experience', /^\s*(?:(?:work|professional|relevant|employment|career|job|industry|general)\s+)?experience(?:\s+history)?\s*:?\s*$/i],
    ['education', /^\s*(?:education(?:al\s+background)?|academic\s+(?:background|qualifications?|record)?|qualifications?|degrees?|training(?:\s+and\s+education)?)\s*:?\s*$/i],
    ['certifications', /^\s*certifications?\s*:?\s*$/i],
    ['projects', /^\s*(?:academic\s+|key\s+|major\s+)?projects?\s*:?\s*$/i],
  ];

  /** Sections whose date ranges describe study or credentials, not work. */
  const NON_WORK_SECTIONS = ['education', 'certifications'];

  /**
   * Date ranges: "Jun 2021 - Present", "2019 - 2022", "Jan'20 - Mar'22".
   * Capture groups mirror the Python pattern:
   *   1 = start month, 2 = start year, 3 = end month, 4 = end year,
   *   5 = present marker.
   */
  const DATE_RANGE_RE =
    /(?:([A-Za-z]{3,9})[\s'\-.]*(\d{4})|(\d{4}))\s*[-–—/to]+\s*(?:(present|current|ongoing|now|till\s+date|till\s+now)|([A-Za-z]{3,9})[\s'\-.]*(\d{4})|(\d{4}))/gi;

  const PRESENT_RE = /^(present|current|ongoing|now|till\s+date|till\s+now)$/i;

  /** Canonical display form for a skill, e.g. "ms office" -> "MS Office". */
  function canonicalize(skill) {
    const key = String(skill).trim().toLowerCase();
    return CANONICAL_SKILL_MAP[key] || String(skill).trim();
  }

  /** Every skill in the taxonomy, lowercased, for fast lookup. */
  const TAXONOMY = new Set(ALL_SKILLS.map((s) => s.toLowerCase()));

  /** Python's str.title(): capitalise the first letter of every word. */
  function titleCase(value) {
    return String(value).replace(/[A-Za-z]+/g, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
  }

  /**
   * Extracts the skills mentioned in the text.
   *
   * Mirrors extract_skills_from_text() in models/keyword_extractor.py:
   * multi-word taxonomy keys are matched with an alphanumeric-boundary rule,
   * single-word keys with a plain word boundary. Longer keys are tried first
   * so "machine learning" wins over "machine".
   */
  function extractSkills(text) {
    const source = ` ${String(text || '').toLowerCase()} `;
    const found = new Set();

    const sorted = [...TAXONOMY_RAW].sort((a, b) => b.length - a.length);
    const isMultiWord = (s) => /[ ./-]/.test(s);
    const multiWord = sorted.filter(isMultiWord);
    const singleWord = sorted.filter((s) => !isMultiWord(s));

    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const display = (skill) => CANONICAL_SKILL_MAP[skill] || titleCase(skill);

    multiWord.forEach((skill) => {
      const pattern = new RegExp(`(?<![a-zA-Z0-9])${escapeRe(skill)}(?![a-zA-Z0-9])`);
      if (pattern.test(source)) {
        found.add(display(skill));
      }
    });

    singleWord.forEach((skill) => {
      const pattern = new RegExp(`\\b${escapeRe(skill)}\\b`);
      if (pattern.test(source)) {
        found.add(display(skill));
      }
    });

    return [...found].sort();
  }

  /**
   * Detects the highest education level present in the text.
   *
   * Each pattern carries its own case-sensitivity flag, exactly as in the
   * Python engine — "B.Sc" must not be matched by a lower-cased copy of
   * the text, while "Bachelor of Science" may be.
   */
  function extractEducation(text) {
    const source = String(text || '');
    for (const [pattern, level, flags] of EDUCATION_PATTERNS) {
      if (new RegExp(pattern, flags === 'i' ? 'i' : '').test(source)) {
        return level;
      }
    }
    return 'Not Specified';
  }

  /** Detects the degree discipline, e.g. "Computer Science / IT". */
  function extractDegreeField(text) {
    const source = String(text || '');
    for (const [pattern, field, flags] of DEGREE_FIELD_PATTERNS) {
      if (new RegExp(pattern, flags === 'i' ? 'i' : '').test(source)) {
        return field;
      }
    }
    return '';
  }

  function parseMonthYear(monthStr, yearStr) {
    if (!yearStr) {
      return null;
    }
    const year = parseInt(String(yearStr).trim(), 10);
    const thisYear = new Date().getFullYear();
    if (Number.isNaN(year) || year < 1980 || year > thisYear + 1) {
      return null;
    }
    const month = monthStr ? MONTHS[String(monthStr).trim().toLowerCase().slice(0, 3)] || 1 : 1;
    return new Date(year, month - 1, 1);
  }

  /** Finds every date range in the text, with start/end and present flag. */
  function extractDateRanges(text) {
    const ranges = [];
    const source = String(text || '');
    let match;
    DATE_RANGE_RE.lastIndex = 0;
    while ((match = DATE_RANGE_RE.exec(source)) !== null) {
      const [, sm, sy, sy2, endPresent, em, ey, ey2] = match;
      const start = parseMonthYear(sm, sy || sy2);
      const isPresent = Boolean(endPresent);
      const end = isPresent ? new Date() : parseMonthYear(em, ey || ey2);
      if (start && end && end >= start) {
        ranges.push({ start, end, is_present: isPresent, text: match[0], index: match.index });
      }
    }
    return ranges;
  }

  /**
   * Splits a resume into sections using its headings.
   * Mirrors _split_into_sections() in the Python engine.
   */
  function splitIntoSections(text) {
    const source = String(text || '');
    const sections = [];
    let currentName = null;
    let currentStart = 0;
    let offset = 0;

    const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [];
    lines.forEach((line) => {
      const stripped = line.trim();
      let matchedName = null;
      if (stripped && stripped.length <= 60) {
        for (const [name, pattern] of SECTION_PATTERNS) {
          if (pattern.test(stripped)) {
            matchedName = name;
            break;
          }
        }
      }
      if (matchedName !== null) {
        if (currentStart < offset) {
          sections.push({ name: currentName, start: currentStart, end: offset });
        }
        currentName = matchedName;
        currentStart = offset;
      }
      offset += line.length;
    });

    if (currentStart < source.length) {
      sections.push({ name: currentName, start: currentStart, end: source.length });
    }
    return sections;
  }

  /** Returns the name of the section containing `position`, or null. */
  function sectionAt(sections, position) {
    for (const section of sections) {
      if (section.start <= position && position < section.end) {
        return section.name;
      }
    }
    return null;
  }

  /**
   * Classifies every date range as work, internship, or neither.
   *
   * Section-aware: ranges under an EDUCATION or CERTIFICATIONS heading
   * describe study and are dropped.  A range counts as an internship when
   * it sits under an INTERNSHIP heading or when its own line (or the line
   * above it) names an internship.
   *
   * Mirrors _ranges_near_internship() in the Python engine.
   */
  function classifyRanges(text) {
    const source = String(text || '');
    const sections = splitIntoSections(source);
    const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [];

    const lineStarts = [];
    let running = 0;
    lines.forEach((line) => {
      lineStarts.push(running);
      running += line.length;
    });

    const lineIndexOf = (position) => {
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = Math.floor((lo + hi + 1) / 2);
        if (lineStarts[mid] <= position) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      return lo;
    };

    const out = [];
    const regex = new RegExp(DATE_RANGE_RE.source, 'gi');
    let match;
    while ((match = regex.exec(source)) !== null) {
      const [, sm, sy, sy2, endPresent, em, ey, ey2] = match;
      const start = parseMonthYear(sm, sy || sy2);
      const isPresent = Boolean(endPresent);
      const end = isPresent ? new Date() : parseMonthYear(em, ey || ey2);
      if (!start || !end || end < start) {
        continue;
      }

      const section = sectionAt(sections, match.index);
      if (NON_WORK_SECTIONS.includes(section)) {
        continue; // Study dates, not employment.
      }

      const idx = lineIndexOf(match.index);
      let context = lines[idx] || '';
      if (idx > 0) {
        context = `${lines[idx - 1]} ${context}`;
      }

      const isInternship =
        section === 'internship' || new RegExp(INTERNSHIP_MARKERS.source, 'i').test(context);

      out.push({ start, end, is_present: isPresent, is_internship: isInternship });
    }
    return out;
  }

  /**
   * Merges overlapping intervals and returns the total in years (1 decimal).
   * Mirrors _calculate_experience_from_ranges() in the Python engine.
   */
  function totalYears(ranges, now) {
    if (!ranges.length) {
      return 0;
    }
    const sorted = ranges
      .filter((r) => r.start)
      .map((r) => ({ start: r.start, end: r.end || now }))
      .sort((a, b) => a.start - b.start);

    const merged = [sorted[0]];
    for (let i = 1; i < sorted.length; i += 1) {
      const r = sorted[i];
      if (r.start <= merged[merged.length - 1].end) {
        if (r.end > merged[merged.length - 1].end) {
          merged[merged.length - 1].end = r.end;
        }
      } else {
        merged.push(r);
      }
    }

    const months = merged.reduce(
      (sum, r) =>
        sum + (r.end.getFullYear() - r.start.getFullYear()) * 12 + (r.end.getMonth() - r.start.getMonth()),
      0,
    );
    return Math.round(Math.max(0, months / 12) * 10) / 10;
  }

  /** Total months across the non-overlapping employment ranges. */
  function totalMonths(ranges, now) {
    if (!ranges.length) {
      return 0;
    }
    const sorted = ranges
      .filter((r) => r.start)
      .map((r) => ({ start: r.start, end: r.end || now }))
      .sort((a, b) => a.start - b.start);

    const merged = [sorted[0]];
    for (let i = 1; i < sorted.length; i += 1) {
      const r = sorted[i];
      if (r.start <= merged[merged.length - 1].end) {
        if (r.end > merged[merged.length - 1].end) {
          merged[merged.length - 1].end = r.end;
        }
      } else {
        merged.push(r);
      }
    }

    return Math.round(
      merged.reduce(
        (sum, r) =>
          sum + (r.end.getFullYear() - r.start.getFullYear()) * 12 + (r.end.getMonth() - r.start.getMonth()),
        0,
      ),
    );
  }

  /** Total years across the non-overlapping employment ranges. */
  function calculateExperienceYears(ranges, now) {
    return totalYears(ranges, now);
  }

  /** Months spent specifically in internship-marked ranges. */
  function calculateInternshipMonths(ranges, now) {
    return totalMonths(
      ranges.filter((r) => r.is_internship),
      now,
    );
  }

  /**
   * Falls back to a stated experience claim like "5+ years of experience".
   * Mirrors _extract_experience_years_from_text() in the Python engine.
   */
  function extractExperienceFromText(text) {
    const source = String(text || '').toLowerCase();
    const patterns = [
      /(\d{1,2}(?:\.\d)?)\+?\s*(?:years?|yrs?)(?:\s+of)?\s*(?:experience|work\s+experience|professional\s+experience|industry\s+experience)/g,
      /(?:experience|worked\s+for)\s*(?:of)?\s*:?\s*(\d{1,2}(?:\.\d)?)\+?\s*(?:years?|yrs?)/g,
      /(\d{1,2}(?:\.\d)?)\s*\+\s*(?:years?|yrs?)/g,
      /(?:total|overall)\s+experience\s*:?\s*(\d{1,2}(?:\.\d)?)/g,
    ];

    const found = [];
    patterns.forEach((pattern) => {
      let m;
      pattern.lastIndex = 0;
      while ((m = pattern.exec(source)) !== null) {
        const yr = parseFloat(m[1]);
        if (!Number.isNaN(yr) && yr >= 0 && yr <= 40) {
          found.push(yr);
        }
      }
    });

    return found.length ? Math.max(...found) : null;
  }

  /**
   * Full analysis of a resume pasted as plain text.
   * Returns the same shape the Streamlit app's parse_resume() produces.
   */
  function parseText(text) {
    const source = String(text || '');
    const now = new Date();
    const ranges = classifyRanges(source);

    let experienceYears = 0;
    let internshipMonths = 0;

    if (ranges.length) {
      experienceYears = calculateExperienceYears(
        ranges.filter((r) => !r.is_internship),
        now,
      );
      internshipMonths = calculateInternshipMonths(ranges, now);
    }

    // If timestamp parsing gave 0 professional years, try a stated claim.
    if (!experienceYears) {
      const stated = extractExperienceFromText(source);
      experienceYears = stated || 0;
    }

    const words = source.trim() ? source.trim().split(/\s+/).length : 0;

    return {
      skills: extractSkills(source),
      experience_years: experienceYears,
      internship_months: internshipMonths,
      education: extractEducation(source),
      degree_field: extractDegreeField(source),
      word_count: words,
    };
  }

  return {
    canonicalize,
    extractSkills,
    extractEducation,
    extractDegreeField,
    extractDateRanges,
    classifyRanges,
    parseText,
    taxonomySize: TAXONOMY.size,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ResumeParser;
}

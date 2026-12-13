/* =============================================================================
 * matcher.js — Browser port of the Python compatibility engine.
 *
 * This is a line-for-line port of utils/matcher.py so that the hosted site
 * and the Streamlit app produce the same scores for the same candidate.
 * Keep the two in sync when changing the weights.
 * ========================================================================== */

const Matcher = (() => {
  'use strict';

  const { ROLE_PROFILES, EDU_WEIGHTS } = DATA;

  /* Weight distribution, matching compute_role_compatibility() in Python. */
  const WEIGHTS = {
    required: 60.0,
    preferred: 18.0,
    experience: 10.0,
    education: 5.0,
    age: 4.0,
    gender: 3.0,
  };

  /** Internship credit toward the experience threshold. */
  const INTERNSHIP_CREDIT = 0.4;

  function normalizeSkill(skill) {
    return String(skill == null ? '' : skill).trim().toLowerCase();
  }

  /**
   * Age suitability (0..1) from the role's physical demand.
   *
   * - low demand  → always 1.0 (desk work has no age ceiling)
   * - high demand → hard cutoff at max_recommended_age
   * - moderate    → gradual decline across the ten years before the cutoff
   */
  function ageSuitability(age, role) {
    const physicalDemand = role.physical_demand || 'low';
    const maxAge = role.max_recommended_age;

    if (physicalDemand === 'low' || maxAge == null) {
      return 1.0;
    }

    const years = Number(age) || 0;
    if (years <= 0) {
      // Age not disclosed — do not penalise the candidate.
      return 1.0;
    }

    if (physicalDemand === 'high') {
      if (years >= maxAge) {
        return 0.0;
      }
      const idealAge = Math.max(18, maxAge - 15);
      if (years <= idealAge) {
        return 1.0;
      }
      return Math.max(0, 1 - (years - idealAge) / (maxAge - idealAge));
    }

    // Moderate demand.
    if (years >= maxAge) {
      return Math.max(0, 1 - (years - maxAge) / 10.0);
    }
    const idealAge = Math.max(18, maxAge - 10);
    if (years <= idealAge) {
      return 1.0;
    }
    return Math.max(0, 1 - (years - idealAge) / (maxAge - idealAge));
  }

  /**
   * Gender suitability (0.7..1.0) from the role's statutory context.
   *
   * Neutral roles always score 1.0. A regulatory preference never excludes
   * a candidate — the mismatch is a mild 0.7, not a zero.
   */
  function genderSuitability(gender, role) {
    const context = role.gender_context || 'neutral';
    const g = String(gender || 'neutral').toLowerCase().trim();

    if (context === 'neutral') {
      return 1.0;
    }
    if (context === 'female_preferred_regulatory') {
      return g === 'female' ? 1.0 : 0.7;
    }
    if (context === 'male_preferred_regulatory') {
      return g === 'male' ? 1.0 : 0.7;
    }
    return 1.0;
  }

  /** Scores one role profile against a candidate. */
  function computeRoleCompatibility(options) {
    const opts = options || {};
    const role = opts.role;
    if (!role) {
      return null;
    }

    const userSkills = new Set((opts.userSkills || []).map(normalizeSkill));
    const reqNorm = new Set((role.required_skills || []).map(normalizeSkill));
    const prefNorm = new Set((role.preferred_skills || []).map(normalizeSkill));

    const matchedReq = [...reqNorm].filter((s) => userSkills.has(s));
    const matchedPref = [...prefNorm].filter((s) => userSkills.has(s));

    const reqRatio = reqNorm.size ? matchedReq.length / reqNorm.size : 1.0;
    const prefRatio = prefNorm.size ? matchedPref.length / prefNorm.size : 0.5;

    // Experience: professional years plus 40 % internship credit.  The
    // internship figure arrives in months and is converted to years first.
    const minExp = role.min_experience_years || 0;
    const internshipYears = (opts.internshipMonths || 0) / 12;
    const effectiveExp = (opts.userExperience || 0) + internshipYears * INTERNSHIP_CREDIT;

    let expScore;
    if (minExp === 0) {
      expScore = 1.0;
    } else if (effectiveExp >= minExp) {
      expScore = 1.0;
    } else if (effectiveExp > 0) {
      expScore = Math.max(0.4, effectiveExp / minExp);
    } else {
      expScore = 0.3;
    }

    const eduScore =
      Object.prototype.hasOwnProperty.call(EDU_WEIGHTS, opts.userEducation)
        ? EDU_WEIGHTS[opts.userEducation]
        : 0.6;

    const ageScore = ageSuitability(opts.userAge, role);
    const genderScore = genderSuitability(opts.userGender, role);

    const raw =
      reqRatio * WEIGHTS.required +
      prefRatio * WEIGHTS.preferred +
      expScore * WEIGHTS.experience +
      eduScore * WEIGHTS.education +
      ageScore * WEIGHTS.age +
      genderScore * WEIGHTS.gender;

    const compatibilityScore = Math.round(Math.min(99, Math.max(12, raw)) * 10) / 10;

    // Split the role's skills into matched and still-to-learn.
    const allRoleSkills = [...(role.required_skills || []), ...(role.preferred_skills || [])];
    const matchedDisplay = [];
    const missingDisplay = [];

    allRoleSkills.forEach((s) => {
      if (userSkills.has(normalizeSkill(s))) {
        if (!matchedDisplay.includes(s)) {
          matchedDisplay.push(s);
        }
      } else if ((role.required_skills || []).includes(s) && !missingDisplay.includes(s)) {
        missingDisplay.push(s);
      }
    });

    return {
      role_id: role.role_id,
      title: role.title,
      category: role.category,
      description: role.description,
      compatibility_score: compatibilityScore,
      matched_skills: matchedDisplay,
      missing_skills: missingDisplay.slice(0, 5),
      required_skills_count: (role.required_skills || []).length,
      matched_required_count: matchedReq.length,
      min_experience: minExp,
      typical_salary_lpa: role.typical_salary_lpa || '—',
      age_score: Math.round(ageScore * 100) / 100,
      gender_score: Math.round(genderScore * 100) / 100,
      physical_demand: role.physical_demand || 'low',
      gender_context: role.gender_context || 'neutral',
    };
  }

  /** Scores every role and returns the best `topN`, best first. */
  function rankTopRoles(options) {
    const opts = options || {};
    const topN = opts.topN || 4;
    const scored = ROLE_PROFILES.map((role) => computeRoleCompatibility({ ...opts, role })).filter(Boolean);
    scored.sort((a, b) => b.compatibility_score - a.compatibility_score);
    return scored.slice(0, topN);
  }

  /** All role profiles, optionally narrowed to one category. */
  function rolesByCategory(category) {
    if (!category || category === 'All') {
      return ROLE_PROFILES;
    }
    return ROLE_PROFILES.filter((r) => r.category === category);
  }

  function categories() {
    return [...new Set(ROLE_PROFILES.map((r) => r.category))].sort();
  }

  return {
    WEIGHTS,
    normalizeSkill,
    ageSuitability,
    genderSuitability,
    computeRoleCompatibility,
    rankTopRoles,
    rolesByCategory,
    categories,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = Matcher;
}

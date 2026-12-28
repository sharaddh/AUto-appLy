import { normalizeText, parseSalaryNumber, uniqueStrings } from '../utils/helpers.js';

// Equivalent skill spellings/abbreviations. Keys and aliases are normalized
// with the same normalizeText() used for job text, so e.g. "CI/CD" -> "ci cd".
const SKILL_ALIASES = {
  'javascript': ['js', 'javascript', 'ecmascript'],
  'typescript': ['ts', 'typescript'],
  'react': ['react', 'reactjs', 'react.js'],
  'node.js': ['node', 'nodejs', 'node.js'],
  'machine learning': ['ml', 'machine learning'],
  'deep learning': ['dl', 'deep learning'],
  'postgresql': ['postgres', 'postgresql', 'pgsql'],
  'mongodb': ['mongo', 'mongodb'],
  'rest apis': ['rest api', 'rest apis', 'restful api', 'restful apis'],
  'sql': ['sql'],
  'python': ['python'],
  'java': ['java'],
  'c++': ['c++', 'cpp'],
  'html': ['html', 'html5'],
  'css': ['css', 'css3'],
  'ci/cd': ['ci/cd', 'cicd'],
  'aws': ['aws'],
  'docker': ['docker'],
  'git': ['git'],
  'llm apis': ['llm api', 'llm apis', 'llm'],
  'rag': ['rag', 'retrieval augmented generation'],
  'vector databases': ['vector database', 'vector databases'],
  'computer vision': ['computer vision', 'cv'],
  'etl pipelines': ['etl', 'etl pipeline', 'etl pipelines']
};

const SKILL_DISPLAY = {
  'javascript': 'JavaScript',
  'typescript': 'TypeScript',
  'react': 'React',
  'node.js': 'Node.js',
  'machine learning': 'Machine Learning',
  'deep learning': 'Deep Learning',
  'postgresql': 'PostgreSQL',
  'mongodb': 'MongoDB',
  'rest apis': 'REST APIs',
  'sql': 'SQL',
  'python': 'Python',
  'java': 'Java',
  'c++': 'C++',
  'html': 'HTML',
  'css': 'CSS',
  'ci/cd': 'CI/CD',
  'aws': 'AWS',
  'docker': 'Docker',
  'git': 'Git',
  'llm apis': 'LLM APIs',
  'rag': 'RAG',
  'vector databases': 'Vector Databases',
  'computer vision': 'Computer Vision',
  'etl pipelines': 'ETL Pipelines'
};

const aliasIndex = new Map();
for (const [key, aliases] of Object.entries(SKILL_ALIASES)) {
  for (const name of [key, ...aliases]) aliasIndex.set(normalizeText(name), key);
}

function canonicalSkill(skill) {
  const n = normalizeText(skill);
  if (!n) return null;
  return SKILL_DISPLAY[aliasIndex.get(n)] || skill;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phraseInText(normalizedText, phrase) {
  const alias = normalizeText(phrase);
  if (!alias) return false;
  // Token-boundary match so "java" does not hit inside "javascript".
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(alias)}([^a-z0-9]|$)`);
  return re.test(normalizedText);
}

export function collectEvidenceSkills(profile, config) {
  const found = new Map(); // canonical key -> display name
  const add = (skill) => {
    if (typeof skill !== 'string' || !skill.trim()) return;
    const display = canonicalSkill(skill.trim()) || skill.trim();
    const key = normalizeText(display);
    if (key && !found.has(key)) found.set(key, display);
  };
  for (const s of config?.skills || []) add(s);
  for (const s of profile?.skills || []) add(s);
  // Project evidence (techStack/technologies actually listed in the profile).
  for (const p of profile?.projects || []) {
    for (const s of [...(p.techStack || []), ...(p.technologies || [])]) add(s);
  }
  // Internship/freelance experience evidence.
  for (const e of profile?.experience || []) {
    for (const s of e.technologies || []) add(s);
  }
  // Education field (e.g. "Artificial Intelligence & Machine Learning").
  for (const ed of profile?.education || []) {
    if (ed.field) add(ed.field);
    if (ed.field) for (const tok of String(ed.field).split(/[^A-Za-z0-9+#.]+/)) { if (tok.length >= 2) add(tok); }
  }
  // Certifications actually held (e.g. "AWS AI/ML Certification").
  for (const c of profile?.certifications || []) {
    add(String(c));
    for (const tok of String(c).split(/[^A-Za-z0-9+#.]+/)) { if (tok.length >= 2) add(tok); }
  }
  return [...found.values()];
}

function countSkillHits(text, skills) {
  const hay = normalizeText(text);
  const hits = [];
  for (const skill of skills || []) {
    const canonical = canonicalSkill(skill) || skill;
    const aliases = SKILL_ALIASES[aliasIndex.get(normalizeText(canonical))] || [canonical];
    if (aliases.some((a) => phraseInText(hay, a)) || phraseInText(hay, canonical)) hits.push(canonical);
  }
  return uniqueStrings(hits);
}

const TECHNICAL_TITLE_RE = /\b(frontend|front-end|backend|back-end|full[\s-]?stack|software|web\s+(developer|engineer)|ai|ml|machine learning|deep learning|data\s+(engineer|engineering|scientist)|applied ai|devops|qa\b|quality assurance|test automation|sdet|mobile|android|ios|systems?\s+engineer|platform\s+engineer|developer|engineer)\b/i;

export function isTechnicalTitle(title) {
  return TECHNICAL_TITLE_RE.test(normalizeText(title || ''));
}

function hasYearRange(text) {
  return /\b\d+\s*(?:-|to)\s*\d+\s*\+?\s*(?:years?|yrs?)\b/i.test(text);
}

function extractYearsRequired(text) {
  const h = normalizeText(String(text).replace(/[–—]/g, '-'));
  const range = h.match(/\b(\d+)\s*(?:-|to)\s*(\d+)\s*\+?\s*(?:years?|yrs?)\b/);
  if (range) return { min: Number(range[1]), max: Number(range[2]) };
  const plus = h.match(/\b(\d{1,2})\s*\+?\s*(?:years?|yrs?)\b/);
  if (plus) {
    const n = Number(plus[1]);
    if (n <= 20) return { min: n, max: null };
  }
  return null;
}

function detectSenioritySignals({ title = '', description = '', experienceText = '', jobType = '' }) {
  const titleText = normalizeText(title);
  const expText = normalizeText([experienceText, jobType].filter(Boolean).join(' ').replace(/[–—]/g, '-'));
  const bodyText = normalizeText(description);
  const strongText = `${titleText} ${expText}`;

  const seniorRe = /\b(senior|sr|staff|principal|architect|lead|head|director|manager|vp)\b/;
  const midRe = /\b(mid[ -]level|middle|intermediate)\b/;
  const juniorRe = /\b(junior|jr)\b/;
  // Word-bounded to avoid "internal"/"international".
  const internshipRe = /\b(internship|interns?|trainee|co\s?-?ops?|apprentices?|student\s+interns?)\b/;
  const fresherRe = /\b(fresher|fresh\s+graduate|new\s+grad|entry[ -]+level|graduate\s+role|0\s*(?:-|to)\s*1\s*years?)\b/;

  const yearsReq = extractYearsRequired(`${experienceText}\n${title}\n${description}`) || extractYearsRequired(description);
  const seniorFromYears = !!(yearsReq && yearsReq.min >= 5);

  const internshipTitle = internshipRe.test(titleText) || /\bintern(ship|s)?\b/.test(normalizeText(jobType));
  const internshipStrong = internshipTitle || internshipRe.test(expText);
  const internshipWeak = internshipRe.test(bodyText);

  const fresherStrong = fresherRe.test(strongText);
  const fresherWeak = fresherRe.test(bodyText);

  const juniorStrong = juniorRe.test(strongText);
  const seniorStrong = seniorRe.test(strongText);
  const midStrong = midRe.test(strongText) || (!!yearsReq && yearsReq.min >= 2 && yearsReq.min <= 4) || (hasYearRange(expText) && !!yearsReq && yearsReq.min >= 3);

  // Actual internship role: title/jobType/experience indicates internship, OR body explicitly says internship role AND not senior.
  const explicitInternRoleInBody = /\b(internship|intern)\s+(role|position|opportunity|opening|program)\b/.test(bodyText) || /\blooking for\s+an?\s+.*\bintern(ship|s)?\b/.test(bodyText);
  const internship = internshipStrong || (explicitInternRoleInBody && !seniorStrong && !seniorFromYears);

  // Senior should win over incidental internship mentions.
  const senior = seniorStrong || seniorFromYears;
  const junior = juniorStrong && !senior;
  const fresher = (fresherStrong || (fresherWeak && !senior)) && !internship;
  const mid = midStrong && !senior && !junior && !internship && !fresher;

  return { internship, fresher, junior, senior, mid, yearsReq, signals: { internshipStrong, internshipWeak, seniorStrong, seniorFromYears, juniorStrong, fresherStrong } };
}

function detectRemoteType({ location = '', description = '', remoteType = '' }) {
  const h = normalizeText([remoteType, location, description].filter(Boolean).join(' '));
  if (/(remote only|fully remote|work from anywhere|anywhere)/.test(h)) return 'remote';
  if (/\bhybrid\b/.test(h)) return 'hybrid';
  if (/(on site|onsite|in office|in person)\b/.test(h)) return 'onsite';
  if (/\bremote\b/.test(h)) return 'remote';
  return 'unknown';
}

function titleMatchScore(title, desiredTitles) {
  const t = normalizeText(title);
  if (!t) return { score: 0, matched: null };
  let best = { score: 0, matched: null };
  for (const desired of desiredTitles || []) {
    const d = normalizeText(desired);
    if (!d) continue;
    if (t === d) return { score: 35, matched: desired };
    if (t.includes(d) || d.includes(t)) {
      const score = 28;
      if (score > best.score) best = { score, matched: desired };
      continue;
    }
    const dTokens = d.split(' ').filter((x) => x.length > 2);
    const hits = dTokens.filter((tok) => t.includes(tok)).length;
    if (dTokens.length > 0) {
      const ratio = hits / dTokens.length;
      const score = Math.round(ratio * 22);
      if (score > best.score) best = { score, matched: desired };
    }
  }
  // Technical-family titles not enumerated in config still rank as relevant
  // technical roles; D:\apply makes the final fit call.
  if (isTechnicalTitle(t)) {
    best.score = Math.max(best.score, /\b(intern|junior|fresher|entry level|graduate|trainee)\b/.test(t) ? 22 : 18);
  }
  // internship/fresher friendly bonus
  if (/\b(intern|internship|junior|fresher|entry level|graduate|trainee)\b/.test(t)) {
    best.score = Math.max(best.score, 10);
  }
  return best;
}

export function scoreJob(job, config, profile) {
  const reasons = [];
  const breakdown = {};
  let score = 0;
  const text = [job.title, job.company, job.location, job.remoteType, job.jobType, job.experienceText, job.description, ...(job.tags || [])]
    .filter(Boolean)
    .join('\n');

  // Title relevance (0-35)
  const titleMatch = titleMatchScore(job.title || '', config.jobTitles);
  breakdown.title = titleMatch.score;
  score += titleMatch.score;
  if (titleMatch.matched) reasons.push(`Title matches target "${titleMatch.matched}"`);
  else if (titleMatch.score > 0) reasons.push('Title partially matches target roles');
  else reasons.push('Title does not clearly match target roles');

  // Skills overlap (0-25): evidence comes from profile.skills plus project,
  // experience, education and certification evidence actually in the profile,
  // with equivalent spellings/aliases. Absence of a skill only lowers rank.
  const profileSkills = collectEvidenceSkills(profile, config);
  const skillHits = countSkillHits(text, profileSkills);
  const skillScore = Math.min(25, skillHits.length * 6);
  breakdown.skills = skillScore;
  score += skillScore;
  if (skillHits.length) reasons.push(`Skill matches: ${skillHits.slice(0, 8).join(', ')}`);
  else reasons.push('No configured skill keywords found');

  // Experience / seniority fit (0-20) - prioritize internship/fresher
  const level = detectSenioritySignals(job);
  const yearsReq = level.yearsReq;
  let expScore = 0;
  const pref = config.experienceLevel;
  const wantsIntern = pref === 'internship' || pref === 'internship_or_fresher' || pref === 'any';
  const wantsFresher = pref === 'fresher' || pref === 'internship_or_fresher' || pref === 'junior' || pref === 'any';
  if (level.internship) {
    expScore += wantsIntern ? 20 : 6;
  } else if (level.fresher) {
    expScore += wantsFresher ? 18 : 8;
  } else if (level.junior) {
    expScore += wantsFresher ? 12 : 10;
  } else if (level.senior) {
    expScore -= 10;
  } else if (level.mid) {
    expScore += 4;
  } else {
    expScore += 6;
  }

  const levelReasons = [];
  if (level.internship && level.signals.internshipStrong) levelReasons.push('Internship role detected from title/experience');
  else if (level.internship) levelReasons.push('Internship role detected from description');
  else if (level.fresher) levelReasons.push('Entry-level/fresher signal detected');
  else if (level.junior) levelReasons.push('Junior-level role detected');
  else if (level.senior && level.signals.seniorStrong) levelReasons.push('Senior/lead role detected');
  else if (level.senior && level.signals.seniorFromYears) levelReasons.push('Senior-level experience requirement detected');
  else if (level.mid) levelReasons.push('Mid-level experience signal detected');
  else levelReasons.push('Experience level unclear');
  if (!level.internship && level.signals.internshipWeak) levelReasons.push('Mentions intern/internship in description, but role is not classified as an internship');

  if (yearsReq) {
    if (yearsReq.min <= 1) { expScore += 4; reasons.push(`Low experience requirement (${yearsReq.min}${yearsReq.max ? '-' + yearsReq.max : '+'} yrs)`); }
    else if (yearsReq.min >= 4) { expScore -= 12; reasons.push(`High experience requirement (${yearsReq.min}+ yrs)`); }
    else if (yearsReq.min >= 2) { expScore -= 4; reasons.push(`Experience requirement may be high (${yearsReq.min}+ yrs)`); }
  }
  expScore = Math.max(0, Math.min(20, expScore));
  breakdown.experience = expScore;
  score += expScore;

  // Location / remote fit (0-10)
  const remoteType = detectRemoteType(job);
  let locationScore = 0;
  const locHay = normalizeText([job.location, job.description].join(' '));
  const locationHits = (config.locations || []).filter((l) => locHay.includes(normalizeText(l)));
  const prefRemote = config.remotePreference;
  if (prefRemote === 'any') {
    locationScore += 5;
  } else if (prefRemote === 'remote') {
    locationScore += remoteType === 'remote' ? 10 : (remoteType === 'hybrid' ? 4 : 0);
  } else if (prefRemote === 'hybrid') {
    locationScore += remoteType === 'hybrid' ? 10 : (remoteType === 'remote' ? 7 : 3);
  } else if (prefRemote === 'onsite') {
    locationScore += remoteType === 'onsite' ? 10 : (remoteType === 'hybrid' ? 5 : 0);
  }
  if (locationHits.length > 0) {
    locationScore = Math.min(10, locationScore + 4);
    reasons.push(`Location match: ${locationHits.join(', ')}`);
  } else if ((config.locations || []).length > 0) {
    reasons.push('No preferred location keyword matched');
  }
  if (remoteType !== 'unknown') reasons.push(`Remote type: ${remoteType}`);
  breakdown.location = Math.min(10, locationScore);
  score += breakdown.location;

  // Salary / practical fit (0-10)
  let practicalScore = 5;
  const minSalary = config.minimumSalary || 0;
  const salaryNum = job.salaryMax ?? job.salaryMin ?? parseSalaryNumber(job.salaryText);
  if (minSalary > 0) {
    if (salaryNum == null) {
      practicalScore = 4;
      reasons.push('Salary not listed; cannot verify minimum salary');
    } else if (salaryNum >= minSalary) {
      practicalScore = 10;
      reasons.push(`Salary meets minimum (${salaryNum} >= ${minSalary})`);
    } else {
      practicalScore = 0;
      reasons.push(`Salary below minimum (${salaryNum} < ${minSalary})`);
    }
  } else {
    reasons.push('No minimum salary configured');
  }
  breakdown.practical = practicalScore;
  score += practicalScore;

  // Penalties / hard rejects. Seniority/years/salary/remote rules below stay
  // hard; title/skill irrelevance is judged on evidenced technical signals.
  let eligible = true;
  const rejectReasons = [];
  const technicalTitle = isTechnicalTitle(job.title || '');
  const evidencedTechnical = technicalTitle || skillHits.length >= 2;
  if (titleMatch.score === 0 && skillHits.length === 0) {
    eligible = false;
    rejectReasons.push('Irrelevant role/title and no evidenced skill overlap');
  }
  if (level.senior && (pref === 'internship' || pref === 'fresher' || pref === 'internship_or_fresher')) {
    eligible = false;
    rejectReasons.push('Senior role is not suitable for internship/fresher preference');
  }
  if (yearsReq && yearsReq.min >= 3 && (pref === 'internship' || pref === 'fresher' || pref === 'internship_or_fresher')) {
    eligible = false;
    rejectReasons.push('Requires too much experience for configured profile');
  }
  if (minSalary > 0 && salaryNum != null && salaryNum < minSalary) {
    eligible = false;
    rejectReasons.push('Below configured minimum salary');
  }
  if (prefRemote === 'remote' && remoteType !== 'remote' && remoteType !== 'unknown' && (config.locations || []).length === 0) {
    eligible = false;
    rejectReasons.push('Not remote');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  if (score < (config.minimumMatchScore ?? 60)) {
    // The local matcher primarily ranks discovery. A technically relevant job
    // with evidenced skills is retained for D:\apply assessment even when its
    // local rank score is below the preference threshold; seniority/years/
    // salary hard rejects above still apply.
    if (evidencedTechnical && score >= 30) {
      reasons.push(`Local score ${score} below preference ${config.minimumMatchScore}, but technically relevant; retained for D:/apply assessment`);
    } else {
      eligible = false;
      rejectReasons.push(`Score ${score} below minimum ${config.minimumMatchScore}`);
    }
  }

  // Rebuild reasons with consistent ordering.
  const ordered = [];
  ordered.push(...reasons.filter((r) => r.startsWith('Title ')));
  ordered.push(...reasons.filter((r) => r.startsWith('Skill ') || r.startsWith('No configured skill')));
  ordered.push(...levelReasons);
  ordered.push(...reasons.filter((r) => r.includes('experience requirement')));
  ordered.push(...reasons.filter((r) => r.startsWith('Location match') || r.startsWith('No preferred location') || r.startsWith('Remote type:')));
  ordered.push(...reasons.filter((r) => r.startsWith('Salary') || r.startsWith('No minimum salary')));
  const seen = new Set();
  const finalReasons = ordered.filter((r) => { if (seen.has(r)) return false; seen.add(r); return true; });

  if (!eligible) {
    finalReasons.unshift(`Rejected: ${rejectReasons.join('; ')}`);
  } else {
    finalReasons.unshift('Eligible based on configured matching rules');
  }

  return {
    score,
    eligible,
    reasons: finalReasons,
    breakdown: { ...breakdown, total: score, remoteType, yearsRequired: yearsReq, skillHits, evidencedSkillCount: profileSkills.length, technicalTitle, seniority: { internship: level.internship, fresher: level.fresher, junior: level.junior, mid: level.mid, senior: level.senior } }
  };
}

export function rankJobs(jobs, config, profile) {
  return jobs
    .map((job) => ({ job, ...scoreJob(job, config, profile) }))
    .sort((a, b) => b.score - a.score || String(a.job.company || '').localeCompare(String(b.job.company || '')));
}

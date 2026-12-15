// Company-name normalization/resolution for Wellfound jobs.
//
// Wellfound job titles are commonly formatted "<Role> at <Company>"
// (e.g. "Software Engineer Intern at SalesDuo"). Explicit company metadata
// from the page (company link, JSON-LD hiringOrganization) is always
// preferred; the title pattern is only a fallback. When extraction is
// uncertain we return null rather than guessing from unrelated page text.

const GENERIC_NON_COMPANIES = new Set([
  'remote', 'hybrid', 'onsite', 'on-site', 'india', 'bangalore', 'bengaluru',
  'mumbai', 'delhi', 'gurgaon', 'noida', 'pune', 'chennai', 'hyderabad',
  'new york', 'san francisco', 'wellfound', 'jobs', 'startup jobs',
  'your company', 'company', 'unknown', 'unknown company'
]);

const REJECT_PATTERNS = [
  /^(jobs|apply|save|share|log in|sign up|sign in|follow|view all)\b/i,
  /wellfound/i
];

export function normalizeCompanyName(raw) {
  if (typeof raw !== 'string') return null;
  let name = raw.replace(/\s+/g, ' ').trim();
  name = name.replace(/^at\s+/i, '').trim();
  // Drop trailing pipe-separated detail segments and parenthetical qualifiers
  // such as "(Remote)" / "(Bangalore)".
  name = name.split('|')[0].trim();
  name = name.replace(/\s*\([^)]*\)\s*$/, '').trim();
  name = name.replace(/[.,;:]+$/, '').trim();
  if (!name || name.length > 80) return null;
  if (!/[A-Za-z]/.test(name)) return null;
  if (GENERIC_NON_COMPANIES.has(name.toLowerCase())) return null;
  if (REJECT_PATTERNS.some((re) => re.test(name))) return null;
  return name;
}

/**
 * Extract a company name embedded in a Wellfound-style title:
 * "<Role> at <Company>". Uses the last " at " separator and validates the
 * trailing segment. Returns null when uncertain.
 */
export function extractCompanyFromTitle(title) {
  if (typeof title !== 'string' || !title.trim()) return null;
  const text = title.replace(/\s+/g, ' ').trim();
  // Do not treat titles without an explicit " at " separator as embedded.
  const matches = [...text.matchAll(/\s+at\s+/gi)];
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  const role = text.slice(0, last.index).trim();
  const candidate = text.slice(last.index + last[0].length).trim();
  if (!role || !candidate) return null;
  return normalizeCompanyName(candidate);
}

/** Role portion of a title with any " at <Company>" suffix removed. */
export function stripCompanyFromTitle(title) {
  if (typeof title !== 'string') return title;
  const text = title.replace(/\s+/g, ' ').trim();
  const matches = [...text.matchAll(/\s+at\s+/gi)];
  if (!matches.length) return text;
  const last = matches[matches.length - 1];
  const role = text.slice(0, last.index).trim();
  const company = extractCompanyFromTitle(text);
  return company && role ? role : text;
}

/**
 * Resolve the company for a job: explicit page/company metadata first,
 * title-embedded fallback second, null when uncertain.
 */
export function resolveCompanyName({ company, title } = {}) {
  const explicit = normalizeCompanyName(company);
  if (explicit) return { company: explicit, source: 'explicit' };
  const fromTitle = extractCompanyFromTitle(title);
  if (fromTitle) return { company: fromTitle, source: 'title' };
  return { company: null, source: null };
}

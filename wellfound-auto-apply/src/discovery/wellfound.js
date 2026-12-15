import { humanPause, parseSalaryNumber, uniqueStrings } from '../utils/helpers.js';
import { saveDebugSnapshot } from '../browser/browser.js';
import { extractCompanyFromTitle, normalizeCompanyName } from '../utils/companyName.js';

export { extractCompanyFromTitle, normalizeCompanyName, resolveCompanyName, stripCompanyFromTitle } from '../utils/companyName.js';

function slugifyRole(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function absoluteUrl(href, base = 'https://wellfound.com') {
  if (!href) return null;
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}

const JD_HEADING_RE = /(responsibilities|requirements|qualifications|skills|experience|about the role|the role|you will|we are looking|job description)/;
const JD_REQUIREMENT_RE = /\b(required|must have|must be|looking for|experience with|familiarity with|familiar with|knowledge of|proficiency in|eligibility|expertise in|skills?)\b/;
const JD_RESPONSIBILITY_VERB_RE = /\b(build|building|develop|developing|design|designing|implement|implementing|contribute to|contributing to|work on|working on|work across|create|creating|ship|maintain|collaborate|write|deploy|optimise|optimize)\b/;
// Responsibility-verb phrasing (common in unstructured postings without
// headings, e.g. "Contribute to … using C++, …") only counts as a JD signal
// when the text came from a dedicated description container or structured
// JSON-LD metadata — never from whole-body fallback text, which mixes in
// navigation/company/marketing copy.
const TRUSTED_VERB_SOURCES = new Set(['selector', 'json-ld']);

export function assessDescriptionCompleteness(description, { source = null } = {}) {
  const text = String(description || '').trim();
  const lower = text.toLowerCase();
  const headingOrRequirementSignal = JD_HEADING_RE.test(lower) || JD_REQUIREMENT_RE.test(lower);
  const responsibilityVerbSignal = JD_RESPONSIBILITY_VERB_RE.test(lower);
  const verbSignalTrusted = responsibilityVerbSignal && TRUSTED_VERB_SOURCES.has(source);
  const hasJdSignals = headingOrRequirementSignal || verbSignalTrusted;
  const terminatorCount = (text.match(/[.!?](\s|$)/g) || []).length;
  // Bullet/list-heavy JDs (one requirement per line, few/no periods) are
  // complete statements too. Count substantial lines as statements only for
  // trusted dedicated/structured sources, never for whole-body fallback.
  const lineCount = text.split('\n').map((l) => l.trim()).filter((l) => l.length >= 15).length;
  const sentenceCount = TRUSTED_VERB_SOURCES.has(source) ? Math.max(terminatorCount, lineCount) : terminatorCount;
  const complete = text.length >= 250 && hasJdSignals && sentenceCount >= 3;
  return {
    complete,
    length: text.length,
    hasJdSignals,
    headingOrRequirementSignal,
    responsibilityVerbSignal,
    sentenceCount,
    lineCount,
    reason: complete ? null : (!text ? 'empty description' : text.length < 250 ? 'description too short to be a complete JD' : !hasJdSignals ? 'description lacks JD responsibility/requirement signals' : 'description has too few complete sentences')
  };
}

function scoreDescriptionText(text, source) {
  const lower = String(text || '').toLowerCase();
  const completeness = assessDescriptionCompleteness(text, { source });
  const headingHits = (lower.match(new RegExp(JD_HEADING_RE.source, 'g')) || []).length;
  const requirementHits = (lower.match(new RegExp(JD_REQUIREMENT_RE.source, 'g')) || []).length;
  const verbHits = (lower.match(new RegExp(JD_RESPONSIBILITY_VERB_RE.source, 'g')) || []).length;
  const score = (completeness.complete ? 1000000 : 0) + Math.min(headingHits, 10) * 1000 + Math.min(requirementHits, 10) * 500 + Math.min(verbHits, 10) * 100 + completeness.length;
  return { completeness, score };
}

/**
 * Pick the best JD text from evaluated candidates (dedicated description
 * containers and/or JSON-LD). Complete candidates outrank longer incomplete
 * ones; body-fallback text is only considered by the caller when no
 * dedicated candidate exists. Pure/deterministic for testing.
 */
export function evaluateDescriptionCandidates(candidates) {
  const evaluated = (candidates || [])
    .filter((c) => c && typeof c.text === 'string' && c.text.trim().length > 0)
    .map((c) => {
      const { completeness, score } = scoreDescriptionText(c.text, c.source);
      return {
        source: c.source || 'unknown',
        selector: c.selector || null,
        text: c.text,
        length: completeness.length,
        complete: completeness.complete,
        reason: completeness.reason,
        hasJdSignals: completeness.hasJdSignals,
        score
      };
    })
    .sort((a, b) => b.score - a.score);
  const chosen = evaluated[0] || null;
  return {
    chosen,
    candidates: evaluated.map(({ text: _text, ...summary }) => summary)
  };
}

async function primeDescription(page, logger) {
  const result = { scrolled: false, expandersClicked: 0 };
  try {
    result.scrolled = await page.evaluate(() => {
      const el = document.querySelector('[data-test*="description" i], [class*="description"], article');
      if (el) { el.scrollIntoView({ block: 'start' }); return true; }
      window.scrollTo(0, Math.floor(document.body.scrollHeight * 0.4));
      return true;
    }).catch(() => false);
    await page.waitForTimeout(900).catch(() => {});
  } catch { /* ignore */ }
  try {
    const clicked = await page.evaluate(() => {
      let count = 0;
      for (const el of [...document.querySelectorAll('button, a')]) {
        if (count >= 3) break;
        const t = (el.innerText || '').trim();
        if (!/^(read more|show more|see more|view more.*description.*)$/i.test(t) && !/^(read more|show more|see more)$/i.test(t)) continue;
        if (/apply|view more jobs/i.test(t)) continue;
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (style.visibility === 'hidden' || style.display === 'none' || rect.height === 0) continue;
        el.click();
        count++;
      }
      return count;
    }).catch(() => 0);
    result.expandersClicked = typeof clicked === 'number' ? clicked : 0;
    if (result.expandersClicked > 0) await page.waitForTimeout(1200).catch(() => {});
    logger?.debug?.('Primed description', result);
  } catch { /* ignore */ }
  return result;
}

export function extractJobKey(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    // Typical: /jobs/123456-senior-software-engineer or /company/.../jobs/...
    const m = u.pathname.match(/\/jobs\/([^/?#]+)/i) || u.pathname.match(/\/l\/(\d+)/i);
    if (m) return `wellfound:${m[1].toLowerCase()}`;
    // fallback: normalized path
    return `wellfound:${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return null;
  }
}

export function isLikelyJobDetailUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    const p = u.pathname;
    if (!/wellfound\.com|angel\.co/i.test(u.hostname)) return false;
    if (/\/jobs\/(signup|login|applications|saved|collections|edit|new|settings|applied)(\/|$)/i.test(p)) return false;
    if (/\/company\/[^/]+\/jobs\/[^/]+/i.test(p)) return true;
    // Common Wellfound detail: /jobs/<id>-<slug>
    if (/\/jobs\/\d+(?:-|$)/i.test(p)) return true;
    // Some pages use /l/<id>
    if (/\/l\/\d+/i.test(p)) return true;
    // Reject generic jobs landing/search pages
    if (/^\/jobs\/?$/i.test(p)) return false;
    // Be conservative: /jobs/<slug> only when it looks like a numeric-id slug
    if (/\/jobs\/[a-z0-9-]+/i.test(p) && /\d/.test(p)) return true;
    return false;
  } catch {
    return false;
  }
}

function parseSalary(text) {
  if (!text) return { min: null, max: null, text: null };
  const raw = String(text).trim();
  const nums = raw.match(/[$₹€£]?\s?\d+(?:[.,]\d+)?\s*[kKmMlL]?/g) || [];
  const parsed = nums.map((n) => parseSalaryNumber(n)).filter((n) => n != null);
  if (parsed.length === 0) return { min: null, max: null, text: raw };
  if (parsed.length === 1) return { min: parsed[0], max: parsed[0], text: raw };
  return { min: Math.min(...parsed), max: Math.max(...parsed), text: raw };
}

async function collectJobLinks(page) {
  // Wellfound has used various structures over time; collect any links that look like job detail pages.
  const links = await page.$$eval('a[href]', (anchors) => {
    const out = [];
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const text = (a.textContent || '').trim().replace(/\s+/g, ' ');
      if (!href) continue;
      out.push({ href, text });
    }
    return out;
  });
  const seen = new Set();
  const unique = [];
  for (const l of links) {
    const abs = absoluteUrl(l.href);
    if (!abs || !isLikelyJobDetailUrl(abs)) continue;
    const key = extractJobKey(abs);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push({ url: abs, key, anchorText: l.text });
  }
  return unique;
}

async function autoScroll(page, maxScrolls = 4) {
  for (let i = 0; i < maxScrolls; i++) {
    try {
      await page.mouse.wheel(0, 1400);
    } catch {
      // ignore scroll failures (page may be navigating)
    }
    await page.waitForTimeout(900);
  }
}

async function safeGoto(page, url, timeoutMs, attempts = 2) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      return;
    } catch (err) {
      lastErr = err;
      // Small backoff; helps transient navigation/frame detach issues.
      await page.waitForTimeout(750 * (i + 1)).catch(() => {});
    }
  }
  throw lastErr;
}

async function extractJobDetails(page, url, sourceQuery) {
  const details = {
    url,
    jobKey: extractJobKey(url),
    wellfoundId: null,
    title: null,
    company: null,
    location: null,
    remoteType: null,
    salaryMin: null,
    salaryMax: null,
    salaryText: null,
    jobType: null,
    experienceText: null,
    description: null,
    tags: [],
    applyUrl: url,
    sourceQuery,
    raw: { extraction: 'playwright', url }
  };

  const idMatch = url.match(/\/jobs\/(\d+)/i) || url.match(/-(\d+)(?:$|[?#])/);
  if (idMatch) details.wellfoundId = idMatch[1];

  // Title
  const titleCandidates = [
    'h1',
    '[data-test*="JobTitle"]',
    '[data-test*="job-title"]',
    'header h1',
    'h2'
  ];
  for (const sel of titleCandidates) {
    const loc = page.locator(sel).first();
    if (await loc.count().catch(() => 0)) {
      const t = (await loc.innerText().catch(() => '')).trim();
      if (t && t.length < 140 && !/wellfound|find what'?s next|sign up|log in/i.test(t)) { details.title = t; break; }
    }
  }

  // Company
  const companyCandidates = [
    '[data-test*="StartupLink"]',
    '[data-test*="company"] a',
    'a[href*="/company/"]',
    'header a[href*="/company/"]',
    'h2 a'
  ];
  for (const sel of companyCandidates) {
    const loc = page.locator(sel).first();
    if (await loc.count().catch(() => 0)) {
      const t = (await loc.innerText().catch(() => '')).trim();
      const normalized = t.length < 100 ? normalizeCompanyName(t) : null;
      if (normalized) {
        details.company = normalized;
        details.raw.companySource = 'page-link';
        break;
      }
    }
  }

  // Meta text blob for location/salary/experience heuristics
  const bodyText = await page.locator('body').innerText().catch(() => '');
  const lines = bodyText.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 400);

  // Location - common patterns near top
  const locationLine = lines.find((l) => /remote|hybrid|on[- ]site|india|bengaluru|bangalore|mumbai|delhi|gurgaon|noida|pune|chennai|hyderabad|new york|san francisco/i.test(l) && l.length < 120 && !/apply|save|share|log in|sign up/i.test(l));
  if (locationLine) {
    // Clean common artifacts like "Remote (" / dangling punctuation.
    details.location = locationLine.replace(/\s*[·|•]\s*$/g, '').replace(/\(\s*$/g, '').trim();
  }

  // Salary
  const salaryLine = lines.find((l) => /(\$|₹|€|£)\s?\d|salary|compensation|lpa|per year|\/year/i.test(l) && l.length < 120);
  if (salaryLine) {
    const s = parseSalary(salaryLine);
    details.salaryText = s.text;
    details.salaryMin = s.min;
    details.salaryMax = s.max;
  }

  // Experience
  const expLine = lines.find((l) => /(\d+\+?\s*(years|yrs)|intern|fresher|entry level|junior|mid level|senior)/i.test(l) && l.length < 160);
  if (expLine) details.experienceText = expLine;

  // Job type / remote
  if (/remote/i.test(details.location || '') || /remote/i.test(bodyText.slice(0, 2000))) details.remoteType = 'remote';
  if (/hybrid/i.test(details.location || '') || /hybrid/i.test(bodyText.slice(0, 2000))) details.remoteType = 'hybrid';
  if (/intern/i.test(details.title || '') || /\bintern(ship)?\b/i.test(details.jobType || '')) details.jobType = 'internship';

  // Description: prime lazy/expandable content first, then evaluate every
  // dedicated-container match and any JSON-LD JobPosting description.
  // Complete candidates outrank longer incomplete ones; whole-body text is
  // only a last resort when no dedicated candidate exists at all.
  const prime = await primeDescription(page, null).catch(() => ({ scrolled: false, expandersClicked: 0 }));
  const descSelectors = [
    '[data-test*="JobDescription"]',
    '[data-test*="description"]',
    '[class*="jobDescription"]',
    '[class*="JobDescription"]',
    '[class*="styles_description"]',
    '[class*="description"]',
    'article'
  ];
  const descriptionCandidates = [];
  for (const sel of descSelectors) {
    try {
      const loc = page.locator(sel);
      const count = Math.min(await loc.count().catch(() => 0), 5);
      for (let i = 0; i < count; i++) {
        const t = (await loc.nth(i).innerText().catch(() => '')).trim();
        if (t.length > 100) descriptionCandidates.push({ source: 'selector', selector: sel, text: t.slice(0, 20000) });
      }
    } catch { /* try next selector */ }
  }

  // Tags / skills
  const tagCandidates = await page.$$eval('a[href*="/skill/"], [class*="tag"], [class*="skill"], [class*="pill"]', (els) =>
    els.map((e) => (e.textContent || '').trim().replace(/\s+/g, ' ')).filter((t) => t && t.length <= 40)
  ).catch(() => []);
  details.tags = uniqueStrings(tagCandidates).slice(0, 30);

  // JSON-LD JobPosting: structured metadata for title/company/location, and
  // an explicit description candidate (never combined with selector text).
  let jsonLdJobPostingFound = false;
  const jsonLd = await page.$$eval('script[type="application/ld+json"]', (scripts) => scripts.map((s) => s.textContent || '')).catch(() => []);
  for (const raw of jsonLd) {
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const type = item['@type'];
        if (type === 'JobPosting' || (Array.isArray(type) && type.includes('JobPosting'))) {
          jsonLdJobPostingFound = true;
          details.title = details.title || item.title || null;
          if (!details.company) {
            const jsonLdCompany = normalizeCompanyName(item.hiringOrganization?.name);
            if (jsonLdCompany) {
              details.company = jsonLdCompany;
              details.raw.companySource = 'json-ld';
            }
          }
          const jdText = item.description?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (jdText && jdText.length > 100) {
            descriptionCandidates.push({ source: 'json-ld', selector: 'json-ld:JobPosting.description', text: jdText.slice(0, 20000) });
          }
          details.location = details.location || item.jobLocation?.address?.addressLocality || item.jobLocation?.address?.addressCountry || null;
          if (item.employmentType) details.jobType = details.jobType || String(item.employmentType);
          if (item.baseSalary?.value) {
            const val = item.baseSalary.value;
            details.salaryMin = details.salaryMin ?? (typeof val.minValue === 'number' ? val.minValue : null);
            details.salaryMax = details.salaryMax ?? (typeof val.maxValue === 'number' ? val.maxValue : null);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  let evaluated;
  if (descriptionCandidates.length) {
    evaluated = evaluateDescriptionCandidates(descriptionCandidates);
  } else {
    const bodyTextNow = await page.locator('body').innerText().catch(() => bodyText);
    evaluated = evaluateDescriptionCandidates([{ source: 'body-fallback', selector: 'body', text: bodyTextNow.slice(0, 8000) }]);
  }
  const chosenDesc = evaluated.chosen;
  details.description = chosenDesc ? chosenDesc.text.slice(0, 20000) : null;
  details.raw.descriptionSource = chosenDesc?.source || null;
  details.raw.extraction = {
    prime,
    jsonLdJobPostingFound,
    candidates: evaluated.candidates,
    chosen: chosenDesc ? { source: chosenDesc.source, selector: chosenDesc.selector, length: chosenDesc.length, complete: chosenDesc.complete, reason: chosenDesc.reason } : null
  };

  // Title-embedded company fallback ("<Role> at <Company>") only when no
  // explicit page metadata was found. Never guess from unrelated page text;
  // leave null (flagged via raw.companySource=null) when uncertain.
  if (!details.company) {
    const fromTitle = extractCompanyFromTitle(details.title);
    if (fromTitle) {
      details.company = fromTitle;
      details.raw.companySource = 'title-fallback';
    } else {
      details.raw.companySource = null;
    }
  }

  // Sanity: reject pages that are clearly not a job posting, and do not
  // treat arbitrary body text as a complete JD without validation.
  const completeness = assessDescriptionCompleteness(details.description, { source: details.raw.descriptionSource });
  details.raw.descriptionCompleteness = completeness;
  const badTitle = !details.title || /^(find what'?s next|sign up|log in|create profile)$/i.test(details.title.trim());
  const hasCompanyOrDesc = !!(details.company || (details.description && details.description.length > 200));
  if (badTitle || !hasCompanyOrDesc || !completeness.complete) {
    details._invalid = true;
    details._invalidReason = badTitle ? 'missing/invalid title' : (!hasCompanyOrDesc ? 'missing company/description' : `incomplete JD: ${completeness.reason}`);
  }

  return details;
}

export function buildSearchUrls(config) {
  const urls = new Set();
  urls.add(config.platform.jobsUrl);
  // Role pages are a stable discovery entry point.
  for (const title of config.jobTitles || []) {
    const slug = slugifyRole(title);
    if (!slug) continue;
    urls.add(`https://wellfound.com/role/${slug}`);
    urls.add(`https://wellfound.com/role/l/${slug}`);
    // Location-specific role pages for simple location names
    for (const loc of (config.locations || []).slice(0, 3)) {
      const locSlug = slugifyRole(loc);
      if (locSlug && !['remote', 'any'].includes(locSlug)) {
        urls.add(`https://wellfound.com/role/l/${slug}/${locSlug}`);
      }
    }
  }
  if (config.remotePreference === 'remote') {
    urls.add('https://wellfound.com/role/r/software-engineer');
    urls.add('https://wellfound.com/role/r/frontend-engineer');
  }
  const cap = Math.max(1, Number(config.search?.maxSearchUrls) || 24);
  return [...urls].slice(0, cap); // cap to limit load
}

export async function discoverJobs({ page, config, rootDir, onJob }) {
  const searchUrls = buildSearchUrls(config);
  const seenKeys = new Set();
  const discovered = [];
  const errors = [];

  for (const searchUrl of searchUrls) {
    try {
      await safeGoto(page, searchUrl, config.search.pageLoadTimeoutMs, 2);
      await humanPause(config.search.delayMinMs, config.search.delayMaxMs);

      // Collect across scrolls so lazily rendered results are covered;
      // dedupe by job key across the whole page.
      const linksByKey = new Map();
      const scrollPasses = Math.max(1, Number(config.search.maxScrollsPerPage) || 4);
      for (let pass = 0; pass < scrollPasses; pass++) {
        for (const link of await collectJobLinks(page)) {
          if (!linksByKey.has(link.key)) linksByKey.set(link.key, link);
        }
        if (pass < scrollPasses - 1) await autoScroll(page, 2);
      }
      const links = [...linksByKey.values()];
      const limit = config.search.resultsPerPage || 20;
      for (const link of links.slice(0, limit)) {
        if (seenKeys.has(link.key)) continue;
        seenKeys.add(link.key);
        try {
          await humanPause(config.search.delayMinMs, config.search.delayMaxMs);
          await safeGoto(page, link.url, config.search.pageLoadTimeoutMs, 2);
          await page.waitForTimeout(1000);
          const details = await extractJobDetails(page, link.url, searchUrl);
          // Basic sanity check
          if (!details.title && !details.company) {
            continue;
          }
          if (details._invalid) {
            const chosen = details.raw?.extraction?.chosen;
            const diag = chosen ? ` [description source=${chosen.source} selector=${chosen.selector || '-'} len=${chosen.length} complete=${chosen.complete} reason=${chosen.reason || details._invalidReason}]` : '';
            errors.push({ url: link.url, message: `Skipped non-job page: ${details._invalidReason}${diag}` });
            continue;
          }
          details.discoveredAt = new Date().toISOString();
          discovered.push(details);
          if (onJob) await onJob(details); // persist incrementally
          if (discovered.length >= (config.search.maxPagesPerRun * config.search.resultsPerPage)) {
            return { discovered, errors, searchUrls };
          }
        } catch (err) {
          errors.push({ url: link.url, message: err.message });
          await saveDebugSnapshot(page, rootDir, 'discover-job-error').catch(() => null);
        }
      }
    } catch (err) {
      errors.push({ url: searchUrl, message: err.message });
      await saveDebugSnapshot(page, rootDir, 'discover-error').catch(() => null);
    }
  }

  return { discovered, errors, searchUrls };
}


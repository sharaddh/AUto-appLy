import test from 'node:test';
import assert from 'node:assert/strict';
import { assessDescriptionCompleteness, buildSearchUrls, evaluateDescriptionCandidates, extractCompanyFromTitle, extractJobKey, isLikelyJobDetailUrl, normalizeCompanyName, resolveCompanyName, stripCompanyFromTitle } from '../src/discovery/wellfound.js';

test('assessDescriptionCompleteness accepts a complete JD', () => {
  const jd = 'About the role: we are looking for a software engineer intern. Responsibilities: build REST APIs and write tests. Requirements: JavaScript, React and SQL experience. You will work with a small remote team. '.repeat(2);
  const result = assessDescriptionCompleteness(jd);
  assert.equal(result.complete, true);
  assert.equal(result.reason, null);
});

test('assessDescriptionCompleteness rejects body-fallback nav junk', () => {
  const result = assessDescriptionCompleteness('Jobs Companies Sign up Log in Find jobs Remote');
  assert.equal(result.complete, false);
  assert.match(result.reason, /too short/);
});

test('assessDescriptionCompleteness rejects long text without JD signals', () => {
  const text = 'lorem ipsum '.repeat(60);
  assert.equal(assessDescriptionCompleteness(text).complete, false);
});

test('extractJobKey and isLikelyJobDetailUrl classify Wellfound URLs', () => {
  assert.equal(extractJobKey('https://wellfound.com/jobs/12345-software-engineer'), 'wellfound:12345-software-engineer');
  assert.equal(isLikelyJobDetailUrl('https://wellfound.com/jobs/12345-software-engineer'), true);
  assert.equal(isLikelyJobDetailUrl('https://wellfound.com/jobs'), false);
  assert.equal(isLikelyJobDetailUrl('https://example.com/jobs/12345-x'), false);
});

// Real failure pattern from live discovery (Softsasi postings): the full JD
// lives in a dedicated description container but is written without
// headings — responsibility verbs + technologies, no keyword headings.
const SOFTSASI_STYLE_JD = '6-month to 1-year unpaid remote internship (hands-on mentorship + verified certificate). Contribute to Unreal Engine 5 titles and R&D using Blueprints, C++, Multiplayer networking, NiagaraFX, and Lumen. Build gameplay systems and collaborate with designers on client contracts. Agreement term: 6 to 12 months. Apply on Wellfound or directly at the careers page.';

test('assessDescriptionCompleteness accepts unstructured complete JD from a dedicated selector source', () => {
  const result = assessDescriptionCompleteness(SOFTSASI_STYLE_JD, { source: 'selector' });
  assert.equal(result.complete, true);
  assert.equal(result.responsibilityVerbSignal, true);
});

test('assessDescriptionCompleteness does not trust verb-only signals from body fallback or unknown source', () => {
  assert.equal(assessDescriptionCompleteness(SOFTSASI_STYLE_JD, { source: 'body-fallback' }).complete, false);
  assert.equal(assessDescriptionCompleteness(SOFTSASI_STYLE_JD).complete, false);
  assert.equal(assessDescriptionCompleteness(SOFTSASI_STYLE_JD, { source: 'json-ld' }).complete, true);
});

test('assessDescriptionCompleteness still rejects nav/marketing junk from every source', () => {
  const junk = 'Discover startups jobs overview people culture benefits apply now companies hiring remote startups. '.repeat(6);
  assert.equal(assessDescriptionCompleteness(junk, { source: 'body-fallback' }).complete, false);
  assert.equal(assessDescriptionCompleteness(junk, { source: 'selector' }).complete, false);
});

test('assessDescriptionCompleteness counts list lines as statements for trusted sources (bullet-heavy JD pattern)', () => {
  const listJd = [
    'We are looking for a motivated Junior Accessibility Auditor to join our growing team.',
    '',
    'Required Qualifications:',
    '',
    "Bachelor's degree in IT/ CS/ similar field",
    'Strong attention to detail and analytical thinking',
    'Good written and verbal communication skills',
    'Basic understanding of websites, web applications or digital products',
    'Ability to learn new tools and standards quickly',
    'Genuine interest in accessibility, usability or inclusive design'
  ].join('\n');
  const trusted = assessDescriptionCompleteness(listJd, { source: 'selector' });
  assert.equal(trusted.complete, true);
  assert.ok(trusted.lineCount >= 5);
  // Same text via whole-body fallback keeps the stricter terminator-only rule.
  assert.equal(assessDescriptionCompleteness(listJd, { source: 'body-fallback' }).complete, false);
});

test('evaluateDescriptionCandidates prefers a complete dedicated candidate over a longer incomplete one', () => {
  const longIncomplete = 'Discover startups jobs overview people culture benefits. '.repeat(12);
  const { chosen, candidates } = evaluateDescriptionCandidates([
    { source: 'selector', selector: '[class*="description"]', text: longIncomplete },
    { source: 'selector', selector: '[data-test*="JobDescription"]', text: SOFTSASI_STYLE_JD }
  ]);
  assert.equal(chosen.complete, true);
  assert.equal(chosen.source, 'selector');
  assert.equal(chosen.text, SOFTSASI_STYLE_JD);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].complete, true);
});

test('evaluateDescriptionCandidates picks JSON-LD when it is the only complete candidate', () => {
  const { chosen } = evaluateDescriptionCandidates([
    { source: 'selector', selector: '[class*="description"]', text: SOFTSASI_STYLE_JD.replace(/Build gameplay systems/g, 'x'.repeat(0)).slice(0, 120) },
    { source: 'json-ld', selector: 'json-ld:JobPosting.description', text: SOFTSASI_STYLE_JD }
  ]);
  assert.equal(chosen.source, 'json-ld');
  assert.equal(chosen.complete, true);
});

test('evaluateDescriptionCandidates returns null chosen for empty input', () => {
  assert.equal(evaluateDescriptionCandidates([]).chosen, null);
  assert.equal(evaluateDescriptionCandidates([{ source: 'selector', selector: 'x', text: '   ' }]).chosen, null);
});

test('extractCompanyFromTitle handles Wellfound "<Role> at <Company>" titles', () => {
  assert.equal(extractCompanyFromTitle('Software Engineer Intern at SalesDuo'), 'SalesDuo');
  assert.equal(extractCompanyFromTitle('Frontend Developer at ABC'), 'ABC');
  assert.equal(extractCompanyFromTitle('Associate Software Engineer at Better'), 'Better');
  assert.equal(extractCompanyFromTitle('Automation & Agentic AI Intern (Remote) at Kangaroo Alphabet'), 'Kangaroo Alphabet');
  assert.equal(extractCompanyFromTitle('Frontend Engineering Intern — React / Next.js (2027-2028) at Auto Wisdom'), 'Auto Wisdom');
  assert.equal(extractCompanyFromTitle('Software Engineer in Test at Headout'), 'Headout');
  assert.equal(extractCompanyFromTitle('Intern QA Analyst (Manual + Automation) (Equity Only) at bizora.ai'), 'bizora.ai');
});

test('extractCompanyFromTitle returns null when uncertain (no guessing)', () => {
  assert.equal(extractCompanyFromTitle('Software Engineer (3D AI)'), null);
  assert.equal(extractCompanyFromTitle('Senior Software Engineer'), null);
  assert.equal(extractCompanyFromTitle(''), null);
  assert.equal(extractCompanyFromTitle(null), null);
  // Location/generic suffixes are not companies.
  assert.equal(extractCompanyFromTitle('Software Engineer at Remote'), null);
  assert.equal(extractCompanyFromTitle('Software Engineer at Bangalore'), null);
  assert.equal(extractCompanyFromTitle('Jobs at Wellfound'), null);
});

test('extractCompanyFromTitle strips trailing qualifiers from the company segment', () => {
  assert.equal(extractCompanyFromTitle('Frontend Developer at ABC (Remote)'), 'ABC');
  assert.equal(extractCompanyFromTitle('Backend Engineer at Acme | $100k - $120k'), 'Acme');
});

test('normalizeCompanyName cleans explicit metadata and rejects junk', () => {
  assert.equal(normalizeCompanyName('  SalesDuo  '), 'SalesDuo');
  assert.equal(normalizeCompanyName('at SalesDuo'), 'SalesDuo');
  assert.equal(normalizeCompanyName('Jobs'), null);
  assert.equal(normalizeCompanyName('Apply'), null);
  assert.equal(normalizeCompanyName(''), null);
  assert.equal(normalizeCompanyName(null), null);
  assert.equal(normalizeCompanyName('Wellfound'), null);
});

test('resolveCompanyName prefers explicit metadata over title fallback', () => {
  assert.deepEqual(
    resolveCompanyName({ company: 'ExplicitCo', title: 'Engineer at TitleCo' }),
    { company: 'ExplicitCo', source: 'explicit' }
  );
  assert.deepEqual(
    resolveCompanyName({ company: null, title: 'Engineer at TitleCo' }),
    { company: 'TitleCo', source: 'title' }
  );
  assert.deepEqual(
    resolveCompanyName({ company: '  ', title: 'Software Engineer' }),
    { company: null, source: null }
  );
});

test('stripCompanyFromTitle removes only a validated embedded company suffix', () => {
  assert.equal(stripCompanyFromTitle('Software Engineer Intern at SalesDuo'), 'Software Engineer Intern');
  assert.equal(stripCompanyFromTitle('Software Engineer (3D AI)'), 'Software Engineer (3D AI)');
  assert.equal(stripCompanyFromTitle('Software Engineer at Remote'), 'Software Engineer at Remote');
});

test('buildSearchUrls respects configured cap and includes role pages', () => {
  const config = {
    platform: { jobsUrl: 'https://wellfound.com/jobs' },
    jobTitles: ['Software Engineer Intern', 'AI Engineer'],
    locations: ['India', 'Remote'],
    remotePreference: 'any',
    search: { maxSearchUrls: 24 }
  };
  const urls = buildSearchUrls(config);
  assert.ok(urls.includes('https://wellfound.com/jobs'));
  assert.ok(urls.some((u) => u.includes('/role/software-engineer-intern')));
  assert.ok(urls.length <= 24);
});

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256Text } from './resumePipeline.js';
import { nowIso } from '../utils/helpers.js';

const SUPPORTED_EXTS = new Set(['.pdf', '.docx', '.tex', '.latex']);
const NON_RESUME_NAME_PATTERNS = [/cover[\s_-]?letter/i, /report/i, /certificate/i, /transcript/i];

function looksLikeResumeFile(filename = '') {
  const name = String(filename || '');
  if (NON_RESUME_NAME_PATTERNS.some((p) => p.test(name))) return false;
  return true;
}

function extractTextWithPython(filePath, pythonCmd = 'python') {
  const script = `
import sys, json, pathlib
p = pathlib.Path(sys.argv[1])
ext = p.suffix.lower()
text = ''
try:
    if ext == '.pdf':
        from pypdf import PdfReader
        r = PdfReader(str(p))
        parts = []
        for page in r.pages[:10]:
            parts.append(page.extract_text() or '')
        text = '\\n'.join(parts)
    elif ext == '.docx':
        from docx import Document
        d = Document(str(p))
        text = '\\n'.join([para.text for para in d.paragraphs])
    elif ext in ('.tex', '.latex'):
        text = p.read_text(encoding='utf-8', errors='ignore')
    else:
        text = ''
except Exception as e:
    print(json.dumps({'ok': False, 'error': str(e)}))
    sys.exit(0)
print(json.dumps({'ok': True, 'text': text[:200000]}))
`;
  const r = spawnSync(pythonCmd, ['-c', script, filePath], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (r.error) return { ok: false, error: r.error.message, text: '' };
  const out = (r.stdout || '').trim();
  try {
    const parsed = JSON.parse(out || '{}');
    return { ok: !!parsed.ok, text: String(parsed.text || ''), error: parsed.error || null };
  } catch {
    return { ok: false, error: (r.stderr || out || 'text extraction failed').slice(0, 500), text: '' };
  }
}

function normalizeTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9+#./\s-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

const SKILL_ALIASES = {
  'react': ['react', 'reactjs', 'react.js'],
  'node': ['node', 'nodejs', 'node.js'],
  'typescript': ['typescript', 'ts'],
  'javascript': ['javascript', 'js'],
  'python': ['python'],
  'sql': ['sql', 'mysql', 'postgres', 'postgresql', 'sqlite'],
  'mongodb': ['mongodb', 'mongo'],
  'docker': ['docker'],
  'aws': ['aws'],
  'git': ['git', 'github'],
  'html': ['html'],
  'css': ['css'],
  'tailwind': ['tailwind', 'tailwindcss'],
  'next': ['next', 'nextjs', 'next.js'],
  'express': ['express', 'expressjs'],
  'rest': ['rest', 'restful', 'api'],
  'graphql': ['graphql'],
  'java': ['java'],
  'c++': ['c++', 'cpp'],
  'redux': ['redux'],
  'vue': ['vue', 'vuejs'],
  'angular': ['angular'],
  'django': ['django'],
  'flask': ['flask'],
  'fastapi': ['fastapi'],
  'ml': ['machine learning', 'ml'],
  'ai': ['ai', 'artificial intelligence'],
  'llm': ['llm', 'langchain', 'langgraph'],
  'playwright': ['playwright'],
  'selenium': ['selenium'],
};

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasAlias(text, alias) {
  const a = String(alias || '').toLowerCase().trim();
  if (!a) return false;
  // Use word-ish boundaries; allow symbols like c++, node.js, next.js
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(a)}([^a-z0-9]|$)`, 'i');
  return re.test(String(text || '').toLowerCase());
}

function extractSkills(text) {
  const low = String(text || '').toLowerCase();
  const found = new Set();
  for (const [canonical, aliases] of Object.entries(SKILL_ALIASES)) {
    if (aliases.some((a) => hasAlias(low, a))) found.add(canonical);
  }
  // also capture common capitalized tokens from tech resumes
  const caps = String(text || '').match(/\b[A-Z][A-Za-z0-9+.#]{1,20}\b/g) || [];
  for (const c of caps) {
    const k = c.toLowerCase();
    if (SKILL_ALIASES[k]) found.add(k);
  }
  return [...found].sort();
}

function extractProjects(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const projects = [];
  let inProjects = false;
  for (const line of lines) {
    if (/^projects?\b/i.test(line) || /\bprojects\b/i.test(line) && line.length < 40) { inProjects = true; continue; }
    if (inProjects && /^(experience|education|skills|achievements|certifications|summary)\b/i.test(line)) break;
    if (inProjects && line.length <= 80) projects.push(line.replace(/^[-*•]\s*/, ''));
    if (projects.length >= 10) break;
  }
  // fallback: look for bullet-like project names
  if (projects.length === 0) {
    for (const line of lines) {
      const m = line.match(/^[-*•]\s*([A-Z][A-Za-z0-9 ._-]{2,60})(?:\s*[|:–-]|$)/);
      if (m) projects.push(m[1].trim());
      if (projects.length >= 10) break;
    }
  }
  return projects;
}

function extractExperienceSignals(text) {
  const low = String(text || '').toLowerCase();
  const years = [];
  for (const m of low.matchAll(/(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)/g)) years.push(Number(m[1]));
  const internships = (low.match(/intern|internship/g) || []).length;
  const senior = (low.match(/\bsenior\b|\bstaff\b|\bprincipal\b|\blead\b|\bmanager\b/g) || []).length;
  const companies = [];
  for (const m of String(text || '').matchAll(/\b(?:at|@)\s+([A-Z][A-Za-z0-9&. ]{2,40})/g)) companies.push(m[1].trim());
  return { yearsMentioned: years, internships, seniorSignals: senior, companies: [...new Set(companies)].slice(0, 10) };
}

export function parseResumeFile(filePath, { pythonCmd = 'python', includeText = false } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath);
  const stat = fs.existsSync(filePath) ? fs.statSync(filePath) : null;
  if (!stat || !stat.isFile()) return { ok: false, error: 'file not found', filePath, filename: base, ext };

  const extracted = extractTextWithPython(filePath, pythonCmd);
  const text = extracted.text || '';
  const skills = extractSkills(text);
  const projects = extractProjects(text);
  const experience = extractExperienceSignals(text);
  const contentHash = sha256Text(text || fs.readFileSync(filePath));

  const record = {
    ok: extracted.ok || text.length > 0,
    error: extracted.error || null,
    filePath,
    filename: base,
    ext,
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs,
    contentHash,
    textLength: text.length,
    textPreview: text.slice(0, 500),
    skills,
    projects,
    experience
  };
  if (includeText) record.text = text;
  return record;
}

export function indexResumeLibrary({ resumeDir, pythonCmd = 'python', logger = null, includeText = false, persistPath = null } = {}) {
  const dir = path.resolve(resumeDir);
  if (!fs.existsSync(dir)) throw new Error(`Resume directory not found: ${dir}`);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile())
    .map((e) => path.join(dir, e.name))
    .filter((p) => SUPPORTED_EXTS.has(path.extname(p).toLowerCase()))
    .filter((p) => looksLikeResumeFile(path.basename(p)));

  const records = [];
  for (const filePath of files) {
    const parsed = parseResumeFile(filePath, { pythonCmd, includeText });
    records.push(parsed);
    if (parsed.ok) logger?.info?.('Indexed resume', { filename: parsed.filename, skills: parsed.skills.length, textLength: parsed.textLength });
    else logger?.warn?.('Resume index warning', { filename: parsed.filename, error: parsed.error });
  }
  const index = {
    resumeDir: dir,
    indexedAt: nowIso(),
    count: records.length,
    records
  };
  if (persistPath) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(persistPath)), { recursive: true });
      const toPersist = {
        ...index,
        records: records.map(({ text: _text, ...rest }) => rest) // never persist full extracted text blob
      };
      fs.writeFileSync(path.resolve(persistPath), JSON.stringify(toPersist, null, 2), 'utf8');
      logger?.info?.('Resume library index saved', { persistPath: path.resolve(persistPath), count: records.length });
    } catch (err) {
      logger?.warn?.('Failed to persist resume library index', { persistPath, error: err.message });
    }
  }
  return index;
}

function jaccard(a, b) {
  const A = new Set(a);
  const B = new Set(b);
  if (A.size === 0 && B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter || 1);
}

export function scoreResumeAgainstJob({ resumeRecord, job }) {
  const jd = String(job?.description || '');
  const title = String(job?.title || '');
  const company = String(job?.company || '');
  const jdText = `${title}\n${company}\n${jd}`.toLowerCase();
  const resumeText = String(resumeRecord?.text || resumeRecord?.textPreview || '') + '\n' + String((resumeRecord?.skills || []).join(' '));
  const resumeLow = `${resumeRecord?.filename || ''}\n${resumeText}\n${(resumeRecord?.projects || []).join(' ')}`.toLowerCase();

  const jdSkills = extractSkills(jdText);
  const resumeSkills = resumeRecord?.skills || extractSkills(resumeLow);
  const overlap = jdSkills.filter((s) => resumeSkills.includes(s));
  const missing = jdSkills.filter((s) => !resumeSkills.includes(s));
  const skillScore = jdSkills.length > 0 ? overlap.length / jdSkills.length : 0;

  // token overlap
  const jdTokens = normalizeTokens(jdText).filter((t) => t.length >= 4);
  const resumeTokens = normalizeTokens(resumeLow).filter((t) => t.length >= 4);
  const tokenScore = jaccard(jdTokens.slice(0, 400), resumeTokens.slice(0, 400));

  // role/title hints
  const titleTokens = normalizeTokens(title).filter((t) => t.length >= 3);
  const titleHits = titleTokens.filter((t) => resumeLow.includes(t)).length;
  const titleScore = titleTokens.length ? titleHits / titleTokens.length : 0;

  // penalties / preferences
  let penalty = 0;
  const reasons = [];
  const ext = String(resumeRecord?.ext || '').toLowerCase();
  if (ext === '.tex' || ext === '.latex') { penalty += 0.05; reasons.push('LaTeX source is not directly attachable'); }
  if ((resumeRecord?.textLength || 0) < 200) { penalty += 0.25; reasons.push('Very little extractable text'); }

  // seniority/domain mismatch heuristics (lightweight)
  const jdLow = jdText;
  const wantsSenior = /\b(senior|staff|lead|principal|5\+|6\+|7\+)\b/.test(jdLow);
  const wantsIntern = /\b(intern|internship|fresher|entry level|junior)\b/.test(jdLow);
  const resumeLooksIntern = (resumeRecord?.experience?.internships || 0) > 0 || /intern|student|bachelor|b\.?tech|fresher/i.test(resumeLow);
  if (wantsSenior && resumeLooksIntern && !/senior|lead|staff/.test(resumeLow)) {
    penalty += 0.25;
    reasons.push('Seniority mismatch: JD looks senior, resume looks junior/intern');
  }
  if (wantsIntern && !resumeLooksIntern && (resumeRecord?.experience?.seniorSignals || 0) > 1) {
    penalty += 0.1;
    reasons.push('Role looks junior/intern but resume appears senior-heavy');
  }

  const jdDomainSales = /\b(sales|account executive|sdr|bdr|business development representative|sales development representative|quota|pipeline|cold call|prospecting)\b/.test(jdLow);
  const jdDomainMarketing = /\b(marketing manager|growth marketing|content marketing|seo|campaign)\b/.test(jdLow);
  const jdDomainRecruiting = /\b(recruiter|talent acquisition|sourcer|hiring coordinator)\b/.test(jdLow);
  const jdDomainEngineering = /\b(software|developer|engineer|frontend|backend|full[- ]stack|react|node\.js|python|java|sdet|qa automation|mobile app|devops|machine learning|data scientist)\b/.test(jdLow);
  const resumeDomainEngineering = /\b(software|developer|engineer|react|node|javascript|typescript|python|sql|github|api|frontend|backend|next\.js|express|mongodb)\b/.test(resumeLow);
  const resumeDomainSales = /\b(sales|quota|pipeline|crm|prospecting|account executive|business development|cold call|lead generation)\b/.test(resumeLow);
  let domainMismatch = false;
  if ((jdDomainSales || jdDomainMarketing || jdDomainRecruiting) && resumeDomainEngineering && !resumeDomainSales) {
    penalty += 0.55;
    domainMismatch = true;
    reasons.push('Domain mismatch: JD is sales/marketing/recruiting but resume is engineering-focused');
  }
  if (jdDomainEngineering && resumeDomainSales && !resumeDomainEngineering) {
    penalty += 0.55;
    domainMismatch = true;
    reasons.push('Domain mismatch: JD is engineering but resume is sales-focused');
  }
  // title-driven hard mismatch
  const titleLow = String(job?.title || '').toLowerCase();
  const titleSales = /\b(sales|account executive|sdr|bdr|business development representative|marketing manager|recruiter)\b/.test(titleLow);
  const titleEngineering = /\b(software|developer|engineer|frontend|backend|full[- ]stack|qa|sdet|mobile|data scientist|ml|ai engineer)\b/.test(titleLow);
  const resumeHasEngineering = /\b(software|developer|engineer|react|node|javascript|typescript|python|sql|github|frontend|backend|full stack)\b/.test(resumeLow);
  if (titleSales && resumeHasEngineering && !resumeDomainSales) {
    domainMismatch = true;
    penalty += 0.35;
    reasons.push('Role title indicates non-engineering role; existing engineering resume is not a safe reuse');
  }
  if (titleEngineering && !resumeHasEngineering && resumeDomainSales) {
    domainMismatch = true;
    penalty += 0.15;
    reasons.push('Role title indicates engineering role; existing non-engineering resume is not a safe reuse');
  }

  // format usability bonus (pdf/docx attachable)
  let formatBonus = 0;
  if (ext === '.pdf') formatBonus = 0.05;
  else if (ext === '.docx') formatBonus = 0.03;

  // Require meaningful skill evidence when JD specifies skills.
  let coveragePenalty = 0;
  if (jdSkills.length >= 4 && overlap.length < 2) {
    coveragePenalty = 0.35;
    reasons.push('Low skill coverage for a skill-specific JD');
  } else if (jdSkills.length >= 3 && skillScore < 0.35) {
    coveragePenalty = 0.2;
    reasons.push(`Insufficient JD skill coverage (${Math.round(skillScore * 100)}%)`);
  } else if (jdSkills.length >= 2 && overlap.length === 0) {
    coveragePenalty = 0.3;
    reasons.push('No JD skill overlap found');
  }

  const raw = (skillScore * 0.70) + (tokenScore * 0.10) + (titleScore * 0.15) + formatBonus - penalty - coveragePenalty;
  let score = Math.max(0, Math.min(1, raw));
  // Hard caps: don't auto-reuse when JD-specific evidence is weak.
  if (jdSkills.length >= 4 && skillScore < 0.45) score = Math.min(score, 0.54);
  if (jdSkills.length >= 2 && overlap.length === 0) score = Math.min(score, 0.49);
  if (domainMismatch) score = Math.min(score, 0.49);
  const titleLow2 = String(job?.title || '').toLowerCase();
  const titleSales2 = /\b(sales|account executive|sdr|bdr|business development representative|marketing manager|recruiter)\b/.test(titleLow2);
  const salesSignals = ['crm','pipeline','prospecting','lead generation','quota','cold call','account executive','sdr','bdr','sales development','business development','recruiting','sourcing','talent acquisition','sales cycle','closed deals','outbound'].filter((k)=>resumeLow.includes(k));
  if (titleSales2 && salesSignals.length < 2) {
    score = Math.min(score, 0.39);
    domainMismatch = true;
    reasons.push(`Insufficient sales/recruiting evidence in resume (${salesSignals.length} signal(s))`);
  }

  if (overlap.length) reasons.unshift(`Skill overlap: ${overlap.slice(0, 8).join(', ')}`);
  if (missing.length) reasons.push(`Missing JD skills: ${missing.slice(0, 8).join(', ')}`);
  reasons.push(`Format: ${ext || 'unknown'}`);

  return {
    score,
    skillScore,
    tokenScore,
    titleScore,
    overlap,
    missing,
    jdSkills,
    resumeSkills,
    reasons,
    usableForUpload: ext === '.pdf' || ext === '.docx'
  };
}

export function selectBestExistingResume({ index, job, config, minScore = 0.55, requireUsableFormat = true }) {
  const candidates = (index?.records || [])
    .filter((r) => r && r.ok)
    .map((r) => ({ record: r, evaluation: scoreResumeAgainstJob({ resumeRecord: r, job }) }))
    .filter((x) => !requireUsableFormat || x.evaluation.usableForUpload)
    .sort((a, b) => b.evaluation.score - a.evaluation.score);

  const best = candidates[0] || null;
  const threshold = Number(config?.resumePipeline?.reuseMinScore ?? minScore);
  const shouldReuse = !!(best && best.evaluation.score >= threshold);
  return {
    shouldReuse,
    threshold,
    best,
    candidates: candidates.slice(0, 5).map((c) => ({
      filename: c.record.filename,
      path: c.record.filePath,
      ext: c.record.ext,
      score: c.evaluation.score,
      overlap: c.evaluation.overlap,
      missing: c.evaluation.missing,
      reasons: c.evaluation.reasons
    }))
  };
}

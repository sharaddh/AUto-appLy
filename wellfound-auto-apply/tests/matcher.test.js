import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreJob, collectEvidenceSkills } from '../src/matching/matcher.js';

const config = {
  jobTitles: ['Software Engineer Intern', 'Frontend Developer', 'Junior Software Engineer'],
  locations: ['India', 'Remote'],
  remotePreference: 'any',
  experienceLevel: 'internship_or_fresher',
  skills: ['JavaScript', 'React', 'Node.js', 'TypeScript'],
  minimumSalary: 0,
  minimumMatchScore: 60
};

const profile = {
  skills: ['JavaScript', 'React', 'Node.js', 'SQL'],
  yearsOfExperience: 0
};

test('scores an internship frontend role highly for fresher profile', () => {
  const job = {
    title: 'Frontend Developer Intern',
    company: 'Acme',
    location: 'Remote - India',
    description: 'Looking for a frontend intern who knows React, JavaScript, and HTML/CSS. 0-1 years experience. Great for fresh graduates.',
    tags: ['React', 'JavaScript']
  };
  const result = scoreJob(job, config, profile);
  assert.ok(result.score >= 70, `expected score >= 70, got ${result.score}`);
  assert.equal(result.eligible, true);
  assert.match(result.reasons.join(' '), /Internship role detected/);
});

test('rejects senior role for internship/fresher preference', () => {
  const job = {
    title: 'Senior Software Engineer',
    company: 'BigCo',
    location: 'Remote',
    description: 'Senior engineer with 6+ years of experience leading teams. React, Node.js, TypeScript.',
    tags: ['React', 'Node.js']
  };
  const result = scoreJob(job, config, profile);
  assert.equal(result.eligible, false);
  assert.match(result.reasons.join(' '), /Senior\/lead role detected|Senior-level experience requirement detected/);
});

test('rejects irrelevant role', () => {
  const job = {
    title: 'Sales Development Representative',
    company: 'SalesCo',
    location: 'New York',
    description: 'Looking for outbound sales reps with CRM experience.',
    tags: ['Sales']
  };
  const result = scoreJob(job, config, profile);
  assert.equal(result.eligible, false);
  assert.ok(result.score < 60);
});

test('enforces minimum salary when salary is known', () => {
  const cfg = { ...config, minimumSalary: 1000000 }; // 10 LPA-ish units
  const job = {
    title: 'Junior Software Engineer',
    company: 'Startup',
    location: 'India',
    salaryMin: 300000,
    salaryMax: 400000,
    description: 'Junior role using React and Node.js for freshers.',
    tags: ['React', 'Node.js']
  };
  const result = scoreJob(job, cfg, profile);
  assert.equal(result.eligible, false);
  assert.match(result.reasons.join(' '), /Salary below minimum/);
});

test('does not classify senior role as internship when description mentions interns (real UpCodes-like case)', () => {
  const job = {
    title: 'AI Content and Creative Marketing Manager',
    company: 'UpCodes',
    location: 'Remote',
    salaryText: '$117k – $143k',
    description: 'Reporting to our Head of Marketing. You will mentor interns and partner with internal teams. 6+ years in marketing content and creative work.',
    tags: []
  };
  const result = scoreJob(job, config, profile);
  assert.equal(result.eligible, false);
  assert.equal(result.breakdown.seniority.senior, true);
  assert.equal(result.breakdown.seniority.internship, false);
  assert.match(result.reasons.join(' '), /Senior|High experience requirement/);
  assert.doesNotMatch(result.reasons.join(' '), /Internship role detected/);
  assert.match(result.reasons.join(' '), /Mentions intern\/internship in description, but role is not classified as an internship/);
});

test('does not classify senior SDR role as internship (real Roofr-like false positive)', () => {
  const job = {
    title: 'Senior Territory Sales Representative',
    company: 'Roofr',
    location: 'Remote',
    salaryText: '$80k – $92k',
    description: 'Own relationships and drive partner growth. 5+ years of experience in sales or partnerships. You may work with internal teams and interns occasionally.',
    tags: []
  };
  const result = scoreJob(job, config, profile);
  assert.equal(result.eligible, false);
  assert.equal(result.breakdown.seniority.senior, true);
  assert.equal(result.breakdown.seniority.internship, false);
  assert.doesNotMatch(result.reasons.join(' '), /Internship role detected/);
});

test('collectEvidenceSkills includes project/experience/education/cert evidence without inventing skills', () => {
  const richProfile = {
    skills: ['Python'],
    projects: [{ name: 'P', technologies: ['Razorpay', 'Elasticsearch'] }],
    experience: [{ company: 'X', title: 'Intern', technologies: ['Geospatial APIs', 'Caching'] }],
    education: [{ institution: 'U', degree: 'B.Tech', field: 'Artificial Intelligence & Machine Learning' }],
    certifications: ['AWS AI/ML Certification']
  };
  const evidence = collectEvidenceSkills(richProfile, { skills: [] });
  for (const expected of ['Python', 'Razorpay', 'Elasticsearch', 'Geospatial APIs', 'Caching', 'AWS']) {
    assert.ok(evidence.includes(expected), `missing evidence skill ${expected} in ${evidence.join(', ')}`);
  }
  assert.ok(!evidence.includes('Kubernetes'));
});

test('alias forms (JS, Node, ML, Postgres) count as evidenced skills', () => {
  const aliasProfile = { skills: ['JavaScript', 'Node.js', 'Machine Learning', 'PostgreSQL', 'MongoDB'], yearsOfExperience: 0 };
  const job = {
    title: 'Junior Software Engineer',
    company: 'AliasCo',
    location: 'Remote - India',
    description: 'Junior role with JS, Node, ML, Postgres and Mongo. Fresher friendly, 0-1 years.',
    tags: ['JS', 'Node']
  };
  const result = scoreJob(job, config, aliasProfile);
  assert.ok(result.breakdown.skillHits.length >= 4, `expected >=4 alias hits, got ${result.breakdown.skillHits.join(', ')}`);
  assert.equal(result.eligible, true);
});

test('does not count Java from JavaScript (token-boundary matching)', () => {
  const javaProfile = { skills: ['Java', 'JavaScript'], yearsOfExperience: 0 };
  const job = {
    title: 'Frontend Developer Intern',
    company: 'JsCo',
    location: 'Remote',
    description: 'Frontend intern using JavaScript and React. 0-1 years.',
    tags: []
  };
  const result = scoreJob(job, config, javaProfile);
  assert.ok(result.breakdown.skillHits.some((s) => String(s).toLowerCase() === 'javascript'));
  assert.ok(!result.breakdown.skillHits.some((s) => String(s).toLowerCase() === 'java'), `unexpected java hit in ${result.breakdown.skillHits.join(', ')}`);
});

test('technically relevant job with evidenced skills is retained for D:/apply assessment below local preference score', () => {
  const richProfile = {
    skills: ['Python', 'RAG', 'LangChain', 'LangGraph', 'Vector Databases', 'LLM APIs'],
    yearsOfExperience: 0
  };
  const job = {
    title: 'AI Engineer',
    company: 'RagCo',
    location: 'Remote',
    description: 'Build RAG applications with LangChain, LangGraph, vector databases and LLM APIs in Python. Entry level friendly.',
    tags: ['RAG', 'LLM']
  };
  const result = scoreJob(job, config, richProfile);
  assert.equal(result.eligible, true);
  assert.ok(result.breakdown.skillHits.length >= 4);
});

test('project-only evidenced tech raises rank vs no evidence', () => {
  const projectProfile = {
    skills: [],
    projects: [{ name: 'Shop', technologies: ['Razorpay', 'Elasticsearch'] }],
    yearsOfExperience: 0
  };
  const job = {
    title: 'Backend Developer Intern',
    company: 'PayCo',
    location: 'Remote',
    description: 'Backend intern integrating Razorpay payments and Elasticsearch search with Node.js APIs.',
    tags: []
  };
  const withEvidence = scoreJob(job, config, projectProfile);
  const withoutEvidence = scoreJob(job, config, { skills: [], yearsOfExperience: 0 });
  assert.ok(withEvidence.score > withoutEvidence.score, `${withEvidence.score} should exceed ${withoutEvidence.score}`);
  assert.ok(withEvidence.breakdown.skillHits.includes('Razorpay'));
});

test('keeps real internship role classified as internship', () => {
  const job = {
    title: 'Software Engineer (3D AI) Intern',
    company: 'Pencil',
    location: 'New York City',
    description: 'We are looking for a Software Engineer intern to work on Python, React, Node, and TypeScript systems.',
    experienceText: 'Full-stack internship + Full time if right candidate',
    tags: ['TypeScript', 'React', 'Python']
  };
  const result = scoreJob(job, config, profile);
  assert.equal(result.breakdown.seniority.internship, true);
  assert.match(result.reasons.join(' '), /Internship role detected/);
});

test('punctuated aliases and Unicode year ranges retain their meaning', () => {
  const job = { title: 'Entry-level Software Engineer', experienceText: '0–1 years', description: 'CICD, CPP' };
  const result = scoreJob(job, { ...config, skills: ['CI/CD', 'C++'] }, {});
  assert.deepEqual(result.breakdown.skillHits, ['CI/CD', 'C++']);
  assert.deepEqual(result.breakdown.yearsRequired, { min: 0, max: 1 });
  assert.equal(result.breakdown.seniority.fresher, true);
});

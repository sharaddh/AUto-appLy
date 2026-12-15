import test from 'node:test';
import assert from 'node:assert/strict';
import { generateCoverLetter } from '../src/application/coverLetter.js';

const profile = {
  name: 'Alex Candidate',
  headline: 'Aspiring Software Engineer',
  email: 'alex@example.test',
  location: 'Bangalore, India',
  workAuthorization: 'Authorized to work in India',
  yearsOfExperience: 0,
  skills: ['JavaScript', 'React', 'Node.js'],
  education: [{ degree: 'B.Tech', field: 'Computer Science', institution: 'ABC University' }],
  projects: [{ name: 'Task Tracker', description: 'Built a full-stack task tracker app', technologies: ['React', 'Node.js'] }],
  experience: [],
  summary: 'Motivated fresher.',
  defaultApplicationAnswers: {},
  links: { github: 'https://github.com/example', linkedin: '', portfolio: '' }
};

const job = {
  title: 'Frontend Developer Intern',
  company: 'StartupXYZ',
  description: 'Looking for a frontend intern with React skills.'
};

test('generates template cover letter without LLM and includes key facts', async () => {
  const result = await generateCoverLetter({ profile, job, config: { llm: { enabled: false } }, logger: null });
  assert.equal(result.provider, 'template');
  assert.match(result.text, /Alex Candidate/);
  assert.match(result.text, /StartupXYZ/);
  assert.match(result.text, /Frontend Developer Intern/);
  assert.match(result.text, /React/);
  // Should not contain obvious fabrication markers
  assert.doesNotMatch(result.text, /Google|Microsoft|5 years/);
});

test('falls back to template when LLM enabled but API key missing', async () => {
  const result = await generateCoverLetter({ profile, job, config: { llm: { enabled: true, apiKeyEnv: 'MISSING_KEY_123' } }, logger: null });
  assert.equal(result.provider, 'template');
});

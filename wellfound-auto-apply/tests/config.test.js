import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, loadCandidateProfile } from '../src/config.js';
import { getBridgeConfig } from '../src/controllerBridge/emit.js';

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfbot-cfg-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  return dir;
}

test('loadConfig reads valid config and normalizes limits', () => {
  const dir = makeTempProject();
  const config = {
    jobTitles: ['Software Engineer Intern'],
    locations: ['Remote'],
    remotePreference: 'any',
    experienceLevel: 'internship_or_fresher',
    skills: ['JS'],
    minimumSalary: 0,
    minimumMatchScore: 60,
    dailyApplicationLimit: 5,
    search: { maxPagesPerRun: 1, resultsPerPage: 10, delayMinMs: 1000, delayMaxMs: 500 },
    application: { mode: 'assisted', autoSubmit: false, requireManualConfirmation: true, pauseBeforeSubmitMs: 0, maxApplicationsPerRun: 1, dailyLimit: 5 },
    browser: { headless: false, slowMoMs: 0, userDataDir: './profiles/wellfound', channel: 'chrome' },
    llm: { enabled: false, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY', maxTokens: 200 },
    dashboard: { port: 3141 },
    candidate: { profilePath: './data/candidate-profile.json', resumePath: './resumes/resume.pdf' },
    platform: { baseUrl: 'https://wellfound.com', jobsUrl: 'https://wellfound.com/jobs' }
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const { config: loaded } = loadConfig(dir, 'config.json');
  assert.equal(loaded.jobTitles[0], 'Software Engineer Intern');
  // delayMax should be normalized >= delayMin
  assert.ok(loaded.search.delayMaxMs >= loaded.search.delayMinMs);
});

function minimalConfig(extra = {}) {
  return {
    jobTitles: ['Software Engineer Intern'],
    locations: ['Remote'],
    remotePreference: 'any',
    experienceLevel: 'internship_or_fresher',
    skills: ['JS'],
    minimumSalary: 0,
    minimumMatchScore: 60,
    dailyApplicationLimit: 5,
    search: { maxPagesPerRun: 1, resultsPerPage: 10, delayMinMs: 1000, delayMaxMs: 500 },
    application: { mode: 'assisted', autoSubmit: false, requireManualConfirmation: true, pauseBeforeSubmitMs: 0, maxApplicationsPerRun: 1, dailyLimit: 5 },
    browser: { headless: false, slowMoMs: 0, userDataDir: './profiles/wellfound', channel: 'chrome' },
    llm: { enabled: false, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY', maxTokens: 200 },
    dashboard: { port: 3141 },
    candidate: { profilePath: './data/candidate-profile.json', resumePath: './resumes/resume.pdf' },
    platform: { baseUrl: 'https://wellfound.com', jobsUrl: 'https://wellfound.com/jobs' },
    ...extra
  };
}

test('loadConfig preserves controllerBridge.enabled=true and values (regression: zod must not strip it)', () => {
  const dir = makeTempProject();
  const config = minimalConfig({
    controllerBridge: {
      enabled: true,
      controllerBaseUrl: 'http://127.0.0.1:4310',
      port: 3143,
      tokenEnv: 'CONTROLLER_BRIDGE_TOKEN',
      flushIntervalMs: 7000
    }
  });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const { config: loaded } = loadConfig(dir, 'config.json');
  assert.equal(loaded.controllerBridge.enabled, true);
  assert.equal(loaded.controllerBridge.controllerBaseUrl, 'http://127.0.0.1:4310');
  assert.equal(loaded.controllerBridge.port, 3143);
  assert.equal(loaded.controllerBridge.tokenEnv, 'CONTROLLER_BRIDGE_TOKEN');
  assert.equal(loaded.controllerBridge.flushIntervalMs, 7000);

  const bridge = getBridgeConfig(loaded);
  assert.equal(bridge.enabled, true);
  assert.equal(bridge.controllerBaseUrl, 'http://127.0.0.1:4310');
  assert.equal(bridge.tokenEnv, 'CONTROLLER_BRIDGE_TOKEN');
  assert.equal(bridge.flushIntervalMs, 7000);
});

test('loadConfig defaults controllerBridge to disabled when missing', () => {
  const dir = makeTempProject();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(minimalConfig()));
  const { config: loaded } = loadConfig(dir, 'config.json');
  assert.equal(loaded.controllerBridge.enabled, false);
  assert.equal(loaded.controllerBridge.controllerBaseUrl, 'http://127.0.0.1:4310');
  assert.equal(loaded.controllerBridge.tokenEnv, 'CONTROLLER_BRIDGE_TOKEN');
  assert.equal(loaded.controllerBridge.flushIntervalMs, 5000);
  assert.equal(getBridgeConfig(loaded).enabled, false);
});

test('loadCandidateProfile rejects placeholder profiles', () => {
  const dir = makeTempProject();
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    jobTitles: ['Intern'],
    locations: [],
    remotePreference: 'any',
    experienceLevel: 'any',
    skills: [],
    minimumSalary: 0,
    minimumMatchScore: 0,
    dailyApplicationLimit: 1,
    search: { maxPagesPerRun: 1, resultsPerPage: 1, delayMinMs: 0, delayMaxMs: 0, pageLoadTimeoutMs: 1000 },
    application: { mode: 'dry-run', autoSubmit: false, requireManualConfirmation: true, pauseBeforeSubmitMs: 0, maxApplicationsPerRun: 1, dailyLimit: 1 },
    browser: { headless: true, slowMoMs: 0, userDataDir: './profiles', channel: 'chrome' },
    llm: { enabled: false, provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY', maxTokens: 1 },
    dashboard: { port: 3141 },
    candidate: { profilePath: './data/candidate-profile.json', resumePath: './resumes/resume.pdf' },
    platform: { baseUrl: 'https://wellfound.com', jobsUrl: 'https://wellfound.com/jobs' }
  }));
  fs.writeFileSync(path.join(dir, 'data', 'candidate-profile.json'), JSON.stringify({
    name: 'Your Name',
    headline: '',
    email: 'you@example.com',
    phone: '',
    location: '',
    workAuthorization: '',
    willingToRelocate: false,
    remoteOnly: false,
    yearsOfExperience: 0,
    education: [{ institution: 'Your University', degree: 'B.Tech', field: 'CS' }],
    skills: ['JS'],
    projects: [{ name: 'Project Name', description: 'desc', technologies: [] }],
    experience: [],
    links: { linkedin: '', github: '', portfolio: '' },
    summary: '',
    defaultApplicationAnswers: {},
    sensitiveQuestionPolicy: 'flag_for_human'
  }));
  const { config } = loadConfig(dir, 'config.json');
  assert.throws(() => loadCandidateProfile(dir, config), /placeholder values/);
});

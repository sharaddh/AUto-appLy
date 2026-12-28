import path from 'node:path';
import fs from 'node:fs';
import dotenv from 'dotenv';
import { z } from 'zod';
import { readJson } from './utils/helpers.js';

dotenv.config();

const ConfigSchema = z.object({
  jobTitles: z.array(z.string().min(1)).min(1),
  locations: z.array(z.string()).default([]),
  remotePreference: z.enum(['remote', 'onsite', 'hybrid', 'any']).default('any'),
  experienceLevel: z.enum(['internship', 'fresher', 'junior', 'internship_or_fresher', 'any']).default('any'),
  skills: z.array(z.string()).default([]),
  minimumSalary: z.number().nonnegative().default(0),
  minimumMatchScore: z.number().min(0).max(100).default(60),
  dailyApplicationLimit: z.number().int().positive().default(5),
  search: z.object({
    maxPagesPerRun: z.number().int().positive().default(3),
    resultsPerPage: z.number().int().positive().default(20),
    delayMinMs: z.number().int().min(0).default(2500),
    delayMaxMs: z.number().int().min(0).default(6000),
    pageLoadTimeoutMs: z.number().int().positive().default(30000),
    maxSearchUrls: z.number().int().positive().default(24),
    maxScrollsPerPage: z.number().int().positive().default(4)
  }).default({}),
  application: z.object({
    mode: z.enum(['assisted', 'review', 'dry-run']).default('assisted'),
    autoSubmit: z.boolean().default(false),
    requireManualConfirmation: z.boolean().default(true),
    pauseBeforeSubmitMs: z.number().int().min(0).default(1500),
    maxApplicationsPerRun: z.number().int().positive().default(3),
    dailyLimit: z.number().int().positive().default(5)
  }).default({}),
  browser: z.object({
    headless: z.boolean().default(false),
    slowMoMs: z.number().int().min(0).default(150),
    userDataDir: z.string().default('./profiles/wellfound'),
    channel: z.string().default('chrome')
  }).default({}),
  llm: z.object({
    enabled: z.boolean().default(false),
    provider: z.string().default('openai-compatible'),
    baseUrl: z.string().default('https://api.openai.com/v1'),
    model: z.string().default('gpt-4o-mini'),
    apiKeyEnv: z.string().default('OPENAI_API_KEY'),
    maxTokens: z.number().int().positive().default(400)
  }).default({}),
  dashboard: z.object({
    port: z.number().int().positive().default(3141)
  }).default({}),
  candidate: z.object({
    profilePath: z.string().default('./data/candidate-profile.json'),
    resumePath: z.string().default('./resumes/resume.pdf')
  }).default({}),
  platform: z.object({
    baseUrl: z.string().default('https://wellfound.com'),
    jobsUrl: z.string().default('https://wellfound.com/jobs')
  }).default({}),
  whatsapp: z.object({
    enabled: z.boolean().default(false),
    mode: z.enum(['mock', 'web']).default('mock'),
    port: z.number().int().positive().default(3142),
    apiTokenEnv: z.string().default('WHATSAPP_API_TOKEN'),
    knowledgePath: z.string().default('./data/whatsapp-knowledge.json'),
    userDataDir: z.string().default('./profiles/whatsapp'),
    maxRetries: z.number().int().min(0).default(3)
  }).default({}),
  controllerBridge: z.object({
    enabled: z.boolean().default(false),
    approvalViaWhatsApp: z.boolean().default(false),
    controllerBaseUrl: z.string().default('http://127.0.0.1:4310'),
    port: z.number().int().positive().optional(),
    tokenEnv: z.string().default('CONTROLLER_BRIDGE_TOKEN'),
    flushIntervalMs: z.number().int().positive().default(5000)
  }).default({ enabled: false, controllerBaseUrl: 'http://127.0.0.1:4310', tokenEnv: 'CONTROLLER_BRIDGE_TOKEN', flushIntervalMs: 5000 }),
  resumePipeline: z.object({
    enabled: z.boolean().default(true),
    dir: z.string().default('../apply'),
    python: z.string().default('python'),
    mode: z.enum(['mock', 'offline', 'ollama', 'live', 'live_free', 'live-free']).default('mock'),
    timeoutMs: z.number().int().positive().default(300000),
    artifactsDir: z.string().default('./data/artifacts'),
    useLatestGeneratedPdfForApply: z.boolean().default(true),
    resumeLibraryDir: z.string().default('./resumes'),
    reuseMinScore: z.number().min(0).max(1).default(0.55)
  }).default({})
});

const CandidateSchema = z.object({
  name: z.string().min(1),
  headline: z.string().default(''),
  email: z.string().email().or(z.literal('')).default(''),
  phone: z.string().default(''),
  location: z.string().default(''),
  workAuthorization: z.string().default(''),
  willingToRelocate: z.boolean().nullable().default(null),
  remoteOnly: z.boolean().default(false),
  yearsOfExperience: z.number().nonnegative().default(0),
  education: z.array(z.object({
    institution: z.string().default(''),
    degree: z.string().default(''),
    field: z.string().default(''),
    startYear: z.number().int().optional(),
    endYear: z.number().int().optional(),
    grade: z.string().optional()
  }).passthrough()).default([]),
  skills: z.array(z.string()).default([]),
  projects: z.array(z.object({
    name: z.string().default(''),
    description: z.string().default(''),
    technologies: z.array(z.string()).default([]),
    url: z.string().optional()
  }).passthrough()).default([]),
  experience: z.array(z.object({
    company: z.string().default(''),
    title: z.string().default(''),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    description: z.string().default(''),
    technologies: z.array(z.string()).default([])
  }).passthrough()).default([]),
  links: z.object({
    linkedin: z.string().default(''),
    github: z.string().default(''),
    portfolio: z.string().default(''),
    website: z.string().optional()
  }).passthrough().default({}),
  summary: z.string().default(''),
  defaultApplicationAnswers: z.record(z.string()).default({}),
  sensitiveQuestionPolicy: z.enum(['flag_for_human', 'skip']).default('flag_for_human')
}).passthrough();

export function resolvePath(rootDir, maybeRelative) {
  if (!maybeRelative) return maybeRelative;
  return path.isAbsolute(maybeRelative) ? maybeRelative : path.resolve(rootDir, maybeRelative);
}

export function loadConfig(rootDir = process.cwd(), configPath = 'config.json') {
  const full = resolvePath(rootDir, configPath);
  if (!fs.existsSync(full)) {
    throw new Error(`Config not found at ${full}. Copy config.json and adjust it for your search.`);
  }
  const raw = readJson(full);
  const config = ConfigSchema.parse(raw);
  // normalize
  if (config.search.delayMaxMs < config.search.delayMinMs) {
    config.search.delayMaxMs = config.search.delayMinMs;
  }
  config.dailyApplicationLimit = Math.min(config.dailyApplicationLimit, config.application.dailyLimit);
  config.application.dailyLimit = config.dailyApplicationLimit;
  // Safety: submission is assisted by default and requires confirmation unless explicitly opted in.
  if (config.application.autoSubmit && config.application.requireManualConfirmation) {
    // keep both; actual submit flow will still require confirmation when requireManualConfirmation is true.
  }
  return { config, configPath: full };
}

export function loadCandidateProfile(rootDir, config) {
  const full = resolvePath(rootDir, config.candidate.profilePath);
  const example = resolvePath(rootDir, './data/candidate-profile.example.json');
  if (!fs.existsSync(full)) {
    throw new Error(
      `Candidate profile not found at ${full}. Copy ${path.basename(example)} to ${path.basename(full)} and fill in your real details.`
    );
  }
  const raw = readJson(full);
  const profile = CandidateSchema.parse(raw);
  // Guardrail: prevent obvious placeholder usage
  const placeholders = ['your name', 'you@example.com', 'your university', 'project name'];
  const haystack = JSON.stringify(profile).toLowerCase();
  const used = placeholders.filter((p) => haystack.includes(p));
  if (used.length > 0) {
    throw new Error(`Candidate profile still contains placeholder values (${used.join(', ')}). Fill in real details before running.`);
  }
  return { profile, profilePath: full };
}

export function loadEnv() {
  return process.env;
}

export function validateRuntimeSafety(config) {
  const warnings = [];
  if (config.application.autoSubmit) {
    warnings.push('autoSubmit is enabled. The bot may click final submit when confirmation rules allow it.');
  }
  if (!config.application.requireManualConfirmation) {
    warnings.push('requireManualConfirmation is disabled. This is not recommended.');
  }
  if (config.application.mode !== 'assisted' && config.application.mode !== 'dry-run' && config.application.mode !== 'review') {
    warnings.push(`Unknown application mode: ${config.application.mode}`);
  }
  return warnings;
}

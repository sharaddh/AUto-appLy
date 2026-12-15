import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { StubWellfoundAdapter, type WellfoundAdapter } from '../src/adapters/wellfound.js';
import type { WahaAuthProbe, WahaClient, WahaSessionInfo } from '../src/adapters/waha.js';
import { loadConfig, type ControllerConfig } from '../src/config.js';
import { ControllerStore } from '../src/db/store.js';
import { createLogger } from '../src/logger.js';
import { buildApp } from '../src/api/server.js';
import { ApprovalService } from '../src/services/approvalService.js';
import { CommandService } from '../src/services/commandService.js';
import { EventService } from '../src/services/eventService.js';
import { NotificationService } from '../src/services/notificationService.js';
import { QuestionService } from '../src/services/questionService.js';
import type { ApplicationSnapshot } from '../src/domain/schemas.js';
import { hmacSha512Hex } from '../src/util/crypto.js';

export const ADMIN1 = '+919876543210';
export const ADMIN2 = '+919123456789';
export const STRANGER = '+919999999999';
export const WEBHOOK_SECRET = 'test-webhook-secret-long-enough';
export const API_KEY = 'test-wellfound-api-key-123456';

let counter = 0;
export function nextId(prefix = 'id'): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

export class FakeWaha implements WahaClient {
  sent: { to: string; text: string }[] = [];
  failNextSends = 0;
  sessionStatus = 'WORKING';
  reachable = true;

  async getSession(): Promise<WahaSessionInfo> {
    return this.reachable
      ? { name: 'default', status: this.sessionStatus, reachable: true }
      : { name: 'default', status: 'UNREACHABLE', reachable: false };
  }

  async ensureSession(): Promise<WahaSessionInfo> {
    return this.getSession();
  }

  async probeAuth(): Promise<WahaAuthProbe> {
    return {
      baseUrl: 'http://127.0.0.1:3000',
      apiKeyFingerprint: 'fake0000',
      apiKeyLength: 10,
      pingOk: this.reachable,
      sessionHttpStatus: this.reachable ? 200 : null,
      sessionStatus: this.reachable ? this.sessionStatus : null,
      classification: this.reachable ? 'ok' : 'network_error',
      detail: this.reachable ? 'fake ok' : 'fake network error',
      lidsHttpStatus: this.reachable ? 200 : null,
      lidsCount: this.lidMap.size,
    };
  }

  /** Authoritative WAHA LID→phone mappings (fake). Key: bare LID digits or full @lid JID. */
  lidMap = new Map<string, string>();
  lidResolveFailure = false;
  lidResolveCalls = 0;

  async resolveLidToPhone(lidJid: string) {
    this.lidResolveCalls += 1;
    if (this.lidResolveFailure) throw new Error('fake WAHA LID resolution failure');
    const digits = lidJid.replace(/@lid$/i, '').replace(/\D/g, '');
    const e164 = this.lidMap.get(digits) ?? this.lidMap.get(lidJid);
    return e164 ? { e164, source: 'waha_lids_api' as const } : null;
  }

  async sendText(e164: string, text: string): Promise<{ providerMessageId: string | null }> {
    if (this.failNextSends > 0) {
      this.failNextSends -= 1;
      throw new Error('fake WAHA send failure');
    }
    if (!this.reachable) throw new Error('fake WAHA unreachable');
    this.sent.push({ to: e164, text });
    return { providerMessageId: `fake-${this.sent.length}` };
  }

  textsTo(phone: string): string[] {
    return this.sent.filter((s) => s.to === phone).map((s) => s.text);
  }

  lastTextTo(phone: string): string | undefined {
    const t = this.textsTo(phone);
    return t[t.length - 1];
  }
}

export type TestContext = {
  config: ControllerConfig;
  store: ControllerStore;
  waha: FakeWaha;
  wellfound: StubWellfoundAdapter;
  notifications: NotificationService;
  approvals: ApprovalService;
  questions: QuestionService;
  commands: CommandService;
  events: EventService;
  app: FastifyInstance;
  tmpDir: string;
  cleanup: () => Promise<void>;
};

export function testEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ADMIN_PHONE_NUMBERS: `${ADMIN1},${ADMIN2}`,
    NOTIFICATION_PHONE_NUMBERS: '',
    WAHA_WEBHOOK_SECRET: WEBHOOK_SECRET,
    WAHA_API_KEY: 'test-waha-key',
    WELLFOUND_API_KEY: API_KEY,
    WELLFOUND_MODE: 'stub',
    WELLFOUND_BASE_URL: 'http://127.0.0.1:3141',
    TIMEZONE: 'Asia/Kolkata',
    ...overrides,
  };
}

export async function makeContext(opts: {
  envOverrides?: NodeJS.ProcessEnv;
  wellfound?: WellfoundAdapter;
  waha?: FakeWaha;
} = {}): Promise<TestContext> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-test-'));
  const config = loadConfig(testEnv({ DATABASE_PATH: path.join(tmpDir, 'test.sqlite'), ...(opts.envOverrides ?? {}) }));
  const store = new ControllerStore(config.databasePath);
  store.syncAdmins(config.admins);
  const logger = createLogger('silent');
  const waha = opts.waha ?? new FakeWaha();
  const wellfound = (opts.wellfound ?? new StubWellfoundAdapter()) as StubWellfoundAdapter & WellfoundAdapter;
  const notifications = new NotificationService(store, waha, config, logger);
  const approvals = new ApprovalService(store, wellfound, config, notifications, logger);
  const questions = new QuestionService(store, wellfound, logger);
  const commands = new CommandService(store, config, waha, wellfound, approvals, questions, notifications, logger);
  const events = new EventService(store, config, notifications, logger);
  const app = await buildApp({ config, store, logger, waha, wellfound, commands, events, notifications });
  return {
    config,
    store,
    waha,
    wellfound,
    notifications,
    approvals,
    questions,
    commands,
    events,
    app,
    tmpDir,
    cleanup: async () => {
      await app.close().catch(() => undefined);
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

export function seedSnapshot(overrides: Partial<ApplicationSnapshot> = {}): ApplicationSnapshot {
  return {
    applicationId: '61',
    jobId: '61',
    company: 'SalesDuo',
    role: 'Software Engineer Intern',
    jobUrl: 'https://wellfound.com/jobs/5302717-software-engineer-intern',
    fitVerdict: 'APPLY',
    jdHash: 'sha256:abc123',
    preparedJdHash: 'sha256:abc123',
    resume: { name: 'resume.pdf', source: 'generated', verification: 'verified' },
    coverLetter: { present: true, name: 'cover_letter.docx' },
    blockers: [],
    applicationStatus: 'pending_manual',
    submittedAt: null,
    preparedAt: new Date().toISOString(),
    sessionValid: handlersSessionValid,
    ...overrides,
  };
}

const handlersSessionValid = true;

/** Dispatch a WhatsApp DM through the real webhook endpoint, then flush the outbound queue. */
export async function dispatchWhatsApp(
  ctx: TestContext,
  opts: { from?: string; text: string; id?: string; fromMe?: boolean; chatSuffix?: string; lid?: string; payloadData?: Record<string, unknown> },
): Promise<{ status: number; body: unknown }> {
  const id = opts.id ?? nextId('msg');
  const fromDigits = (opts.from ?? ADMIN1).replace('+', '');
  const payload = {
    id: `evt-${id}`,
    event: 'message',
    session: 'default',
    payload: {
      id,
      from: opts.lid ? `${opts.lid.replace(/@lid$/i, '')}@lid` : `${fromDigits}${opts.chatSuffix ?? '@c.us'}`,
      fromMe: opts.fromMe ?? false,
      body: opts.text,
      hasMedia: false,
      timestamp: Math.floor(Date.now() / 1000),
      ...(opts.payloadData ?? {}),
    },
  };
  const raw = JSON.stringify(payload);
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/webhooks/waha',
    headers: {
      'content-type': 'application/json',
      'x-webhook-hmac': hmacSha512Hex(WEBHOOK_SECRET, raw),
    },
    payload: raw,
  });
  await ctx.notifications.processQueueOnce(new Date(Date.now() + 60_000));
  return { status: res.statusCode, body: res.json() as unknown };
}

export function wellfoundEnvelope(eventType: string, data: Record<string, unknown>, opts: { eventId?: string; occurredAt?: string } = {}) {
  return {
    schemaVersion: '1.0',
    eventId: opts.eventId ?? nextId('evt'),
    eventType,
    occurredAt: opts.occurredAt ?? new Date().toISOString(),
    source: 'wellfound-auto-apply',
    data,
  };
}

export async function postWellfoundEvent(
  ctx: TestContext,
  envelope: ReturnType<typeof wellfoundEnvelope>,
  opts: { apiKey?: string | null } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const key = opts.apiKey === undefined ? API_KEY : opts.apiKey;
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/events/wellfound',
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    payload: JSON.stringify(envelope),
  });
  await ctx.notifications.processQueueOnce(new Date(Date.now() + 60_000));
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

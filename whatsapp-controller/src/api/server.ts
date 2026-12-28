import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { WahaClient } from '../adapters/waha.js';
import { parseWahaWebhook } from '../adapters/waha.js';
import type { WellfoundAdapter } from '../adapters/wellfound.js';
import type { ControllerConfig } from '../config.js';
import type { ControllerStore } from '../db/store.js';
import { WellfoundEventEnvelopeSchema } from '../domain/schemas.js';
import { maskPhone } from '../domain/phone.js';
import type { Logger } from '../logger.js';
import type { CommandService } from '../services/commandService.js';
import type { EventService } from '../services/eventService.js';
import type { NotificationService } from '../services/notificationService.js';
import { hmacSha512Hex, safeEqual } from '../util/crypto.js';

export type AppContext = {
  config: ControllerConfig;
  store: ControllerStore;
  logger: Logger;
  waha: WahaClient;
  wellfound: WellfoundAdapter;
  commands: CommandService;
  events: EventService;
  notifications: NotificationService;
};

function bearerToken(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const [scheme, token] = header.split(' ', 2) as [string, string | undefined];
  return scheme?.toLowerCase() === 'bearer' && token ? token : null;
}

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const { config, store, logger } = ctx;
  const app = Fastify({
    logger: false, // we inject our pino logger via hooks/logs where needed
    bodyLimit: 1_000_000,
  });

  // Capture raw JSON bodies (required for WAHA HMAC verification).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body: Buffer, done) => {
    const text = body.toString('utf8');
    if (!text.trim()) return done(null, { __raw: body, parsed: {} } as never);
    try {
      done(null, { __raw: body, parsed: JSON.parse(text) } as never);
    } catch (err) {
      done(err as Error, undefined as never);
    }
  });
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body: Buffer, done) => {
    done(null, { __raw: body, parsed: null } as never);
  });

  const rawOf = (req: FastifyRequest): Buffer => {
    const b = (req.body as { __raw?: Buffer } | null)?.__raw;
    return b ?? Buffer.from('');
  };
  const jsonOf = (req: FastifyRequest): unknown => (req.body as { parsed?: unknown } | null)?.parsed ?? null;

  app.setErrorHandler((err, _req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) logger.error({ err }, 'HTTP request failed');
    void reply.status(status >= 400 && status < 600 ? status : 500).send({
      ok: false,
      error: status === 400 ? 'Bad request' : 'Internal server error',
    });
  });

  app.get('/', async () => ({ ok: true, name: 'whatsapp-controller' }));

  app.get('/health', async () => {
    let dbOk = false;
    try {
      store.getState('automation_state');
      dbOk = true;
    } catch {
      dbOk = false;
    }
    return { ok: dbOk, db: dbOk ? 'ok' : 'error', time: new Date().toISOString() };
  });

  app.get('/ready', async (_req, reply) => {
    let dbOk = false;
    try {
      store.getState('automation_state');
      dbOk = true;
    } catch {
      dbOk = false;
    }
    const waha = await ctx.waha.getSession();
    const bridge = await ctx.wellfound.ping().catch(() => false);
    const ready = config.outboundEnabled && dbOk && bridge && waha.reachable && waha.status === 'WORKING';
    return reply.status(ready ? 200 : 503).send({
      ready,
      bridge,
      outboundEnabled: config.outboundEnabled,
      db: dbOk ? 'ok' : 'error',
      waha: waha.reachable ? waha.status : 'UNREACHABLE',
      wellfoundMode: ctx.wellfound.mode,
      paused: store.isPaused(),
    });
  });

  const requireApiKey = (req: FastifyRequest, reply: { status: (n: number) => { send: (b: unknown) => unknown } }): boolean => {
    if (!config.wellfoundApiKey) {
      void reply.status(503).send({ ok: false, error: 'Controller API key (WELLFOUND_API_KEY) is not configured; /api/v1 fails closed.' });
      return false;
    }
    if (!safeEqual(bearerToken(req), config.wellfoundApiKey)) {
      void reply.status(401).send({ ok: false, error: 'Unauthorized' });
      return false;
    }
    return true;
  };

  app.get('/api/v1/status', async (req, reply) => {
    if (!requireApiKey(req, reply)) return reply;
    const waha = await ctx.waha.getSession();
    return {
      ok: true,
      automation: store.isPaused() ? 'paused' : 'running',
      wellfoundAutomation: store.wellfoundPaused() ? 'paused' : 'running',
      waha: { session: config.wahaSessionName, status: waha.reachable ? waha.status : 'UNREACHABLE' },
      wellfoundMode: ctx.wellfound.mode,
      counts: {
        pendingApprovals: store.countPendingApprovals(),
        openQuestions: store.countOpenQuestions(),
      },
      time: new Date().toISOString(),
    };
  });

  app.post('/api/v1/events/wellfound', async (req, reply) => {
    if (!requireApiKey(req, reply)) return reply;
    const parsed = WellfoundEventEnvelopeSchema.safeParse(jsonOf(req));
    if (!parsed.success) {
      return reply.status(400).send({ ok: false, error: 'Invalid event envelope', issues: parsed.error.issues.map((i) => i.path.join('.')) });
    }
    const envelope = parsed.data;
    if (envelope.schemaVersion !== '1.0') {
      return reply.status(400).send({ ok: false, error: `Unsupported schemaVersion "${envelope.schemaVersion}" (expected "1.0")` });
    }
    try {
      const result = await ctx.events.process(envelope);
      return reply.status(200).send({ ok: true, eventId: envelope.eventId, ...result });
    } catch {
      return reply.status(500).send({ ok: false, error: 'Event processing failed', eventId: envelope.eventId });
    }
  });

  app.post('/webhooks/waha', async (req, reply) => {
    // Authentication: HMAC-SHA512 (WAHA `hmac.key`) or shared-secret header.
    if (config.wahaWebhookSecret) {
      const hmacHeader = req.headers['x-webhook-hmac'];
      const secretHeader = req.headers['x-webhook-secret'];
      let authed = false;
      if (typeof hmacHeader === 'string' && hmacHeader) {
        authed = safeEqual(hmacHeader.toLowerCase(), hmacSha512Hex(config.wahaWebhookSecret, rawOf(req)));
      } else if (typeof secretHeader === 'string' && secretHeader) {
        authed = safeEqual(secretHeader, config.wahaWebhookSecret);
      }
      if (!authed) {
        logger.warn({ path: '/webhooks/waha' }, 'Rejected WAHA webhook: authentication failed');
        return reply.status(401).send({ ok: false, error: 'Unauthorized' });
      }
    } else {
      logger.warn('WAHA_WEBHOOK_SECRET is not set — accepting webhooks without authentication (dev only)');
    }

    const parsed = parseWahaWebhook(jsonOf(req), logger);

    if (parsed.event === 'session.status' && parsed.sessionStatus) {
      const status = parsed.sessionStatus;
      const previous = store.getState('waha_session_status');
      store.setState('waha_session_status', status);
      if (status !== previous) {
        store.audit('waha.session_status', status === 'WORKING' ? 'connected' : 'changed', { target: status });
        if (status === 'WORKING' || status === 'FAILED') {
          const minute = new Date().toISOString().slice(0, 16);
          ctx.notifications.notifyAll(
            'system.waha_status',
            status === 'WORKING'
              ? 'WhatsApp session connected ✓ (WAHA is WORKING).'
              : `WhatsApp session ${status} — check WAHA dashboard / QR pairing. Notifications are queued meanwhile.`,
            `waha-session-${previous ?? 'none'}-${status}-${minute}`,
          );
        }
      }
      return reply.status(200).send({ ok: true, ignored: 'session.status recorded' });
    }

    if (!parsed.message) {
      return reply.status(200).send({ ok: true, ignored: parsed.event ?? 'unsupported' });
    }

    const outcome = await ctx.commands.handleInbound(parsed.message).catch((err) => {
      logger.error({ err }, 'Inbound WhatsApp handling failed');
      return 'handled' as const;
    });
    if (outcome === 'rejected_unauthorized') {
      logger.warn({ sender: maskPhone(parsed.message.senderE164) }, 'Unauthorized WAHA sender ignored (no action taken)');
    }
    return reply.status(200).send({ ok: true, outcome });
  });

  return app;
}

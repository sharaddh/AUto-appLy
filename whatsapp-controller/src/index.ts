import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, lstatSync, unlinkSync } from 'node:fs';
import { HttpWahaClient } from './adapters/waha.js';
import { createWellfoundAdapter } from './adapters/wellfound.js';
import { buildApp } from './api/server.js';
import { loadConfig } from './config.js';
import { ControllerStore } from './db/store.js';
import { buildReport, renderReport } from './domain/report.js';
import { clockInTimezone, dateInTimezone } from './domain/time.js';
import { loadDotEnv } from './env.js';
import { createLogger } from './logger.js';
import { ApprovalService } from './services/approvalService.js';
import { CommandService } from './services/commandService.js';
import { EventService } from './services/eventService.js';
import { NotificationService } from './services/notificationService.js';
import { QuestionService } from './services/questionService.js';

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  if (!config.wahaWebhookSecret) {
    logger.warn('WAHA_WEBHOOK_SECRET is empty — WAHA webhooks will be accepted without authentication (dev only). Set a long random secret in .env.');
  }
  if (!config.wellfoundApiKey) {
    logger.warn('WELLFOUND_API_KEY is empty — /api/v1/* will fail closed (503) until it is set.');
  }
  if (!config.wahaApiKey) {
    logger.warn('WAHA_API_KEY is empty — WAHA API calls will be sent without X-Api-Key (only works if WAHA has no key).');
  }

  const store = new ControllerStore(config.databasePath);
  store.syncAdmins(config.admins);

  const waha = new HttpWahaClient(config.wahaBaseUrl, config.wahaApiKey, config.wahaSessionName);
  const wellfound = createWellfoundAdapter({
    mode: config.wellfoundMode,
    baseUrl: config.wellfoundBaseUrl,
    apiKey: config.wellfoundApiKey,
  });
  const notifications = new NotificationService(store, waha, config, logger);
  const approvals = new ApprovalService(store, wellfound, config, notifications, logger);
  const questions = new QuestionService(store, wellfound, logger);
  const commands = new CommandService(store, config, waha, wellfound, approvals, questions, notifications, logger);
  const events = new EventService(store, config, notifications, logger);

  const app = await buildApp({ config, store, logger, waha, wellfound, commands, events, notifications });

  // Workers: outbound queue + daily report/question expiry scheduler.
  const stopWorker = notifications.startWorker(2_000);
  const tick = () => {
    try {
      store.expireQuestions(new Date());
    } catch (e) {
      logger.error({ err: e }, 'Question expiry sweep failed');
    }
    try {
      const now = new Date();
      const today = dateInTimezone(now, config.timezone);
      // Only send on an exact clock-minute match; the marker prevents duplicates.
      if (clockInTimezone(now, config.timezone) === config.dailyReportTime && store.getState('last_daily_report_date') !== today) {
        const report = buildReport(store, { date: today, timezone: config.timezone, wahaStatus: store.getState('waha_session_status') ?? 'UNKNOWN' });
        const inserted = notifications.notifyAll('daily.report', renderReport(report), `daily-report-${today}`);
        store.setState('last_daily_report_date', today);
        logger.info({ date: today, queued: inserted }, 'Daily report queued');
      }
    } catch (e) {
      logger.error({ err: e }, 'Daily report check failed');
    }
  };
  const scheduler = setInterval(tick, 20_000);
  scheduler.unref?.();
  tick();

  // Best-effort WAHA probe (non-blocking): record status, hint setup when missing.
  void waha
    .getSession()
    .then((info) => {
      const status = info.reachable ? info.status : 'UNREACHABLE';
      store.setState('waha_session_status', status);
      if (status === 'NOT_FOUND') {
        logger.warn('WAHA session "%s" does not exist yet. Run: npm run build && npm run waha:setup, then pair QR in the WAHA dashboard.', config.wahaSessionName);
      } else if (status === 'SCAN_QR_CODE') {
        logger.info('WAHA session needs QR pairing: open http://127.0.0.1:3000/dashboard and scan with the WAHA sender number.');
      } else {
        logger.info({ wahaStatus: status }, 'WAHA session probe');
      }
    })
    .catch(() => undefined);

  await app.listen({ port: config.port, host: config.host });
  // A rootless container cannot reach host loopback. Expose only the
  // authenticated webhook through a private Unix socket.
  const relay = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/webhooks/waha') app.routing(req, res);
    else res.writeHead(404).end();
  });
  if (process.env.WAHA_SOCKET_RELAY === '1') {
    if (!config.wahaWebhookSecret) throw new Error('Socket relay requires a webhook secret');
    mkdirSync('./data/webhook', { recursive: true, mode: 0o700 });
    const socket = './data/webhook/controller.sock';
    // The exclusive controller port is held, so an old socket is stale.
    if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket);
    relay.listen(socket);
    await once(relay, 'listening');
  }
  logger.info(
    {
      port: config.port,
      host: config.host,
      wellfoundMode: config.wellfoundMode,
      admins: config.admins.length,
      recipients: config.notificationRecipients.length,
    },
    'WhatsApp Controller listening',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    clearInterval(scheduler);
    stopWorker();
    try {
      if (relay.listening) relay.close();
      await app.close();
    } catch (e) {
      logger.error({ err: e }, 'Error closing HTTP server');
    }
    try {
      store.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  // Config/DB failures must fail closed with a readable message, no stack secrets.
  console.error(`\nWhatsApp Controller failed to start: ${err instanceof Error ? err.message : String(err)}`);
  if (process.env.DEBUG) console.error(err);
  process.exit(1);
});

import fs from 'node:fs';
import path from 'node:path';
import { HttpWahaClient, WahaAuthError } from './adapters/waha.js';
import { createWellfoundAdapter } from './adapters/wellfound.js';
import { loadConfig, type ControllerConfig } from './config.js';
import { ControllerStore } from './db/store.js';
import { maskPhone } from './domain/phone.js';
import { loadDotEnv } from './env.js';

function tryConfig(): ControllerConfig | null {
  try {
    return loadConfig();
  } catch {
    return null;
  }
}

function fallbackDbPath(): string {
  return path.resolve(process.env.DATABASE_PATH ?? './data/controller.sqlite');
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

async function cmdStatus(): Promise<number> {
  loadDotEnv();
  const config = loadConfig();
  const store = new ControllerStore(config.databasePath);
  try {
    const waha = new HttpWahaClient(config.wahaBaseUrl, config.wahaApiKey, config.wahaSessionName);
    const info = await waha.getSession();
    const wellfound = createWellfoundAdapter({ mode: config.wellfoundMode, baseUrl: config.wellfoundBaseUrl, apiKey: config.wellfoundApiKey });
    const wfOk = await wellfound.ping().catch(() => false);
    console.log('WhatsApp Controller — status');
    console.log(`  Database:            ${config.databasePath}`);
    console.log(`  Automation:          ${store.isPaused() ? 'PAUSED' : 'RUNNING'}${store.wellfoundPaused() ? ' (Wellfound: paused)' : ''}`);
    console.log(
      `  WAHA session:        ${info.reachable ? info.status : info.authFailed ? `UNAUTHORIZED (HTTP ${info.httpStatus}) — run: npm run cli -- waha-diagnose` : 'UNREACHABLE'} (${config.wahaSessionName} @ ${config.wahaBaseUrl})`,
    );
    console.log(`  Wellfound adapter:   ${config.wellfoundMode} @ ${config.wellfoundBaseUrl} — ${wfOk ? 'reachable' : 'unreachable'}`);
    console.log(`  Pending approvals:   ${store.countPendingApprovals()}`);
    console.log(`  Open questions:      ${store.countOpenQuestions()}`);
    console.log(`  Admins configured:   ${config.admins.length} (${config.admins.map(maskPhone).join(', ')})`);
    return 0;
  } finally {
    store.close();
  }
}

type Check = { label: string; ok: boolean; detail: string; critical: boolean };

async function cmdDoctor(): Promise<number> {
  loadDotEnv();
  const checks: Check[] = [];
  const add = (label: string, ok: boolean, detail: string, critical = false) => checks.push({ label, ok, detail, critical });

  add('Node.js >= 24', Number(process.version.slice(1).split('.')[0]) >= 24, process.version, true);
  add('.env present', fs.existsSync(path.resolve(process.cwd(), '.env')), fs.existsSync(path.resolve(process.cwd(), '.env')) ? '.env found' : 'missing — copy .env.example to .env or run scripts/setup.ps1', true);

  let config: ControllerConfig | null = null;
  try {
    config = loadConfig();
    add('Config validation', true, `${config.admins.length} admin(s), mode=${config.wellfoundMode}`);
  } catch (e) {
    add('Config validation', false, e instanceof Error ? e.message : String(e), true);
  }

  if (config) {
    const secretSet = (v: string) => v.length >= 16 && !v.startsWith('replace_me');
    add('Outbound delivery enabled', config.outboundEnabled, config.outboundEnabled ? 'enabled' : 'Disabled by WHATSAPP_OUTBOUND_ENABLED. Verify recipients before enabling.', true);
    add('WAHA_API_KEY set', secretSet(config.wahaApiKey), secretSet(config.wahaApiKey) ? 'set' : 'missing/placeholder — generate a long random secret', true);
    add('WAHA_WEBHOOK_SECRET set', secretSet(config.wahaWebhookSecret), secretSet(config.wahaWebhookSecret) ? 'set' : 'missing/placeholder — webhooks would be unauthenticated', true);
    add('WELLFOUND_API_KEY set', secretSet(config.wellfoundApiKey), secretSet(config.wellfoundApiKey) ? 'set' : 'missing/placeholder — /api/v1 fails closed', true);
    add('WAHA sender number distinct from admins', !config.wahaSenderPhone || !config.admins.includes(config.wahaSenderPhone), config.wahaSenderPhone ? maskPhone(config.wahaSenderPhone) : '(WAHA_SENDER_PHONE_E164 not set — informational only)');

    try {
      const store = new ControllerStore(config.databasePath);
      store.close();
      add('SQLite database', true, config.databasePath);
    } catch (e) {
      add('SQLite database', false, e instanceof Error ? e.message : String(e), true);
    }

    const waha = new HttpWahaClient(config.wahaBaseUrl, config.wahaApiKey, config.wahaSessionName);
    const probe = await waha.probeAuth();
    if (probe.classification === 'ok') {
      add('WAHA reachable + API key accepted', true, `session "${config.wahaSessionName}": ${probe.sessionStatus ?? 'unknown'}`);
    } else if (probe.classification === 'auth_failed') {
      add(
        'WAHA API authentication',
        false,
        `HTTP ${probe.sessionHttpStatus} — .env WAHA_API_KEY does not match the WAHA container. Recreate WAHA to re-read .env: docker compose up -d --force-recreate waha (then npm run waha:setup). Diagnose: npm run cli -- waha-diagnose`,
        true,
      );
    } else if (probe.classification === 'network_error') {
      add('WAHA reachable', false, `no HTTP response at ${config.wahaBaseUrl} — start Docker Desktop, then: docker compose up -d (WAHA needs ~20-60s to boot)`, true);
    } else if (probe.classification === 'session_not_found') {
      add('WAHA reachable + API key accepted', true, 'session does not exist yet');
      add('WAHA session exists', false, 'run: npm run build && npm run waha:setup', true);
    } else {
      add('WAHA session probe', false, `unexpected HTTP ${probe.sessionHttpStatus ?? 'none'} — check: docker compose logs waha`, true);
    }
    if (probe.sessionStatus && probe.sessionStatus !== 'WORKING') {
      add('WAHA paired session', false,
        probe.sessionStatus === 'SCAN_QR_CODE'
          ? 'Open http://127.0.0.1:3000/dashboard and pair the sender phone.'
          : 'Run npm run waha:setup to restart the session and pair the sender phone.', true);
    }
    // Dashboard credentials are separate from API auth — flag divergence risk without printing values.
    const dashPw = process.env.WAHA_DASHBOARD_PASSWORD ?? '';
    add(
      'WAHA_DASHBOARD_PASSWORD set in .env',
      dashPw.length > 0,
      dashPw.length > 0
        ? 'set (dashboard login only; separate from API key)'
        : 'EMPTY in .env — dashboard password differs from API key and is NOT sent to the API; set a value in .env and recreate WAHA: docker compose up -d --force-recreate waha',
    );

    const wellfound = createWellfoundAdapter({ mode: config.wellfoundMode, baseUrl: config.wellfoundBaseUrl, apiKey: config.wellfoundApiKey });
    const wfOk = await wellfound.ping().catch(() => false);
    add(`Wellfound (${config.wellfoundMode}) reachable`, wfOk, wfOk ? config.wellfoundBaseUrl : `${config.wellfoundBaseUrl} unreachable — for dashboard mode start Wellfound's dashboard (node src/index.js dashboard)`, true);

    add('sessions/ dir (WAHA volume)', fs.existsSync(path.resolve(process.cwd(), 'sessions')), 'docker-compose mounts ./sessions');
  }

  console.log('WhatsApp Controller — doctor\n');
  let failed = 0;
  for (const c of checks) {
    console.log(`  ${c.ok ? '✓' : '✗'} ${c.label}: ${c.detail}`);
    if (!c.ok && c.critical) failed++;
  }
  console.log(failed > 0 ? `\n${failed} critical check(s) failed. Fix the items above.` : '\nAll critical checks passed.');
  return failed > 0 ? 1 : 0;
}

async function cmdBackup(args: string[]): Promise<number> {
  loadDotEnv();
  const dbPath = tryConfig()?.databasePath ?? fallbackDbPath();
  const dest = args[0] ? path.resolve(args[0]) : path.resolve(process.cwd(), 'backups', `controller-${stamp()}.sqlite`);
  const store = new ControllerStore(dbPath);
  try {
    const written = store.backup(dest);
    console.log(`Backup written: ${written}`);
    console.log('Also back up ./sessions (WAHA pairing) separately — it is not part of the SQLite backup.');
    return 0;
  } finally {
    store.close();
  }
}

async function cmdRestore(args: string[]): Promise<number> {
  loadDotEnv();
  const force = args.includes('--force');
  const src = args.find((a) => !a.startsWith('--'));
  if (!src) {
    console.error('Usage: db:restore <backup.sqlite> --force   (stop the controller server first!)');
    return 1;
  }
  if (!force) {
    console.error('Refusing to restore without --force. Stop the controller first (Ctrl+C in its window), then re-run with --force.');
    return 1;
  }
  const source = path.resolve(src);
  if (!fs.existsSync(source)) {
    console.error(`Backup file not found: ${source}`);
    return 1;
  }
  const header = fs.readFileSync(source).subarray(0, 16).toString('utf8');
  if (!header.startsWith('SQLite format 3')) {
    console.error('Source file is not a SQLite database; refusing to restore.');
    return 1;
  }
  const dbPath = tryConfig()?.databasePath ?? fallbackDbPath();
  const store = new ControllerStore(dbPath);
  try {
    const safety = path.resolve(process.cwd(), 'backups', `pre-restore-${stamp()}.sqlite`);
    try {
      store.backup(safety);
      console.log(`Pre-restore safety backup: ${safety}`);
    } catch {
      /* fresh DB may not exist yet */
    }
  } finally {
    store.close();
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      /* ignore */
    }
  }
  fs.copyFileSync(source, dbPath);
  const verify = new ControllerStore(dbPath);
  verify.close();
  console.log(`Restored ${source} -> ${dbPath}`);
  console.log('Restart the controller: npm start');
  return 0;
}

async function cmdWahaSetup(): Promise<number> {
  loadDotEnv();
  const config = loadConfig();
  const waha = new HttpWahaClient(config.wahaBaseUrl, config.wahaApiKey, config.wahaSessionName);
  console.log(`Configuring WAHA session "${config.wahaSessionName}" webhook -> ${config.controllerWebhookUrl}`);
  try {
    const info = await waha.ensureSession(config.controllerWebhookUrl, config.wahaWebhookSecret);
    console.log(`Session status: ${info.status}`);
    if (info.status === 'SCAN_QR_CODE' || info.status === 'STARTING') {
      console.log('\nNext: open the WAHA dashboard and scan the QR code with the WAHA sender number:');
      console.log('  http://127.0.0.1:3000/dashboard');
      console.log('Then WhatsApp your admin number:  PING');
    }
    return 0;
  } catch (e) {
    if (e instanceof WahaAuthError) {
      console.error(`WAHA setup failed: ${e.message}`);
    } else {
      console.error(`WAHA setup failed: ${e instanceof Error ? e.message : String(e)}`);
      console.error('Hint: npm run cli -- waha-diagnose distinguishes network errors from auth (401) failures.');
    }
    return 1;
  }
}

/**
 * Safe WAHA connectivity/auth diagnostic. Prints only the API-key fingerprint
 * (SHA-256 prefix) + length — never the key value or any other secret.
 * Exit 0 when auth is accepted (session found or not yet created), 1 otherwise.
 */
async function cmdWahaDiagnose(): Promise<number> {
  loadDotEnv();
  const config = loadConfig();
  const waha = new HttpWahaClient(config.wahaBaseUrl, config.wahaApiKey, config.wahaSessionName);
  const p = await waha.probeAuth();
  console.log('WhatsApp Controller — WAHA diagnose (no secret values shown)');
  console.log(`  WAHA base URL:        ${p.baseUrl}`);
  console.log(`  Session:              ${config.wahaSessionName}`);
  console.log(`  .env API key:         fingerprint sha256:${p.apiKeyFingerprint} len=${p.apiKeyLength} (value never printed)`);
  console.log(`  GET /ping:            ${p.pingOk ? 'ok' : 'NO RESPONSE (network/Docker/boot)'}`);
  console.log(`  GET session HTTP:     ${p.sessionHttpStatus ?? 'none'}`);
  if (p.pingOk && p.sessionHttpStatus === 200) {
    console.log(
      `  LIDs API:             HTTP ${p.lidsHttpStatus ?? 'none'}${p.lidsCount != null ? ` (known mappings: ${p.lidsCount})` : ''}` +
        (p.lidsHttpStatus === 400 ? ' — NOWEB store not enabled; re-run: npm run waha:setup' : ''),
    );
  }
  console.log(`  Classification:       ${p.classification}`);
  console.log(`  Detail:               ${p.detail}`);
  if (p.classification === 'auth_failed') {
    console.log('');
    console.log('  Pinned WAHA expects header "X-Api-Key: <WAHA_API_KEY>" with the PLAIN key value');
    console.log('  exactly as set in the WAHA container env. The dashboard password is separate');
    console.log('  and is NOT the API key. To sync container env with current .env:');
    console.log('    docker compose up -d --force-recreate waha');
    console.log('    npm run waha:setup');
  }
  if (p.classification === 'session_not_found') {
    console.log('\n  Auth is OK — just create/start the session: npm run waha:setup');
  }
  return p.classification === 'ok' || p.classification === 'session_not_found' ? 0 : 1;
}

async function cmdWahaSendTest(args: string[]): Promise<number> {
  loadDotEnv();
  const config = loadConfig();
  const to = args[0];
  if (!to) {
    console.error('Usage: waha-send-test <phoneE164>   e.g. +919876543210');
    return 1;
  }
  const waha = new HttpWahaClient(config.wahaBaseUrl, config.wahaApiKey, config.wahaSessionName);
  const res = await waha.sendText(to, `WhatsApp Controller test ✓ ${new Date().toISOString()}\nIf you got this, WAHA sending works. Reply PING to the WAHA number to test commands.`);
  console.log(`Test message queued via WAHA (provider id: ${res.providerMessageId ?? 'n/a'}).`);
  return 0;
}

const HELP = `WhatsApp Controller CLI

Commands:
  status                  DB counts, WAHA + Wellfound reachability
  doctor                  Full environment/config/connectivity checks
  db:backup [path]        SQLite backup (VACUUM INTO) to backups/ by default
  db:restore <path> --force   Restore a backup (stop the server first!)
  waha-setup              Create/update the WAHA session webhook + start session
  waha-diagnose           WAHA network vs auth (401) diagnostic — secrets never printed
  waha-send-test <phone>  Send one explicit test message via WAHA

Run: npm run build && npm run cli -- <command>   (dev: npm run cli:dev -- <command>)`;

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'status':
      process.exitCode = await cmdStatus();
      break;
    case 'doctor':
      process.exitCode = await cmdDoctor();
      break;
    case 'db:backup':
      process.exitCode = await cmdBackup(args);
      break;
    case 'db:restore':
      process.exitCode = await cmdRestore(args);
      break;
    case 'waha-setup':
      process.exitCode = await cmdWahaSetup();
      break;
    case 'waha-diagnose':
      process.exitCode = await cmdWahaDiagnose();
      break;
    case 'waha-send-test':
      process.exitCode = await cmdWahaSendTest(args);
      break;
    default:
      console.log(HELP);
      if (cmd) process.exitCode = 1;
      break;
  }
}

main().catch((err) => {
  console.error(`\nCLI error: ${err instanceof Error ? err.message : String(err)}`);
  if (process.env.DEBUG) console.error(err);
  process.exit(1);
});

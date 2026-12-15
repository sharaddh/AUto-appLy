import path from 'node:path';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { ensureDir } from '../utils/helpers.js';

function findExistingChromium() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'),
    path.join(process.env.USERPROFILE || '', 'AppData', 'Local', 'ms-playwright')
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (!e.name.startsWith('chromium-')) continue;
        candidates.push(
          path.join(root, e.name, 'chrome-win64', 'chrome.exe'),
          path.join(root, e.name, 'chrome-linux', 'chrome'),
          path.join(root, e.name, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
        );
      }
    } catch {}
  }
  candidates.push(
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  );
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

export async function launchBrowser(config, rootDir) {
  const userDataDir = path.resolve(rootDir, config.browser.userDataDir);
  ensureDir(userDataDir);
  const launchOptions = {
    headless: !!config.browser.headless,
    slowMo: config.browser.slowMoMs || 0,
    viewport: { width: 1360, height: 900 },
    args: ['--disable-blink-features=AutomationControlled'],
    ignoreDefaultArgs: ['--enable-automation']
  };

  if (config.browser.executablePath) {
    const context = await chromium.launchPersistentContext(userDataDir, { ...launchOptions, executablePath: config.browser.executablePath });
    context.setDefaultTimeout(config.search.pageLoadTimeoutMs || 30000);
    return context;
  }

  const attempts = [];
  if (config.browser.channel) attempts.push({ ...launchOptions, channel: config.browser.channel });
  attempts.push({ ...launchOptions });
  const localExe = findExistingChromium();
  if (localExe) attempts.push({ ...launchOptions, executablePath: localExe });

  let lastErr;
  for (const opts of attempts) {
    try {
      const context = await chromium.launchPersistentContext(userDataDir, opts);
      context.setDefaultTimeout(config.search.pageLoadTimeoutMs || 30000);
      return context;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to launch browser');
}

export async function newPage(context) {
  const page = context.pages()[0] || await context.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  return page;
}

export async function isLoggedIn(page) {
  const url = page.url();
  if (/\/login|\/signup/i.test(url)) return false;

  const loginLink = page.locator('a:has-text("Log in"), a:has-text("Log In"), a:has-text("Sign up"), a:has-text("Sign Up"), button:has-text("Log in"), button:has-text("Log In"), button:has-text("Sign up"), button:has-text("Sign Up")');
  const loginCount = await loginLink.count().catch(() => 0);

  // Strong logged-in cues.
  const strongCue = page.locator('a[href*="/jobs/applications"], a[href*="/profile/edit"], a[href*="/candidate/"], a[href*="/settings"], a[href*="/logout"], button[aria-label*="account" i], button[aria-label*="profile" i]');
  const cueCount = await strongCue.count().catch(() => 0);
  let strongCount = 0;
  for (let i = 0; i < cueCount; i++) {
    const el = strongCue.nth(i);
    const text = ((await el.innerText().catch(() => '')) || '').trim().toLowerCase();
    const href = ((await el.getAttribute('href').catch(() => '')) || '').toLowerCase();
    if (href.includes('/signup') || href.includes('/login')) continue;
    if (text.includes('create profile') || text.includes('log in') || text.includes('sign up')) continue;
    strongCount++;
  }

  if (strongCount > 0) return true;
  // Visible login/signup CTAs mean logged out.
  if (loginCount > 0) return false;
  // Conservative fallback.
  return false;
}

export async function requireLogin(page, config) {
  await page.goto(config.platform.jobsUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  if (await isLoggedIn(page)) return true;
  return false;
}

export async function saveDebugSnapshot(page, rootDir, label) {
  try {
    const dir = path.resolve(rootDir, 'logs');
    ensureDir(dir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeLabel = String(label || 'snapshot').replace(/[^a-z0-9-_]/gi, '_').slice(0, 80);
    const base = path.join(dir, `${stamp}-${safeLabel}`);
    await page.screenshot({ path: `${base}.png`, fullPage: true });
    const html = await page.content();
    await import('node:fs').then((fs) => fs.promises.writeFile(`${base}.html`, html, 'utf8'));
    const meta = { url: page.url(), title: await page.title().catch(() => ''), ts: new Date().toISOString(), label: safeLabel };
    await import('node:fs').then((fs) => fs.promises.writeFile(`${base}.json`, JSON.stringify(meta, null, 2), 'utf8'));
    return { base, png: `${base}.png`, html: `${base}.html`, json: `${base}.json` };
  } catch {
    return null;
  }
}

export async function verifySessionPersistence({ config, rootDir, logger, gotoUrl }) {
  const url = gotoUrl || config.platform.jobsUrl;
  const result = { ok: false, firstCheck: null, secondCheck: null, firstSnapshot: null, secondSnapshot: null, error: null };
  let context;
  try {
    context = await launchBrowser(config, rootDir);
    const page = await newPage(context);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    result.firstCheck = { url: page.url(), loggedIn: await isLoggedIn(page), title: await page.title().catch(() => '') };
    result.firstSnapshot = await saveDebugSnapshot(page, rootDir, 'session-check-1');
    await context.close();
    context = null;

    context = await launchBrowser(config, rootDir);
    const page2 = await newPage(context);
    await page2.goto(url, { waitUntil: 'domcontentloaded' });
    await page2.waitForTimeout(1500);
    result.secondCheck = { url: page2.url(), loggedIn: await isLoggedIn(page2), title: await page2.title().catch(() => '') };
    result.secondSnapshot = await saveDebugSnapshot(page2, rootDir, 'session-check-2');
    await context.close();
    context = null;

    result.ok = true;
    result.persisted = !!(result.firstCheck.loggedIn && result.secondCheck.loggedIn);
    return result;
  } catch (err) {
    result.error = err.message;
    if (logger) logger.error('Session persistence check failed', { error: err.message });
    return result;
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

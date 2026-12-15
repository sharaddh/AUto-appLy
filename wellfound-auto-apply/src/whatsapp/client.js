import { launchBrowser, newPage } from '../browser/browser.js';

/**
 * Mock client for tests/offline runs. Records sends and can be told to fail
 * the next N sends to exercise retry/recovery.
 */
export class MockWhatsAppClient {
  constructor({ failNextSends = 0 } = {}) {
    this.mode = 'mock';
    this.sent = [];
    this.failNextSends = failNextSends;
    this.connected = false;
  }

  async connect() {
    this.connected = true;
    return { ok: true, mode: this.mode };
  }

  async sendMessage(to, text) {
    if (!this.connected) throw new Error('Mock WhatsApp client not connected');
    if (this.failNextSends > 0) {
      this.failNextSends--;
      throw new Error('mock send failure');
    }
    const message = { to: to || null, text: String(text || ''), at: new Date().toISOString() };
    this.sent.push(message);
    return { delivered: true, ...message };
  }

  async pollInbound() {
    return [];
  }

  async close() {
    this.connected = false;
  }
}

/**
 * WhatsApp Web client (no Meta Cloud API). Uses the existing persistent
 * Playwright browser profile pattern: manual QR login in the headed browser,
 * then best-effort DOM automation. WhatsApp Web DOM selectors are liable to
 * change; live behavior must be verified manually with a real session
 * (see docs/whatsapp-integration.md). Polling uses generic, defensive locators.
 */
export class PlaywrightWhatsAppClient {
  constructor({ config, rootDir, logger = null }) {
    this.mode = 'web';
    this.config = config;
    this.rootDir = rootDir;
    this.logger = logger;
    this.context = null;
    this.page = null;
  }

  async connect({ url = 'https://web.whatsapp.com' } = {}) {
    const browserConfig = {
      ...this.config,
      browser: {
        ...(this.config?.browser || {}),
        headless: false,
        userDataDir: this.config?.whatsapp?.userDataDir || './profiles/whatsapp'
      }
    };
    this.context = await launchBrowser(browserConfig, this.rootDir);
    this.page = await newPage(this.context);
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.config?.search?.pageLoadTimeoutMs || 30000 });
    await this.waitForLogin();
    return { ok: true, mode: this.mode };
  }

  async waitForLogin({ timeoutMs = 120000 } = {}) {
    // Manual QR scan: wait until the chat list/search appears and a QR canvas
    // is no longer the primary view. Never bypasses login.
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hasChatList = await this.page.locator('[data-testid="chat-list"], [aria-label*="Search" i]').first().count().catch(() => 0);
      if (hasChatList > 0) return true;
      await this.page.waitForTimeout(2000).catch(() => {});
    }
    throw new Error('WhatsApp Web login timed out waiting for manual QR scan');
  }

  async sendMessage(to, text) {
    if (!this.page) throw new Error('WhatsApp Web client not connected');
    if (to) {
      const chat = this.page.getByText(String(to), { exact: false }).first();
      if (await chat.count().catch(() => 0)) {
        await chat.click().catch(() => {});
        await this.page.waitForTimeout(800).catch(() => {});
      }
    }
    const composer = this.page.locator('[data-testid="conversation-compose-box-input"], div[contenteditable="true"][data-tab="10"], div[contenteditable="true"]').last();
    await composer.click({ timeout: 10000 });
    await composer.fill(String(text || ''));
    await this.page.keyboard.press('Enter');
    this.logger?.info?.('WhatsApp Web message sent', { to: to || null });
    return { delivered: true, to: to || null, text: String(text || '') };
  }

  async pollInbound(handler) {
    // Best-effort inbound extraction from the visible conversation DOM.
    // Returns messages shaped { from, text } and optionally forwards to handler.
    const messages = await this.page.evaluate(() => {
      const nodes = [...document.querySelectorAll('[data-pre-plain-text]')];
      return nodes.slice(-20).map((n) => ({ from: n.getAttribute('data-pre-plain-text') || null, text: (n.textContent || '').trim() })).filter((m) => m.text);
    }).catch(() => []);
    if (handler) {
      for (const m of messages) await handler(m);
    }
    return messages;
  }

  async close() {
    try { await this.context?.close(); } catch { /* ignore */ }
    this.context = null;
    this.page = null;
  }
}

export function createWhatsAppClient({ config, rootDir, logger } = {}) {
  const mode = config?.whatsapp?.mode || 'mock';
  if (mode === 'web') return new PlaywrightWhatsAppClient({ config, rootDir, logger });
  return new MockWhatsAppClient();
}

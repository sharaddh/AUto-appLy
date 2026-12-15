import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ControllerStore } from '../src/db/store.js';
import { loadConfig } from '../src/config.js';
import { seedSnapshot, testEnv } from './helpers.js';

describe('store + config', () => {
  let store: ControllerStore;
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(process.cwd(), 'test-tmp-'));
    store = new ControllerStore(path.join(dir, 's.sqlite'));
  });
  afterEach(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('migrations are idempotent across restarts', () => {
    store.setState('k', 'v1');
    store.close();
    const again = new ControllerStore(path.join(dir, 's.sqlite'));
    expect(again.getState('k')).toBe('v1');
    again.close();
    // prevent afterEach double-close issues
    store = new ControllerStore(path.join(dir, 's.sqlite'));
  });

  it('claimApproval is single-winner', () => {
    const snap = seedSnapshot();
    store.upsertApplication(snap, { approvalStatus: 'PENDING', approvalRequestedAt: new Date().toISOString() });
    expect(store.claimApproval('61')).toBe(true);
    expect(store.claimApproval('61')).toBe(false);
  });

  it('backup creates a restorable copy', () => {
    store.setState('automation_state', 'paused');
    const dest = path.join(dir, 'backup.sqlite');
    store.backup(dest);
    expect(fs.existsSync(dest)).toBe(true);
    const restored = new ControllerStore(dest);
    expect(restored.isPaused()).toBe(true);
    restored.close();
  });

  it('config fails closed without admins and rejects LLM=true', () => {
    expect(() => loadConfig(testEnv({ ADMIN_PHONE_NUMBERS: '' }))).toThrow(/ADMIN_PHONE_NUMBERS/);
    expect(() => loadConfig(testEnv({ ENABLE_LLM: 'true' }))).toThrow(/ENABLE_LLM/);
    expect(() => loadConfig(testEnv({ ADMIN_PHONE_NUMBERS: '+91XXXXXXXXXX' }))).toThrow(/invalid phone/i);
    expect(() => loadConfig(testEnv({ TIMEZONE: 'Mars/Olympus' }))).toThrow();
  });

  it('config defaults notification recipients to admins', () => {
    const c = loadConfig(testEnv());
    expect(c.notificationRecipients).toEqual(c.admins);
    expect(c.admins.length).toBe(2);
  });
});

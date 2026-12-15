import { describe, expect, it } from 'vitest';
import {
  HttpWahaClient,
  WahaAuthError,
  classifyWahaProbe,
  type FetchFn,
} from '../src/adapters/waha.js';

const KEY = 'test-plain-api-key-value';

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): FetchFn {
  return async (input, init) => handler(String(input), init);
}

describe('WAHA auth classification (pinned WAHA expects X-Api-Key: <plain key>)', () => {
  it('classifyWahaProbe distinguishes network / auth / not-found / ok', () => {
    expect(classifyWahaProbe(false, null)).toBe('network_error');
    expect(classifyWahaProbe(true, 401)).toBe('auth_failed');
    expect(classifyWahaProbe(true, 403)).toBe('auth_failed');
    expect(classifyWahaProbe(true, 404)).toBe('session_not_found');
    expect(classifyWahaProbe(true, 200)).toBe('ok');
    expect(classifyWahaProbe(true, 500)).toBe('http_error');
  });

  it('sends the plain API key as X-Api-Key header (never the value in errors)', async () => {
    let seenAuth: string | undefined;
    const fetchFn = fakeFetch((url, init) => {
      seenAuth = (init?.headers as Record<string, string> | undefined)?.['X-Api-Key'];
      void url;
      return new Response(JSON.stringify({ name: 'default', status: 'WORKING' }), { status: 200 });
    });
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    const info = await client.getSession();
    expect(seenAuth).toBe(KEY);
    expect(info).toMatchObject({ status: 'WORKING', reachable: true, httpStatus: 200 });
  });

  it('HTTP 401 is reported as auth failure, NOT unreachable', async () => {
    const fetchFn = fakeFetch(() => new Response('{"message":"Unauthorized"}', { status: 401 }));
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    const info = await client.getSession();
    expect(info.authFailed).toBe(true);
    expect(info.reachable).toBe(false);
    expect(info.status).toBe('UNAUTHORIZED');
    expect(info.networkError).toBeUndefined();
  });

  it('network failure is reported as network error, NOT auth failure', async () => {
    const fetchFn = fakeFetch(() => {
      throw new Error('connect ECONNREFUSED');
    });
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    const info = await client.getSession();
    expect(info.networkError).toBe(true);
    expect(info.authFailed).toBeUndefined();
    const probe = await client.probeAuth();
    expect(probe.classification).toBe('network_error');
    expect(probe.apiKeyLength).toBe(KEY.length);
    expect(probe.apiKeyFingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(probe)).not.toContain(KEY);
  });

  it('probeAuth: ping ok + 401 => auth_failed with recreate guidance, no key leaked', async () => {
    const fetchFn = fakeFetch((url) =>
      url.endsWith('/ping')
        ? new Response('{"message":"pong"}', { status: 200 })
        : new Response('{"message":"Unauthorized"}', { status: 401 }),
    );
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    const probe = await client.probeAuth();
    expect(probe.classification).toBe('auth_failed');
    expect(probe.sessionHttpStatus).toBe(401);
    expect(probe.detail).toContain('--force-recreate');
    expect(JSON.stringify(probe)).not.toContain(KEY);
  });

  it('probeAuth: ping ok + 404 => session_not_found (auth accepted)', async () => {
    const fetchFn = fakeFetch((url) =>
      url.endsWith('/ping')
        ? new Response('{"message":"pong"}', { status: 200 })
        : new Response('{"message":"Session not found"}', { status: 404 }),
    );
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    const probe = await client.probeAuth();
    expect(probe.classification).toBe('session_not_found');
    const info = await client.getSession();
    expect(info).toMatchObject({ status: 'NOT_FOUND', reachable: true });
  });

  it('ensureSession throws WahaAuthError on 401 (actionable, not "unreachable")', async () => {
    const fetchFn = fakeFetch(() => new Response('{"message":"Unauthorized"}', { status: 401 }));
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    await expect(client.ensureSession('http://host.docker.internal:4310/webhooks/waha', 'whsec')).rejects.toBeInstanceOf(
      WahaAuthError,
    );
    await expect(client.ensureSession('http://x', 'y')).rejects.toThrow(/force-recreate/);
    await expect(client.ensureSession('http://x', 'y')).rejects.not.toThrow(/is Docker running/);
  });

  it('ensureSession network failure keeps the Docker hint (correct diagnosis)', async () => {
    const fetchFn = fakeFetch(() => {
      throw new Error('fetch failed');
    });
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    await expect(client.ensureSession('http://x', 'y')).rejects.toThrow(/Docker/);
    await expect(client.ensureSession('http://x', 'y')).rejects.not.toBeInstanceOf(WahaAuthError);
  });

  it('sendText 401 raises WahaAuthError without leaking the key', async () => {
    const fetchFn = fakeFetch(() => new Response('{"message":"Unauthorized"}', { status: 401 }));
    const client = new HttpWahaClient('http://127.0.0.1:3000', KEY, 'default', fetchFn);
    const err = await client.sendText('+919876543210', 'hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WahaAuthError);
    expect(String((err as Error).message)).not.toContain(KEY);
  });
});

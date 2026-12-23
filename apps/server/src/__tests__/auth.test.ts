import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService, parseCookieHeader, SESSION_COOKIE_NAME } from '../auth.js';
import { parseDotEnvContent } from '../config.js';
import { AppDatabase } from '../db.js';
import type { HostDriver, RawTmuxPane } from '../drivers/types.js';
import { MonitorEngine } from '../engine/monitor.js';
import { createServer } from '../server.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'am-auth-test-'));
}

function createFakeDriver(panes: RawTmuxPane[] = []): HostDriver {
  return {
    hostId: 'local',
    isLocal: true,
    getStatus: () => ({
      connectionState: 'connected',
      latencyMs: 3,
      lastSeenAt: Date.now(),
      errorMessage: null,
    }),
    listPanes: async () => panes,
    capturePane: async () => ({ ansi: '\x1b[32mhello\x1b[0m\n', plain: 'hello\n' }),
    sendText: async () => {},
    sendKey: async () => {},
    newWindow: async () => {},
    killPane: async () => {},
    reconnect: async () => {},
    dispose: async () => {},
  };
}

describe('AuthService, Cookie Signing & API Auth Guard', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses .env files with quotes, export prefixes, and comments', () => {
    const parsed = parseDotEnvContent(`
      # comment
      HOST=127.0.0.1
      export PORT="4000"
      AGENT_MONITOR_PASSWORD='my#secret'
      TRUST_PROXY=true # inline comment
    `);
    expect(parsed).toEqual({
      HOST: '127.0.0.1',
      PORT: '4000',
      AGENT_MONITOR_PASSWORD: 'my#secret',
      TRUST_PROXY: 'true',
    });
  });

  it('initializes scrypt password hash on first submit with 0600 permissions and verifies subsequent logins', () => {
    const dir = makeTempDir();
    dirs.push(dir);

    const auth = new AuthService({ dataDir: dir });
    expect(auth.isSetupRequired()).toBe(true);

    const init = auth.authenticateOrInitialize('pin-9876');
    expect(init).toEqual({ ok: true, initialized: true });
    expect(auth.isSetupRequired()).toBe(false);

    // File permissions should be 0600
    const stat = fs.statSync(auth.getConfigPath());
    expect(stat.mode & 0o777).toBe(0o600);

    // Reload from disk and verify password works and wrong password fails
    const reloaded = new AuthService({ dataDir: dir });
    expect(reloaded.isSetupRequired()).toBe(false);
    expect(reloaded.authenticateOrInitialize('pin-9876')).toEqual({ ok: true, initialized: false });
    expect(reloaded.authenticateOrInitialize('wrong-pin')).toEqual({ ok: false, initialized: false });
  });

  it('uses AGENT_MONITOR_PASSWORD env var when provided', () => {
    const dir = makeTempDir();
    dirs.push(dir);

    const auth = new AuthService({ dataDir: dir, envPassword: 'env-secret-password' });
    expect(auth.isSetupRequired()).toBe(false);
    expect(auth.authenticateOrInitialize('env-secret-password').ok).toBe(true);
    expect(auth.authenticateOrInitialize('other').ok).toBe(false);
  });

  it('signs and verifies HMAC-SHA256 session cookies and rejects tampering or expiry', () => {
    const dir = makeTempDir();
    dirs.push(dir);

    const auth = new AuthService({
      dataDir: dir,
      envPassword: 'secret',
      envSessionSecret: 'test-session-secret-0123456789abcdef',
    });

    const now = 1_700_000_000_000;
    const token = auth.createSessionToken(now);
    expect(auth.verifySessionToken(token, now + 1000)).toBe(true);

    // Tampered signature
    const [payloadPart, sigPart] = token.split('.');
    const badSig = `${payloadPart}.${sigPart.slice(0, -1)}${sigPart.endsWith('a') ? 'b' : 'a'}`;
    expect(auth.verifySessionToken(badSig, now + 1000)).toBe(false);

    // Tampered payload
    const fakePayload = Buffer.from(JSON.stringify({ v: 1, iat: now, exp: now + 999999999999 })).toString(
      'base64url'
    );
    expect(auth.verifySessionToken(`${fakePayload}.${sigPart}`, now + 1000)).toBe(false);

    // Expired token (> 30 days)
    expect(auth.verifySessionToken(token, now + 31 * 24 * 60 * 60 * 1000)).toBe(false);

    // Cookie header parser
    expect(parseCookieHeader(`foo=bar; ${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`)).toEqual({
      foo: 'bar',
      [SESSION_COOKIE_NAME]: token,
    });
  });

  it('enforces auth guard across REST endpoints and sets HttpOnly cookie on login', async () => {
    const dir = makeTempDir();
    dirs.push(dir);

    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });
    const auth = new AuthService({ dataDir: dir, trustProxy: true });
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createFakeDriver([
        {
          sessionId: '$1',
          sessionName: 'demo',
          sessionAttached: true,
          windowId: '@1',
          windowIndex: 1,
          windowName: 'agent',
          windowActive: true,
          paneId: '%8',
          paneIndex: 0,
          width: 120,
          height: 40,
          active: true,
          dead: false,
          currentCommand: 'agy',
          paneTitle: 'agy --conversation=11111111-2222-3333-4444-555555555555',
          currentPath: '/tmp',
          pid: 999999,
        },
      ]),
    });
    await monitor.pollHost('local');

    const { app, cleanupWs } = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: '',
        envSessionSecret: '',
        trustProxy: true,
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'nonexistent-web-dist'),
      },
      auth,
      monitor,
    });

    try {
      // Public endpoints succeed without cookie
      const healthRes = await app.inject({ method: 'GET', url: '/api/health' });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json().ok).toBe(true);

      const statusRes = await app.inject({ method: 'GET', url: '/api/auth/status' });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toEqual({
        authenticated: false,
        authRequired: true,
        setupRequired: true,
      });

      // Protected endpoint rejects unauthenticated requests
      const unauthState = await app.inject({ method: 'GET', url: '/api/state' });
      expect(unauthState.statusCode).toBe(401);

      // First login initializes password and sets HttpOnly SameSite=Lax Secure cookie behind HTTPS proxy
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-proto': 'https' },
        payload: { password: 'first-setup-password' },
      });
      expect(loginRes.statusCode).toBe(200);
      expect(loginRes.json()).toEqual({
        authenticated: true,
        authRequired: true,
        setupRequired: false,
      });

      const setCookie = String(loginRes.headers['set-cookie']);
      expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Secure');

      const cookiePair = setCookie.split(';')[0];

      // Authenticated state access succeeds
      const stateRes = await app.inject({
        method: 'GET',
        url: '/api/state',
        headers: { cookie: cookiePair },
      });
      expect(stateRes.statusCode).toBe(200);
      const snapshot = stateRes.json();
      expect(snapshot.hosts[0].id).toBe('local');
      expect(snapshot.hosts[0].isLocal).toBe(true);

      // Disallowed tmux key rejected with 400
      const badKeyRes = await app.inject({
        method: 'POST',
        url: '/api/panes/local::%258/key',
        headers: { cookie: cookiePair },
        payload: { key: 'rm -rf /' },
      });
      expect(badKeyRes.statusCode).toBe(400);

      // Allowed tmux key succeeds
      const goodKeyRes = await app.inject({
        method: 'POST',
        url: '/api/panes/local::%258/key',
        headers: { cookie: cookiePair },
        payload: { key: 'Enter' },
      });
      expect(goodKeyRes.statusCode).toBe(200);

      // Local host cannot be deleted
      const delLocal = await app.inject({
        method: 'DELETE',
        url: '/api/hosts/local',
        headers: { cookie: cookiePair },
      });
      expect(delLocal.statusCode).toBe(400);

      // Pane pin + alias persistence
      const pinRes = await app.inject({
        method: 'POST',
        url: '/api/panes/local::%258/pin',
        headers: { cookie: cookiePair },
        payload: { pinned: true },
      });
      expect(pinRes.statusCode).toBe(200);
      expect(pinRes.json().pinned).toBe(true);

      const metaRes = await app.inject({
        method: 'PATCH',
        url: '/api/panes/local::%258/meta',
        headers: { cookie: cookiePair },
        payload: { customAlias: 'My Build Agent' },
      });
      expect(metaRes.statusCode).toBe(200);
      expect(metaRes.json().customAlias).toBe('My Build Agent');

      // Logout clears cookie
      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie: cookiePair },
      });
      expect(logoutRes.statusCode).toBe(200);
    } finally {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    }
  });
});

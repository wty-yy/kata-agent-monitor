import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../auth.js';
import { AppDatabase } from '../db.js';
import type { HostDriver, RawTmuxPane } from '../drivers/types.js';
import { MonitorEngine } from '../engine/monitor.js';
import { createServer } from '../server.js';

function createFakeDriver(
  panes: RawTmuxPane[],
  callbacks?: {
    onRawInput?: (paneId: string, data: string) => void | Promise<void>;
    onPasteText?: (paneId: string, text: string) => void | Promise<void>;
  }
): HostDriver {
  const frame = {
    width: 120,
    height: 36,
    cursorX: 4,
    cursorY: 1,
    cursorVisible: true,
    alternateOn: false,
    historyAnsi: 'history line 1\n',
    screenAnsi: '\x1b[36mSingle pane frame ready\x1b[0m\n> \n',
  };
  return {
    hostId: 'local',
    isLocal: true,
    getStatus: () => ({
      connectionState: 'connected',
      latencyMs: 2,
      lastSeenAt: Date.now(),
      errorMessage: null,
    }),
    listPanes: async () => panes,
    capturePane: async () => ({
      ansi: '\x1b[36mAgent output ready\x1b[0m\n',
      plain: 'Agent output ready\n',
    }),
    capturePaneFrame: async () => ({ ...frame }),
    sendRawInput: async (paneId, data) => {
      await callbacks?.onRawInput?.(paneId, data);
    },
    pasteText: async (paneId, text) => {
      await callbacks?.onPasteText?.(paneId, text);
    },
    pasteTextAndCapture: async (paneId, text) => {
      await callbacks?.onPasteText?.(paneId, text);
      return { ...frame };
    },
    sendText: async () => {},
    sendKey: async () => {},
    newWindow: async () => {},
    killPane: async () => {},
    reconnect: async () => {},
    dispose: async () => {},
  };
}

describe('WebSocket /ws/events & auth protection', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('rejects unauthenticated WS upgrades and streams snapshot + pane_capture once authenticated', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ws-test-'));
    dirs.push(dir);

    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });
    expect(db.getSettings().autoMarkReadDelayMs).toBe(0);

    const sentRawInputs: Array<{ paneId: string; data: string }> = [];
    const orderedOps: Array<{ kind: 'input' | 'paste'; paneId: string; data: string }> = [];
    const auth = new AuthService({ dataDir: dir, envPassword: 'ws-password' });
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createFakeDriver(
        [
          {
            sessionId: '$1',
            sessionName: 'demo',
            sessionAttached: true,
            windowId: '@1',
            windowIndex: 1,
            windowName: 'main',
            windowActive: true,
            paneId: '%2',
            paneIndex: 0,
            width: 120,
            height: 36,
            active: true,
            dead: false,
            currentCommand: 'agy',
            paneTitle: 'agy',
            currentPath: '/tmp',
            pid: 999999,
          },
        ],
        {
          onRawInput: (paneId, data) => {
            sentRawInputs.push({ paneId, data });
            orderedOps.push({ kind: 'input', paneId, data });
          },
          onPasteText: async (paneId, text) => {
            // Delay slightly to prove subsequent `input: '\r'` waits for paste barrier in FIFO order
            await new Promise((r) => setTimeout(r, 25));
            orderedOps.push({ kind: 'paste', paneId, data: text });
          },
        }
      ),
    });
    await monitor.pollHost('local');

    const { app, cleanupWs } = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'ws-password',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-dist'),
      },
      auth,
      monitor,
    });

    try {
      // Unauthenticated WS upgrade should be rejected with 401
      const unauthEvents = await app.inject({ method: 'GET', url: '/ws/events' });
      expect(unauthEvents.statusCode).toBe(401);

      const unauthPty = await app.inject({ method: 'GET', url: '/ws/pty?paneKey=local::%252' });
      expect(unauthPty.statusCode).toBe(401);

      const unauthPaneTerm = await app.inject({ method: 'GET', url: '/ws/pane-term?paneKey=local::%252' });
      expect(unauthPaneTerm.statusCode).toBe(401);

      // Login to obtain cookie
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'ws-password' },
      });
      const cookiePair = String(login.headers['set-cookie']).split(';')[0];

      const queue: Array<Record<string, unknown>> = [];
      const waiters: Array<(msg: Record<string, unknown>) => void> = [];

      const pushMsg = (parsed: Record<string, unknown>) => {
        const waiter = waiters.shift();
        if (waiter) {
          waiter(parsed);
        } else {
          queue.push(parsed);
        }
      };

      const nextMessage = (): Promise<Record<string, unknown>> => {
        if (queue.length > 0) return Promise.resolve(queue.shift()!);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('WS message timeout')), 3000);
          waiters.push((msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
        });
      };

      // Attach listener inside onInit so immediate initial snapshot is captured
      const ws = await app.injectWS(
        '/ws/events',
        { headers: { cookie: cookiePair } },
        {
          onInit: (socket) => {
            socket.on('message', (data) => {
              pushMsg(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
            });
          },
        }
      );

      // Initial snapshot sent immediately upon connection
      const snapMsg = await nextMessage();
      expect(snapMsg.type).toBe('snapshot');

      // Send ping -> expect pong
      ws.send(JSON.stringify({ type: 'ping' }));
      const pongMsg = await nextMessage();
      expect(pongMsg.type).toBe('pong');

      // Subscribe to pane -> expect immediate pane_capture
      ws.send(JSON.stringify({ type: 'subscribe_pane', paneKey: 'local::%2', lines: 100 }));
      const capMsg = await nextMessage();
      expect(capMsg.type).toBe('pane_capture');
      expect(capMsg.paneKey).toBe('local::%2');
      expect(capMsg.plain).toContain('Agent output ready');

      // Subscribing to an Antigravity App conversation must be skipped cleanly (no capture loop)
      let agyCaptureAttempted = false;
      const origCapturePane = monitor.capturePane.bind(monitor);
      monitor.capturePane = async (paneKey, lines) => {
        if (paneKey.includes('agyapp:')) agyCaptureAttempted = true;
        return origCapturePane(paneKey, lines);
      };
      ws.send(
        JSON.stringify({
          type: 'subscribe_pane',
          paneKey: 'local::agyapp:7ab2fcda-7169-4f39-a740-7b64f38bf89a',
          lines: 100,
        })
      );
      ws.send(JSON.stringify({ type: 'ping' }));
      const pongAfterAgy = await nextMessage();
      expect(pongAfterAgy.type).toBe('pong');
      expect(agyCaptureAttempted).toBe(false);
      monitor.capturePane = origCapturePane;

      ws.terminate();

      // Verify /ws/pane-term streams initial single-pane frame and forwards raw input
      const termMessages: Array<Record<string, unknown>> = [];
      let resolveTermMsg: ((m: Record<string, unknown>) => void) | null = null;
      const nextTermMsg = (): Promise<Record<string, unknown>> => {
        if (termMessages.length > 0) return Promise.resolve(termMessages.shift()!);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('pane-term timeout')), 3000);
          resolveTermMsg = (msg) => {
            clearTimeout(timer);
            resolve(msg);
          };
        });
      };

      const termWs = await app.injectWS(
        '/ws/pane-term?paneKey=local::%252',
        { headers: { cookie: cookiePair } },
        {
          onInit: (socket) => {
            socket.on('message', (data) => {
              const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
              if (resolveTermMsg) {
                const fn = resolveTermMsg;
                resolveTermMsg = null;
                fn(parsed);
              } else {
                termMessages.push(parsed);
              }
            });
          },
        }
      );

      const frameMsg = await nextTermMsg();
      expect(frameMsg.type).toBe('frame');
      expect((frameMsg.frame as { screenAnsi: string }).screenAnsi).toContain('Single pane frame ready');

      termWs.send(JSON.stringify({ type: 'input', data: 'ls\r' }));
      await new Promise((r) => setTimeout(r, 60));
      expect(sentRawInputs).toEqual([{ paneId: '%2', data: 'ls\r' }]);

      // Verify explicit `{ type: 'paste' }` acts as a strict FIFO barrier before immediate Enter `input`
      orderedOps.length = 0;
      termWs.send(JSON.stringify({ type: 'paste', data: '第一行\n第二行' }));
      termWs.send(JSON.stringify({ type: 'input', data: '\r' }));
      // Rapid short Tier-1 inputs coalesce as raw input (never misclassified as paste)
      termWs.send(JSON.stringify({ type: 'input', data: 'y\r' }));
      termWs.send(JSON.stringify({ type: 'input', data: 'y\r' }));
      // Bulk legacy `input` payload automatically routes through atomic paste
      const bulkCjk = '这是一段超过十二个中文字符的批量输入内容';
      termWs.send(JSON.stringify({ type: 'input', data: bulkCjk }));

      await new Promise((r) => setTimeout(r, 140));
      expect(orderedOps).toEqual([
        { kind: 'paste', paneId: '%2', data: '第一行\n第二行' },
        { kind: 'input', paneId: '%2', data: '\ry\ry\r' },
        { kind: 'paste', paneId: '%2', data: bulkCjk },
      ]);

      termWs.terminate();
    } finally {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    }
  });
});

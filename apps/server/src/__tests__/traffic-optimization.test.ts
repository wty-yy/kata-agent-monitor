import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type WebSocketType from 'ws';

const requireFromHere = createRequire(import.meta.url);
const requireFromFastifyWs = createRequire(requireFromHere.resolve('@fastify/websocket'));
const WebSocket = requireFromFastifyWs('ws') as typeof WebSocketType;
import {
  applyPaneTermDelta,
  applySnapshotDelta,
  computePaneTermDelta,
  computeSnapshotDelta,
  createPaneTermStateFromFrame,
  materializeSnapshot,
  normalizeSnapshot,
  type MonitorSnapshot,
  type PaneInfo,
  type PaneTerminalFrame,
  type ServerEventMessage,
  type ServerPaneTermMessage,
} from '@agent-monitor/shared';
import { AuthService } from '../auth.js';
import { pickHttpEncoding } from '../compression.js';
import { AppDatabase } from '../db.js';
import type { HostDriver, RawTmuxPane } from '../drivers/types.js';
import { MonitorEngine } from '../engine/monitor.js';
import { createServer } from '../server.js';

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    key: 'local::%1',
    hostId: 'local',
    hostName: '本机',
    sessionId: '$1',
    sessionName: 'work',
    windowId: '@1',
    windowIndex: 1,
    windowName: 'main',
    paneId: '%1',
    paneIndex: 0,
    target: 'work:1.0',
    width: 120,
    height: 36,
    windowPaneCount: 1,
    windowZoomed: false,
    active: true,
    dead: false,
    currentCommand: 'agy',
    paneTitle: 'agy',
    currentPath: '/tmp/proj',
    pid: 1234,
    isAgent: true,
    agentKind: 'agy',
    conversationId: 'conv-1',
    conversationTitle: 'Task A',
    customAlias: null,
    status: 'completed',
    statusReason: 'Reply completed',
    unread: true,
    pinned: false,
    lastCompletedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    lastReadAt: null,
    latestReply: {
      format: 'markdown',
      preview: 'Short summary...',
      fullText: 'Short summary...\n\n' + 'Detailed markdown paragraph. '.repeat(80),
      capturedAt: 1_700_000_000_000,
    },
    latestPrompt: 'Optimize traffic',
    hasReplyForLatestPrompt: true,
    currentProgress: null,
    goalProgress: null,
    enrichmentSource: 'hybrid',
    ...overrides,
  };
}

function makeSnapshot(panes: PaneInfo[], hostOverrides?: Partial<MonitorSnapshot['hosts'][0]>): MonitorSnapshot {
  const host = {
    id: 'local',
    name: '本机',
    type: 'local' as const,
    enabled: true,
    isLocal: true,
    order: 0,
    connectionState: 'connected' as const,
    lastSeenAt: 1_700_000_001_000,
    latencyMs: 12,
    errorMessage: null,
    stats: {
      totalPanes: panes.length,
      agentPanes: panes.filter((p) => p.isAgent).length,
      needsAttention: panes.filter((p) => p.status === 'needs_attention').length,
      unreadCompleted: panes.filter((p) => p.unread && p.status === 'completed').length,
      running: panes.filter((p) => p.status === 'running').length,
      monitoring: panes.filter((p) => p.status === 'monitoring').length,
    },
    ...hostOverrides,
  };

  return {
    hosts: [host],
    trees: [
      {
        host,
        sessions: panes.length
          ? [
              {
                sessionId: '$1',
                sessionName: 'work',
                attached: true,
                unreadCount: panes.filter((p) => p.unread && p.status !== 'needs_attention' && p.status !== 'running').length,
                attentionCount: panes.filter((p) => p.status === 'needs_attention').length,
                runningCount: panes.filter((p) => p.isAgent && p.status === 'running').length,
                monitoringCount: panes.filter((p) => p.status === 'monitoring').length,
                agentPaneCount: panes.filter((p) => p.isAgent).length,
                totalPaneCount: panes.length,
                windows: [
                  {
                    windowId: '@1',
                    windowIndex: 1,
                    windowName: 'main',
                    active: true,
                    panes,
                    unreadCount: panes.filter((p) => p.unread && p.status !== 'needs_attention' && p.status !== 'running').length,
                    attentionCount: panes.filter((p) => p.status === 'needs_attention').length,
                    runningCount: panes.filter((p) => p.isAgent && p.status === 'running').length,
                    monitoringCount: panes.filter((p) => p.status === 'monitoring').length,
                    agentPaneCount: panes.filter((p) => p.isAgent).length,
                  },
                ],
              },
            ]
          : [],
      },
    ],
    attentionQueue: panes
      .filter((p) => p.unread && p.status === 'completed')
      .map((p) => ({
        paneKey: p.key,
        bucket: 'unread_completed' as const,
        priorityScore: 4_000_000_000_000,
        pane: p,
      })),
    updatedAt: 1_700_000_001_000,
  };
}

describe('Snapshot incremental delta engine', () => {
  it('round-trips normalizeSnapshot + materializeSnapshot with exact structural parity', () => {
    const snap = makeSnapshot([makePane()]);
    const norm = normalizeSnapshot(snap, { stripFullReplyText: false });
    const rebuilt = materializeSnapshot(norm);
    expect(rebuilt).toEqual(snap);
  });

  it('strips oversized latestReply.fullText cleanly and marks hasFullText only when longer than preview', () => {
    const longPane = makePane();
    const shortPane = makePane({
      key: 'local::%2',
      paneId: '%2',
      paneIndex: 1,
      latestReply: {
        format: 'terminal',
        preview: 'Done.',
        fullText: 'Done.',
        capturedAt: 1_700_000_000_000,
      },
    });
    const norm = normalizeSnapshot(makeSnapshot([longPane, shortPane]), {
      stripFullReplyText: true,
    });

    expect(norm.panes['local::%1'].latestReply?.fullText).toBe('');
    expect(norm.panes['local::%1'].latestReply?.hasFullText).toBe(true);
    expect(norm.panes['local::%2'].latestReply?.fullText).toBe('');
    expect(norm.panes['local::%2'].latestReply?.hasFullText).toBeUndefined();
  });

  it('returns null when unchanged or when only volatile host lastSeenAt/tiny latencyMs ticks', () => {
    const snap1 = makeSnapshot([makePane()], { lastSeenAt: 1000, latencyMs: 20 });
    const snap2 = makeSnapshot([makePane()], { lastSeenAt: 3000, latencyMs: 22 });
    const norm1 = normalizeSnapshot(snap1, { stripFullReplyText: true });
    const norm2 = normalizeSnapshot(snap2, { stripFullReplyText: true });

    expect(computeSnapshotDelta(norm1, norm2, 2, 1)).toBeNull();

    // Once latency drifts by >= 10ms from baseline, it DOES emit a tiny host patch
    const snap3 = makeSnapshot([makePane()], { lastSeenAt: 5000, latencyMs: 35 });
    const norm3 = normalizeSnapshot(snap3, { stripFullReplyText: true });
    const res = computeSnapshotDelta(norm1, norm3, 2, 1);
    expect(res).not.toBeNull();
    expect(res!.delta.hostPatches).toEqual({ local: { latencyMs: 35 } });
    expect(res!.delta.panePatches).toBeUndefined();
    expect(res!.delta.attentionQueue).toBeUndefined();
  });

  it('computes and applies minimal field-level pane patches, additions, deletions, and rejects seq gaps', () => {
    const p1 = makePane({ key: 'local::%1', paneId: '%1', paneIndex: 0 });
    const p2 = makePane({ key: 'local::%2', paneId: '%2', paneIndex: 1, unread: false, status: 'idle', statusReason: null });
    const norm1 = normalizeSnapshot(makeSnapshot([p1, p2]), { stripFullReplyText: true });

    // Mutate p1 progress, delete p2, add p3
    const p1Next = makePane({
      key: 'local::%1',
      paneId: '%1',
      paneIndex: 0,
      status: 'running',
      unread: false,
      currentProgress: 'Running vitest...',
      lastActivityAt: 1_700_000_009_000,
    });
    const p3 = makePane({
      key: 'local::%3',
      paneId: '%3',
      paneIndex: 2,
      unread: false,
      status: 'idle',
      statusReason: null,
      latestReply: null,
    });
    const norm2 = normalizeSnapshot(makeSnapshot([p1Next, p3]), { stripFullReplyText: true });

    const diff = computeSnapshotDelta(norm1, norm2, 2, 1);
    expect(diff).not.toBeNull();
    expect(diff!.delta.removedPanes).toEqual(['local::%2']);
    expect(diff!.delta.addedPanes?.map((p) => p.key)).toEqual(['local::%3']);
    expect(Object.keys(diff!.delta.panePatches?.['local::%1'] ?? {})).toEqual(
      expect.arrayContaining(['status', 'unread', 'currentProgress', 'lastActivityAt'])
    );
    // Unchanged fields like `latestReply` and `currentPath` are NOT resent
    expect(diff!.delta.panePatches?.['local::%1']).not.toHaveProperty('latestReply');
    expect(diff!.delta.panePatches?.['local::%1']).not.toHaveProperty('currentPath');

    // Seq mismatch must fail safely
    const bad = applySnapshotDelta(norm1, 99, diff!.delta);
    expect(bad).toEqual({ ok: false, reason: 'seq_mismatch' });

    // Exact seq succeeds and reconstructs identical state
    const applied = applySnapshotDelta(norm1, 1, diff!.delta);
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.seq).toBe(2);
      expect(materializeSnapshot(applied.state)).toEqual(materializeSnapshot(diff!.effectiveState));
    }
  });
});

describe('Pane terminal line-level delta engine', () => {
  const baseFrame = (screenLines: string[], historyLines: string[], cursorY = 1): PaneTerminalFrame => ({
    paneKey: 'local::%1',
    width: 120,
    height: screenLines.length,
    cursorX: 5,
    cursorY,
    cursorVisible: true,
    alternateOn: false,
    mouseEnabled: false,
    mouseSgr: false,
    historyAnsi: historyLines.length ? `${historyLines.join('\n')}\n` : '',
    screenAnsi: screenLines.length ? `${screenLines.join('\n')}\n` : '',
    capturedAt: 1000,
  });

  it('returns null when terminal frame is unchanged', () => {
    const s1 = createPaneTermStateFromFrame(baseFrame(['line 0', 'line 1'], ['hist 0']));
    const s2 = createPaneTermStateFromFrame(baseFrame(['line 0', 'line 1'], ['hist 0']));
    expect(computePaneTermDelta(s1, s2, 2, 1, 2000)).toBeNull();
  });

  it('patches only single changed spinner line and handles scroll shift + history shift_append', () => {
    const initialHistory = Array.from({ length: 100 }, (_, i) => `hist-${i}`);
    const initialScreen = Array.from({ length: 30 }, (_, i) => `row-${i} some long ANSI content \x1b[32mOK\x1b[0m`);
    const s1 = createPaneTermStateFromFrame(baseFrame(initialScreen, initialHistory, 29));

    // Case 1: Only spinner on row 29 changed
    const nextScreenSpinner = [...initialScreen];
    nextScreenSpinner[29] = '⠋ Working... 12s';
    const s2 = createPaneTermStateFromFrame(baseFrame(nextScreenSpinner, initialHistory, 29));
    const delta1 = computePaneTermDelta(s1, s2, 2, 1, 1200)!;
    expect(delta1).not.toBeNull();
    expect(delta1.screenShift).toBeUndefined();
    expect(delta1.screenPatches).toEqual([[29, '⠋ Working... 12s']]);
    expect(delta1.historyOp).toBeUndefined();

    const applied1 = applyPaneTermDelta(s1, 1, delta1);
    expect(applied1.ok).toBe(true);
    if (!applied1.ok) return;
    expect(applied1.state.screenLines).toEqual(nextScreenSpinner);

    // Case 2: Screen scrolled up 2 lines, 2 lines rolled into capped 100-line history
    const scrolledScreen = [...nextScreenSpinner.slice(2), 'new-bottom-1', 'new-bottom-2'];
    const scrolledHistory = [...initialHistory.slice(2), nextScreenSpinner[0], nextScreenSpinner[1]];
    const s3 = createPaneTermStateFromFrame(baseFrame(scrolledScreen, scrolledHistory, 29));
    const delta2 = computePaneTermDelta(applied1.state, s3, 3, 2, 1400)!;
    expect(delta2.screenShift).toBe(2);
    expect(delta2.screenPatches).toEqual([
      [28, 'new-bottom-1'],
      [29, 'new-bottom-2'],
    ]);
    expect(delta2.historyOp).toEqual({
      kind: 'shift_append',
      drop: 2,
      append: [nextScreenSpinner[0], nextScreenSpinner[1]],
    });

    // Reject seq gap
    expect(applyPaneTermDelta(applied1.state, 99, delta2)).toEqual({
      ok: false,
      reason: 'seq_mismatch',
    });

    const applied2 = applyPaneTermDelta(applied1.state, 2, delta2);
    expect(applied2.ok).toBe(true);
    if (!applied2.ok) return;
    expect(applied2.historyChanged).toBe(true);
    expect(applied2.state.screenLines).toEqual(scrolledScreen);
    expect(applied2.state.historyLines).toEqual(scrolledHistory);
  });
});

describe('HTTP compression, static caching, ETag/304 & WebSocket v2 delta integration', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('pickHttpEncoding prefers br over gzip and respects q=0 exclusions', () => {
    expect(pickHttpEncoding('gzip, deflate, br')).toBe('br');
    expect(pickHttpEncoding('gzip, deflate')).toBe('gzip');
    expect(pickHttpEncoding('br;q=0, gzip;q=1')).toBe('gzip');
    expect(pickHttpEncoding('br;q=0, gzip;q=0')).toBeNull();
    expect(pickHttpEncoding(undefined)).toBeNull();
  });

  it('compresses static assets + API JSON, sets immutable/no-cache + 304 ETag, and streams v2 WS deltas with perMessageDeflate', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-opt-test-'));
    dirs.push(dir);
    const webDist = path.join(dir, 'web-dist');
    fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    const jsPayload = `console.log("${'agent-monitor-bundle-'.repeat(200)}");`;
    const htmlPayload = `<!doctype html><html><head><title>Agent Monitor</title></head><body><div id="root">${' '.repeat(300)}</div></body></html>`;
    fs.writeFileSync(path.join(webDist, 'assets', 'index-abc123.js'), jsPayload, 'utf8');
    fs.writeFileSync(path.join(webDist, 'index.html'), htmlPayload, 'utf8');

    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 4500,
    });
    const auth = new AuthService({ dataDir: dir, envPassword: 'secret-pass' });

    let currentScreen = Array.from({ length: 20 }, (_, i) => `Row ${i}: terminal content`).join('\n') + '\n';
    let currentHistory = Array.from({ length: 30 }, (_, i) => `Hist ${i}: earlier output`).join('\n') + '\n';
    let currentPanes: RawTmuxPane[] = [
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
        height: 20,
        active: true,
        dead: false,
        currentCommand: 'agy',
        paneTitle: 'agy-1',
        currentPath: '/tmp',
        pid: 999999,
      },
    ];

    const driver: HostDriver = {
      hostId: 'local',
      isLocal: true,
      getStatus: () => ({
        connectionState: 'connected',
        latencyMs: 2,
        lastSeenAt: Date.now(),
        errorMessage: null,
      }),
      listPanes: async () => currentPanes,
      capturePane: async () => ({
        ansi: '\x1b[32mOutput line\x1b[0m\n',
        plain: 'Output line\n',
      }),
      capturePaneFrame: async () => ({
        width: 120,
        height: 20,
        cursorX: 2,
        cursorY: 19,
        cursorVisible: true,
        alternateOn: false,
        historyAnsi: currentHistory,
        screenAnsi: currentScreen,
      }),
      sendRawInput: async () => {},
      sendText: async () => {},
      sendKey: async () => {},
      newWindow: async () => {},
      killPane: async () => {},
      reconnect: async () => {},
      dispose: async () => {},
    };

    const monitor = new MonitorEngine({ db, dataDir: dir, localDriver: driver, feishuMonitor: null });
    await monitor.pollHost('local');

    const { app, cleanupWs } = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'secret-pass',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 60_000,
        defaultSilenceThresholdMs: 4500,
        webDistDir: webDist,
      },
      auth,
      monitor,
    });

    try {
      // 1. Static asset brotli compression + immutable Cache-Control
      const assetRes = await app.inject({
        method: 'GET',
        url: '/assets/index-abc123.js',
        headers: { 'accept-encoding': 'gzip, br' },
      });
      expect(assetRes.statusCode).toBe(200);
      expect(assetRes.headers['content-encoding']).toBe('br');
      expect(assetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(String(assetRes.headers['vary'])).toContain('Accept-Encoding');
      expect(assetRes.rawPayload.length).toBeLessThan(Buffer.byteLength(jsPayload) / 5);
      expect(zlib.brotliDecompressSync(assetRes.rawPayload).toString('utf8')).toBe(jsPayload);

      // 2. index.html no-cache + ETag -> 304 Not Modified
      const htmlRes = await app.inject({
        method: 'GET',
        url: '/',
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(htmlRes.statusCode).toBe(200);
      expect(htmlRes.headers['content-encoding']).toBe('gzip');
      expect(htmlRes.headers['cache-control']).toBe('no-cache');
      const htmlEtag = String(htmlRes.headers['etag']);
      expect(htmlEtag).toBeTruthy();

      const html304 = await app.inject({
        method: 'GET',
        url: '/',
        headers: { 'accept-encoding': 'gzip, br', 'if-none-match': htmlEtag },
      });
      expect(html304.statusCode).toBe(304);
      expect(html304.rawPayload.length).toBe(0);

      // 2b. Hot `vite build` asset created AFTER server startup must be served dynamically (never 404),
      //     while genuinely missing `/assets/*` returns 404 and SPA routes fall back to `index.html`.
      const hotJsPayload = 'export const hotBuild = "rebuilt-after-start";\n'.repeat(120);
      fs.writeFileSync(path.join(webDist, 'assets', 'index-newHash999.js'), hotJsPayload, 'utf8');
      fs.writeFileSync(
        path.join(webDist, 'index.html'),
        '<!doctype html><html><body><script type="module" src="/assets/index-newHash999.js"></script></body></html>',
        'utf8'
      );

      const hotAssetRes = await app.inject({
        method: 'GET',
        url: '/assets/index-newHash999.js',
        headers: { 'accept-encoding': 'gzip, br' },
      });
      expect(hotAssetRes.statusCode).toBe(200);
      expect(hotAssetRes.headers['content-encoding']).toBe('br');
      expect(hotAssetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(zlib.brotliDecompressSync(hotAssetRes.rawPayload).toString('utf8')).toBe(hotJsPayload);

      const hotHtmlRes = await app.inject({ method: 'GET', url: '/' });
      expect(hotHtmlRes.statusCode).toBe(200);
      expect(hotHtmlRes.headers['cache-control']).toBe('no-cache');
      expect(hotHtmlRes.body).toContain('index-newHash999.js');

      const missingAssetRes = await app.inject({ method: 'GET', url: '/assets/does-not-exist.js' });
      expect(missingAssetRes.statusCode).toBe(404);

      const spaRes = await app.inject({ method: 'GET', url: '/host/local/pane/1' });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.headers['cache-control']).toBe('no-cache');
      expect(spaRes.body).toContain('index-newHash999.js');

      // 3. Login + /api/state compression & ETag/304
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'secret-pass' },
      });
      const cookiePair = String(login.headers['set-cookie']).split(';')[0];

      const unknownApiRes = await app.inject({
        method: 'GET',
        url: '/api/nonexistent-endpoint',
        headers: { cookie: cookiePair },
      });
      expect(unknownApiRes.statusCode).toBe(404);

      const stateRes = await app.inject({
        method: 'GET',
        url: '/api/state',
        headers: { cookie: cookiePair, 'accept-encoding': 'br, gzip' },
      });
      expect(stateRes.statusCode).toBe(200);
      expect(stateRes.headers['content-encoding']).toBe('br');
      expect(stateRes.headers['cache-control']).toBe('no-cache');
      const stateEtag = String(stateRes.headers['etag']);
      expect(stateEtag).toBeTruthy();
      const decodedState = JSON.parse(zlib.brotliDecompressSync(stateRes.rawPayload).toString('utf8')) as MonitorSnapshot;
      expect(decodedState.hosts.length).toBe(1);

      const state304 = await app.inject({
        method: 'GET',
        url: '/api/state',
        headers: { cookie: cookiePair, 'accept-encoding': 'br, gzip', 'if-none-match': stateEtag },
      });
      expect(state304.statusCode).toBe(304);
      expect(state304.rawPayload.length).toBe(0);

      // 4. Lazy /api/panes/:paneKey/reply endpoint + 304
      const replyRes = await app.inject({
        method: 'GET',
        url: '/api/panes/local::%252/reply',
        headers: { cookie: cookiePair },
      });
      expect(replyRes.statusCode).toBe(200);
      const replyEtag = String(replyRes.headers['etag']);
      const reply304 = await app.inject({
        method: 'GET',
        url: '/api/panes/local::%252/reply',
        headers: { cookie: cookiePair, 'if-none-match': replyEtag },
      });
      expect(reply304.statusCode).toBe(304);

      // 5. Real TCP server test for WebSocket perMessageDeflate + protocol=2 delta sync + visibility + pane-term deltas
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = address.replace(/^http/, 'ws');

      const openWs = (urlPath: string) =>
        new Promise<{
          ws: WebSocketType;
          nextMsg: <T>() => Promise<T>;
          extensions: string;
        }>((resolve, reject) => {
          const queue: unknown[] = [];
          const waiters: Array<(msg: unknown) => void> = [];
          let extensions = '';
          const ws = new WebSocket(`${wsBase}${urlPath}`, {
            headers: { cookie: cookiePair },
            perMessageDeflate: true,
          });
          ws.on('upgrade', (res) => {
            extensions = String(res.headers['sec-websocket-extensions'] ?? '');
          });
          ws.on('message', (data) => {
            const parsed = JSON.parse(data.toString('utf8'));
            const waiter = waiters.shift();
            if (waiter) waiter(parsed);
            else queue.push(parsed);
          });
          ws.once('open', () => {
            resolve({
              ws,
              extensions,
              nextMsg: <T>() => {
                if (queue.length > 0) return Promise.resolve(queue.shift() as T);
                return new Promise<T>((resMsg, rejMsg) => {
                  const timer = setTimeout(() => rejMsg(new Error('WS message timeout')), 3000);
                  waiters.push((m) => {
                    clearTimeout(timer);
                    resMsg(m as T);
                  });
                });
              },
            });
          });
          ws.once('error', reject);
        });

      const evClient = await openWs('/ws/events?protocol=2');
      expect(evClient.extensions).toContain('permessage-deflate');

      const initMsg = await evClient.nextMsg<Extract<ServerEventMessage, { type: 'snapshot_init' }>>();
      expect(initMsg.type).toBe('snapshot_init');
      const { epoch, seq: seq1, state: state1 } = initMsg;
      expect(seq1).toBeGreaterThanOrEqual(1);
      expect(Object.keys(state1.panes)).toEqual(['local::%2']);

      // Poll with NO real change -> 0 frames sent
      await monitor.pollHost('local');
      await new Promise((r) => setTimeout(r, 150));

      // Mutate 1 field (pin pane) -> emits tiny snapshot_delta
      monitor.setPanePin('local::%2', true);
      const deltaMsg = await evClient.nextMsg<Extract<ServerEventMessage, { type: 'snapshot_delta' }>>();
      expect(deltaMsg.type).toBe('snapshot_delta');
      expect(deltaMsg.delta.baseSeq).toBe(seq1);
      expect(deltaMsg.delta.panePatches?.['local::%2']).toEqual({ pinned: true });
      const applied = applySnapshotDelta(state1, seq1, deltaMsg.delta);
      expect(applied.ok).toBe(true);

      // Reconnect with matching epoch & sinceSeq -> receives tiny sync_ok (no full snapshot!)
      const evClient2 = await openWs(
        `/ws/events?protocol=2&epoch=${encodeURIComponent(epoch)}&sinceSeq=${deltaMsg.delta.seq}`
      );
      const syncOk = await evClient2.nextMsg<Extract<ServerEventMessage, { type: 'sync_ok' }>>();
      expect(syncOk).toEqual({ type: 'sync_ok', epoch, seq: deltaMsg.delta.seq });

      // Visibility hidden -> suppresses deltas; visible -> catches up in one delta
      evClient2.ws.send(JSON.stringify({ type: 'visibility', hidden: true }));
      await new Promise((r) => setTimeout(r, 40));
      monitor.updatePaneMeta('local::%2', 'Pinned Alias');
      await new Promise((r) => setTimeout(r, 120));
      evClient2.ws.send(
        JSON.stringify({ type: 'visibility', hidden: false, epoch, sinceSeq: deltaMsg.delta.seq })
      );
      const catchUp = await evClient2.nextMsg<Extract<ServerEventMessage, { type: 'snapshot_delta' }>>();
      expect(catchUp.type).toBe('snapshot_delta');
      expect(catchUp.delta.panePatches?.['local::%2']).toMatchObject({ customAlias: 'Pinned Alias' });

      evClient.ws.close();
      evClient2.ws.close();

      // 6. /ws/pane-term?protocol=2 streams frame + incremental frame_delta + pause/resume
      const termClient = await openWs('/ws/pane-term?paneKey=local::%252&protocol=2');
      expect(termClient.extensions).toContain('permessage-deflate');
      const initFrame = await termClient.nextMsg<Extract<ServerPaneTermMessage, { type: 'frame' }>>();
      expect(initFrame.type).toBe('frame');
      expect(initFrame.seq).toBe(1);

      const termState1 = createPaneTermStateFromFrame(initFrame.frame);
      // Pause, mutate screen & history, wait -> nothing pushed while paused; resume -> gets compact frame_delta!
      termClient.ws.send(JSON.stringify({ type: 'pause' }));
      await new Promise((r) => setTimeout(r, 40));
      currentScreen =
        Array.from({ length: 19 }, (_, i) => `Row ${i}: terminal content`).join('\n') +
        '\nRow 19: SPINNER TICK\n';
      currentHistory =
        Array.from({ length: 29 }, (_, i) => `Hist ${i + 1}: earlier output`).join('\n') +
        '\nHist 30: appended line\n';
      await new Promise((r) => setTimeout(r, 250));
      termClient.ws.send(JSON.stringify({ type: 'resume' }));

      const termDelta = await termClient.nextMsg<Extract<ServerPaneTermMessage, { type: 'frame_delta' }>>();
      expect(termDelta.type).toBe('frame_delta');
      expect(termDelta.delta.baseSeq).toBe(1);
      expect(termDelta.delta.screenPatches).toEqual([[19, 'Row 19: SPINNER TICK']]);
      expect(termDelta.delta.historyOp).toEqual({
        kind: 'shift_append',
        drop: 1,
        append: ['Hist 30: appended line'],
      });
      const appliedTerm = applyPaneTermDelta(termState1, 1, termDelta.delta);
      expect(appliedTerm.ok).toBe(true);

      termClient.ws.close();
    } finally {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    }
  });
});

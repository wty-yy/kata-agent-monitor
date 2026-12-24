import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type WebSocketType from 'ws';

const requireFromHere = createRequire(import.meta.url);
const requireFromFastifyWs = createRequire(requireFromHere.resolve('@fastify/websocket'));
const WebSocket = requireFromFastifyWs('ws') as typeof WebSocketType;
import {
  KITTY_SESSION_ID,
  KITTY_SESSION_NAME,
  STANDALONE_SESSION_ID,
  STANDALONE_SESSION_NAME,
  makeKittyPaneId,
  makePaneKey,
  makeStandalonePaneId,
  type MonitorSnapshot,
  type PaneEventType,
  type PaneInfo,
  type ServerPaneTermMessage,
  type StandaloneTranscriptResponse,
} from '@agent-monitor/shared';
import { AuthService } from '../src/auth.js';
import { AppDatabase } from '../src/db.js';
import {
  LocalKittyDriver,
  type KittyListWindowsOptions,
  type KittyRawWindow,
} from '../src/drivers/local-kitty.js';
import type { HostDriver, PaneFrameResult, PasteImageResult, RawTmuxPane } from '../src/drivers/types.js';
import {
  MonitorEngine,
  type KittyDriverLike,
  type StandaloneMonitorLike,
} from '../src/engine/monitor.js';
import type {
  StandaloneAgentSession,
  StandaloneExcludeContext,
} from '../src/enrichment/standalone-agent.js';
import { createServer } from '../src/server.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function makeTempDir(prefix = 'am-non-tmux-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockTmuxDriver(panes: RawTmuxPane[]): HostDriver {
  return {
    hostId: 'local',
    isLocal: true,
    getStatus: () => ({
      connectionState: 'connected',
      latencyMs: 1,
      lastSeenAt: Date.now(),
      errorMessage: null,
    }),
    listPanes: async () => panes,
    capturePane: async () => ({ ansi: '$ ready\n', plain: '$ ready\n' }),
    capturePaneFrame: async () => ({
      width: 120,
      height: 40,
      cursorX: 2,
      cursorY: 1,
      cursorVisible: true,
      alternateOn: false,
      historyAnsi: '',
      screenAnsi: '$ ready\n',
    }),
    sendText: async () => {},
    sendRawInput: async () => {},
    pasteText: async () => {},
    sendKey: async () => {},
    pasteImage: async (): Promise<PasteImageResult> => ({ mode: 'path', path: '/tmp/tmux.png' }),
    newWindow: async () => {},
    renameSession: async () => {},
    killPane: async () => {},
    reconnect: async () => {},
    dispose: async () => {},
  };
}

function makeKittyWindow(overrides?: Partial<KittyRawWindow>): KittyRawWindow {
  const kittyPid = overrides?.kittyPid ?? 4010;
  const windowId = overrides?.windowId ?? 11;
  const tabId = overrides?.tabId ?? 1;
  const tabTitle = overrides?.tabTitle ?? 'Agent Tab';
  const socketPath = overrides?.socketPath ?? `/run/user/1000/kitty-${kittyPid}`;
  return {
    paneId: makeKittyPaneId(kittyPid, windowId),
    socketPath,
    kittyPid,
    osWindowId: 1,
    tabId,
    tabIndex: overrides?.tabIndex ?? 1,
    tabTitle,
    windowId,
    paneIndex: overrides?.paneIndex ?? 1,
    windowPaneCount: overrides?.windowPaneCount ?? 1,
    width: overrides?.width ?? 140,
    height: overrides?.height ?? 42,
    isFocused: overrides?.isFocused ?? true,
    isActive: overrides?.isActive ?? true,
    tabActive: overrides?.tabActive ?? true,
    currentCommand: overrides?.currentCommand ?? 'claude',
    paneTitle: overrides?.paneTitle ?? 'claude · kata-agent-monitor',
    currentPath: overrides?.currentPath ?? '/tmp/nonexistent-project',
    pid: overrides?.pid ?? 5011,
    shellPid: overrides?.shellPid ?? 5010,
    foregroundPids: overrides?.foregroundPids ?? [5011],
    kittyMeta: overrides?.kittyMeta ?? {
      socketPath,
      kittyPid,
      osWindowId: 1,
      tabId,
      tabTitle,
      windowId,
      isFocused: overrides?.isFocused ?? true,
    },
  };
}

function makeStandaloneSession(overrides?: Partial<StandaloneAgentSession>): StandaloneAgentSession {
  const pid = overrides?.pid ?? 7101;
  const terminalApp = overrides?.meta?.terminalApp ?? 'gnome-terminal';
  const terminalLabel = overrides?.meta?.terminalLabel ?? 'GNOME Terminal';
  return {
    paneId: makeStandalonePaneId(pid),
    pid,
    ppid: overrides?.ppid ?? 7100,
    agentKind: overrides?.agentKind ?? 'claude',
    currentCommand: overrides?.currentCommand ?? 'claude',
    cwd: overrides?.cwd ?? '/tmp/standalone-demo',
    conversationId: overrides?.conversationId ?? 'claude-conv-7101',
    sessionTitle: overrides?.sessionTitle ?? 'Refactor Auth Middleware',
    model: overrides?.model ?? 'claude-sonnet-4-5',
    isRunning: overrides?.isRunning ?? true,
    isMonitoring: overrides?.isMonitoring ?? false,
    waitingForUser: overrides?.waitingForUser ?? false,
    promptHint: overrides?.promptHint ?? null,
    latestPrompt: overrides?.latestPrompt ?? 'Refactor the auth middleware',
    latestReply: overrides?.latestReply ?? null,
    hasReplyForLatestPrompt: overrides?.hasReplyForLatestPrompt ?? false,
    currentProgress: overrides?.currentProgress ?? 'Editing src/auth.ts',
    goalProgress: overrides?.goalProgress ?? null,
    stepCount: overrides?.stepCount ?? 1,
    lastModifiedMs: overrides?.lastModifiedMs ?? Date.now(),
    meta: overrides?.meta ?? {
      pid,
      ppid: 7100,
      tty: 'pts/4',
      terminalApp,
      terminalLabel,
      cmdline: 'claude --model sonnet',
      startedAt: Date.now() - 30_000,
      transcriptSource: 'claude',
      canSendInput: false,
    },
  };
}

function openWsClient(url: string, cookie: string): Promise<{
  ws: WebSocketType;
  nextMsg: <T>() => Promise<T>;
  waitForClose: () => Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const queue: unknown[] = [];
    const waiters: Array<(msg: unknown) => void> = [];
    let closedInfo: { code: number; reason: string } | null = null;
    const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

    const ws = new WebSocket(url, { headers: { cookie } });
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8'));
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    });
    ws.on('close', (code, reasonBuf) => {
      closedInfo = { code, reason: reasonBuf.toString('utf8') };
      while (closeWaiters.length > 0) {
        closeWaiters.shift()!(closedInfo);
      }
    });
    ws.once('open', () => {
      resolve({
        ws,
        nextMsg: <T>() => {
          if (queue.length > 0) return Promise.resolve(queue.shift() as T);
          return new Promise<T>((resMsg, rejMsg) => {
            const timer = setTimeout(() => rejMsg(new Error('WS message timeout')), 4000);
            waiters.push((m) => {
              clearTimeout(timer);
              resMsg(m as T);
            });
          });
        },
        waitForClose: () => {
          if (closedInfo) return Promise.resolve(closedInfo);
          return new Promise((resClose, rejClose) => {
            const timer = setTimeout(() => rejClose(new Error('WS close timeout')), 4000);
            closeWaiters.push((info) => {
              clearTimeout(timer);
              resClose(info);
            });
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

describe('Non-tmux sources integration (Kitty + Standalone)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('polls tmux, Kitty, and Standalone with strict deduplication, virtual tree grouping, and state transitions', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 100,
    });

    const tmuxConvId = '11111111-2222-3333-4444-555555555555';
    const kittyConvId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    const tmuxPanes: RawTmuxPane[] = [
      {
        sessionId: '$0',
        sessionName: 'work',
        sessionAttached: true,
        windowId: '@1',
        windowIndex: 1,
        windowName: 'dev',
        windowActive: true,
        paneId: '%1',
        paneIndex: 1,
        width: 120,
        height: 40,
        active: true,
        dead: false,
        currentCommand: 'agy',
        paneTitle: `agy --conversation=${tmuxConvId}`,
        currentPath: '/tmp/tmux-proj',
        pid: 3001,
      },
    ];

    let capturedKittyOpts: KittyListWindowsOptions | undefined;
    let kittyPlainText = 'Claude Code ready\n> ';
    const kittyWindows: KittyRawWindow[] = [
      makeKittyWindow({
        kittyPid: 4010,
        windowId: 11,
        tabId: 1,
        tabIndex: 1,
        tabTitle: 'Claude Tab',
        currentCommand: 'claude',
        paneTitle: 'claude · backend',
        pid: 5011,
        shellPid: 5010,
        foregroundPids: [5011, 5012],
      }),
      makeKittyWindow({
        kittyPid: 4010,
        windowId: 12,
        tabId: 2,
        tabIndex: 2,
        tabTitle: 'Agy Tab',
        currentCommand: 'agy',
        paneTitle: `agy --conversation=${kittyConvId}`,
        pid: 5021,
        shellPid: 5020,
        foregroundPids: [5021],
        isFocused: false,
        tabActive: false,
      }),
    ];

    const kittyDriver: KittyDriverLike = {
      listWindows: async (opts) => {
        capturedKittyOpts = opts;
        return kittyWindows;
      },
      getManagedPids: () => new Set([5010, 5011, 5012, 5020, 5021]),
      getActiveSocketKittyPids: () => new Set([4010]),
      captureWindow: async (paneId) => ({
        ansi: paneId.endsWith(':11') ? `\x1b[32m${kittyPlainText}\x1b[0m` : 'agy idle\n',
        plain: paneId.endsWith(':11') ? kittyPlainText : 'agy idle\n',
      }),
      captureWindowFrame: async () => ({
        width: 140,
        height: 42,
        cursorX: 2,
        cursorY: 1,
        cursorVisible: true,
        alternateOn: false,
        historyAnsi: '',
        screenAnsi: kittyPlainText,
      }),
      sendText: async () => {},
      sendRawInput: async () => {},
      pasteText: async () => {},
      sendKey: async () => {},
      pasteImage: async () => ({ mode: 'path', path: '/tmp/kitty.png' }),
      closeWindow: async () => {},
      dispose: async () => {},
    };

    let capturedExclude: StandaloneExcludeContext | undefined;
    let gnomeSession = makeStandaloneSession({
      pid: 7101,
      agentKind: 'claude',
      isRunning: true,
      latestPrompt: 'Explain WebSocket delta protocol',
      latestReply: null,
      hasReplyForLatestPrompt: false,
      currentProgress: 'Reading ws/events.ts',
      stepCount: 1,
    });
    const vscodeSession = makeStandaloneSession({
      pid: 7202,
      ppid: 7200,
      agentKind: 'codex',
      currentCommand: 'codex',
      cwd: '/tmp/vscode-proj',
      conversationId: 'codex-conv-7202',
      sessionTitle: 'Fix TypeScript Strict Check',
      model: 'gpt-5.3-codex',
      isRunning: false,
      isMonitoring: true,
      latestPrompt: 'Watch CI build until green',
      currentProgress: 'Waiting for CI check',
      goalProgress: {
        mode: 'goal',
        active: true,
        goalTitle: 'Keep CI green',
        phaseLabel: 'Step 2/3 · Watching checks',
        steps: [
          { title: 'Patch types', status: 'done' },
          { title: 'Run CI', status: 'in_progress' },
          { title: 'Verify', status: 'pending' },
        ],
        doneSteps: 1,
        totalSteps: 3,
        percent: 33,
        currentStep: 'Run CI',
        updatedAt: Date.now(),
      },
      meta: {
        pid: 7202,
        ppid: 7200,
        tty: 'pts/9',
        terminalApp: 'vscode',
        terminalLabel: 'VS Code',
        cmdline: 'codex',
        startedAt: Date.now() - 10_000,
        transcriptSource: 'codex',
        canSendInput: false,
      },
    });

    const standaloneMonitor: StandaloneMonitorLike = {
      listAgents: (exclude) => {
        capturedExclude = exclude;
        return [vscodeSession, gnomeSession];
      },
      readTranscript: (paneKey, paneId) => {
        throw new Error(`Unexpected transcript read: ${paneKey} ${paneId}`);
      },
      close: () => {},
    };

    const events: Array<{ event: PaneEventType; pane: PaneInfo }> = [];
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createMockTmuxDriver(tmuxPanes),
      kittyDriver,
      standaloneMonitor,
      feishuMonitor: null,
    });
    monitor.on('pane_event', (ev) => events.push(ev));

    try {
      // Poll 1: initial hydration
      await monitor.pollHost('local');

      // Verify strict deduplication context forwarded to Kitty & Standalone
      expect(capturedKittyOpts?.tmuxPids?.has(3001)).toBe(true);
      expect(capturedExclude?.tmuxPids.has(3001)).toBe(true);
      expect(capturedExclude?.managedKittyPids.has(5011)).toBe(true);
      expect(capturedExclude?.managedKittyPids.has(5010)).toBe(true);
      expect(capturedExclude?.managedKittyPids.has(5021)).toBe(true);
      expect(capturedExclude?.managedKittySocketPids.has(4010)).toBe(true);
      expect(capturedExclude?.claimedConversationIds?.has(tmuxConvId)).toBe(true);
      expect(capturedExclude?.claimedConversationIds?.has(kittyConvId)).toBe(true);

      const snap1 = monitor.getSnapshot();
      const localTree = snap1.trees[0];
      expect(localTree.host.id).toBe('local');
      expect(localTree.sessions.map((s) => s.sessionId).sort()).toEqual([
        '$0',
        KITTY_SESSION_ID,
        STANDALONE_SESSION_ID,
      ]);

      // Verify Kitty virtual group & pane metadata
      const kittySess = localTree.sessions.find((s) => s.sessionId === KITTY_SESSION_ID)!;
      expect(kittySess.sessionName).toBe(KITTY_SESSION_NAME);
      expect(kittySess.windows).toHaveLength(2);
      expect(kittySess.windows[0].windowName).toBe('Claude Tab');
      expect(kittySess.windows[1].windowName).toBe('Agy Tab');

      const kittyKey = makePaneKey('local', makeKittyPaneId(4010, 11));
      const kittyPane = monitor.getPane(kittyKey)!;
      expect(kittyPane.sourceKind).toBe('kitty');
      expect(kittyPane.isAgent).toBe(true);
      expect(kittyPane.agentKind).toBe('claude');
      expect(kittyPane.kittyMeta).toMatchObject({
        kittyPid: 4010,
        windowId: 11,
        tabId: 1,
        tabTitle: 'Claude Tab',
        isFocused: true,
      });

      // Verify Standalone virtual group: deterministic terminalApp grouping (1: gnome-terminal, 2: vscode)
      const standaloneSess = localTree.sessions.find((s) => s.sessionId === STANDALONE_SESSION_ID)!;
      expect(standaloneSess.sessionName).toBe(STANDALONE_SESSION_NAME);
      expect(standaloneSess.windows.map((w) => `${w.windowIndex}:${w.windowName}`)).toEqual([
        '1:gnome-terminal',
        '2:vscode',
      ]);

      const gnomeKey = makePaneKey('local', makeStandalonePaneId(7101));
      const vscodeKey = makePaneKey('local', makeStandalonePaneId(7202));
      const gnomePane1 = monitor.getPane(gnomeKey)!;
      const vscodePane1 = monitor.getPane(vscodeKey)!;
      expect(gnomePane1.sourceKind).toBe('standalone');
      expect(gnomePane1.status).toBe('running');
      expect(gnomePane1.standaloneMeta).toMatchObject({
        pid: 7101,
        terminalApp: 'gnome-terminal',
        terminalLabel: 'GNOME Terminal',
        tty: 'pts/4',
        transcriptSource: 'claude',
        canSendInput: false,
      });
      expect(vscodePane1.sourceKind).toBe('standalone');
      expect(vscodePane1.status).toBe('monitoring');

      // Priority queue reflects running + monitoring standalone agents cleanly
      expect(snap1.attentionQueue.some((i) => i.paneKey === gnomeKey && i.bucket === 'running')).toBe(
        true
      );
      expect(
        snap1.attentionQueue.some((i) => i.paneKey === vscodeKey && i.bucket === 'monitoring')
      ).toBe(true);
      // Initial startup never fires false completion events
      expect(events).toHaveLength(0);

      // Poll 2: Kitty produces approval prompt -> needs_attention; Standalone GNOME Terminal finishes -> completed unread
      kittyPlainText = 'Allow command rm -rf /tmp/foo?\nDo you want to proceed? (y/n)\n';
      const replyTs = Date.now();
      gnomeSession = {
        ...gnomeSession,
        isRunning: false,
        hasReplyForLatestPrompt: true,
        currentProgress: null,
        stepCount: 2,
        lastModifiedMs: replyTs,
        latestReply: {
          format: 'markdown',
          preview: 'The WebSocket protocol v2 sends compact line diffs.',
          fullText: 'The WebSocket protocol v2 sends compact line diffs with seq numbers.',
          capturedAt: replyTs,
        },
      };

      await monitor.pollHost('local');

      const kittyPane2 = monitor.getPane(kittyKey)!;
      expect(kittyPane2.status).toBe('needs_attention');

      const gnomePane2 = monitor.getPane(gnomeKey)!;
      expect(gnomePane2.status).toBe('completed');
      expect(gnomePane2.unread).toBe(true);
      expect(gnomePane2.lastCompletedAt).not.toBeNull();
      expect(gnomePane2.latestReply?.preview).toContain('protocol v2');

      const snap2 = monitor.getSnapshot();
      expect(snap2.attentionQueue[0]).toMatchObject({
        paneKey: kittyKey,
        bucket: 'needs_attention',
      });
      expect(
        snap2.attentionQueue.some((i) => i.paneKey === gnomeKey && i.bucket === 'unread_completed')
      ).toBe(true);
      expect(events.some((e) => e.event === 'needs_attention' && e.pane.key === kittyKey)).toBe(true);
      expect(events.some((e) => e.event === 'completed' && e.pane.key === gnomeKey)).toBe(true);

      // Mark standalone pane read -> idle and removed from unread_completed
      const afterRead = monitor.setPaneRead(gnomeKey, false);
      expect(afterRead?.status).toBe('idle');
      expect(afterRead?.unread).toBe(false);
    } finally {
      await monitor.stop();
      db.close();
    }
  });

  it('routes Kitty REST/WS operations, protects standalone transcript API with auth + ETag, and blocks forbidden operations', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 4500,
    });
    const auth = new AuthService({ dataDir: dir, envPassword: 'secret-password' });

    const kittyPaneId = makeKittyPaneId(4010, 11);
    const kittyKey = makePaneKey('local', kittyPaneId);
    const standalonePaneId = makeStandalonePaneId(7101);
    const standaloneKey = makePaneKey('local', standalonePaneId);

    const kittyCalls = {
      sendText: [] as Array<{ paneId: string; text: string; submit?: boolean }>,
      sendRawInput: [] as Array<{ paneId: string; data: string }>,
      pasteText: [] as Array<{ paneId: string; text: string }>,
      sendKey: [] as Array<{ paneId: string; key: string }>,
      pasteImage: [] as Array<{ paneId: string; mimeType: string; size: number }>,
      closeWindow: [] as string[],
    };

    let currentKittyScreen = 'Claude ready\n> ';
    let kittyWindowGone = false;

    const makeKittyFrame = (): PaneFrameResult => ({
      width: 120,
      height: 24,
      cursorX: 2,
      cursorY: 1,
      cursorVisible: true,
      alternateOn: false,
      historyAnsi: 'earlier line\n',
      screenAnsi: currentKittyScreen,
    });

    const kittyDriver: KittyDriverLike = {
      listWindows: async () => (kittyWindowGone ? [] : [makeKittyWindow()]),
      getManagedPids: () => new Set([5010, 5011]),
      getActiveSocketKittyPids: () => new Set([4010]),
      captureWindow: async () => ({
        ansi: `\x1b[36m${currentKittyScreen}\x1b[0m`,
        plain: currentKittyScreen,
      }),
      captureWindowFrame: async () => {
        if (kittyWindowGone) throw new Error('Kitty window not found');
        return makeKittyFrame();
      },
      sendText: async (paneId, text, submit) => {
        kittyCalls.sendText.push({ paneId, text, submit });
      },
      sendRawInput: async (paneId, data) => {
        kittyCalls.sendRawInput.push({ paneId, data });
      },
      sendRawInputAndCapture: async (paneId, data) => {
        kittyCalls.sendRawInput.push({ paneId, data });
        currentKittyScreen = `Claude ready\n> ${data.replace(/\r/g, '')}`;
        return makeKittyFrame();
      },
      pasteText: async (paneId, text) => {
        kittyCalls.pasteText.push({ paneId, text });
      },
      pasteTextAndCapture: async (paneId, text) => {
        kittyCalls.pasteText.push({ paneId, text });
        currentKittyScreen = `Claude ready\n> [pasted ${text.length} chars]`;
        return makeKittyFrame();
      },
      sendKey: async (paneId, key) => {
        kittyCalls.sendKey.push({ paneId, key });
      },
      pasteImage: async (paneId, bytes, mimeType) => {
        kittyCalls.pasteImage.push({ paneId, mimeType, size: bytes.length });
        return { mode: 'clipboard', path: '/tmp/am-paste/kitty-img.png' };
      },
      closeWindow: async (paneId) => {
        kittyCalls.closeWindow.push(paneId);
      },
      dispose: async () => {},
    };

    const standaloneSess = makeStandaloneSession({
      pid: 7101,
      isRunning: false,
      latestReply: {
        format: 'markdown',
        preview: 'Summary reply',
        fullText: '## Summary\n\nEverything looks clean.',
        capturedAt: 1_700_000_000_000,
      },
      hasReplyForLatestPrompt: true,
    });

    let capturedTranscriptMaxTurns = 0;
    const standaloneMonitor: StandaloneMonitorLike = {
      listAgents: () => [standaloneSess],
      readTranscript: (paneKey, paneId, _agy, maxTurns = 40): StandaloneTranscriptResponse => {
        capturedTranscriptMaxTurns = maxTurns;
        if (paneId !== standalonePaneId) {
          throw new Error(`Standalone session not found: ${paneId}`);
        }
        return {
          paneKey,
          conversationId: standaloneSess.conversationId,
          sessionTitle: standaloneSess.sessionTitle,
          model: standaloneSess.model,
          cwd: standaloneSess.cwd,
          agentType: standaloneSess.agentKind,
          updatedAt: Date.now(),
          turns: [
            {
              turnIndex: 1,
              stepIndex: 1,
              userPrompt: 'Summarize the repo architecture',
              createdAt: 1_700_000_000_000,
              completedAt: 1_700_000_005_000,
              model: 'claude-sonnet-4-5',
              thinkingBlocks: ['Inspecting packages/shared and apps/server'],
              toolSteps: [
                {
                  id: 'tool-1',
                  name: 'read_file',
                  summary: 'Read monitor.ts',
                  status: 'done',
                  createdAt: 1_700_000_001_000,
                },
              ],
              assistantReply: '## Summary\n\nEverything looks clean.',
              isRunning: false,
            },
          ],
          totalTurns: 1,
          truncated: false,
          terminalApp: standaloneSess.meta.terminalApp,
          terminalLabel: standaloneSess.meta.terminalLabel,
          pid: standaloneSess.pid,
          tty: standaloneSess.meta.tty,
          transcriptSource: standaloneSess.meta.transcriptSource,
          standaloneMeta: standaloneSess.meta,
        };
      },
      close: () => {},
    };

    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createMockTmuxDriver([]),
      kittyDriver,
      standaloneMonitor,
      feishuMonitor: null,
    });
    await monitor.pollHost('local');

    const { app, cleanupWs } = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'secret-password',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 60_000,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-web-dist'),
      },
      auth,
      monitor,
    });

    try {
      // 1. Auth protection on standalone transcript API & Kitty actions
      const unauth1 = await app.inject({
        method: 'GET',
        url: `/api/standalone/sessions/${encodeURIComponent(standaloneKey)}/transcript`,
      });
      expect(unauth1.statusCode).toBe(401);

      const unauth2 = await app.inject({
        method: 'GET',
        url: '/api/standalone/sessions/local:standalone:1/transcript',
      });
      expect(unauth2.statusCode).toBe(401);

      const unauthKittySend = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(kittyKey)}/send`,
        payload: { text: 'ls', submit: true },
      });
      expect(unauthKittySend.statusCode).toBe(401);

      // Login
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'secret-password' },
      });
      expect(loginRes.statusCode).toBe(200);
      const cookie = String(loginRes.headers['set-cookie']).split(';')[0];

      // 2. Standalone transcript API returns 200 + ETag/304 + 404 on unknown/invalid
      const trRes = await app.inject({
        method: 'GET',
        url: `/api/standalone/sessions/${encodeURIComponent(standaloneKey)}/transcript?maxTurns=25`,
        headers: { cookie },
      });
      expect(trRes.statusCode).toBe(200);
      expect(capturedTranscriptMaxTurns).toBe(25);
      const trBody = trRes.json<StandaloneTranscriptResponse>();
      expect(trBody.paneKey).toBe(standaloneKey);
      expect(trBody.terminalApp).toBe('gnome-terminal');
      expect(trBody.terminalLabel).toBe('GNOME Terminal');
      expect(trBody.pid).toBe(7101);
      expect(trBody.tty).toBe('pts/4');
      expect(trBody.transcriptSource).toBe('claude');
      expect(trBody.turns).toHaveLength(1);
      expect(trBody.turns[0].assistantReply).toContain('Everything looks clean.');

      const trEtag = String(trRes.headers['etag']);
      expect(trEtag).toBeTruthy();
      const tr304 = await app.inject({
        method: 'GET',
        url: `/api/standalone/sessions/${encodeURIComponent(standaloneKey)}/transcript?maxTurns=25`,
        headers: { cookie, 'if-none-match': trEtag },
      });
      expect(tr304.statusCode).toBe(304);

      const trMissing = await app.inject({
        method: 'GET',
        url: `/api/standalone/sessions/${encodeURIComponent('local::standalone:999999')}/transcript`,
        headers: { cookie },
      });
      expect(trMissing.statusCode).toBe(404);

      const trInvalid = await app.inject({
        method: 'GET',
        url: `/api/standalone/sessions/${encodeURIComponent('local::%1')}/transcript`,
        headers: { cookie },
      });
      expect(trInvalid.statusCode).toBe(404);

      // 3. Kitty REST routing (capture, send, key, paste-image, zoom rejection, kill)
      const capRes = await app.inject({
        method: 'GET',
        url: `/api/panes/${encodeURIComponent(kittyKey)}/capture?lines=200`,
        headers: { cookie },
      });
      expect(capRes.statusCode).toBe(200);
      expect(capRes.json().plain).toContain('Claude ready');

      const sendRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(kittyKey)}/send`,
        headers: { cookie },
        payload: { text: 'git status', submit: true },
      });
      expect(sendRes.statusCode).toBe(200);
      expect(kittyCalls.sendText).toEqual([{ paneId: kittyPaneId, text: 'git status', submit: true }]);

      const keyRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(kittyKey)}/key`,
        headers: { cookie },
        payload: { key: 'C-c' },
      });
      expect(keyRes.statusCode).toBe(200);
      expect(kittyCalls.sendKey).toEqual([{ paneId: kittyPaneId, key: 'C-c' }]);

      const imgRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(kittyKey)}/paste-image`,
        headers: { cookie },
        payload: { mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
      });
      expect(imgRes.statusCode).toBe(200);
      expect(kittyCalls.pasteImage).toHaveLength(1);
      expect(kittyCalls.pasteImage[0].paneId).toBe(kittyPaneId);

      const kittyZoom = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(kittyKey)}/zoom`,
        headers: { cookie },
        payload: { zoomed: true },
      });
      expect(kittyZoom.statusCode).toBe(400);

      // 4. Standalone read-only guards (400 on send/key/paste-image/kill/capture)
      for (const req of [
        {
          method: 'POST' as const,
          url: `/api/panes/${encodeURIComponent(standaloneKey)}/send`,
          payload: { text: 'hi', submit: true },
        },
        {
          method: 'POST' as const,
          url: `/api/panes/${encodeURIComponent(standaloneKey)}/key`,
          payload: { key: 'Enter' },
        },
        {
          method: 'POST' as const,
          url: `/api/panes/${encodeURIComponent(standaloneKey)}/paste-image`,
          payload: { mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
        },
        {
          method: 'POST' as const,
          url: `/api/panes/${encodeURIComponent(standaloneKey)}/kill`,
          payload: { confirm: true },
        },
        {
          method: 'GET' as const,
          url: `/api/panes/${encodeURIComponent(standaloneKey)}/capture`,
        },
      ]) {
        const res = await app.inject({ ...req, headers: { cookie } });
        expect(res.statusCode).toBe(400);
      }

      // 5. Virtual session guards on tmux rename/new-window/new-pane
      for (const sessionName of ['kitty', '$kitty', 'standalone', '$standalone']) {
        const ren = await app.inject({
          method: 'POST',
          url: '/api/tmux/rename-session',
          headers: { cookie },
          payload: { hostId: 'local', sessionName, newSessionName: 'renamed' },
        });
        expect(ren.statusCode).toBe(400);

        const nw = await app.inject({
          method: 'POST',
          url: '/api/tmux/new-window',
          headers: { cookie },
          payload: { hostId: 'local', sessionName, mode: 'window' },
        });
        expect(nw.statusCode).toBe(400);

        const np = await app.inject({
          method: 'POST',
          url: '/api/tmux/new-pane',
          headers: { cookie },
          payload: { hostId: 'local', sessionName, windowIndex: 1 },
        });
        expect(np.statusCode).toBe(400);

        const openFeishu = await app.inject({
          method: 'POST',
          url: `/api/feishu/sessions/${encodeURIComponent('local::feishu:deadbeef1234')}/open-tmux`,
          headers: { cookie },
          payload: { sessionName },
        });
        expect(openFeishu.statusCode).toBe(400);
        expect(openFeishu.json().error).toContain('虚拟分组');
      }

      // 6. Real WebSocket /ws/pane-term streaming for Kitty + rejection for Standalone & /ws/pty
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const wsBase = address.replace(/^http/, 'ws');

      const kittyTerm = await openWsClient(
        `${wsBase}/ws/pane-term?paneKey=${encodeURIComponent(kittyKey)}&protocol=2`,
        cookie
      );
      const initFrame = await kittyTerm.nextMsg<Extract<ServerPaneTermMessage, { type: 'frame' }>>();
      expect(initFrame.type).toBe('frame');
      expect(initFrame.frame.paneKey).toBe(kittyKey);
      expect(initFrame.frame.screenAnsi).toContain('Claude ready');

      kittyTerm.ws.send(JSON.stringify({ type: 'input', data: 'hello\r' }));
      const delta1 = await kittyTerm.nextMsg<Extract<ServerPaneTermMessage, { type: 'frame_delta' }>>();
      expect(delta1.type).toBe('frame_delta');
      expect(kittyCalls.sendRawInput).toContainEqual({ paneId: kittyPaneId, data: 'hello\r' });

      kittyTerm.ws.send(JSON.stringify({ type: 'paste', data: 'line1\nline2' }));
      const delta2 = await kittyTerm.nextMsg<Extract<ServerPaneTermMessage, { type: 'frame_delta' }>>();
      expect(delta2.type).toBe('frame_delta');
      expect(kittyCalls.pasteText).toContainEqual({ paneId: kittyPaneId, text: 'line1\nline2' });

      // Closing Kitty window via REST + disappearing frame emits WS `closed`
      const killRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(kittyKey)}/kill`,
        headers: { cookie },
        payload: { confirm: true },
      });
      expect(killRes.statusCode).toBe(200);
      expect(kittyCalls.closeWindow).toEqual([kittyPaneId]);

      kittyWindowGone = true;
      kittyTerm.ws.send(JSON.stringify({ type: 'refresh' }));
      const closedMsg = await kittyTerm.nextMsg<Extract<ServerPaneTermMessage, { type: 'closed' }>>();
      expect(closedMsg.type).toBe('closed');
      kittyTerm.ws.close();

      // Standalone /ws/pane-term rejected with 4400
      const standaloneTerm = await openWsClient(
        `${wsBase}/ws/pane-term?paneKey=${encodeURIComponent(standaloneKey)}&protocol=2`,
        cookie
      );
      const errTerm = await standaloneTerm.nextMsg<Extract<ServerPaneTermMessage, { type: 'error' }>>();
      expect(errTerm.type).toBe('error');
      const termClosed = await standaloneTerm.waitForClose();
      expect(termClosed.code).toBe(4400);

      // Kitty /ws/pty rejected with 4400
      const kittyPty = await openWsClient(
        `${wsBase}/ws/pty?paneKey=${encodeURIComponent(kittyKey)}`,
        cookie
      );
      const errPty = await kittyPty.nextMsg<{ type: string; message: string }>();
      expect(errPty.type).toBe('error');
      const ptyClosed = await kittyPty.waitForClose();
      expect(ptyClosed.code).toBe(4400);
    } finally {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    }
  });

  it('remains resilient when Kitty driver or Standalone monitor throws during poll', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const db = new AppDatabase({ dataDir: dir });
    const warnings: string[] = [];

    const tmuxPane: RawTmuxPane = {
      sessionId: '$0',
      sessionName: 'main',
      sessionAttached: true,
      windowId: '@0',
      windowIndex: 1,
      windowName: 'shell',
      windowActive: true,
      paneId: '%1',
      paneIndex: 1,
      width: 100,
      height: 30,
      active: true,
      dead: false,
      currentCommand: 'bash',
      paneTitle: 'bash',
      currentPath: '/tmp',
      pid: 2001,
    };

    const brokenKitty: KittyDriverLike = {
      listWindows: async () => {
        throw new Error('kitty socket dead');
      },
      getManagedPids: () => new Set(),
      getActiveSocketKittyPids: () => new Set(),
      captureWindow: async () => ({ ansi: '', plain: '' }),
      captureWindowFrame: async () => {
        throw new Error('dead');
      },
      sendText: async () => {},
      sendRawInput: async () => {},
      pasteText: async () => {},
      sendKey: async () => {},
      closeWindow: async () => {},
    };

    const brokenStandalone: StandaloneMonitorLike = {
      listAgents: () => {
        throw new Error('/proc unavailable');
      },
      readTranscript: () => {
        throw new Error('unavailable');
      },
    };

    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createMockTmuxDriver([tmuxPane]),
      kittyDriver: brokenKitty,
      standaloneMonitor: brokenStandalone,
      feishuMonitor: null,
      logger: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });

    try {
      await monitor.pollHost('local');
      const snap: MonitorSnapshot = monitor.getSnapshot();
      expect(snap.trees[0].sessions).toHaveLength(1);
      expect(snap.trees[0].sessions[0].sessionName).toBe('main');
      expect(warnings.some((w) => w.includes('Kitty driver poll failed'))).toBe(true);
      expect(warnings.some((w) => w.includes('Standalone agent monitor poll failed'))).toBe(true);
    } finally {
      await monitor.stop();
      db.close();
    }
  });

  it('defaults to live LocalKittyDriver when localDriver is not overridden and transitions Kitty output->silence to unread completed', async () => {
    const dir = makeTempDir();
    dirs.push(dir);
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 50,
    });

    // Default constructor (production path) auto-instantiates LocalKittyDriver
    const prodMonitor = new MonitorEngine({ db, dataDir: dir, feishuMonitor: null });
    expect(prodMonitor.getKittyDriver()).toBeInstanceOf(LocalKittyDriver);
    await prodMonitor.stop();

    // Kitty output change -> running -> silence -> completed unread
    let screen = 'Claude ready\n> ';
    const kittyDriver: KittyDriverLike = {
      listWindows: async () => [makeKittyWindow()],
      getManagedPids: () => new Set([5010, 5011]),
      getActiveSocketKittyPids: () => new Set([4010]),
      captureWindow: async () => ({ ansi: screen, plain: screen }),
      captureWindowFrame: async () => ({
        width: 120,
        height: 40,
        cursorX: 0,
        cursorY: 0,
        cursorVisible: true,
        alternateOn: false,
        historyAnsi: '',
        screenAnsi: screen,
      }),
      sendText: async () => {},
      sendRawInput: async () => {},
      pasteText: async () => {},
      sendKey: async () => {},
      closeWindow: async () => {},
    };

    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createMockTmuxDriver([]),
      kittyDriver,
      standaloneMonitor: null,
      feishuMonitor: null,
    });
    const kittyKey = makePaneKey('local', makeKittyPaneId(4010, 11));

    try {
      await monitor.pollHost('local');
      expect(monitor.getPane(kittyKey)?.status).toBe('idle');

      screen = 'Claude ready\n> Explain Kitty\nStreaming answer line 1...\n';
      await monitor.pollHost('local');
      expect(monitor.getPane(kittyKey)?.status).toBe('running');

      await new Promise((r) => setTimeout(r, 80));
      await monitor.pollHost('local');
      const completed = monitor.getPane(kittyKey)!;
      expect(completed.status).toBe('completed');
      expect(completed.unread).toBe(true);
      expect(completed.latestReply?.fullText).toContain('Streaming answer line 1');
    } finally {
      await monitor.stop();
      db.close();
    }
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_APP_SESSION_ID,
  ANTIGRAVITY_APP_SESSION_NAME,
  DEFAULT_CONVERSATION_RETENTION_DAYS,
  evaluateConversationArchive,
  isAntigravityAppPaneId,
  isPersistentConversationSource,
  isVirtualSessionId,
  isVirtualSessionName,
  makeAntigravityAppPaneId,
  makePaneKey,
  materializeSnapshot,
  normalizeSnapshot,
  parseAntigravityAppPaneId,
  type MonitorSnapshot,
  type PaneInfo,
} from '@agent-monitor/shared';
import { AuthService } from '../auth.js';
import { AppDatabase } from '../db.js';
import type { HostDriver, RawTmuxPane } from '../drivers/types.js';
import { AgyEnricher } from '../enrichment/agy-enricher.js';
import {
  AntigravityAppMonitor,
  type AntigravityAppSession,
} from '../enrichment/antigravity-app.js';
import { FeishuAgentMonitor, makeFeishuPaneId } from '../enrichment/feishu-agent.js';
import { MonitorEngine, type AntigravityAppMonitorLike } from '../engine/monitor.js';
import {
  assembleSnapshot,
  buildAttentionQueue,
  buildSessionTrees,
  computeHostStats,
} from '../engine/state-machine.js';
import { createServer } from '../server.js';

const DAY_MS = 86_400_000;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeDriver(panes: RawTmuxPane[] = []): HostDriver {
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
    capturePane: async () => ({ ansi: 'ready\n', plain: 'ready\n' }),
    sendText: async () => {},
    sendKey: async () => {},
    newWindow: async () => {},
    killPane: async () => {},
    reconnect: async () => {},
    dispose: async () => {},
  };
}

function makePaneInfo(overrides: Partial<PaneInfo> = {}): PaneInfo {
  const paneId = overrides.paneId ?? '%1';
  const hostId = overrides.hostId ?? 'local';
  return {
    key: overrides.key ?? makePaneKey(hostId, paneId),
    hostId,
    hostName: '本机',
    sessionId: '$feishu-agent',
    sessionName: 'feishu-agent',
    windowId: '@feishu-agent',
    windowIndex: 1,
    windowName: '飞书对话',
    paneId,
    paneIndex: 1,
    target: 'feishu:notes#1',
    width: 120,
    height: 40,
    windowPaneCount: 1,
    windowZoomed: false,
    active: false,
    dead: false,
    currentCommand: 'agy',
    paneTitle: '飞书话题',
    currentPath: '/tmp',
    pid: 0,
    isAgent: true,
    agentKind: 'agy',
    conversationId: 'conv-1',
    conversationTitle: 'Topic 1',
    customAlias: null,
    status: 'idle',
    statusReason: null,
    unread: false,
    pinned: false,
    lastCompletedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    lastReadAt: null,
    lastPromptAt: 1_700_000_000_000,
    latestReply: null,
    latestPrompt: null,
    hasReplyForLatestPrompt: true,
    currentProgress: null,
    goalProgress: null,
    enrichmentSource: 'native',
    sourceKind: 'feishu',
    ...overrides,
  };
}

function setupMockFeishuEnv(
  sessions: Array<{
    chatId: string;
    convId: string;
    updatedAtMs: number;
    workspaceName?: string;
    isActiveTurn?: boolean;
  }>
): { feishuDir: string; feishuMonitor: FeishuAgentMonitor; dbPath: string } {
  const feishuDir = makeTempDir('am-feishu-lc-');
  const dataDir = path.join(feishuDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'feishu_agent.db');

  fs.writeFileSync(
    path.join(feishuDir, 'config.yaml'),
    `
app:
  db_path: "./data/feishu_agent.db"
workspaces:
  default: "notes"
  items:
    notes:
      path: "${feishuDir}"
      description: "Notes"
agy:
  binary: "agy"
`
  );

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE chat_sessions (
      chat_id TEXT PRIMARY KEY,
      workspace_name TEXT NOT NULL,
      doc_alias TEXT NOT NULL,
      agy_conversation_id TEXT,
      model_override TEXT,
      updated_at TEXT NOT NULL,
      auto_approve_mode TEXT,
      account_override TEXT
    );
    CREATE TABLE active_turns (
      turn_token TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      requester_open_id TEXT NOT NULL,
      workspace_name TEXT NOT NULL,
      doc_alias TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE pending_approvals (
      approval_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      requester_open_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      doc_label TEXT NOT NULL,
      summary TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE goal_tasks (
      goal_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      task_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      goal_prompt TEXT NOT NULL,
      iteration_count INTEGER NOT NULL DEFAULT 0,
      max_iterations INTEGER NOT NULL DEFAULT 0,
      interval_seconds INTEGER NOT NULL DEFAULT 60,
      last_run_at TEXT,
      next_run_at TEXT,
      last_summary TEXT
    );
  `);

  const insertSession = db.prepare(`
    INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertTurn = db.prepare(`
    INSERT INTO active_turns (turn_token, chat_id, requester_open_id, workspace_name, doc_alias, created_at, expires_at)
    VALUES (?, ?, 'ou_1', ?, '', ?, ?)
  `);

  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    const iso = new Date(s.updatedAtMs).toISOString();
    insertSession.run(s.chatId, s.workspaceName ?? 'notes', '', s.convId, iso);
    if (s.isActiveTurn) {
      insertTurn.run(
        `turn-${i}`,
        s.chatId,
        s.workspaceName ?? 'notes',
        iso,
        new Date(Date.now() + 3_600_000).toISOString()
      );
    }
  }
  db.close();

  const feishuMonitor = new FeishuAgentMonitor({
    feishuDir,
    agyBaseDir: makeTempDir('am-feishu-agy-'),
  });
  return { feishuDir, feishuMonitor, dbPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe('Shared Antigravity App helpers & evaluateConversationArchive', () => {
  it('exposes Antigravity App virtual session & pane ID helpers and persistent source classification', () => {
    expect(isVirtualSessionId(ANTIGRAVITY_APP_SESSION_ID)).toBe(true);
    expect(isVirtualSessionName(ANTIGRAVITY_APP_SESSION_NAME)).toBe(true);

    const paneId = makeAntigravityAppPaneId('b7346073-1234-5678-9abc-def012345678');
    expect(paneId).toBe('agyapp:b7346073-1234-5678-9abc-def012345678');
    expect(isAntigravityAppPaneId(paneId)).toBe(true);
    expect(parseAntigravityAppPaneId(paneId)).toEqual({
      conversationId: 'b7346073-1234-5678-9abc-def012345678',
    });
    expect(isAntigravityAppPaneId('agyapp:../evil')).toBe(false);
    expect(isAntigravityAppPaneId('feishu:abc123')).toBe(false);

    expect(isPersistentConversationSource('feishu')).toBe(true);
    expect(isPersistentConversationSource('antigravity_app')).toBe(true);
    expect(isPersistentConversationSource('tmux')).toBe(false);
    expect(isPersistentConversationSource('kitty')).toBe(false);
    expect(isPersistentConversationSource('standalone')).toBe(false);
    expect(isPersistentConversationSource(undefined)).toBe(false);
  });

  it('auto-archives stale persistent conversations, respects retentionDays=0, and keeps archivedAt deterministic across polls', () => {
    const now = 1_760_000_000_000;
    const oldTs = now - 10 * DAY_MS;

    // Stale Feishu chat (>7d)
    const stale1 = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: oldTs,
      retentionDays: 7,
      now,
    });
    expect(stale1).toEqual({
      archived: true,
      archiveReason: 'stale',
      archivedAt: oldTs + 7 * DAY_MS,
      shouldClearPersistedArchive: false,
    });

    // Next poll 2s later produces the exact same archivedAt (0-byte snapshot_delta churn)
    const stale2 = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: oldTs,
      retentionDays: 7,
      now: now + 2000,
    });
    expect(stale2.archivedAt).toBe(stale1.archivedAt);

    // Uses max(lastCompletedAt, latestReplyCapturedAt, lastActivityAt, lastPromptAt)
    const recentReply = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: oldTs,
      latestReplyCapturedAt: now - 2 * DAY_MS,
      retentionDays: 7,
      now,
    });
    expect(recentReply.archived).toBe(false);

    // retentionDays = 0 disables auto-archive
    const neverAuto = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: oldTs,
      retentionDays: 0,
      now,
    });
    expect(neverAuto.archived).toBe(false);

    // Non-persistent tmux/kitty/standalone sources never auto-archive
    for (const sk of ['tmux', 'kitty', 'standalone'] as const) {
      const res = evaluateConversationArchive({
        sourceKind: sk,
        status: 'idle',
        pinned: false,
        lastActivityAt: oldTs,
        retentionDays: 1,
        now,
      });
      expect(res.archived).toBe(false);
    }
  });

  it('exempts live, pinned, and isOpenInApp panes and handles auto-wake, unarchivedAt grace, and isArchivedInApp default', () => {
    const now = 1_760_000_000_000;
    const oldTs = now - 20 * DAY_MS;

    // Live exemptions (running, needs_attention, monitoring, active goalProgress) auto-wake manual archive
    for (const livePatch of [
      { status: 'running' as const },
      { status: 'needs_attention' as const },
      { status: 'monitoring' as const },
      { status: 'idle' as const, goalProgress: { active: true } },
    ]) {
      const res = evaluateConversationArchive({
        sourceKind: 'feishu',
        pinned: false,
        lastActivityAt: oldTs,
        persistedArchivedAt: now - 60_000,
        retentionDays: 7,
        now,
        ...livePatch,
      });
      expect(res).toEqual({
        archived: false,
        archiveReason: null,
        archivedAt: null,
        shouldClearPersistedArchive: true,
      });
    }

    // Pinned exemption wins over stale, manual archive, and isArchivedInApp
    const pinnedRes = evaluateConversationArchive({
      sourceKind: 'antigravity_app',
      status: 'idle',
      pinned: true,
      lastActivityAt: oldTs,
      persistedArchivedAt: now - 60_000,
      isArchivedInApp: true,
      retentionDays: 7,
      now,
    });
    expect(pinnedRes).toEqual({
      archived: false,
      archiveReason: null,
      archivedAt: null,
      shouldClearPersistedArchive: true,
    });

    // Auto-wake on realActivityTs > archivedAt + 1000, but NOT within <= 1000ms
    const archiveTs = now - 10_000;
    const withinGrace = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: archiveTs + 1000,
      persistedArchivedAt: archiveTs,
      retentionDays: 7,
      now,
    });
    expect(withinGrace.archived).toBe(true);
    expect(withinGrace.archiveReason).toBe('manual');
    expect(withinGrace.shouldClearPersistedArchive).toBe(false);

    const woken = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: archiveTs + 1001,
      persistedArchivedAt: archiveTs,
      retentionDays: 7,
      now,
    });
    expect(woken).toEqual({
      archived: false,
      archiveReason: null,
      archivedAt: null,
      shouldClearPersistedArchive: true,
    });

    // Restore grace window (persistedUnarchivedAt) keeps stale chat active for retentionDays
    const restored = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: oldTs,
      persistedUnarchivedAt: now - 2 * DAY_MS,
      retentionDays: 7,
      now,
    });
    expect(restored.archived).toBe(false);

    // Once unarchivedAt also exceeds retentionDays, re-archives as stale
    const graceExpired = evaluateConversationArchive({
      sourceKind: 'feishu',
      status: 'idle',
      pinned: false,
      lastActivityAt: oldTs,
      persistedUnarchivedAt: now - 8 * DAY_MS,
      retentionDays: 7,
      now,
    });
    expect(graceExpired.archived).toBe(true);
    expect(graceExpired.archiveReason).toBe('stale');

    // Antigravity App: isOpenInApp exempts from stale auto-archive & isArchivedInApp
    const openInApp = evaluateConversationArchive({
      sourceKind: 'antigravity_app',
      status: 'idle',
      pinned: false,
      lastActivityAt: oldTs,
      isOpenInApp: true,
      isArchivedInApp: true,
      retentionDays: 7,
      now,
    });
    expect(openInApp.archived).toBe(false);

    // Antigravity App: isArchivedInApp defaults to archived even if recent & retentionDays = 0
    const archivedInApp = evaluateConversationArchive({
      sourceKind: 'antigravity_app',
      status: 'idle',
      pinned: false,
      lastActivityAt: now - 1000,
      isArchivedInApp: true,
      retentionDays: 0,
      now,
    });
    expect(archivedInApp.archived).toBe(true);
    expect(archivedInApp.archiveReason).toBe('manual');

    // Manually restoring an isArchivedInApp conversation overrides default
    const restoredApp = evaluateConversationArchive({
      sourceKind: 'antigravity_app',
      status: 'idle',
      pinned: false,
      lastActivityAt: now - 1000,
      isArchivedInApp: true,
      persistedUnarchivedAt: now - 500,
      retentionDays: 7,
      now,
    });
    expect(restoredApp.archived).toBe(false);
  });
});

describe('AppDatabase archive schema migration & persistence', () => {
  it('migrates legacy pane_state schema idempotently and persists archive/pin/wake/settings cleanly', () => {
    const dir = makeTempDir('am-db-mig-');
    const dbPath = path.join(dir, 'agent-monitor.db');

    // Create a legacy pre-migration DB missing last_prompt_at, archived_at, unarchived_at
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE pane_state (
        pane_key TEXT PRIMARY KEY,
        unread INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        custom_alias TEXT,
        last_completed_at INTEGER,
        last_read_at INTEGER,
        last_reply_json TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO pane_state (pane_key, unread, pinned, custom_alias, updated_at)
      VALUES ('local::feishu:old1', 1, 1, 'Keep Alias', 1000);
    `);
    legacy.close();

    // Open with AppDatabase (runs idempotent migrations)
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });
    try {
      const migrated = db.getPaneState('local::feishu:old1');
      expect(migrated).not.toBeNull();
      expect(migrated?.customAlias).toBe('Keep Alias');
      expect(migrated?.pinned).toBe(true);
      expect(migrated?.unread).toBe(true);
      expect(migrated?.archivedAt).toBeNull();
      expect(migrated?.unarchivedAt).toBeNull();

      // Archiving clears pinned & unread, sets archivedAt & lastReadAt, clears unarchivedAt
      const t1 = 1_760_000_001_000;
      const archivedState = db.setPaneArchived('local::feishu:old1', true, t1);
      expect(archivedState.archivedAt).toBe(t1);
      expect(archivedState.unarchivedAt).toBeNull();
      expect(archivedState.pinned).toBe(false);
      expect(archivedState.unread).toBe(false);
      expect(archivedState.lastReadAt).toBe(t1);
      expect(archivedState.customAlias).toBe('Keep Alias');

      // Normal upsertPaneState preserves archivedAt without clobbering
      db.upsertPaneState('local::feishu:old1', { customAlias: 'Updated Alias' }, t1 + 100);
      expect(db.getPaneState('local::feishu:old1')?.archivedAt).toBe(t1);

      // Pinning clears archived_at
      const pinnedAgain = db.setPanePinned('local::feishu:old1', true, t1 + 200);
      expect(pinnedAgain.pinned).toBe(true);
      expect(pinnedAgain.archivedAt).toBeNull();

      // Re-archive then wake clears archived_at
      db.setPaneArchived('local::feishu:old1', true, t1 + 300);
      const woken = db.clearPaneArchivedOnWake('local::feishu:old1', t1 + 400);
      expect(woken?.archivedAt).toBeNull();

      // Restoring sets unarchived_at and clears archived_at
      db.setPaneArchived('local::feishu:old1', true, t1 + 500);
      const restored = db.setPaneArchived('local::feishu:old1', false, t1 + 600);
      expect(restored.archivedAt).toBeNull();
      expect(restored.unarchivedAt).toBe(t1 + 600);

      // Batch archiveStalePanes defensively skips pinned rows
      db.setPanePinned('local::feishu:pinned1', true, t1);
      const batch = db.archiveStalePanes(['local::feishu:pinned1', 'local::feishu:stale1'], t1 + 700);
      expect(batch).toEqual(['local::feishu:stale1']);
      expect(db.getPaneState('local::feishu:pinned1')?.archivedAt).toBeNull();
      expect(db.getPaneState('local::feishu:stale1')?.archivedAt).toBe(t1 + 700);

      // Settings default & clamping for conversationRetentionDays
      expect(db.getSettings().conversationRetentionDays).toBe(DEFAULT_CONVERSATION_RETENTION_DAYS);
      expect(db.updateSettings({ conversationRetentionDays: 0 }).conversationRetentionDays).toBe(0);
      expect(db.updateSettings({ conversationRetentionDays: 999 }).conversationRetentionDays).toBe(365);
      expect(db.updateSettings({ conversationRetentionDays: -5 }).conversationRetentionDays).toBe(0);
      expect(db.updateSettings({ conversationRetentionDays: 14 }).conversationRetentionDays).toBe(14);
    } finally {
      db.close();
    }

    // Re-opening a second time is strictly idempotent
    const db2 = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });
    expect(db2.getSettings().conversationRetentionDays).toBe(14);
    db2.close();
  });
});

describe('State machine & snapshot-delta archived exclusions and parity', () => {
  it('excludes archived panes from HostStats, SessionTrees, buildHostSessionTrees, and AttentionQueue while preserving win.panes', () => {
    const activeUnread = makePaneInfo({
      paneId: 'feishu:a1',
      paneIndex: 1,
      status: 'completed',
      unread: true,
    });
    const activeAttention = makePaneInfo({
      paneId: 'feishu:a2',
      paneIndex: 2,
      status: 'needs_attention',
      unread: false,
    });
    const archivedUnread = makePaneInfo({
      paneId: 'feishu:arch1',
      paneIndex: 3,
      status: 'completed',
      unread: true,
      pinned: true,
      archived: true,
      archiveReason: 'stale',
      archivedAt: 1_700_000_000_000,
    });
    const archivedAttention = makePaneInfo({
      paneId: 'feishu:arch2',
      paneIndex: 4,
      status: 'needs_attention',
      archived: true,
      archiveReason: 'manual',
      archivedAt: 1_700_000_000_000,
    });

    const panes = [activeUnread, activeAttention, archivedUnread, archivedAttention];

    const stats = computeHostStats(panes);
    expect(stats).toEqual({
      totalPanes: 2,
      agentPanes: 2,
      needsAttention: 1,
      unreadCompleted: 1,
      running: 0,
      monitoring: 0,
      archivedPanes: 2,
    });

    const sessions = buildSessionTrees(
      panes,
      new Map([['$feishu-agent', true]]),
      new Map([['@feishu-agent', false]])
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0].totalPaneCount).toBe(2);
    expect(sessions[0].agentPaneCount).toBe(2);
    expect(sessions[0].unreadCount).toBe(1);
    expect(sessions[0].attentionCount).toBe(1);
    expect(sessions[0].archivedCount).toBe(2);
    expect(sessions[0].windows[0].panes).toHaveLength(4);
    expect(sessions[0].windows[0].archivedCount).toBe(2);
    expect(sessions[0].windows[0].agentPaneCount).toBe(2);

    const queue = buildAttentionQueue(panes);
    expect(queue.map((q) => q.paneKey)).toEqual([activeAttention.key, activeUnread.key]);

    // Verify normalizeSnapshot -> materializeSnapshot (buildHostSessionTrees) produces exact parity!
    const snapshot: MonitorSnapshot = assembleSnapshot(
      [
        {
          host: {
            id: 'local',
            name: '本机',
            type: 'local',
            enabled: true,
            isLocal: true,
            order: 0,
            connectionState: 'connected',
            lastSeenAt: 1_700_000_000_000,
            latencyMs: 2,
            errorMessage: null,
            stats,
          },
          sessions,
        },
      ],
      1_700_000_000_000
    );

    const norm = normalizeSnapshot(snapshot, { stripFullReplyText: false });
    const rebuilt = materializeSnapshot(norm);
    expect(rebuilt).toEqual(snapshot);
  });
});

describe('MonitorEngine Feishu lifecycle & REST API routes', () => {
  it('replaces the 24 hard-cap with unified archive lifecycle, preserves pinned chats, auto-wakes, and serves archive/settings APIs behind auth guard', async () => {
    const now = Date.now();
    const sessions = [];
    // 28 recent sessions (<3d) + 3 stale sessions (>10d), one of which will be pinned, plus 1 live active turn
    for (let i = 0; i < 28; i++) {
      sessions.push({
        chatId: `oc_recent::thread::${i}`,
        convId: `11111111-0000-0000-0000-${String(i).padStart(12, '0')}`,
        updatedAtMs: now - (i + 1) * 3600_000,
      });
    }
    sessions.push({
      chatId: 'oc_stale::thread::pinned',
      convId: '22222222-0000-0000-0000-000000000001',
      updatedAtMs: now - 15 * DAY_MS,
    });
    sessions.push({
      chatId: 'oc_stale::thread::old1',
      convId: '22222222-0000-0000-0000-000000000002',
      updatedAtMs: now - 12 * DAY_MS,
    });
    sessions.push({
      chatId: 'oc_stale::thread::live',
      convId: '22222222-0000-0000-0000-000000000003',
      updatedAtMs: now - 14 * DAY_MS,
      isActiveTurn: true,
    });

    const { feishuMonitor, dbPath } = setupMockFeishuEnv(sessions);
    const dir = makeTempDir('am-api-lc-');
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });

    const pinnedPaneKey = makePaneKey('local', makeFeishuPaneId('oc_stale::thread::pinned'));
    const oldPaneKey = makePaneKey('local', makeFeishuPaneId('oc_stale::thread::old1'));
    const livePaneKey = makePaneKey('local', makeFeishuPaneId('oc_stale::thread::live'));
    const recent0Key = makePaneKey('local', makeFeishuPaneId('oc_recent::thread::0'));

    // Pre-pin the 15-day-old session so it must NEVER be dropped or archived
    db.setPanePinned(pinnedPaneKey, true);

    const auth = new AuthService({ dataDir: dir, envPassword: 'secret' });
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createFakeDriver([
        {
          sessionId: '$1',
          sessionName: 'work',
          sessionAttached: true,
          windowId: '@1',
          windowIndex: 1,
          windowName: 'shell',
          windowActive: true,
          paneId: '%1',
          paneIndex: 0,
          width: 120,
          height: 40,
          active: true,
          dead: false,
          currentCommand: 'zsh',
          paneTitle: 'zsh',
          currentPath: '/tmp',
          pid: 1001,
        },
      ]),
      agyEnricher: new AgyEnricher(makeTempDir('am-agy-isolated-')),
      feishuMonitor,
    });

    await monitor.pollHost('local');

    const { app, cleanupWs } = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'secret',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-web-dist'),
      },
      auth,
      monitor,
    });

    try {
      // 1. All 31 Feishu chats retained (no 24-cap drop!)
      const snap0 = monitor.getSnapshot();
      const feishuSess = snap0.trees[0].sessions.find((s) => s.sessionId === '$feishu-agent')!;
      expect(feishuSess.windows[0].panes).toHaveLength(31);
      // 28 recent + 1 pinned (15d old) + 1 live = 30 active; 1 stale (12d old) = archived!
      expect(feishuSess.totalPaneCount).toBe(30);
      expect(feishuSess.archivedCount).toBe(1);
      expect(monitor.getPane(pinnedPaneKey)?.archived).toBeUndefined();
      expect(monitor.getPane(livePaneKey)?.archived).toBeUndefined();
      expect(monitor.getPane(oldPaneKey)?.archived).toBe(true);
      expect(monitor.getPane(oldPaneKey)?.archiveReason).toBe('stale');

      // 2. Auth guard blocks all new routes without session cookie
      const unauth1 = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(recent0Key)}/archive`,
        payload: { archived: true },
      });
      expect(unauth1.statusCode).toBe(401);

      const unauth2 = await app.inject({
        method: 'POST',
        url: '/api/panes/archive-stale',
        payload: { olderThanDays: 1 },
      });
      expect(unauth2.statusCode).toBe(401);

      const unauth3 = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        payload: { conversationRetentionDays: 30 },
      });
      expect(unauth3.statusCode).toBe(401);

      // Login
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'secret' },
      });
      expect(loginRes.statusCode).toBe(200);
      const cookie = String(loginRes.headers['set-cookie']).split(';')[0];

      // 3. Manual archive via POST /api/panes/:paneKey/archive
      const archRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(recent0Key)}/archive`,
        headers: { cookie },
        payload: { archived: true },
      });
      expect(archRes.statusCode).toBe(200);
      expect(archRes.json().archived).toBe(true);
      expect(archRes.json().archiveReason).toBe('manual');

      // 4. Auto-wake: simulate newer activity > archivedAt + 1000 in Feishu DB
      const wakeTs = Date.now() + 5000;
      const fdb = new Database(dbPath);
      fdb
        .prepare('UPDATE chat_sessions SET updated_at = ? WHERE chat_id = ?')
        .run(new Date(wakeTs).toISOString(), 'oc_recent::thread::0');
      fdb.close();
      await monitor.pollHost('local');
      expect(monitor.getPane(recent0Key)?.archived).toBeUndefined();
      expect(db.getPaneState(recent0Key)?.archivedAt).toBeNull();

      // 5. Restore stale pane via POST /api/panes/:paneKey/archive { archived: false }
      const restoreRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(oldPaneKey)}/archive`,
        headers: { cookie },
        payload: { archived: false },
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json().archived).toBeUndefined();
      // Stays active across next poll thanks to unarchivedAt grace window
      await monitor.pollHost('local');
      expect(monitor.getPane(oldPaneKey)?.archived).toBeUndefined();

      // 6. Pinning a manually archived pane immediately un-archives it
      await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(oldPaneKey)}/archive`,
        headers: { cookie },
        payload: { archived: true },
      });
      expect(monitor.getPane(oldPaneKey)?.archived).toBe(true);

      const pinRestore = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(oldPaneKey)}/pin`,
        headers: { cookie },
        payload: { pinned: true },
      });
      expect(pinRestore.statusCode).toBe(200);
      expect(pinRestore.json().pinned).toBe(true);
      expect(pinRestore.json().archived).toBeUndefined();

      // Unpin it again so we can test settings retention & archive-stale
      await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(oldPaneKey)}/pin`,
        headers: { cookie },
        payload: { pinned: false },
      });

      // 7. PATCH /api/settings validation & immediate snapshot recompute
      const badSettings = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: { cookie },
        payload: { conversationRetentionDays: 400 },
      });
      expect(badSettings.statusCode).toBe(400);

      // Lower retention to 1 day -> older recent chats (25h..28h old) immediately auto-archive
      const set1Day = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: { cookie },
        payload: { conversationRetentionDays: 1 },
      });
      expect(set1Day.statusCode).toBe(200);
      expect(set1Day.json().conversationRetentionDays).toBe(1);
      expect(
        monitor.getPane(makePaneKey('local', makeFeishuPaneId('oc_recent::thread::27')))?.archived
      ).toBe(true);

      // Raise retention to 0 (never auto-archive) -> stale ones immediately become active again
      const setNever = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers: { cookie },
        payload: { conversationRetentionDays: 0 },
      });
      expect(setNever.statusCode).toBe(200);
      expect(
        monitor.getPane(makePaneKey('local', makeFeishuPaneId('oc_recent::thread::27')))?.archived
      ).toBeUndefined();

      // 8. POST /api/panes/archive-stale { olderThanDays: 0, sourceKind: 'feishu' }
      // Archives all currently idle unpinned Feishu panes, skipping live, pinned, and tmux panes!
      const batchRes = await app.inject({
        method: 'POST',
        url: '/api/panes/archive-stale',
        headers: { cookie },
        payload: { olderThanDays: 0, sourceKind: 'feishu' },
      });
      expect(batchRes.statusCode).toBe(200);
      const batchJson = batchRes.json();
      expect(batchJson.ok).toBe(true);
      expect(batchJson.archivedCount).toBe(29); // 28 recent + 1 unpinned old1; skips pinned & live!
      expect(batchJson.archivedKeys).not.toContain(pinnedPaneKey);
      expect(batchJson.archivedKeys).not.toContain(livePaneKey);
      expect(batchJson.archivedKeys).not.toContain('local::%1');
      expect(monitor.getPane('local::%1')?.archived).toBeUndefined();
      expect(monitor.getPane(pinnedPaneKey)?.archived).toBeUndefined();
      expect(monitor.getPane(livePaneKey)?.archived).toBeUndefined();
    } finally {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    }
  });

  it('integrates AntigravityAppMonitor into $antigravity-app windows, enforces read-only guards, honors isOpenInApp/isArchivedInApp, and serves transcript endpoint behind auth guard', async () => {
    const now = Date.now();
    const appBaseDir = makeTempDir('am-agyapp-base-');
    const brainDir = path.join(appBaseDir, 'brain');
    const convDir = path.join(appBaseDir, 'conversations');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(convDir, { recursive: true });

    const convOpenOld = 'aaaaaaaa-1111-2222-3333-000000000001';
    const convArchivedInApp = 'aaaaaaaa-1111-2222-3333-000000000002';
    const convActiveProj = 'aaaaaaaa-1111-2222-3333-000000000003';
    const convClaimedByTmux = 'aaaaaaaa-1111-2222-3333-000000000004';
    const convIdleStale = 'aaaaaaaa-1111-2222-3333-000000000005';

    // Write real temp Antigravity App SQLite + transcript_full.jsonl for end-to-end AntigravityAppMonitor verification
    const agyDb = new Database(path.join(appBaseDir, 'conversation_summaries.db'));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        status TEXT,
        not_fully_idle INTEGER DEFAULT 0,
        step_count INTEGER DEFAULT 0,
        last_modified_time TEXT,
        last_user_input_time TEXT,
        workspace_uris TEXT,
        project_id TEXT,
        app_data_dir TEXT,
        source TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER DEFAULT 0,
        killed INTEGER DEFAULT 0
      );
      CREATE TABLE conversations_fts (
        conversation_id TEXT,
        chunk_index INTEGER,
        project TEXT,
        workspace TEXT,
        archived INTEGER,
        title TEXT
      );
    `);

    const insConv = agyDb.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, status, not_fully_idle, step_count,
        last_modified_time, last_user_input_time, workspace_uris, project_id,
        app_data_dir, source, parent_conversation_id, nesting_depth, killed
      ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'antigravity', '', '', 0, 0)
    `);
    const insFts = agyDb.prepare(`
      INSERT INTO conversations_fts (conversation_id, chunk_index, project, workspace, archived, title)
      VALUES (?, -1, ?, ?, ?, ?)
    `);

    const rows = [
      {
        id: convOpenOld,
        title: 'Old Open Tab',
        project: 'rss2027',
        ws: '/home/dev/rss2027',
        archived: 0,
        ts: now - 20 * DAY_MS,
      },
      {
        id: convArchivedInApp,
        title: 'Natively Archived Chat',
        project: 'rss2027',
        ws: '/home/dev/rss2027',
        archived: 1,
        ts: now - 3600_000,
      },
      {
        id: convActiveProj,
        title: 'Workspace Basename Grouped',
        project: '',
        ws: '/home/dev/my-robotics-repo',
        archived: 0,
        ts: now - 2 * 3600_000,
      },
      {
        id: convClaimedByTmux,
        title: 'Claimed By Tmux Should Be Deduped',
        project: 'rss2027',
        ws: '/home/dev/rss2027',
        archived: 0,
        ts: now - 1000,
      },
      {
        id: convIdleStale,
        title: 'Idle Stale Fallback Default',
        project: '',
        ws: '',
        archived: 0,
        ts: now - 15 * DAY_MS,
      },
    ];

    for (const r of rows) {
      const iso = new Date(r.ts).toISOString();
      const uris = r.ws ? JSON.stringify([`file://${r.ws}`]) : '';
      insConv.run(r.id, r.title, r.title, 'CASCADE_RUN_STATUS_IDLE', 4, iso, iso, uris, r.project || '');
      insFts.run(r.id, r.project, r.project, r.archived, r.title);
      fs.writeFileSync(path.join(convDir, `${r.id}.db`), '');
      const logsDir = path.join(brainDir, r.id, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            created_at: iso,
            content: `Prompt for ${r.title}`,
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: iso,
            model: 'gemini-4-neon-xhigh',
            content: `Full reply for ${r.title}`,
          }),
        ].join('\n') + '\n'
      );
    }
    agyDb.close();

    // Wrap real AntigravityAppMonitor to inject deterministic isOpenInApp=true on convOpenOld without touching real /proc
    const realAppMonitor = new AntigravityAppMonitor({
      baseDir: appBaseDir,
      procRoot: path.join(appBaseDir, 'nonexistent-proc'),
    });
    const wrappedAppMonitor: AntigravityAppMonitorLike = {
      isAvailable: () => realAppMonitor.isAvailable(),
      listSessions: (excludeIds) =>
        realAppMonitor.listSessions(excludeIds).map((s: AntigravityAppSession) =>
          s.conversationId === convOpenOld
            ? {
                ...s,
                isAppRunning: true,
                isOpenInApp: true,
                meta: { ...s.meta, isAppRunning: true, isOpenInApp: true },
              }
            : {
                ...s,
                isAppRunning: true,
                meta: { ...s.meta, isAppRunning: true },
              }
        ),
      getTranscript: (id, opts) => realAppMonitor.getTranscript(id, opts),
      close: () => realAppMonitor.close(),
    };

    const dir = makeTempDir('am-agyapp-api-');
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });
    const auth = new AuthService({ dataDir: dir, envPassword: 'secret' });
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: createFakeDriver([
        {
          sessionId: '$1',
          sessionName: 'cli',
          sessionAttached: true,
          windowId: '@1',
          windowIndex: 1,
          windowName: 'agy',
          windowActive: true,
          paneId: '%9',
          paneIndex: 0,
          width: 120,
          height: 40,
          active: true,
          dead: false,
          currentCommand: 'agy',
          paneTitle: `agy --conversation=${convClaimedByTmux}`,
          currentPath: '/home/dev/rss2027',
          pid: 999998,
        },
      ]),
      agyEnricher: new AgyEnricher(makeTempDir('am-agy-isolated2-')),
      feishuMonitor: null,
      antigravityAppMonitor: wrappedAppMonitor,
    });

    await monitor.pollHost('local');

    const { app, cleanupWs } = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'secret',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-web-dist'),
      },
      auth,
      monitor,
    });

    try {
      const openKey = makePaneKey('local', makeAntigravityAppPaneId(convOpenOld));
      const archivedInAppKey = makePaneKey('local', makeAntigravityAppPaneId(convArchivedInApp));
      const activeProjKey = makePaneKey('local', makeAntigravityAppPaneId(convActiveProj));
      const claimedKey = makePaneKey('local', makeAntigravityAppPaneId(convClaimedByTmux));
      const idleStaleKey = makePaneKey('local', makeAntigravityAppPaneId(convIdleStale));

      // Defense-in-depth dedup: conversation already claimed by tmux is excluded from $antigravity-app
      expect(monitor.getPane(claimedKey)).toBeNull();

      // Virtual $antigravity-app session grouped into windows by projectName || basename(workspacePath) || 'default'
      const snap = monitor.getSnapshot();
      const appSess = snap.trees[0].sessions.find(
        (s) => s.sessionId === ANTIGRAVITY_APP_SESSION_ID
      )!;
      expect(appSess).toBeDefined();
      expect(appSess.sessionName).toBe(ANTIGRAVITY_APP_SESSION_NAME);
      expect(appSess.windows.map((w) => w.windowName).sort()).toEqual([
        'default',
        'my-robotics-repo',
        'rss2027',
      ]);
      // Active count: openOld (exempt via isOpenInApp!) + activeProj = 2; Archived: archivedInApp + idleStale = 2
      expect(appSess.totalPaneCount).toBe(2);
      expect(appSess.archivedCount).toBe(2);

      expect(monitor.getPane(openKey)?.archived).toBeUndefined();
      expect(monitor.getPane(openKey)?.antigravityAppMeta?.isOpenInApp).toBe(true);
      expect(monitor.getPane(openKey)?.antigravityAppMeta?.canSendInput).toBe(false);
      expect(monitor.getPane(archivedInAppKey)?.archived).toBe(true);
      expect(monitor.getPane(archivedInAppKey)?.antigravityAppMeta?.isArchivedInApp).toBe(true);
      expect(monitor.getPane(activeProjKey)?.archived).toBeUndefined();
      expect(monitor.getPane(idleStaleKey)?.archived).toBe(true);
      expect(monitor.getPane(idleStaleKey)?.archiveReason).toBe('stale');

      // Read-only guards reject capture/input/kill/stream/rename/newWindow cleanly
      await expect(monitor.capturePane(activeProjKey)).rejects.toThrow(/Antigravity App/);
      await expect(monitor.sendText(activeProjKey, 'hi')).rejects.toThrow(/只读/);
      await expect(monitor.sendKey(activeProjKey, 'Enter')).rejects.toThrow(/只读/);
      await expect(monitor.sendRawInput(activeProjKey, 'x')).rejects.toThrow(/unsupported/i);
      await expect(monitor.killPane(activeProjKey)).rejects.toThrow(/只读/);
      expect(monitor.getPaneTermStreamDriver(activeProjKey).ok).toBe(false);
      await expect(
        monitor.renameSession({
          hostId: 'local',
          sessionName: ANTIGRAVITY_APP_SESSION_NAME,
          newSessionName: 'foo',
        })
      ).rejects.toThrow(/虚拟分组/);
      await expect(
        monitor.newWindow({
          hostId: 'local',
          sessionName: ANTIGRAVITY_APP_SESSION_NAME,
        })
      ).rejects.toThrow(/虚拟分组/);

      // Transcript endpoint requires auth
      const unauthTranscript = await app.inject({
        method: 'GET',
        url: `/api/antigravity-app/sessions/${encodeURIComponent(activeProjKey)}/transcript`,
      });
      expect(unauthTranscript.statusCode).toBe(401);

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'secret' },
      });
      const cookie = String(loginRes.headers['set-cookie']).split(';')[0];

      // Authenticated transcript fetch + ETag 304 support
      const trRes = await app.inject({
        method: 'GET',
        url: `/api/antigravity-app/sessions/${encodeURIComponent(activeProjKey)}/transcript`,
        headers: { cookie },
      });
      expect(trRes.statusCode).toBe(200);
      const trBody = trRes.json();
      expect(trBody.paneKey).toBe(activeProjKey);
      expect(trBody.conversationId).toBe(convActiveProj);
      expect(trBody.canSendInput).toBe(false);
      expect(trBody.turns).toHaveLength(1);
      expect(trBody.turns[0].assistantReply).toBe('Full reply for Workspace Basename Grouped');
      expect(trBody.antigravityAppMeta?.canSendInput).toBe(false);

      const etag = trRes.headers.etag;
      expect(etag).toBeTruthy();
      const trNotModified = await app.inject({
        method: 'GET',
        url: `/api/antigravity-app/sessions/${encodeURIComponent(activeProjKey)}/transcript`,
        headers: { cookie, 'if-none-match': String(etag) },
      });
      expect(trNotModified.statusCode).toBe(304);

      // Invalid / unknown paneKey returns 404
      const missingTr = await app.inject({
        method: 'GET',
        url: `/api/antigravity-app/sessions/${encodeURIComponent('local::agyapp:nonexistent')}/transcript`,
        headers: { cookie },
      });
      expect(missingTr.statusCode).toBe(404);

      // Batch archive-stale { olderThanDays: 0, sourceKind: 'antigravity_app' } skips open-in-App tab!
      const batchApp = await app.inject({
        method: 'POST',
        url: '/api/panes/archive-stale',
        headers: { cookie },
        payload: { olderThanDays: 0, sourceKind: 'antigravity_app' },
      });
      expect(batchApp.statusCode).toBe(200);
      expect(batchApp.json().archivedKeys).toEqual([activeProjKey]);
      expect(monitor.getPane(openKey)?.archived).toBeUndefined();

      // Restoring an isArchivedInApp conversation overrides native App archived default
      const restoreNative = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent(archivedInAppKey)}/archive`,
        headers: { cookie },
        payload: { archived: false },
      });
      expect(restoreNative.statusCode).toBe(200);
      expect(restoreNative.json().archived).toBeUndefined();
      await monitor.pollHost('local');
      expect(monitor.getPane(archivedInAppKey)?.archived).toBeUndefined();
    } finally {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    }
  });
});

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { AppDatabase } from '../db.js';
import { LocalTmuxDriver } from '../drivers/local-tmux.js';
import { delay } from '../drivers/tmux-parser.js';
import type { RawTmuxPane } from '../drivers/types.js';
import { evaluatePaneTransition } from '../engine/state-machine.js';
import {
  detectAgentAsync,
  invalidateAgentDetectionCache,
} from '../enrichment/agent-detector.js';
import { AgyEnricher } from '../enrichment/agy-enricher.js';
import { AntigravityAppMonitor } from '../enrichment/antigravity-app.js';
import { StandaloneAgentMonitor } from '../enrichment/standalone-agent.js';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRawPane(overrides: Partial<RawTmuxPane> = {}): RawTmuxPane {
  return {
    sessionId: '$1',
    sessionName: 'dev',
    sessionAttached: true,
    windowId: '@1',
    windowIndex: 1,
    windowName: 'main',
    windowActive: true,
    paneId: '%1',
    paneIndex: 1,
    width: 120,
    height: 40,
    windowPaneCount: 1,
    windowZoomed: false,
    active: true,
    dead: false,
    currentCommand: 'agy',
    paneTitle: 'Test Pane',
    currentPath: '/tmp',
    pid: 0,
    ...overrides,
  };
}

describe('Polling performance caches & non-blocking scanners', () => {
  it('keeps AppDatabase pane_state write-through cache coherent across all mutations', () => {
    const dir = makeTempDir('am-db-cache-');
    try {
      const db = new AppDatabase({
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
      });

      const host = db.createHost({ name: 'gpu1', sshHost: 'gpu1' });
      const remoteKey = `${host.id}::%1`;
      const localKey = 'local::%2';

      db.upsertPaneState(localKey, {
        unread: true,
        monitoringReplyUnread: true,
        pinned: true,
        customAlias: 'Alpha',
        lastCompletedAt: 1000,
        latestReply: {
          format: 'markdown',
          preview: 'Done',
          fullText: 'All done',
          capturedAt: 1000,
        },
      }, 1000);
      db.upsertPaneState(remoteKey, { unread: true, lastCompletedAt: 2000 }, 2000);

      // Mutating caller's map copy must not corrupt internal cache
      const snap1 = db.getAllPaneStates();
      expect(snap1.size).toBe(2);
      snap1.delete(localKey);
      expect(db.getPaneState(localKey)?.customAlias).toBe('Alpha');

      // markAllRead scoped to local leaves remote unread
      expect(db.markAllRead('local')).toBe(1);
      expect(db.getPaneState(localKey)?.unread).toBe(false);
      expect(db.getPaneState(localKey)?.monitoringReplyUnread).toBe(false);
      expect(db.getPaneState(remoteKey)?.unread).toBe(true);

      // Archive + wake clears archivedAt in cache and SQLite
      db.setPaneArchived(localKey, true, 3000);
      expect(db.getPaneState(localKey)?.archivedAt).toBe(3000);
      db.clearPaneArchivedOnWake(localKey, 3500);
      expect(db.getPaneState(localKey)?.archivedAt).toBeNull();

      // deleteHost removes host pane states from cache
      expect(db.deleteHost(host.id)).toBe(true);
      expect(db.getPaneState(remoteKey)).toBeNull();
      expect(db.getAllPaneStates().has(remoteKey)).toBe(false);

      // Reopen DB from disk to verify write-through durability
      db.close();
      const db2 = new AppDatabase({
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
      });
      expect(db2.getPaneState(localKey)?.customAlias).toBe('Alpha');
      expect(db2.getPaneState(localKey)?.unread).toBe(false);
      expect(db2.getPaneState(localKey)?.archivedAt).toBeNull();
      expect(db2.getPaneState(remoteKey)).toBeNull();
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('batches AgyEnricher summaries via IN (...) and caches Swarm board/members by mtime+size', () => {
    const baseDir = makeTempDir('am-agy-batch-');
    try {
      const dbPath = path.join(baseDir, 'conversation_summaries.db');
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          status TEXT,
          not_fully_idle INTEGER,
          step_count INTEGER,
          last_modified_time TEXT,
          last_user_input_time TEXT
        );
      `);
      const cid1 = '11111111-1111-1111-1111-111111111111';
      const cid2 = '22222222-2222-2222-2222-222222222222';
      const workerCid = '33333333-3333-3333-3333-333333333333';

      const insert = db.prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      insert.run(cid1, 'Conv One', 'preview1', 'CASCADE_RUN_STATUS_IDLE', 1, 10, '2026-12-28T15:00:00Z', '2026-12-28T14:59:00Z');
      insert.run(cid2, 'Conv Two', 'preview2', 'CASCADE_RUN_STATUS_RUNNING', 1, 5, '2026-12-28T15:00:05Z', '2026-12-28T15:00:00Z');
      insert.run(workerCid, 'Worker', 'working', 'CASCADE_RUN_STATUS_RUNNING', 1, 2, '2026-12-28T15:00:04Z', '2026-12-28T15:00:00Z');
      db.close();

      // Create swarm artifacts for cid1 (active initially, then concluded)
      const swarmDir = path.join(baseDir, 'brain', cid1, '.system_generated', 'swarm');
      fs.mkdirSync(swarmDir, { recursive: true });
      const membersPath = path.join(swarmDir, 'members.json');
      const boardPath = path.join(swarmDir, 'board.jsonl');
      fs.writeFileSync(
        membersPath,
        JSON.stringify({
          title: 'Perf Swarm',
          members: {
            coordinator: { role: 'coordinator' },
            'old-worker': { role: 'worker', killed: true, conversation_id: '44444444-4444-4444-4444-444444444444' },
            'live-worker': { role: 'worker', killed: false, wake_mode: 'working', conversation_id: workerCid },
          },
        })
      );
      fs.writeFileSync(
        boardPath,
        `${JSON.stringify({ agent: 'coordinator', kind: 'brief', text: '@live-worker start' })}\n`
      );

      const enricher = new AgyEnricher(baseDir);
      const now = Date.parse('2026-12-28T15:00:10Z');
      enricher.prefetchSummaries([cid1, cid2], now);

      const e1 = enricher.enrich(cid1, now);
      const e2 = enricher.enrich(cid2, now);
      expect(e1?.title).toBe('Conv One');
      expect(e1?.isMonitoring).toBe(true);
      expect(e1?.goalProgress?.mode).toBe('swarm');
      expect(e1?.goalProgress?.swarmInfo?.postCount).toBe(1);
      expect(e2?.title).toBe('Conv Two');
      expect(e2?.isRunning).toBe(true);

      // Append [done] post to board.jsonl -> mtime/size changes -> cache invalidates cleanly!
      fs.appendFileSync(
        boardPath,
        `${JSON.stringify({ agent: 'coordinator', text: '[done] all finished' })}\n`
      );
      const e1Done = enricher.enrich(cid1, now + 1000);
      expect(e1Done?.swarmConcluded).toBe(true);
      expect(e1Done?.isMonitoring).toBe(false);

      enricher.close();
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('memoizes identical plainCapture analysis in evaluatePaneTransition without altering output', () => {
    const raw = makeRawPane();
    const capture = [
      '• Completed analysis of polling pipeline.',
      '',
      '> What should we optimize first?',
      '────────────────────────────────────────',
      '-- INSERT --  ? for shortcuts   Gemini Neon · xhigh',
    ].join('\n');

    const t1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: null,
      plainCapture: capture,
      native: null,
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 10_000,
    });

    expect(t1.runtime.cachedCaptureAnalysis?.rawPlain).toBe(capture);
    const firstHash = t1.runtime.lastHash;

    // Second tick with exact same capture reuses cached hash/context
    const t2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: null,
      plainCapture: capture,
      native: null,
      prev: t1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 11_500,
    });
    expect(t2.runtime.lastHash).toBe(firstHash);
    expect(t2.runtime.status).toBe(t1.runtime.status);

    // Third tick with changed capture recomputes cleanly
    const updatedCapture = `${capture}\nDo you want to proceed? [Y/n]\n`;
    const t3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: null,
      plainCapture: updatedCapture,
      native: null,
      prev: t2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 13_000,
    });
    expect(t3.runtime.lastHash).not.toBe(firstHash);
    expect(t3.runtime.status).toBe('needs_attention');
  });

  it('runs detectAgentAsync, StandaloneAgentMonitor.listAgentsAsync, and AntigravityAppMonitor.scanAppPresenceAsync cleanly', async () => {
    const fakeProc = makeTempDir('am-async-proc-');
    const appBase = makeTempDir('am-async-app-');
    try {
      const pidDir = path.join(fakeProc, '4242');
      fs.mkdirSync(path.join(pidDir, 'fd'), { recursive: true });
      fs.mkdirSync(path.join(pidDir, 'task', '4242'), { recursive: true });
      fs.writeFileSync(
        path.join(pidDir, 'cmdline'),
        '/home/dev/.local/bin/agy\0--conversation=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\0'
      );
      fs.writeFileSync(
        path.join(pidDir, 'environ'),
        'HOME=/home/dev/.agy2-home\0SWITCH_AGY_PROFILE=agy2\0'
      );
      fs.writeFileSync(path.join(pidDir, 'task', '4242', 'children'), '');

      const det = await detectAgentAsync(makeRawPane({ pid: 4242, currentCommand: 'agy' }), true, {
        procRoot: fakeProc,
      });
      expect(det.isAgent).toBe(true);
      expect(det.agentKind).toBe('agy2');
      expect(det.conversationId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
      invalidateAgentDetectionCache(4242);

      const standalone = new StandaloneAgentMonitor({ procRoot: fakeProc });
      const sessions = await standalone.listAgentsAsync({
        tmuxPids: new Set(),
        managedKittyPids: new Set(),
        managedKittySocketPids: new Set(),
        feishuPids: new Set(),
        feishuConversationIds: new Set(),
      });
      expect(Array.isArray(sessions)).toBe(true);
      standalone.close();

      const appMonitor = new AntigravityAppMonitor({ baseDir: appBase, procRoot: fakeProc });
      const procState = await appMonitor.scanAppPresenceAsync();
      expect(procState.isAppRunning).toBe(false);
      expect(procState.procScanVerified).toBe(true);
      appMonitor.close();
    } finally {
      fs.rmSync(fakeProc, { recursive: true, force: true });
      fs.rmSync(appBase, { recursive: true, force: true });
    }
  });

  it('batches local tmux capture-pane accurately on an isolated disposable socket and falls back cleanly on missing pane', async () => {
    const socketName = `_am_batch_sock_${crypto.randomBytes(4).toString('hex')}`;
    const driver = new LocalTmuxDriver({ socketName });
    const sessionName = `_am_batch_${crypto.randomBytes(4).toString('hex')}`;

    try {
      await execFileAsync('tmux', ['-L', socketName, 'new-session', '-d', '-s', sessionName, '-x', '90', '-y', '24', 'sh']);
      await execFileAsync('tmux', ['-L', socketName, 'split-window', '-h', '-t', sessionName, 'sh']);
      const panes = (await driver.listPanes()).filter((p) => p.sessionName === sessionName);
      expect(panes).toHaveLength(2);
      const [p1, p2] = panes;

      await driver.sendRawInput(p1.paneId, 'echo BATCH_ALPHA_111\r');
      await driver.sendRawInput(p2.paneId, 'echo BATCH_BETA_222\r');
      await delay(250);

      const batched = await driver.capturePanesBatch([p1.paneId, p2.paneId], 80);
      expect(batched).not.toBeNull();
      expect(batched?.get(p1.paneId)).toContain('BATCH_ALPHA_111');
      expect(batched?.get(p1.paneId)).not.toContain('BATCH_BETA_222');
      expect(batched?.get(p2.paneId)).toContain('BATCH_BETA_222');
      expect(batched?.get(p2.paneId)).not.toContain('BATCH_ALPHA_111');

      // Missing pane triggers null so caller falls back cleanly
      const missing = await driver.capturePanesBatch([p1.paneId, '%999999'], 80);
      expect(missing).toBeNull();
    } finally {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']).catch(() => {});
    }
  });
});

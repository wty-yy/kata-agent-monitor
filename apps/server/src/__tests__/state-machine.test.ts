import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HostInfo, HostTree, PaneInfo } from '@agent-monitor/shared';
import {
  applySnapshotDelta,
  computeSnapshotDelta,
  materializeSnapshot,
  normalizeSnapshot,
} from '@agent-monitor/shared';
import { AppDatabase } from '../db.js';
import type { RawTmuxPane } from '../drivers/types.js';
import {
  assembleSnapshot,
  buildAttentionQueue,
  buildPersistedPanePatch,
  buildSessionTrees,
  computeHostStats,
  evaluatePaneTransition,
  hasUnreadMonitoringReply,
  isPaneActivelyWorking,
  type NativeEnrichmentSignal,
} from '../engine/state-machine.js';

function makeRawPane(overrides: Partial<RawTmuxPane> = {}): RawTmuxPane {
  return {
    sessionId: '$1',
    sessionName: 'work',
    sessionAttached: true,
    windowId: '@1',
    windowIndex: 1,
    windowName: 'agent',
    windowActive: true,
    paneId: '%10',
    paneIndex: 0,
    width: 120,
    height: 40,
    active: true,
    dead: false,
    currentCommand: 'agy',
    paneTitle: 'agy --conversation=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    currentPath: '/home/dev/project',
    pid: 1000,
    ...overrides,
  };
}

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  const paneId = overrides.paneId ?? '%1';
  const hostId = overrides.hostId ?? 'local';
  return {
    key: `${hostId}::${paneId}`,
    hostId,
    hostName: hostId === 'local' ? '本机' : hostId,
    sessionId: '$1',
    sessionName: 'work',
    windowId: '@1',
    windowIndex: 1,
    windowName: 'win',
    paneId,
    paneIndex: 0,
    target: 'work:1.0',
    width: 120,
    height: 40,
    active: true,
    dead: false,
    currentCommand: 'agy',
    paneTitle: 'agy',
    currentPath: '/tmp',
    pid: 100,
    isAgent: true,
    agentKind: 'agy',
    conversationId: null,
    conversationTitle: null,
    customAlias: null,
    status: 'idle',
    statusReason: null,
    unread: false,
    pinned: false,
    lastCompletedAt: null,
    lastActivityAt: 1000,
    lastReadAt: null,
    latestReply: null,
    enrichmentSource: 'tmux',
    ...overrides,
  };
}

describe('State machine & priority queue', () => {
  it('sorts attentionQueue strictly by bucket (needs_attention > unread_completed > pinned > running) and recency', () => {
    const panes: PaneInfo[] = [
      makePane({ paneId: '%1', status: 'running', isAgent: true, lastActivityAt: 9000 }),
      makePane({ paneId: '%2', status: 'idle', pinned: true, lastActivityAt: 8000 }),
      makePane({
        paneId: '%3',
        status: 'completed',
        unread: true,
        lastCompletedAt: 5000,
        lastActivityAt: 9500,
      }),
      makePane({
        paneId: '%4',
        status: 'completed',
        unread: true,
        lastCompletedAt: 7000,
        lastActivityAt: 7000,
      }),
      makePane({ paneId: '%5', status: 'needs_attention', lastActivityAt: 4000, pinned: true }),
      makePane({ paneId: '%6', status: 'needs_attention', lastActivityAt: 6000 }),
      makePane({ paneId: '%7', status: 'idle', unread: false, pinned: false }),
      // Non-agent running shell should not appear in running bucket unless pinned
      makePane({ paneId: '%8', isAgent: false, agentKind: 'shell', status: 'running', lastActivityAt: 9999 }),
    ];

    const queue = buildAttentionQueue(panes);
    expect(queue.map((q) => [q.paneKey, q.bucket])).toEqual([
      ['local::%6', 'needs_attention'],
      ['local::%5', 'needs_attention'],
      ['local::%4', 'unread_completed'],
      ['local::%3', 'unread_completed'],
      ['local::%2', 'pinned'],
      ['local::%1', 'running'],
    ]);

    // Priority scores strictly decrease down the queue
    for (let i = 1; i < queue.length; i++) {
      expect(queue[i - 1].priorityScore).toBeGreaterThanOrEqual(queue[i].priorityScore);
    }
  });

  it('excludes routine scheduled cron/timer patrols from attentionQueue while keeping /goal, Swarm, and actively running or attention-needing schedules', () => {
    const routineSchedule = {
      mode: 'schedule' as const,
      active: true,
      goalTitle: '晚上 23:00 定时任务',
      phaseLabel: '定时巡检 · 每 24h',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: { kind: 'cron' as const, intervalText: '每 24h', prompt: null, nextWakeAt: null },
      swarmInfo: null,
      updatedAt: 5000,
    };
    const activeGoal = {
      ...routineSchedule,
      mode: 'goal' as const,
      goalTitle: '监督训练直到收敛',
      phaseLabel: 'Goal 巡检 · 1/3 步',
      doneSteps: 1,
      totalSteps: 3,
      percent: 33,
    };

    const panes: PaneInfo[] = [
      // Idle sleeping cron patrol -> must NOT enter attentionQueue
      makePane({ paneId: '%1', status: 'monitoring', goalProgress: routineSchedule, lastActivityAt: 9000 }),
      // Active /goal with check timer -> MUST stay in attentionQueue
      makePane({ paneId: '%2', status: 'monitoring', goalProgress: activeGoal, lastActivityAt: 8000 }),
      // Scheduled patrol actively executing right now -> enters 'running'
      makePane({ paneId: '%3', status: 'running', goalProgress: routineSchedule, lastActivityAt: 7000 }),
      // Scheduled patrol waiting for user confirmation -> enters 'needs_attention'
      makePane({ paneId: '%4', status: 'needs_attention', goalProgress: routineSchedule, lastActivityAt: 6000 }),
      // Explicitly pinned scheduled patrol -> enters 'pinned'
      makePane({ paneId: '%5', status: 'monitoring', pinned: true, goalProgress: routineSchedule, lastActivityAt: 5000 }),
      // Multi-step goal waiting on a training timer (even if legacy mode='schedule') -> MUST stay in attentionQueue
      makePane({
        paneId: '%6',
        status: 'monitoring',
        goalProgress: { ...routineSchedule, doneSteps: 5, totalSteps: 6, percent: 83 },
        lastActivityAt: 4000,
      }),
    ];

    const queue = buildAttentionQueue(panes);
    expect(queue.map((q) => [q.paneKey, q.bucket])).toEqual([
      ['local::%4', 'needs_attention'],
      ['local::%5', 'pinned'],
      ['local::%2', 'monitoring'],
      ['local::%3', 'running'],
      ['local::%6', 'monitoring'],
    ]);
  });

  it('always places local host at index 0 in assembleSnapshot', () => {
    const mkHost = (id: string, isLocal: boolean, order: number): HostInfo => ({
      id,
      name: id,
      type: isLocal ? 'local' : 'ssh',
      enabled: true,
      isLocal,
      order,
      connectionState: 'connected',
      lastSeenAt: 1000,
      latencyMs: 5,
      errorMessage: null,
      stats: { totalPanes: 0, agentPanes: 0, needsAttention: 0, unreadCompleted: 0, running: 0 },
    });

    const trees: HostTree[] = [
      { host: mkHost('gpu-2', false, 2), sessions: [] },
      { host: mkHost('local', true, 0), sessions: [] },
      { host: mkHost('gpu-1', false, 1), sessions: [] },
    ];

    const snapshot = assembleSnapshot(trees, 5000);
    expect(snapshot.hosts.map((h) => h.id)).toEqual(['local', 'gpu-1', 'gpu-2']);
  });

  it('hydrates initial startup state without firing fake completion events and preserves real lastActivityAt', () => {
    const res = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: makeRawPane(),
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'All tests passed.\n',
      native: {
        conversationTitle: 'Real Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 25,
        isRunning: false,
        waitingForUser: false,
        lastModifiedMs: 7_500,
        latestReply: null,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'local::%10',
        unread: true,
        pinned: true,
        customAlias: 'Main Agent',
        lastCompletedAt: 5_000,
        lastReadAt: null,
        latestReply: null,
        updatedAt: 5_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 100_000,
    });

    expect(res.emittedEvent).toBeNull();
    expect(res.pane.status).toBe('completed');
    expect(res.pane.unread).toBe(true);
    expect(res.pane.pinned).toBe(true);
    expect(res.pane.customAlias).toBe('Main Agent');
    expect(res.pane.lastCompletedAt).toBe(5_000);
    // Must preserve historical native.lastModifiedMs instead of clobbering with Date.now()
    expect(res.pane.lastActivityAt).toBe(7_500);
    expect(res.pane.latestReply?.capturedAt).toBe(7_500);
  });

  it('transitions universal tmux agent pane from idle -> running -> completed after silenceThresholdMs', () => {
    const raw = makeRawPane({ currentCommand: 'claude', paneTitle: 'claude' });

    // Poll 1: initial idle baseline
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'Waiting for prompt\n❯ ',
      native: null,
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 1000,
    });
    expect(p1.pane.status).toBe('idle');
    expect(p1.emittedEvent).toBeNull();

    // Poll 2: output changes -> running
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'Waiting for prompt\nImplemented feature X cleanly.\n',
      native: null,
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 2500,
    });
    expect(p2.pane.status).toBe('running');
    expect(p2.emittedEvent).toBe('running');
    expect(p2.pane.unread).toBe(false);

    // Poll 3: still silent < 4000ms -> stays running
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'Waiting for prompt\nImplemented feature X cleanly.\n',
      native: null,
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 5000,
    });
    expect(p3.pane.status).toBe('running');
    expect(p3.emittedEvent).toBeNull();

    // Poll 4: silent >= 4000ms -> completed + unread + emit event
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'Waiting for prompt\nImplemented feature X cleanly.\n',
      native: null,
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 6600,
    });
    expect(p4.pane.status).toBe('completed');
    expect(p4.pane.unread).toBe(true);
    expect(p4.pane.lastCompletedAt).toBe(6600);
    expect(p4.emittedEvent).toBe('completed');
    expect(p4.shouldPersist).toBe(true);
    expect(p4.pane.latestReply?.fullText).toContain('Implemented feature X cleanly.');
  });

  it('emits completed immediately on native RUNNING -> IDLE transition and emits needs_attention once', () => {
    const raw = makeRawPane();
    const nativeRunning: NativeEnrichmentSignal = {
      conversationTitle: 'Refactor Backend',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: 10,
      isRunning: true,
      waitingForUser: false,
      latestReply: null,
      source: 'hybrid',
    };

    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Working...',
      native: nativeRunning,
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 1000,
    });
    expect(p1.pane.status).toBe('running');

    // Native transitions to IDLE with new reply
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Done.',
      native: {
        conversationTitle: 'Refactor Backend',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 12,
        isRunning: false,
        waitingForUser: false,
        latestReply: {
          format: 'markdown',
          preview: 'Completed backend refactor.',
          fullText: 'Completed backend refactor.',
          capturedAt: 2000,
        },
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 2000,
    });
    expect(p2.pane.status).toBe('completed');
    expect(p2.pane.unread).toBe(true);
    expect(p2.emittedEvent).toBe('completed');
    expect(p2.pane.latestReply?.format).toBe('markdown');

    // Approval prompt appears -> emits needs_attention once
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Do you want to proceed? [Y/n]',
      native: null,
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 3000,
    });
    expect(p3.pane.status).toBe('needs_attention');
    expect(p3.emittedEvent).toBe('needs_attention');

    // Still showing same approval prompt on next poll -> does NOT re-emit needs_attention
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Do you want to proceed? [Y/n]',
      native: null,
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 4500,
    });
    expect(p4.pane.status).toBe('needs_attention');
    expect(p4.emittedEvent).toBeNull();
  });

  it('keeps /goal supervisory panes in monitoring state between schedule sleeps and completes only when goal ends', () => {
    const raw = makeRawPane();
    const activeGoal = {
      mode: 'goal' as const,
      active: true,
      goalTitle: '监督 g1 训练并导出 ONNX',
      phaseLabel: 'Goal 巡检 · 2/4 步 · 每 2 分钟',
      steps: [
        { title: '启动训练', status: 'done' as const },
        { title: '确认步速', status: 'done' as const },
        { title: '等待收敛', status: 'in_progress' as const },
        { title: '导出 ONNX', status: 'pending' as const },
      ],
      doneSteps: 2,
      totalSteps: 4,
      percent: 50,
      currentStep: '等待收敛',
      scheduleInfo: { kind: 'timer' as const, intervalText: '每 2 分钟', prompt: null, nextWakeAt: null },
      swarmInfo: null,
      updatedAt: 2000,
    };

    // Poll 1: running a check cycle
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Checking training progress...',
      native: {
        conversationTitle: 'G1 Goal Supervisor',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 20,
        isRunning: true,
        isMonitoring: false,
        goalProgress: activeGoal,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 1000,
    });
    expect(p1.pane.status).toBe('running');

    // Poll 2: finishes interim check and sleeps on schedule timer -> must transition to 'monitoring' (NOT spam 'completed')
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Waiting 2 min...',
      native: {
        conversationTitle: 'G1 Goal Supervisor',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 21,
        isRunning: false,
        isMonitoring: true,
        goalProgress: activeGoal,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 3000,
    });
    expect(p2.pane.status).toBe('monitoring');
    expect(p2.pane.unread).toBe(false);
    expect(p2.emittedEvent).toBeNull();
    expect(p2.pane.goalProgress?.percent).toBe(50);

    // Monitoring pane MUST appear in attentionQueue
    const queue = buildAttentionQueue([p2.pane]);
    expect(queue.map((q) => [q.paneKey, q.bucket])).toEqual([['local::%10', 'monitoring']]);

    // Poll 3: goal genuinely completes (all 4/4 done, isMonitoring=false) -> triggers real 'completed' + unread
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'All 4 steps finished!',
      native: {
        conversationTitle: 'G1 Goal Supervisor',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 25,
        isRunning: false,
        isMonitoring: false,
        goalProgress: { ...activeGoal, active: false, doneSteps: 4, percent: 100, currentStep: null },
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 9000,
    });
    expect(p3.pane.status).toBe('completed');
    expect(p3.pane.unread).toBe(true);
    expect(p3.emittedEvent).toBe('completed');
  });

  it('ignores pane resize redraws and native idle UI redraws without creating false unread alerts', () => {
    const raw = makeRawPane({ width: 106, height: 56 });
    const nativeIdle: NativeEnrichmentSignal = {
      conversationTitle: 'Sibling Pane',
      status: 'CASCADE_RUN_STATUS_IDLE',
      stepCount: 40,
      isRunning: false,
      isMonitoring: false,
      lastModifiedMs: 1000,
      source: 'hybrid',
    };

    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Wide layout output line\n> ',
      native: nativeIdle,
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 1000,
    });
    expect(p1.pane.status).toBe('idle');

    // Window shrinks to 82x25 causing agy to redraw wrapped lines while still IDLE with same stepCount
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: makeRawPane({ width: 82, height: 25 }),
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Narrow wrapped\nlayout output line\n> ',
      native: nativeIdle,
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 2500,
    });
    expect(p2.pane.status).toBe('idle');
    expect(p2.pane.unread).toBe(false);
    expect(p2.emittedEvent).toBeNull();

    // After silence threshold passes -> still idle, zero bogus unread alerts!
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: makeRawPane({ width: 82, height: 25 }),
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      plainCapture: 'Narrow wrapped\nlayout output line\n> ',
      native: nativeIdle,
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4500,
      now: 9000,
    });
    expect(p3.pane.status).toBe('idle');
    expect(p3.pane.unread).toBe(false);
    expect(p3.emittedEvent).toBeNull();
  });

  it('does not fall into monitoring for a completed Swarm (isMonitoring=false, goalProgress.active=false)', () => {
    const raw = makeRawPane();
    const res = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: '6e81c48b-0966-4cc5-a684-ab08f2c52731',
      plainCapture: '100% pass, ready to print!\n> ',
      native: {
        conversationTitle: 'Reading Go2 Terminal Content',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 1274,
        isRunning: false,
        isMonitoring: false,
        goalProgress: {
          mode: 'swarm',
          active: false,
          goalTitle: 'v27 Shroud',
          phaseLabel: '已完成',
          steps: [],
          doneSteps: 0,
          totalSteps: 0,
          percent: null,
          currentStep: null,
          scheduleInfo: null,
          swarmInfo: null,
          updatedAt: 1000,
        },
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 5000,
    });

    expect(res.pane.status).toBe('idle');
    expect(res.pane.goalProgress?.active).toBe(false);
    expect(buildAttentionQueue([res.pane])).toHaveLength(0);
  });

  it('guards against transient native=null blips, delayed resize redraws, and deduplicates duplicate completed events', () => {
    const raw = makeRawPane({ width: 106, height: 56 });
    const convId = '2660765a-8f59-4a51-afe6-78593f7e43fe';
    const idleReply = {
      format: 'markdown' as const,
      preview: 'PETG 10壁 + 35% Gyroid 已最优。',
      fullText: 'PETG 10壁 + 35% Gyroid 已最优。',
      capturedAt: 1000,
    };

    // Hydrate idle agy pane with stepCount=241
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'PETG 10壁 + 35% Gyroid 已最优。\n> ',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 241,
        isRunning: false,
        isMonitoring: false,
        latestReply: idleReply,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 1000,
    });
    expect(p1.pane.status).toBe('idle');

    // Transient 1-tick SQLite busy -> native=null while capture slightly flickers
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'PETG 10壁 + 35% Gyroid 已最优。\n>  ',
      native: null,
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 2500,
    });
    expect(p2.pane.status).toBe('idle');
    expect(p2.emittedEvent).toBeNull();

    // Even after silence threshold passes, still idle with zero bogus completed toast
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'PETG 10壁 + 35% Gyroid 已最优。\n>  ',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 241,
        isRunning: false,
        isMonitoring: false,
        latestReply: idleReply,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 8000,
    });
    expect(p3.pane.status).toBe('idle');
    expect(p3.pane.unread).toBe(false);
    expect(p3.emittedEvent).toBeNull();

    // Spurious RUNNING -> IDLE blip with SAME stepCount=241 and SAME reply -> deduplicated (no toast!)
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'PETG 10壁 + 35% Gyroid 已最优。\n> ',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 241,
        isRunning: true,
        isMonitoring: false,
        latestReply: idleReply,
        source: 'hybrid',
      },
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 9000,
    });
    const p5 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'PETG 10壁 + 35% Gyroid 已最优。\n> ',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 241,
        isRunning: false,
        isMonitoring: false,
        latestReply: idleReply,
        source: 'hybrid',
      },
      prev: p4.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p5.emittedEvent).toBeNull();
    expect(p5.pane.unread).toBe(false);
    expect(p5.pane.status).toBe('idle');

    // Mid-turn tool steps with hasReplyForLatestPrompt=false must NEVER fire false completed toasts
    // even if a summary DB bumps stepCount while reporting IDLE.
    const pMidTurn = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '> 有一个184的服务器可以调试么\n⣿ Generating...\n',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 242,
        isRunning: false,
        isMonitoring: false,
        hasReplyForLatestPrompt: false,
        latestPrompt: '有一个184的服务器可以调试么',
        latestReply: idleReply,
        source: 'hybrid',
      },
      prev: p5.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 11_000,
    });
    expect(pMidTurn.emittedEvent).toBeNull();
    expect(pMidTurn.pane.unread).toBe(false);

    // Genuine new turn advances stepCount=243 and reply -> MUST emit completed!
    const p6 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'New reply ready.\n> ',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 243,
        isRunning: false,
        isMonitoring: false,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: 'New reply ready.',
          fullText: 'New reply ready.',
          capturedAt: 12_000,
        },
        source: 'hybrid',
      },
      prev: pMidTurn.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 12_000,
    });
    expect(p6.emittedEvent).toBe('completed');
    expect(p6.pane.unread).toBe(true);
    expect(p6.pane.status).toBe('completed');

    // Interrupting/cancelling a running turn with Esc before any reply is produced
    // (RUNNING -> IDLE with hasReplyForLatestPrompt=false) must return cleanly to idle with NO completed event.
    const pRunCancel = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '> 帮我跑个测试\n⣿ Generating...\n',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 244,
        isRunning: true,
        isMonitoring: false,
        hasReplyForLatestPrompt: false,
        latestPrompt: '帮我跑个测试',
        latestReply: p6.pane.latestReply,
        source: 'hybrid',
      },
      prev: p6.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 13_000,
    });
    expect(pRunCancel.pane.status).toBe('running');

    const pEscCancelled = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '> 帮我跑个测试\nCancelled.\n> ',
      native: {
        conversationTitle: 'Redesign V25 Radar Protector',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 245,
        isRunning: false,
        isMonitoring: false,
        hasReplyForLatestPrompt: false,
        latestPrompt: '帮我跑个测试',
        latestReply: p6.pane.latestReply,
        source: 'hybrid',
      },
      prev: pRunCancel.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 14_000,
    });
    expect(pEscCancelled.emittedEvent).toBeNull();
    expect(pEscCancelled.pane.status).toBe('idle');
    expect(pEscCancelled.pane.unread).toBe(false);
    expect(buildAttentionQueue([pEscCancelled.pane])).toEqual([]);
  });

  it('suppresses delayed async TUI redraws 1 tick after tmux resize on non-native panes', () => {
    const raw1 = makeRawPane({ currentCommand: 'claude', paneTitle: 'claude', width: 120, height: 40 });
    const raw2 = makeRawPane({ currentCommand: 'claude', paneTitle: 'claude', width: 90, height: 30 });

    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: raw1,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'Previous answer line\n❯ ',
      native: null,
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 1000,
    });

    // Tick 2: resize happens, TUI hasn't redrawn yet
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: raw2,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'Previous answer line\n❯ ',
      native: null,
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 2000,
    });
    expect(p2.pane.status).toBe('idle');

    // Tick 3 (1.2s later, within 2.5s grace): TUI finishes wrapping at new width
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: raw2,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'Previous\nanswer line\n❯ ',
      native: null,
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 3200,
    });
    expect(p3.pane.status).toBe('idle');
    expect(p3.emittedEvent).toBeNull();
  });

  it('clears stale persisted unread on initial hydration when pane is actively running or monitoring', () => {
    const raw = makeRawPane();
    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const stalePersisted = {
      paneKey: 'local::%10',
      unread: true,
      pinned: false,
      customAlias: null,
      lastCompletedAt: 4_000,
      lastReadAt: null,
      latestReply: null,
      updatedAt: 4_000,
    };

    // Case 1: persisted.unread=true + native.isRunning=true -> running, unread=false, shouldPersist=true
    const runningRes = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Running new turn...',
      native: {
        conversationTitle: 'Active Run',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 30,
        isRunning: true,
        isMonitoring: false,
        source: 'hybrid',
      },
      prev: null,
      persisted: stalePersisted,
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 10_000,
    });
    expect(runningRes.pane.status).toBe('running');
    expect(runningRes.pane.unread).toBe(false);
    expect(runningRes.shouldPersist).toBe(true);
    expect(runningRes.emittedEvent).toBeNull();

    // Case 2: persisted.unread=true + native.isMonitoring=true -> monitoring, unread=false, shouldPersist=true
    const monitoringRes = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Supervising swarm...',
      native: {
        conversationTitle: 'Active Monitor',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 31,
        isRunning: false,
        isMonitoring: true,
        source: 'hybrid',
      },
      prev: null,
      persisted: stalePersisted,
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 10_000,
    });
    expect(monitoringRes.pane.status).toBe('monitoring');
    expect(monitoringRes.pane.unread).toBe(false);
    expect(monitoringRes.shouldPersist).toBe(true);
    expect(monitoringRes.emittedEvent).toBeNull();

    // Case 3: persisted.unread=false + native.isRunning=true -> no unnecessary SQLite write on startup
    const cleanRunningRes = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Running cleanly...',
      native: {
        conversationTitle: 'Clean Run',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 32,
        isRunning: true,
        isMonitoring: false,
        source: 'hybrid',
      },
      prev: null,
      persisted: { ...stalePersisted, unread: false },
      isInitialPoll: true,
      silenceThresholdMs: 4500,
      now: 10_000,
    });
    expect(cleanRunningRes.pane.status).toBe('running');
    expect(cleanRunningRes.pane.unread).toBe(false);
    expect(cleanRunningRes.shouldPersist).toBe(false);
  });

  it('clears unread when a completed pane starts a new running or monitoring turn and re-marks unread only on completion', () => {
    const raw = makeRawPane();
    const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const activeGoal = {
      mode: 'goal' as const,
      active: true,
      goalTitle: 'Watch build',
      phaseLabel: 'Goal 巡检 · 1/2 步',
      steps: [
        { title: 'Build', status: 'done' as const },
        { title: 'Verify', status: 'in_progress' as const },
      ],
      doneSteps: 1,
      totalSteps: 2,
      percent: 50,
      currentStep: 'Verify',
      scheduleInfo: null,
      swarmInfo: null,
      updatedAt: 5_000,
    };

    // Hydrate as previously completed with unread=true
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Turn 1 complete.\n> ',
      native: {
        conversationTitle: 'Multi-turn Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 10,
        isRunning: false,
        isMonitoring: false,
        latestReply: {
          format: 'markdown',
          preview: 'Turn 1 complete.',
          fullText: 'Turn 1 complete.',
          capturedAt: 1_000,
        },
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'local::%10',
        unread: true,
        pinned: false,
        customAlias: null,
        lastCompletedAt: 1_000,
        lastReadAt: null,
        latestReply: null,
        updatedAt: 1_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 2_000,
    });
    expect(p1.pane.status).toBe('completed');
    expect(p1.pane.unread).toBe(true);

    // Starts a new native running turn -> unread must immediately clear to false
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Working on turn 2...',
      native: {
        conversationTitle: 'Multi-turn Task',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 11,
        isRunning: true,
        isMonitoring: false,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 3_000,
    });
    expect(p2.pane.status).toBe('running');
    expect(p2.pane.unread).toBe(false);
    expect(p2.shouldPersist).toBe(true);
    expect(p2.emittedEvent).toBe('running');

    // New turn completes -> unread becomes true again and emits completed
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Turn 2 complete.\n> ',
      native: {
        conversationTitle: 'Multi-turn Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 13,
        isRunning: false,
        isMonitoring: false,
        latestReply: {
          format: 'markdown',
          preview: 'Turn 2 complete.',
          fullText: 'Turn 2 complete.',
          capturedAt: 4_000,
        },
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 4_000,
    });
    expect(p3.pane.status).toBe('completed');
    expect(p3.pane.unread).toBe(true);
    expect(p3.emittedEvent).toBe('completed');
    expect(p3.shouldPersist).toBe(true);

    // Transitions from completed(unread=true) directly into monitoring -> unread clears to false
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Monitoring goal...',
      native: {
        conversationTitle: 'Multi-turn Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 14,
        isRunning: false,
        isMonitoring: true,
        goalProgress: activeGoal,
        source: 'hybrid',
      },
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 5_000,
    });
    expect(p4.pane.status).toBe('monitoring');
    expect(p4.pane.unread).toBe(false);
    expect(p4.shouldPersist).toBe(true);
    expect(p4.emittedEvent).toBeNull();

    // Monitoring completes -> sets unread=true and emits completed
    const p5 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Goal finished.\n> ',
      native: {
        conversationTitle: 'Multi-turn Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 16,
        isRunning: false,
        isMonitoring: false,
        goalProgress: { ...activeGoal, active: false, doneSteps: 2, percent: 100, currentStep: null },
        latestReply: {
          format: 'markdown',
          preview: 'Goal finished.',
          fullText: 'Goal finished.',
          capturedAt: 6_000,
        },
        source: 'hybrid',
      },
      prev: p4.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 6_000,
    });
    expect(p5.pane.status).toBe('completed');
    expect(p5.pane.unread).toBe(true);
    expect(p5.emittedEvent).toBe('completed');

    // Also verify non-native tmux outputChanged clears unread when starting a new turn and re-marks on silence
    const claudeRaw = makeRawPane({ paneId: '%22', currentCommand: 'claude', paneTitle: 'claude' });
    const c1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: claudeRaw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'First answer done.\n❯ ',
      native: null,
      prev: null,
      persisted: {
        paneKey: 'local::%22',
        unread: true,
        pinned: false,
        customAlias: null,
        lastCompletedAt: 1_000,
        lastReadAt: null,
        latestReply: null,
        updatedAt: 1_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 2_000,
    });
    expect(c1.pane.status).toBe('completed');
    expect(c1.pane.unread).toBe(true);

    const c2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: claudeRaw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'First answer done.\nStreaming second answer...',
      native: null,
      prev: c1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 3_000,
    });
    expect(c2.pane.status).toBe('running');
    expect(c2.pane.unread).toBe(false);
    expect(c2.shouldPersist).toBe(true);
    expect(c2.emittedEvent).toBe('running');

    const c3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: claudeRaw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: 'First answer done.\nStreaming second answer...',
      native: null,
      prev: c2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 8_000,
    });
    expect(c3.pane.status).toBe('completed');
    expect(c3.pane.unread).toBe(true);
    expect(c3.emittedEvent).toBe('completed');
  });

  it('never classifies running, monitoring, or goalProgress.active panes as unread_completed/unreadCompleted/unreadCount even when pane.unread is manually true', () => {
    const activeGoal = {
      mode: 'swarm' as const,
      active: true,
      goalTitle: 'Swarm Run',
      phaseLabel: 'Swarm 协同中',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: null,
      swarmInfo: { title: 'Swarm Run', activeWorkers: 2, totalWorkers: 3, postCount: 8 },
      updatedAt: 5_000,
    };

    const runningWithStaleUnread = makePane({
      paneId: '%1',
      paneIndex: 0,
      status: 'running',
      isAgent: true,
      unread: true,
      lastCompletedAt: 4_000,
      lastActivityAt: 9_000,
    });
    const pinnedRunningWithStaleUnread = makePane({
      paneId: '%2',
      paneIndex: 1,
      status: 'running',
      isAgent: true,
      pinned: true,
      unread: true,
      lastCompletedAt: 4_500,
      lastActivityAt: 8_500,
    });
    const monitoringWithStaleUnread = makePane({
      paneId: '%3',
      paneIndex: 2,
      status: 'monitoring',
      isAgent: true,
      unread: true,
      lastCompletedAt: 4_200,
      lastActivityAt: 8_000,
    });
    const activeGoalWithStaleUnread = makePane({
      paneId: '%4',
      paneIndex: 3,
      status: 'completed',
      isAgent: true,
      unread: true,
      lastCompletedAt: 4_300,
      lastActivityAt: 7_500,
      goalProgress: activeGoal,
    });
    const shellRunningWithStaleUnread = makePane({
      paneId: '%5',
      paneIndex: 4,
      status: 'running',
      isAgent: false,
      agentKind: 'shell',
      unread: true,
      lastCompletedAt: 4_100,
      lastActivityAt: 7_000,
    });
    const genuineUnreadCompleted = makePane({
      paneId: '%6',
      paneIndex: 5,
      status: 'completed',
      isAgent: true,
      unread: true,
      lastCompletedAt: 6_000,
      lastActivityAt: 6_000,
    });
    const needsAttentionWithUnread = makePane({
      paneId: '%7',
      paneIndex: 6,
      status: 'needs_attention',
      isAgent: true,
      unread: true,
      lastCompletedAt: 3_000,
      lastActivityAt: 9_500,
    });

    expect(isPaneActivelyWorking(runningWithStaleUnread)).toBe(true);
    expect(isPaneActivelyWorking(monitoringWithStaleUnread)).toBe(true);
    expect(isPaneActivelyWorking(activeGoalWithStaleUnread)).toBe(true);
    expect(isPaneActivelyWorking(genuineUnreadCompleted)).toBe(false);

    const panes = [
      runningWithStaleUnread,
      pinnedRunningWithStaleUnread,
      monitoringWithStaleUnread,
      activeGoalWithStaleUnread,
      shellRunningWithStaleUnread,
      genuineUnreadCompleted,
      needsAttentionWithUnread,
    ];

    const queue = buildAttentionQueue(panes);
    expect(queue.map((q) => [q.paneKey, q.bucket])).toEqual([
      ['local::%7', 'needs_attention'],
      ['local::%6', 'unread_completed'],
      ['local::%2', 'pinned'],
      ['local::%1', 'running'],
      ['local::%3', 'monitoring'],
      ['local::%4', 'monitoring'],
    ]);

    const stats = computeHostStats(panes);
    expect(stats).toEqual({
      totalPanes: 7,
      agentPanes: 6,
      needsAttention: 1,
      unreadCompleted: 1,
      running: 2,
      monitoring: 2,
    });

    const trees = buildSessionTrees(panes, new Map([['$1', true]]), new Map([['@1', true]]));
    expect(trees).toHaveLength(1);
    expect(trees[0].unreadCount).toBe(1);
    expect(trees[0].attentionCount).toBe(1);
    expect(trees[0].runningCount).toBe(2);
    expect(trees[0].monitoringCount).toBe(2);
    expect(trees[0].windows[0].unreadCount).toBe(1);
    expect(trees[0].windows[0].monitoringCount).toBe(2);
  });

  it('sorts session trees in natural numeric order', () => {
    const sessionNames = ['host', '14', 'go2', '2', 'g10', 'demo', 'g1', 'g2'];
    const panes = sessionNames.map((sessionName, idx) =>
      makePane({
        paneId: `%${idx + 1}`,
        sessionId: `$${idx + 1}`,
        sessionName,
        windowId: `@${idx + 1}`,
      })
    );

    const trees = buildSessionTrees(panes, new Map(), new Map());
    expect(trees.map((s) => s.sessionName)).toEqual([
      '2',
      '14',
      'demo',
      'g1',
      'g2',
      'g10',
      'go2',
      'host',
    ]);
  });

  it('propagates latestPrompt, hasReplyForLatestPrompt, and currentProgress cleanly for native panes without showing stale replies', () => {
    const raw = makeRawPane();
    const convId = '11111111-2222-3333-4444-555555555555';
    const stalePrevReply = {
      format: 'markdown' as const,
      preview: '上一轮旧回复',
      fullText: '上一轮旧回复',
      capturedAt: 1000,
    };

    // Turn in progress: new prompt arrived, no reply yet -> hasReplyForLatestPrompt=false & live currentProgress
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '❯ 检查编译报错\n• Ran pnpm build',
      native: {
        conversationTitle: 'Fix Build',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 15,
        isRunning: true,
        latestReply: stalePrevReply,
        latestPrompt: '检查编译报错并修复类型错误',
        hasReplyForLatestPrompt: false,
        currentProgress: '正在修改 state-machine.ts',
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 2000,
    });

    expect(p1.pane.latestPrompt).toBe('检查编译报错并修复类型错误');
    expect(p1.pane.hasReplyForLatestPrompt).toBe(false);
    expect(p1.pane.currentProgress).toBe('正在修改 state-machine.ts');

    // When native hasReplyForLatestPrompt=false and currentProgress=null, fall back to terminal progress / goal / default
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '❯ 检查编译报错并修复类型错误\n• Ran pnpm typecheck\n⠙ Checking types...',
      native: {
        conversationTitle: 'Fix Build',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 16,
        isRunning: true,
        latestReply: stalePrevReply,
        latestPrompt: '检查编译报错并修复类型错误',
        hasReplyForLatestPrompt: false,
        currentProgress: null,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 3000,
    });

    expect(p2.pane.hasReplyForLatestPrompt).toBe(false);
    expect(p2.pane.currentProgress).toBe('• Ran pnpm typecheck\nChecking types...');

    // When native finishes and replies after the latest prompt -> hasReplyForLatestPrompt=true & new reply
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '已全部修复并通过 typecheck。\n❯ ',
      native: {
        conversationTitle: 'Fix Build',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 18,
        isRunning: false,
        latestReply: {
          format: 'markdown',
          preview: '已全部修复并通过 typecheck。',
          fullText: '已全部修复并通过 typecheck。',
          capturedAt: 5000,
        },
        latestPrompt: '检查编译报错并修复类型错误',
        hasReplyForLatestPrompt: true,
        currentProgress: null,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 5000,
    });

    expect(p3.pane.status).toBe('completed');
    expect(p3.pane.latestPrompt).toBe('检查编译报错并修复类型错误');
    expect(p3.pane.hasReplyForLatestPrompt).toBe(true);
    expect(p3.pane.latestReply?.preview).toBe('已全部修复并通过 typecheck。');
    expect(p3.pane.currentProgress).toBeNull();
  });

  it('extracts latestPrompt/currentProgress for non-native panes and flips hasReplyForLatestPrompt false while streaming -> true when completed', () => {
    const raw = makeRawPane({ currentCommand: 'claude', paneTitle: 'claude' });

    // Baseline idle
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: '❯ 旧问题\n旧回答\n❯ ',
      native: null,
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 3000,
      now: 1000,
    });
    expect(p1.pane.latestPrompt).toBe('旧问题');
    expect(p1.pane.hasReplyForLatestPrompt).toBe(true);

    // Output changes -> actively running a new turn
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: '❯ 新问题：优化构建速度\n• Explored package.json\n• Ran pnpm build',
      native: null,
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 3000,
      now: 2000,
    });
    expect(p2.pane.status).toBe('running');
    expect(p2.pane.latestPrompt).toBe('新问题：优化构建速度');
    expect(p2.pane.hasReplyForLatestPrompt).toBe(false);
    expect(p2.pane.currentProgress).toBe('• Explored package.json\n• Ran pnpm build');

    // Output settles after silenceThresholdMs -> completed with new reply
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: '❯ 新问题：优化构建速度\n构建速度已提升 40%。\n❯ ',
      native: null,
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 3000,
      now: 3000,
    });
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'claude',
      conversationId: null,
      plainCapture: '❯ 新问题：优化构建速度\n构建速度已提升 40%。\n❯ ',
      native: null,
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 3000,
      now: 6500,
    });

    expect(p4.pane.status).toBe('completed');
    expect(p4.pane.latestPrompt).toBe('新问题：优化构建速度');
    expect(p4.pane.hasReplyForLatestPrompt).toBe(true);
    expect(p4.pane.latestReply?.preview).toContain('构建速度已提升 40%。');
    expect(p4.pane.currentProgress).toBeNull();
  });

  it('restores unread completed status when a transient post-completion monitoring or running blip ends with the same stepCount and replyHash', () => {
    const raw = makeRawPane({ paneId: '%159', windowName: 'portal' });
    const convId = 'ca5f18e3-e560-4a36-8879-dad68746a72a';
    const finalReply = {
      format: 'markdown' as const,
      preview: '全部实现与独立验证均已完成。',
      fullText: '全部实现与独立验证均已完成。',
      capturedAt: 20_000,
    };

    // Poll 1: running
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Working...',
      native: {
        conversationTitle: 'Add Android app for portal',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 77,
        isRunning: true,
        isMonitoring: false,
        hasReplyForLatestPrompt: false,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p1.pane.status).toBe('running');

    // Poll 2: completes -> unread=true, emits completed
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '全部实现与独立验证均已完成。\n> ',
      native: {
        conversationTitle: 'Add Android app for portal',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 78,
        isRunning: false,
        isMonitoring: false,
        hasReplyForLatestPrompt: true,
        latestReply: finalReply,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 20_000,
    });
    expect(p2.pane.status).toBe('completed');
    expect(p2.pane.unread).toBe(true);
    expect(p2.emittedEvent).toBe('completed');
    expect(p2.pane.lastCompletedAt).toBe(20_000);

    // Poll 3: transient post-completion monitoring blip (same stepCount=78, same reply)
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '全部实现与独立验证均已完成。\n> ',
      native: {
        conversationTitle: 'Add Android app for portal',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 78,
        isRunning: false,
        isMonitoring: true,
        hasReplyForLatestPrompt: true,
        latestReply: finalReply,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 41_000,
    });
    expect(p3.pane.status).toBe('monitoring');
    expect(p3.pane.unread).toBe(false);

    // Poll 4: blip ends with identical stepCount=78 & replyHash -> MUST restore completed + unread=true (no duplicate toast!)
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '全部实现与独立验证均已完成。\n> ',
      native: {
        conversationTitle: 'Add Android app for portal',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 78,
        isRunning: false,
        isMonitoring: false,
        hasReplyForLatestPrompt: true,
        latestReply: finalReply,
        source: 'hybrid',
      },
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 59_000,
    });
    expect(p4.pane.status).toBe('completed');
    expect(p4.pane.unread).toBe(true);
    expect(p4.pane.lastCompletedAt).toBe(20_000);
    expect(p4.emittedEvent).toBeNull();
    expect(p4.shouldPersist).toBe(true);
    expect(buildAttentionQueue([p4.pane]).map((i) => [i.paneKey, i.bucket])).toEqual([
      ['local::%159', 'unread_completed'],
    ]);
  });

  it('alerts when a brand-new post-startup agent pane already finished a fresh reply before its first poll', () => {
    const raw = makeRawPane({ paneId: 'feishu:newtopic123', currentCommand: 'agy' });
    const now = 500_000;

    // Brand new pane discovered after server startup with a reply completed 8 seconds ago -> MUST mark completed + emit event
    const freshRes = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-111111111111',
      plainCapture: null,
      native: {
        conversationTitle: '每日工作总结',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 5,
        isRunning: false,
        isMonitoring: false,
        hasReplyForLatestPrompt: true,
        lastModifiedMs: now - 8_000,
        latestReply: {
          format: 'markdown',
          preview: '已完成每日工作总结。',
          fullText: '已完成每日工作总结。',
          capturedAt: now - 8_000,
        },
        source: 'native',
      },
      prev: null,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now,
    });
    expect(freshRes.pane.status).toBe('completed');
    expect(freshRes.pane.unread).toBe(true);
    expect(freshRes.pane.lastCompletedAt).toBe(now - 8_000);
    expect(freshRes.emittedEvent).toBe('completed');
    expect(freshRes.shouldPersist).toBe(true);

    // Reopening an old historical conversation (>90s old) after startup -> MUST stay idle without false alert
    const oldRes = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: makeRawPane({ paneId: '%200' }),
      isAgent: true,
      agentKind: 'agy',
      conversationId: 'aaaaaaaa-bbbb-cccc-dddd-222222222222',
      plainCapture: null,
      native: {
        conversationTitle: 'Old Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 50,
        isRunning: false,
        isMonitoring: false,
        hasReplyForLatestPrompt: true,
        lastModifiedMs: now - 300_000,
        latestReply: {
          format: 'markdown',
          preview: 'Old reply.',
          fullText: 'Old reply.',
          capturedAt: now - 300_000,
        },
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now,
    });
    expect(oldRes.pane.status).toBe('idle');
    expect(oldRes.pane.unread).toBe(false);
    expect(oldRes.emittedEvent).toBeNull();
  });

  it('sorts Priority Attention Queue stably by lastPromptAt DESC without jumping on poll/spinner ticks or running<->monitoring transitions', () => {
    const activeGoal = {
      mode: 'goal' as const,
      active: true,
      goalTitle: '每小时巡检训练',
      phaseLabel: 'Goal 巡检 · 2/4 步',
      steps: [],
      doneSteps: 2,
      totalSteps: 4,
      percent: 50,
      currentStep: '观察 loss',
      scheduleInfo: { kind: 'timer' as const, intervalText: '每 1h', prompt: null, nextWakeAt: null },
      swarmInfo: null,
      updatedAt: 90_000,
    };

    // Prompt order: paneB (3000) > paneC (2000, monitoring) > paneA (1000, running)
    // Even though paneA has the freshest lastActivityAt (simulating staggered host poll), order must follow lastPromptAt!
    const paneA = makePane({
      hostId: '4090_133',
      paneId: '%1',
      status: 'running',
      lastPromptAt: 1_000,
      lastActivityAt: 99_999,
    });
    const paneB = makePane({
      hostId: 'local',
      paneId: '%2',
      status: 'running',
      lastPromptAt: 3_000,
      lastActivityAt: 91_000,
    });
    const paneC = makePane({
      hostId: '4090',
      paneId: '%3',
      status: 'monitoring',
      goalProgress: activeGoal,
      lastPromptAt: 2_000,
      lastActivityAt: 95_000,
    });

    const queueTick1 = buildAttentionQueue([paneA, paneB, paneC]);
    expect(queueTick1.map((i) => i.paneKey)).toEqual([
      'local::%2',
      '4090::%3',
      '4090_133::%1',
    ]);
    for (let i = 1; i < queueTick1.length; i++) {
      expect(queueTick1[i - 1].priorityScore).toBeGreaterThanOrEqual(queueTick1[i].priorityScore);
    }

    // Next tick: paneC flips from monitoring -> running and paneA's lastActivityAt jumps again:
    // queue order MUST NOT jump!
    const queueTick2 = buildAttentionQueue([
      { ...paneA, lastActivityAt: 105_000 },
      { ...paneB, lastActivityAt: 101_000 },
      { ...paneC, status: 'running', lastActivityAt: 106_000 },
    ]);
    expect(queueTick2.map((i) => i.paneKey)).toEqual([
      'local::%2',
      '4090::%3',
      '4090_133::%1',
    ]);

    // User asks a brand-new question in paneA (lastPromptAt = 5_000) -> promotes paneA cleanly to top
    const queueTick3 = buildAttentionQueue([
      { ...paneA, lastPromptAt: 5_000, lastActivityAt: 108_000 },
      { ...paneB, lastActivityAt: 109_000 },
      { ...paneC, lastActivityAt: 110_000 },
    ]);
    expect(queueTick3.map((i) => i.paneKey)).toEqual([
      '4090_133::%1',
      'local::%2',
      '4090::%3',
    ]);

    // Priority buckets remain strictly respected (needs_attention > unread_completed > pinned > active)
    // and within unread_completed items also sort by lastPromptAt DESC.
    const unreadOlderPrompt = makePane({
      paneId: '%10',
      status: 'completed',
      unread: true,
      lastPromptAt: 1_500,
      lastCompletedAt: 50_000,
      lastActivityAt: 50_000,
    });
    const unreadNewerPrompt = makePane({
      paneId: '%11',
      status: 'completed',
      unread: true,
      lastPromptAt: 4_500,
      lastCompletedAt: 40_000,
      lastActivityAt: 40_000,
    });
    const queueWithUnread = buildAttentionQueue([paneB, unreadOlderPrompt, unreadNewerPrompt]);
    expect(queueWithUnread.map((i) => [i.paneKey, i.bucket])).toEqual([
      ['local::%11', 'unread_completed'],
      ['local::%10', 'unread_completed'],
      ['local::%2', 'running'],
    ]);
  });

  it('keeps lastPromptAt stable across spinner ticks and stamps heuristic lastPromptAt only on new turn or prompt change', () => {
    const raw = makeRawPane({ paneId: '%88', currentCommand: 'opencode' });

    // Initial idle pane
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'opencode',
      conversationId: null,
      plainCapture: 'Ready.\n> ',
      native: null,
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p1.pane.lastPromptAt).toBeNull();

    // User submits prompt -> enters running turn at t=20_000 -> lastPromptAt stamped to 20_000
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'opencode',
      conversationId: null,
      plainCapture: '> 请重构状态机\n⠋ Thinking...',
      native: null,
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 20_000,
    });
    expect(p2.pane.status).toBe('running');
    expect(p2.pane.lastPromptAt).toBe(20_000);
    expect(p2.shouldPersist).toBe(true);

    // Subsequent spinner/tool output ticks at t=25_000 and t=30_000 -> lastActivityAt advances, lastPromptAt MUST stay 20_000!
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'opencode',
      conversationId: null,
      plainCapture: '> 请重构状态机\n⠙ Running tests (12/20)...',
      native: null,
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 25_000,
    });
    expect(p3.pane.status).toBe('running');
    expect(p3.pane.lastActivityAt).toBe(25_000);
    expect(p3.pane.lastPromptAt).toBe(20_000);
  });

  it('surfaces follow-up user question replies inside an active monitoring/Swarm pane with dual green+purple monitoringReplyUnread', () => {
    const raw = makeRawPane({ paneId: '%301', windowName: 'swarm-main' });
    const convId = '33333333-4444-5555-6666-777777777777';
    const activeSwarm = {
      mode: 'swarm' as const,
      active: true,
      goalTitle: '重构雷达护罩 v28',
      phaseLabel: 'Swarm 协作中 · 2/3 成员',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: null,
      swarmInfo: { title: 'v28', activeWorkers: 2, totalWorkers: 3, postCount: 14 },
      updatedAt: 10_000,
    };
    const initialReply = {
      format: 'markdown' as const,
      preview: '已派发 3 个 worker 并行优化雷达护罩结构。',
      fullText: '已派发 3 个 worker 并行优化雷达护罩结构。',
      capturedAt: 10_000,
    };
    const followUpReply = {
      format: 'markdown' as const,
      preview: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区，便于无支撑打印。',
      fullText: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区，便于无支撑打印。',
      capturedAt: 30_000,
    };

    // Poll 1: active Swarm monitoring baseline
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Waiting for swarm workers...\n> ',
      native: {
        conversationTitle: 'v28 Shroud',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 40,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '/swarm 并行优化 v28 护罩',
        lastPromptAtMs: 9_000,
        hasReplyForLatestPrompt: true,
        latestReply: initialReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p1.pane.status).toBe('monitoring');
    expect(p1.pane.unread).toBe(false);
    expect(p1.pane.monitoringReplyUnread).toBeUndefined();
    expect(hasUnreadMonitoringReply(p1.pane)).toBe(false);

    // Poll 2: user asks follow-up question while Swarm is active -> running
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '> 4 cm 平底是什么意思\n⠋ Thinking...',
      native: {
        conversationTitle: 'v28 Shroud',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 41,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '4 cm 平底是什么意思',
        lastPromptAtMs: 20_000,
        hasReplyForLatestPrompt: false,
        latestReply: initialReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 20_000,
    });
    expect(p2.pane.status).toBe('running');
    expect(p2.pane.unread).toBe(false);
    expect(p2.pane.monitoringReplyUnread).toBeUndefined();
    expect(p2.runtime.pendingMonitoringReply).toBe(true);

    // Poll 3: agent answers follow-up and returns to monitoring -> dual green+purple unread + completed event!
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区，便于无支撑打印。\n> ',
      native: {
        conversationTitle: 'v28 Shroud',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 43,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '4 cm 平底是什么意思',
        lastPromptAtMs: 20_000,
        hasReplyForLatestPrompt: true,
        latestReply: followUpReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 30_000,
    });
    expect(p3.pane.status).toBe('monitoring');
    expect(p3.pane.unread).toBe(true);
    expect(p3.pane.monitoringReplyUnread).toBe(true);
    expect(p3.pane.lastCompletedAt).toBe(30_000);
    expect(p3.emittedEvent).toBe('completed');
    expect(p3.shouldPersist).toBe(true);
    expect(hasUnreadMonitoringReply(p3.pane)).toBe(true);

    // Classified into unread_completed in attentionQueue, AND counted in BOTH unreadCompleted and monitoring!
    const queue = buildAttentionQueue([p3.pane]);
    expect(queue.map((q) => [q.paneKey, q.bucket])).toEqual([['local::%301', 'unread_completed']]);

    const stats = computeHostStats([p3.pane]);
    expect(stats.unreadCompleted).toBe(1);
    expect(stats.monitoring).toBe(1);

    const trees = buildSessionTrees([p3.pane], new Map([['$1', true]]), new Map([['@1', true]]));
    expect(trees[0].unreadCount).toBe(1);
    expect(trees[0].monitoringCount).toBe(1);
    expect(trees[0].windows[0].unreadCount).toBe(1);
    expect(trees[0].windows[0].monitoringCount).toBe(1);

    // Snapshot-delta round-trip MUST preserve monitoringReplyUnread and dual unreadCount + monitoringCount parity!
    const hostInfo: HostInfo = {
      id: 'local',
      name: '本机',
      type: 'local',
      enabled: true,
      isLocal: true,
      order: 0,
      connectionState: 'connected',
      lastSeenAt: 30_000,
      latencyMs: 1,
      errorMessage: null,
      stats,
    };
    const snap1 = assembleSnapshot([{ host: hostInfo, sessions: buildSessionTrees([p1.pane], new Map([['$1', true]]), new Map([['@1', true]])) }], 10_000);
    const snap3 = assembleSnapshot([{ host: hostInfo, sessions: trees }], 30_000);
    const norm1 = normalizeSnapshot(snap1);
    const norm3 = normalizeSnapshot(snap3);
    const diff = computeSnapshotDelta(norm1, norm3, 2, 1);
    expect(diff).not.toBeNull();
    const applied = applySnapshotDelta(norm1, 1, diff!.delta);
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      const rematerialized = materializeSnapshot(applied.state);
      const sess = rematerialized.trees[0].sessions[0];
      expect(sess.unreadCount).toBe(1);
      expect(sess.monitoringCount).toBe(1);
      expect(sess.windows[0].unreadCount).toBe(1);
      expect(sess.windows[0].monitoringCount).toBe(1);
      expect(sess.windows[0].panes[0].monitoringReplyUnread).toBe(true);
    }
  });

  it('catches fast follow-up replies answered between two polls (monitoring -> monitoring) without missing unread completion', () => {
    const raw = makeRawPane({ paneId: '%302', windowName: 'fast-followup' });
    const convId = '44444444-5555-6666-7777-888888888888';
    const routineSchedule = {
      mode: 'schedule' as const,
      active: true,
      goalTitle: '每小时巡检',
      phaseLabel: '定时巡检 · 每 1h',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: { kind: 'cron' as const, intervalText: '每 1h', prompt: null, nextWakeAt: null },
      swarmInfo: null,
      updatedAt: 10_000,
    };

    // Poll 1: sleeping routine schedule monitor
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Scheduled check active.\n> ',
      native: {
        conversationTitle: 'Hourly Patrol',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 15,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '/schedule 每小时巡检一次',
        lastPromptAtMs: 5_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '已设置每小时巡检。',
          fullText: '已设置每小时巡检。',
          capturedAt: 5_500,
        },
        goalProgress: routineSchedule,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p1.pane.status).toBe('monitoring');
    expect(p1.pane.unread).toBe(false);
    // Routine schedule sleeping without follow-up reply stays out of attentionQueue
    expect(buildAttentionQueue([p1.pane])).toHaveLength(0);

    // Poll 2: user asked a quick question and agent answered before next poll (monitoring -> monitoring)
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '当前显存占用 14.2 GB。\n> ',
      native: {
        conversationTitle: 'Hourly Patrol',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 17,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '现在显存占用多少？',
        lastPromptAtMs: 18_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '当前显存占用 14.2 GB。',
          fullText: '当前显存占用 14.2 GB。',
          capturedAt: 19_000,
        },
        goalProgress: routineSchedule,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 20_000,
    });
    expect(p2.pane.status).toBe('monitoring');
    expect(p2.pane.unread).toBe(true);
    expect(p2.pane.monitoringReplyUnread).toBe(true);
    expect(p2.emittedEvent).toBe('completed');
    // Even for a routine scheduled monitor, an explicit user follow-up reply surfaces in unread_completed!
    expect(buildAttentionQueue([p2.pane]).map((q) => [q.paneKey, q.bucket])).toEqual([
      ['local::%302', 'unread_completed'],
    ]);
  });

  it('preserves unread monitoringReplyUnread across routine Swarm/cron wakeups on the same prompt and never re-emits completed after read', () => {
    const raw = makeRawPane({ paneId: '%303', windowName: 'swarm-ticks' });
    const convId = '55555555-6666-7777-8888-999999999999';
    const activeSwarm = {
      mode: 'swarm' as const,
      active: true,
      goalTitle: 'Swarm Task',
      phaseLabel: 'Swarm 协作中 · 2/2 成员',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: null,
      swarmInfo: { title: 'Swarm Task', activeWorkers: 2, totalWorkers: 2, postCount: 10 },
      updatedAt: 10_000,
    };
    const answerReply = {
      format: 'markdown' as const,
      preview: '平底宽度已调整为 4 cm。',
      fullText: '平底宽度已调整为 4 cm。',
      capturedAt: 20_000,
    };

    // Baseline monitoring -> fast follow-up reply completes
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '> ',
      native: {
        conversationTitle: 'Swarm Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 20,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '/swarm 启动任务',
        lastPromptAtMs: 5_000,
        hasReplyForLatestPrompt: true,
        latestReply: { format: 'markdown', preview: '已启动。', fullText: '已启动。', capturedAt: 6_000 },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 10_000,
    });

    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '平底宽度已调整为 4 cm。\n> ',
      native: {
        conversationTitle: 'Swarm Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 22,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '改成 4 cm 平底',
        lastPromptAtMs: 18_000,
        hasReplyForLatestPrompt: true,
        latestReply: answerReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 20_000,
    });
    expect(p2.pane.monitoringReplyUnread).toBe(true);
    expect(p2.emittedEvent).toBe('completed');

    // Routine Swarm worker wakeup while still UNREAD (same prompt + same lastPromptAtMs) -> running
    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Reading board update...',
      native: {
        conversationTitle: 'Swarm Task',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 24,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '改成 4 cm 平底',
        lastPromptAtMs: 18_000,
        hasReplyForLatestPrompt: true,
        latestReply: answerReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 25_000,
    });
    expect(p3.pane.status).toBe('running');
    expect(p3.pane.unread).toBe(false);
    expect(p3.runtime.savedMonitoringReplyUnread).toBe(true);
    expect(p3.runtime.pendingMonitoringReply).toBe(false);

    // Coordinator parks back in monitoring -> MUST preserve monitoringReplyUnread=true with NO duplicate completed event!
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Waiting on swarm...',
      native: {
        conversationTitle: 'Swarm Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 26,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '改成 4 cm 平底',
        lastPromptAtMs: 18_000,
        hasReplyForLatestPrompt: true,
        latestReply: answerReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 28_000,
    });
    expect(p4.pane.status).toBe('monitoring');
    expect(p4.pane.unread).toBe(true);
    expect(p4.pane.monitoringReplyUnread).toBe(true);
    expect(p4.emittedEvent).toBeNull();

    // User reads the pane (simulating monitor.setPaneRead(key, false))
    const readRuntime = {
      ...p4.runtime,
      unread: false,
      monitoringReplyUnread: false,
      savedMonitoringReplyUnread: false,
      lastReadAt: 30_000,
    };

    // Another routine Swarm wakeup on the SAME prompt after being read -> MUST NOT re-emit completed or re-set unread!
    const p5 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Worker 2 posted status...',
      native: {
        conversationTitle: 'Swarm Task',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 28,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '改成 4 cm 平底',
        lastPromptAtMs: 18_000,
        hasReplyForLatestPrompt: false, // Even if a source forces false while running, identical lastPromptAtMs identifies routine wakeup
        latestReply: answerReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: readRuntime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 35_000,
    });
    expect(p5.pane.status).toBe('running');
    expect(p5.runtime.pendingMonitoringReply).toBe(false);

    const p6 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Waiting on swarm...',
      native: {
        conversationTitle: 'Swarm Task',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 30,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '改成 4 cm 平底',
        lastPromptAtMs: 18_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '已收到 worker-2 进展，继续等待 worker-3。',
          fullText: '已收到 worker-2 进展，继续等待 worker-3。',
          capturedAt: 37_000,
        },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: p5.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 38_000,
    });
    expect(p6.pane.status).toBe('monitoring');
    expect(p6.pane.unread).toBe(false);
    expect(p6.pane.monitoringReplyUnread).toBeUndefined();
    expect(p6.emittedEvent).toBeNull();
  });

  it('does not false-trigger monitoringReplyUnread when launching /goal, /swarm, or /schedule and preserves real unread monitoring reply across restart hydration', () => {
    const raw = makeRawPane({ paneId: '%304', windowName: 'goal-launch' });
    const convId = '66666666-7777-8888-9999-000000000000';
    const activeGoal = {
      mode: 'goal' as const,
      active: true,
      goalTitle: '监督编译并验证',
      phaseLabel: 'Goal 巡检 · 1/3 步',
      steps: [{ title: '编译', status: 'done' as const }, { title: '测试', status: 'in_progress' as const }],
      doneSteps: 1,
      totalSteps: 2,
      percent: 50,
      currentStep: '测试',
      scheduleInfo: { kind: 'timer' as const, intervalText: '每 2 分钟', prompt: null, nextWakeAt: null },
      swarmInfo: null,
      updatedAt: 10_000,
    };

    // Start from idle -> launch /goal -> running -> monitoring: MUST NOT trigger monitoringReplyUnread
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '> ',
      native: {
        conversationTitle: 'Goal Launch',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 5,
        isRunning: false,
        isMonitoring: false,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 5_000,
    });

    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '> /goal 监督编译并验证\nWorking...',
      native: {
        conversationTitle: 'Goal Launch',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 7,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '/goal 监督编译并验证',
        lastPromptAtMs: 8_000,
        hasReplyForLatestPrompt: false,
        goalProgress: activeGoal,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 8_000,
    });

    const p3 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '已启动 Goal 巡检。\n> ',
      native: {
        conversationTitle: 'Goal Launch',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 9,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '/goal 监督编译并验证',
        lastPromptAtMs: 8_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '已启动 Goal 巡检。',
          fullText: '已启动 Goal 巡检。',
          capturedAt: 10_000,
        },
        goalProgress: activeGoal,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p3.pane.status).toBe('monitoring');
    expect(p3.pane.unread).toBe(false);
    expect(p3.pane.monitoringReplyUnread).toBeUndefined();
    expect(p3.emittedEvent).toBeNull();

    // Launching /swarm while already monitoring also does NOT false-trigger monitoringReplyUnread
    const p4 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '已启动 Swarm 协作。\n> ',
      native: {
        conversationTitle: 'Goal Launch',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 12,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '/swarm 派发测试 worker',
        lastPromptAtMs: 15_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '已启动 Swarm 协作。',
          fullText: '已启动 Swarm 协作。',
          capturedAt: 16_000,
        },
        goalProgress: { ...activeGoal, mode: 'swarm' },
        source: 'hybrid',
      },
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 16_000,
    });
    expect(p4.pane.status).toBe('monitoring');
    expect(p4.pane.unread).toBe(false);
    expect(p4.pane.monitoringReplyUnread).toBeUndefined();
    expect(p4.emittedEvent).toBeNull();

    // Restart hydration: real unread monitoring follow-up reply survives restart!
    const hydratedFollowUp = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '构建耗时的瓶颈在测试并发。\n> ',
      native: {
        conversationTitle: 'Goal Launch',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 20,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '为什么这一步变慢了？',
        lastPromptAtMs: 25_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '构建耗时的瓶颈在测试并发。',
          fullText: '构建耗时的瓶颈在测试并发。',
          capturedAt: 26_000,
        },
        goalProgress: activeGoal,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'local::%304',
        unread: true,
        pinned: false,
        customAlias: null,
        lastCompletedAt: 26_000,
        lastReadAt: null,
        latestReply: null,
        updatedAt: 26_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 30_000,
    });
    expect(hydratedFollowUp.pane.status).toBe('monitoring');
    expect(hydratedFollowUp.pane.unread).toBe(true);
    expect(hydratedFollowUp.pane.monitoringReplyUnread).toBe(true);
    expect(hydratedFollowUp.emittedEvent).toBeNull();
  });

  it('keeps pure purple monitoring (no unread/completed/lastCompletedAt bump) when a new user requirement dispatches Swarm work, while preserving standalone Q&A dual badge and clearing it on new prompt', () => {
    const raw = makeRawPane({ paneId: '%305', windowName: 'token-usage' });
    const convId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
    const activeSwarm = {
      mode: 'swarm' as const,
      active: true,
      goalTitle: 'Implement mid-cycle split',
      phaseLabel: 'Swarm 协作中 · 0/5 成员',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: null,
      swarmInfo: { title: 'Implement mid-cycle split', activeWorkers: 1, totalWorkers: 5, postCount: 12 },
      updatedAt: 10_000,
    };

    // Baseline active Swarm monitoring (had an older completed timestamp from an earlier turn at t=5_000)
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: 'Waiting on swarm...\n> ',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 50,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '/swarm Implement mid-cycle split',
        lastPromptAtMs: 8_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: {
          format: 'markdown',
          preview: '已启动 Swarm 协作。',
          fullText: '已启动 Swarm 协作。',
          capturedAt: 9_000,
        },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'local::%305',
        unread: false,
        pinned: false,
        customAlias: null,
        lastCompletedAt: 5_000,
        lastReadAt: 5_500,
        latestReply: null,
        updatedAt: 5_500,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p1.pane.status).toBe('monitoring');
    expect(p1.pane.unread).toBe(false);
    expect(p1.pane.monitoringReplyUnread).toBeUndefined();
    expect(p1.pane.lastCompletedAt).toBe(5_000);

    // (a) User sends a NEW requirement inside active Swarm; coordinator runs, calls swarm(add),
    //     and replies "收到！已并行启动 light-research..." -> dispatchedWorkInCurrentTurn=true!
    const pReqRunning = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '> 以及白色的token usage网页也可以参考3789和3800的白色风格改造下\n⠋ Spawning @light-research...',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 52,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '以及白色的token usage网页也可以参考3789和3800的白色风格改造下',
        lastPromptAtMs: 20_000,
        hasReplyForLatestPrompt: false,
        dispatchedWorkInCurrentTurn: false,
        latestReply: p1.pane.latestReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 20_000,
    });
    expect(pReqRunning.pane.status).toBe('running');

    const pReqDispatched = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '收到！已并行启动 light-research 提取白色风格。\n> ',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 55,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '以及白色的token usage网页也可以参考3789和3800的白色风格改造下',
        lastPromptAtMs: 20_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: {
          format: 'markdown',
          preview: '收到！已并行启动 light-research 提取白色风格。',
          fullText: '收到！已并行启动 light-research 提取白色风格。',
          capturedAt: 24_000,
        },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: pReqRunning.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 25_000,
    });
    expect(pReqDispatched.pane.status).toBe('monitoring');
    expect(pReqDispatched.pane.unread).toBe(false);
    expect(pReqDispatched.pane.monitoringReplyUnread).toBeUndefined();
    expect(pReqDispatched.emittedEvent).toBeNull();
    expect(pReqDispatched.pane.lastCompletedAt).toBe(5_000);
    expect(hasUnreadMonitoringReply(pReqDispatched.pane)).toBe(false);
    expect(buildAttentionQueue([pReqDispatched.pane]).map((q) => [q.paneKey, q.bucket])).toEqual([
      ['local::%305', 'monitoring'],
    ]);

    // Also verify fast 1-poll monitoring -> monitoring dispatch (without catching running in between)
    const pFastDispatch = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '收到！已追加 worker 处理导出。\n> ',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 58,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '顺便把 CSV 导出也一起做了',
        lastPromptAtMs: 30_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: {
          format: 'markdown',
          preview: '收到！已追加 worker 处理导出。',
          fullText: '收到！已追加 worker 处理导出。',
          capturedAt: 31_000,
        },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: pReqDispatched.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 32_000,
    });
    expect(pFastDispatch.pane.status).toBe('monitoring');
    expect(pFastDispatch.pane.unread).toBe(false);
    expect(pFastDispatch.pane.monitoringReplyUnread).toBeUndefined();
    expect(pFastDispatch.emittedEvent).toBeNull();
    expect(pFastDispatch.pane.lastCompletedAt).toBe(5_000);

    // (b) Standalone Q&A ("4 cm 平底是什么意思", dispatchedWorkInCurrentTurn=false) inside active Swarm
    //     MUST still light up dual green+purple unread + emit 'completed'!
    const pQa = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区。\n> ',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 60,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '4 cm 平底是什么意思',
        lastPromptAtMs: 40_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: false,
        latestReply: {
          format: 'markdown',
          preview: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区。',
          fullText: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区。',
          capturedAt: 41_000,
        },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: pFastDispatch.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 42_000,
    });
    expect(pQa.pane.status).toBe('monitoring');
    expect(pQa.pane.unread).toBe(true);
    expect(pQa.pane.monitoringReplyUnread).toBe(true);
    expect(pQa.pane.lastCompletedAt).toBe(42_000);
    expect(pQa.emittedEvent).toBe('completed');
    expect(buildAttentionQueue([pQa.pane]).map((q) => [q.paneKey, q.bucket])).toEqual([
      ['local::%305', 'unread_completed'],
    ]);

    // (c1) Sending a brand-new user prompt while monitoringReplyUnread=true (still monitoring, no reply yet)
    //      immediately clears unread and monitoringReplyUnread!
    const pNewWhileMonitoring = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '> 再补一个暗色主题切换开关\n',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 61,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '再补一个暗色主题切换开关',
        lastPromptAtMs: 50_000,
        hasReplyForLatestPrompt: false,
        dispatchedWorkInCurrentTurn: false,
        latestReply: pQa.pane.latestReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: pQa.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 50_000,
    });
    expect(pNewWhileMonitoring.pane.status).toBe('monitoring');
    expect(pNewWhileMonitoring.pane.unread).toBe(false);
    expect(pNewWhileMonitoring.pane.monitoringReplyUnread).toBeUndefined();
    expect(pNewWhileMonitoring.emittedEvent).toBeNull();

    // (c2) Sending a brand-new user prompt while monitoringReplyUnread=true that transitions to running
    //      immediately clears unread, monitoringReplyUnread, and savedMonitoringReplyUnread!
    const pNewRunning = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '> 再把移动端图表一起重构\n⠋ Working...',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 62,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '再把移动端图表一起重构',
        lastPromptAtMs: 60_000,
        hasReplyForLatestPrompt: false,
        dispatchedWorkInCurrentTurn: false,
        latestReply: pQa.pane.latestReply,
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: pQa.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 60_000,
    });
    expect(pNewRunning.pane.status).toBe('running');
    expect(pNewRunning.pane.unread).toBe(false);
    expect(pNewRunning.pane.monitoringReplyUnread).toBeUndefined();
    expect(pNewRunning.runtime.savedMonitoringReplyUnread).toBe(false);

    // (c3) Sending a brand-new user prompt while monitoringReplyUnread=true that dispatches work in 1 poll
    //      immediately clears unread & monitoringReplyUnread and does NOT bump lastCompletedAt!
    const pNewDispatchedInOnePoll = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '收到！已派发 @mobile-charts 处理。\n> ',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 65,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '再把移动端图表一起重构',
        lastPromptAtMs: 60_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: {
          format: 'markdown',
          preview: '收到！已派发 @mobile-charts 处理。',
          fullText: '收到！已派发 @mobile-charts 处理。',
          capturedAt: 61_000,
        },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: pQa.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 62_000,
    });
    expect(pNewDispatchedInOnePoll.pane.status).toBe('monitoring');
    expect(pNewDispatchedInOnePoll.pane.unread).toBe(false);
    expect(pNewDispatchedInOnePoll.pane.monitoringReplyUnread).toBeUndefined();
    expect(pNewDispatchedInOnePoll.pane.lastCompletedAt).toBe(42_000);
    expect(pNewDispatchedInOnePoll.emittedEvent).toBeNull();

    // Restart hydration must also reject monitoringReplyUnread if dispatchedWorkInCurrentTurn=true
    const hydratedDispatched = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: convId,
      plainCapture: '收到！已派发 @mobile-charts 处理。\n> ',
      native: {
        conversationTitle: 'Token Usage',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 65,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '再把移动端图表一起重构',
        lastPromptAtMs: 60_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: {
          format: 'markdown',
          preview: '收到！已派发 @mobile-charts 处理。',
          fullText: '收到！已派发 @mobile-charts 处理。',
          capturedAt: 61_000,
        },
        goalProgress: activeSwarm,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'local::%305',
        unread: true,
        pinned: false,
        customAlias: null,
        lastCompletedAt: 61_000,
        lastReadAt: null,
        latestReply: null,
        updatedAt: 61_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 70_000,
    });
    expect(hydratedDispatched.pane.status).toBe('monitoring');
    expect(hydratedDispatched.pane.unread).toBe(false);
    expect(hydratedDispatched.pane.monitoringReplyUnread).toBeUndefined();
    expect(hydratedDispatched.shouldPersist).toBe(true);
  });

  it('keeps go2 skill moe (Swarm Done + 3h timer running) and g1 getup smp e2e (Swarm Done + cron running) in monitoring across follow-up Q&A completion, never idle or completed', () => {
    const go2Raw = makeRawPane({ paneId: '%32', sessionName: 'go2', windowIndex: 1, paneIndex: 2 });
    const go2ConvId = '85f1004a-dac2-415c-8336-9a23ca9a949c';
    const go2Screen = [
      '  已完成数据包解压与 5 模型对比分析。',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Implement, verify & launch v0.3.post13 climb …)  Done · 60 posts · alt+s board · alt+x dismiss',
      '  ● [15:06:54] 3h timer running',
      '────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · high · 1 task(s) · /tasks',
    ].join('\n');

    // Poll 1: initial hydration even when native missed the timer (scrolled out of transcript tail)
    const p1 = evaluatePaneTransition({
      hostId: '4090_133',
      hostName: '4090_133',
      raw: go2Raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: go2ConvId,
      plainCapture: go2Screen,
      native: {
        conversationTitle: 'go2 skill moe',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 6434,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '/goal 全程监督 post18 训练',
        lastPromptAtMs: 10_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: { format: 'markdown', preview: '已设置 3h 定时巡检', fullText: '已设置 3h 定时巡检', capturedAt: 11_000 },
        goalProgress: null,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 20_000,
    });
    expect(p1.pane.status).toBe('monitoring');
    expect(p1.pane.goalProgress?.active).toBe(true);
    expect(p1.pane.goalProgress?.mode).toBe('schedule');
    expect(p1.pane.goalProgress?.scheduleInfo?.kind).toBe('timer');

    // Poll 2: user sends follow-up Q&A while 3h timer keeps running
    const p2 = evaluatePaneTransition({
      hostId: '4090_133',
      hostName: '4090_133',
      raw: go2Raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: go2ConvId,
      plainCapture: go2Screen,
      native: {
        conversationTitle: 'go2 skill moe',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 6480,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '分析这次 MuJoCo 仿真测试表现',
        lastPromptAtMs: 30_000,
        hasReplyForLatestPrompt: false,
        dispatchedWorkInCurrentTurn: false,
        latestReply: p1.pane.latestReply,
        goalProgress: null,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 31_000,
    });
    expect(p2.pane.status).toBe('running');

    // Poll 3: follow-up Q&A finishes cleanly while 3h timer is STILL running on screen
    // Must become monitoring + monitoringReplyUnread=true (dual green+purple), NEVER idle/completed!
    const p3 = evaluatePaneTransition({
      hostId: '4090_133',
      hostName: '4090_133',
      raw: go2Raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: go2ConvId,
      plainCapture: go2Screen,
      native: {
        conversationTitle: 'go2 skill moe',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 6516,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '分析这次 MuJoCo 仿真测试表现',
        lastPromptAtMs: 30_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: false,
        latestReply: { format: 'markdown', preview: '已完成数据包解压与 5 模型对比分析', fullText: '已完成数据包解压与 5 模型对比分析', capturedAt: 40_000 },
        goalProgress: null,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 41_000,
    });
    expect(p3.pane.status).toBe('monitoring');
    expect(p3.pane.unread).toBe(true);
    expect(p3.pane.monitoringReplyUnread).toBe(true);
    expect(p3.pane.goalProgress?.active).toBe(true);
    expect(p3.pane.goalProgress?.mode).toBe('schedule');
    expect(p3.emittedEvent).toBe('completed');

    // g1 getup smp e2e: Swarm(...) Done + `[16:02:19] cron (every 2 hours) running`
    const g1Raw = makeRawPane({ paneId: '%419', sessionName: 'g1', windowIndex: 1, paneIndex: 4 });
    const g1Screen = [
      '  v0.2.5.post28 巡检正常。继续后台看护。',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Implement v0.2.5.post27 5-skill getup fix, com…)  Done · 144 posts · alt+s board · alt+x dismiss',
      '  ● [16:02:19] cron (every 2 hours) running',
      '────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 1 task(s) · /tasks',
    ].join('\n');

    const g1Res = evaluatePaneTransition({
      hostId: '4090_133',
      hostName: '4090_133',
      raw: g1Raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: '8d3464a2-f538-4347-a4a5-b9d7526aa4ee',
      plainCapture: g1Screen,
      native: {
        conversationTitle: 'g1 getup smp e2e',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 1775,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '目前的训练表现是否有提升',
        lastPromptAtMs: 15_000,
        hasReplyForLatestPrompt: true,
        latestReply: { format: 'markdown', preview: '巡检正常', fullText: '巡检正常', capturedAt: 42_000 },
        goalProgress: null,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 45_000,
    });
    expect(g1Res.pane.status).toBe('monitoring');
    expect(g1Res.pane.goalProgress?.active).toBe(true);
    expect(g1Res.pane.goalProgress?.mode).toBe('schedule');
    expect(g1Res.pane.goalProgress?.scheduleInfo?.kind).toBe('cron');
  });

  it('keeps active Swarm (host:7.2) in monitoring across Conversation compacted and transient native monitoring drops while live Agent workers are on screen', () => {
    const raw = makeRawPane({ paneId: '%158', sessionName: 'host', windowIndex: 7, paneIndex: 2 });
    const convId = '88fd75fe-4f05-461b-b326-5987903041bf';
    const activeSwarmGoal = {
      mode: 'swarm' as const,
      active: true,
      goalTitle: 'Fix Alt-Screen Scroll Overlays & Monitoring State Leaks',
      phaseLabel: 'Swarm 协作中 · 2/4 成员',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: null,
      swarmInfo: {
        title: 'Fix Alt-Screen Scroll Overlays & Monitoring State Leaks',
        activeWorkers: 2,
        totalWorkers: 4,
        postCount: 163,
      },
      updatedAt: 10_000,
    };
    const swarmScreen = [
      '  Conversation compacted',
      '  已经新增第 3 位 Swarm 成员 monitoring-state-fixer 与前两路并行排查修复。',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Fix Alt-Screen Overlay Lines & Sticky Prompt Sync)  coordinator: @monitoring-state-fixer … · 163 posts · alt+s board · alt+x dismiss',
      '  ● Agent(worker: Swarm Worker (monitoring-state-fixer))  Inspecting state-machine · 1m12s',
      '  ● Agent(worker: Swarm Worker (stitcher-overlay-fixer))  Editing files · 9m42s',
      '────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 2 subagents · /agents',
    ].join('\n');

    // Poll 1: Swarm monitoring
    const p1 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: swarmScreen,
      native: {
        conversationTitle: 'Agent monitor',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 4711,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '修复最近完成泄露',
        lastPromptAtMs: 10_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: { format: 'markdown', preview: '已派发 3 路并行修复', fullText: '已派发 3 路并行修复', capturedAt: 11_000 },
        goalProgress: activeSwarmGoal,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 12_000,
    });
    expect(p1.pane.status).toBe('monitoring');

    // Poll 2: transient tick right after compaction / worker handoff where native momentarily reports
    // isMonitoring=false while live footer still shows Agent(worker: ...) and 2 subagents
    const p2 = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: swarmScreen,
      native: {
        conversationTitle: 'Agent monitor',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 4711,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '修复最近完成泄露',
        lastPromptAtMs: 10_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: p1.pane.latestReply,
        goalProgress: null,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 14_000,
    });
    expect(p2.pane.status).toBe('monitoring');
    expect(p2.pane.goalProgress?.active).toBe(true);
    expect(p2.pane.goalProgress?.mode).toBe('swarm');
    expect(p2.emittedEvent).toBeNull();
  });

  it('pushes Upgrade Go2 USD (%703) into 待看 (completed + unread=true) immediately when Swarm finishes with [done] & kill, and preserves unread across post-completion monitor wakeups (local::%61 JQ)', () => {
    const raw = makeRawPane({ paneId: '%703', sessionName: 'go2', windowIndex: 1, paneIndex: 3 });
    const convId = 'd6ed6f26-8c89-458c-b4b4-94e81fdaec5a';
    const activeSwarmGoal = {
      mode: 'swarm' as const,
      active: true,
      goalTitle: 'Go2 collision URDF/USD upgrade and verification',
      phaseLabel: 'Swarm 协作中 · 1/3 成员',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: null,
      swarmInfo: {
        title: 'Go2 collision URDF/USD upgrade and verification',
        activeWorkers: 1,
        totalWorkers: 3,
        postCount: 17,
      },
      updatedAt: 100_000,
    };

    const doneScreen = [
      '  全部代码切换、验证、commit 与 push 已完成：Commit 2f0e6fa。',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Go2 collision URDF/USD upgrade and verification)  Done · 19 posts · alt+s board · alt+x dismiss',
      '────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                               Gemini Neon · xhigh',
    ].join('\n');

    // Poll 1: Swarm actively monitoring while collision-author commits & pushes
    const p1 = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '收到，已记录安排。\n> ',
      native: {
        conversationTitle: 'Check mixed and skill MoE USDs',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 225,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '完成后将对应的模型先进行一次commit和push',
        lastPromptAtMs: 50_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        swarmConcluded: false,
        latestReply: { format: 'markdown', preview: '收到，已记录安排', fullText: '收到，已记录安排', capturedAt: 60_000 },
        goalProgress: activeSwarmGoal,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 100_000,
    });
    expect(p1.pane.status).toBe('monitoring');
    expect(p1.pane.unread).toBe(false);

    // Poll 2: Coordinator wakes up on #18 [done], posts #19 [done], kills workers, writes final summary
    const p2 = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '⠋ Streaming final summary...',
      native: {
        conversationTitle: 'Check mixed and skill MoE USDs',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 234,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '完成后将对应的模型先进行一次commit和push',
        lastPromptAtMs: 50_000,
        hasReplyForLatestPrompt: false,
        dispatchedWorkInCurrentTurn: false,
        swarmConcluded: true,
        latestReply: p1.pane.latestReply,
        goalProgress: null,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 110_000,
    });
    expect(p2.pane.status).toBe('running');

    // Poll 3: Coordinator finishes -> IDLE, Swarm(...) Done on screen, even if cached native transiently
    // lags with pure Swarm isMonitoring=true -> MUST immediately complete and push into 待看 (unread=true)!
    const finalReply = {
      format: 'markdown' as const,
      preview: '全部代码切换、验证、commit 与 push 已完成：Commit 2f0e6fa。',
      fullText: '全部代码切换、验证、commit 与 push 已完成：Commit 2f0e6fa。',
      capturedAt: 115_000,
    };
    const p3 = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: doneScreen,
      native: {
        conversationTitle: 'Check mixed and skill MoE USDs',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 236,
        isRunning: false,
        isMonitoring: true, // simulates 4s remote cache lag
        latestPrompt: '完成后将对应的模型先进行一次commit和push',
        lastPromptAtMs: 50_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: false,
        swarmConcluded: true,
        latestReply: finalReply,
        goalProgress: activeSwarmGoal,
        source: 'hybrid',
      },
      prev: p2.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 118_000,
    });
    expect(p3.pane.status).toBe('completed');
    expect(p3.pane.unread).toBe(true);
    expect(p3.emittedEvent).toBe('completed');
    expect(p3.pane.lastCompletedAt).toBe(118_000);
    expect(buildAttentionQueue([p3.pane]).map((q) => [q.paneKey, q.bucket])).toEqual([
      ['4090-133-97dd5d::%703', 'unread_completed'],
    ]);

    // Poll 4 (exact local::%61 JQ regression): 46s later, unkilled Swarm `monitor` worker wakes up,
    // rendering `● Agent(worker: Swarm Worker (monitor))` + `1 subagents · /agents` below `Swarm(...) Done`!
    // MUST stay `completed` with `unread = true` (never flip to monitoring or wipe unread)!
    const monitorWakeScreen = [
      '  全部代码切换、验证、commit 与 push 已完成：Commit 2f0e6fa。',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Go2 collision URDF/USD upgrade and verification)  Done · 19 posts · alt+s board · alt+x dismiss',
      '  ● Agent(worker: Swarm Worker (monitor))  Checking board · 5s',
      '────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 1 subagents · /agents',
    ].join('\n');
    const p4 = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: monitorWakeScreen,
      native: {
        conversationTitle: 'Check mixed and skill MoE USDs',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 236,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '完成后将对应的模型先进行一次commit和push',
        lastPromptAtMs: 50_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: false,
        swarmConcluded: true,
        latestReply: finalReply,
        goalProgress: null,
        source: 'hybrid',
      },
      prev: p3.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 164_000,
    });
    expect(p4.pane.status).toBe('completed');
    expect(p4.pane.unread).toBe(true);
    expect(p4.emittedEvent).toBeNull();

    // Poll 5 & 6: Even if a transient monitoring blip still occurs on the SAME prompt while
    // `dispatchedWorkInCurrentTurn = true`, `savedUnreadBeforeActive` MUST survive and restore
    // `status = 'completed', unread = true` once the blip clears!
    const p5Blip = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: doneScreen,
      native: {
        conversationTitle: 'Check mixed and skill MoE USDs',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 236,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '完成后将对应的模型先进行一次commit和push',
        lastPromptAtMs: 50_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        latestReply: finalReply,
        goalProgress: {
          mode: 'background',
          active: true,
          goalTitle: null,
          phaseLabel: '后台任务持续监控中',
          steps: [],
          doneSteps: 0,
          totalSteps: 0,
          percent: null,
          currentStep: null,
          scheduleInfo: null,
          swarmInfo: null,
          updatedAt: 165_000,
        },
        source: 'hybrid',
      },
      prev: p4.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 165_000,
    });
    expect(p5Blip.pane.status).toBe('monitoring');
    expect(p5Blip.runtime.savedUnreadBeforeActive).toBe(true);

    const p6Recovered = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: doneScreen,
      native: {
        conversationTitle: 'Check mixed and skill MoE USDs',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 236,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '完成后将对应的模型先进行一次commit和push',
        lastPromptAtMs: 50_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        swarmConcluded: true,
        latestReply: finalReply,
        goalProgress: null,
        source: 'hybrid',
      },
      prev: p5Blip.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 170_000,
    });
    expect(p6Recovered.pane.status).toBe('completed');
    expect(p6Recovered.pane.unread).toBe(true);
    expect(p6Recovered.emittedEvent).toBeNull();
  });

  it('emits completed + monitoringReplyUnread when a Swarm concludes inside a pane that still has a background 3h timer, without false-firing on routine timer check-ins', () => {
    const raw = makeRawPane({ paneId: '%32', sessionName: 'go2', windowIndex: 1, paneIndex: 2 });
    const convId = '85f1004a-dac2-415c-8336-9a23ca9a949c';
    const timerGoal = {
      mode: 'schedule' as const,
      active: true,
      goalTitle: null,
      phaseLabel: '定时监督中 · 每 3 小时',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: { kind: 'timer' as const, intervalText: '每 3 小时', prompt: 'check', nextWakeAt: 999_999 },
      swarmInfo: null,
      updatedAt: 10_000,
    };
    const swarmAndTimerGoal = {
      ...timerGoal,
      mode: 'swarm' as const,
      goalTitle: 'Upgrade Go2 USD',
      phaseLabel: 'Swarm 协作中 · 1/2 成员',
      swarmInfo: { title: 'Upgrade Go2 USD', activeWorkers: 1, totalWorkers: 2, postCount: 8 },
    };

    // Poll 1: Swarm + 3h timer both active
    const p1 = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '已派出 worker 处理。\n> ',
      native: {
        conversationTitle: 'go2 skill moe',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 100,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '重构并提交',
        lastPromptAtMs: 5_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: true,
        swarmConcluded: false,
        latestReply: { format: 'markdown', preview: '已派出 worker', fullText: '已派出 worker', capturedAt: 8_000 },
        goalProgress: swarmAndTimerGoal,
        source: 'hybrid',
      },
      prev: null,
      persisted: null,
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: 10_000,
    });
    expect(p1.pane.status).toBe('monitoring');
    expect(p1.pane.unread).toBe(false);

    // Poll 2: Swarm concludes ([done], swarmConcluded=true, dispatchedWorkInCurrentTurn=false) while 3h timer stays active
    const p2 = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: 'Swarm 全部任务已完成并 push。\n> ',
      native: {
        conversationTitle: 'go2 skill moe',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 112,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '重构并提交',
        lastPromptAtMs: 5_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: false,
        swarmConcluded: true,
        latestReply: { format: 'markdown', preview: 'Swarm 全部任务已完成并 push', fullText: 'Swarm 全部任务已完成并 push', capturedAt: 20_000 },
        goalProgress: timerGoal,
        source: 'hybrid',
      },
      prev: p1.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 21_000,
    });
    expect(p2.pane.status).toBe('monitoring');
    expect(p2.pane.unread).toBe(true);
    expect(p2.pane.monitoringReplyUnread).toBe(true);
    expect(p2.emittedEvent).toBe('completed');
    expect(buildAttentionQueue([p2.pane]).map((q) => [q.paneKey, q.bucket])).toEqual([
      ['4090-133-97dd5d::%32', 'unread_completed'],
    ]);

    // User reads it, then a routine 3h timer check-in fires and completes -> MUST stay pure monitoring (no false unread)!
    const readRuntime = {
      ...p2.runtime,
      unread: false,
      monitoringReplyUnread: false,
      lastReadAt: 25_000,
    };
    const p3RoutineRun = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '巡检中...',
      native: {
        conversationTitle: 'go2 skill moe',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        stepCount: 115,
        isRunning: true,
        isMonitoring: false,
        latestPrompt: '重构并提交',
        lastPromptAtMs: 5_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: false,
        swarmConcluded: true,
        latestReply: p2.pane.latestReply,
        goalProgress: timerGoal,
        source: 'hybrid',
      },
      prev: readRuntime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 50_000,
    });
    const p4RoutineDone = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '定时巡检正常。\n> ',
      native: {
        conversationTitle: 'go2 skill moe',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 118,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '重构并提交',
        lastPromptAtMs: 5_000,
        hasReplyForLatestPrompt: true,
        dispatchedWorkInCurrentTurn: false,
        swarmConcluded: true,
        latestReply: { format: 'markdown', preview: '定时巡检正常', fullText: '定时巡检正常', capturedAt: 52_000 },
        goalProgress: timerGoal,
        source: 'hybrid',
      },
      prev: p3RoutineRun.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now: 53_000,
    });
    expect(p4RoutineDone.pane.status).toBe('monitoring');
    expect(p4RoutineDone.pane.unread).toBe(false);
    expect(p4RoutineDone.pane.monitoringReplyUnread).toBeUndefined();
    expect(p4RoutineDone.emittedEvent).toBeNull();
  });

  it('recovers a completion missed during a server restart gap into 待看 (unread=true) on hydration without resurrecting already-read or stale replies', () => {
    const raw = makeRawPane({ paneId: 'sock:trainmon_site_ai:%0', sessionName: 'trainmon_site_ai' });
    const convId = '057e773e-2764-4978-93bb-cfefad990575';
    const now = 1_000_000;

    // Exact trainmon_site_ai:%0 restart scenario:
    // Persisted DB had unread=false (cleared while running at now-20s), old reply at now-35s, lastReadAt 4h ago;
    // Agent finished a brand-new final reply at now-3s during the server restart window.
    const recovered = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '已全部清理并同步完成。\n> ',
      native: {
        conversationTitle: 'training pulse',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 540,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '清理已完训任务',
        lastPromptAtMs: now - 120_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '已全部清理并同步完成。',
          fullText: '已全部清理并同步完成（config.json 已更新）。',
          capturedAt: now - 14_000,
        },
        lastModifiedMs: now - 3_000,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'local::sock:trainmon_site_ai:%0',
        unread: false,
        pinned: false,
        customAlias: 'training pulse',
        lastCompletedAt: now - 28_000,
        lastReadAt: now - 4 * 3600_000,
        latestReply: {
          format: 'markdown',
          preview: '正在等待卡片刷新...',
          fullText: '正在等待卡片刷新，完成后即刻汇总。',
          capturedAt: now - 35_000,
        },
        updatedAt: now - 20_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now,
    });
    expect(recovered.pane.status).toBe('completed');
    expect(recovered.pane.unread).toBe(true);
    expect(recovered.pane.lastCompletedAt).toBe(now - 3_000);
    expect(recovered.shouldPersist).toBe(true);
    expect(recovered.emittedEvent).toBeNull();
    expect(buildAttentionQueue([recovered.pane]).map((q) => [q.paneKey, q.bucket])).toEqual([
      ['local::sock:trainmon_site_ai:%0', 'unread_completed'],
    ]);

    // Negative guard: already read AFTER the new reply -> MUST stay idle / unread=false
    const alreadyRead = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw,
      isAgent: true,
      agentKind: 'agy',
      conversationId: convId,
      plainCapture: '已全部清理并同步完成。\n> ',
      native: {
        conversationTitle: 'training pulse',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 540,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '清理已完训任务',
        lastPromptAtMs: now - 120_000,
        hasReplyForLatestPrompt: true,
        latestReply: {
          format: 'markdown',
          preview: '已全部清理并同步完成。',
          fullText: '已全部清理并同步完成（config.json 已更新）。',
          capturedAt: now - 14_000,
        },
        lastModifiedMs: now - 10_000,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'local::sock:trainmon_site_ai:%0',
        unread: false,
        pinned: false,
        customAlias: 'training pulse',
        lastCompletedAt: now - 10_000,
        lastReadAt: now - 5_000,
        latestReply: {
          format: 'markdown',
          preview: '正在等待卡片刷新...',
          fullText: '正在等待卡片刷新，完成后即刻汇总。',
          capturedAt: now - 35_000,
        },
        updatedAt: now - 20_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now,
    });
    expect(alreadyRead.pane.status).toBe('idle');
    expect(alreadyRead.pane.unread).toBe(false);
  });

  it('reproduces hongjun %291 and 4090_133 %924: never stamps bogus lastCompletedAt on mid-handoff / stale already-read monitoring drops', () => {
    const now = 1_798_210_207_000;

    // 1. hongjun::%291 (Colab L4 GPU Holomotion Training):
    // New /goal prompt arrived (hasReplyForLatestPrompt=false; last reply is 22m old from prior turn).
    // During Swarm handoff between verifier (#123) and coordinator (#124), isMonitoring dips for 1 tick
    // while stepCount advanced on internal read_board/swarm tool calls -> MUST NOT stamp bogus completed!
    const raw291 = makeRawPane({ paneId: '%291', sessionName: 'holomotion', windowIndex: 1, paneIndex: 2 });
    const conv291 = '789af74f-ff46-4a83-818e-10c767ae8157';
    const oldReply291 = {
      format: 'markdown' as const,
      preview: '收到！已立即通知 colab-ops 向号 1 L4 发送停止指令。',
      fullText: '收到！已立即通知 colab-ops 向号 1 L4 发送停止指令。',
      capturedAt: now - 22 * 60_000,
    };
    const activeSwarm291 = {
      mode: 'swarm' as const,
      active: true,
      goalTitle: 'Colab L4 GPU Holomotion Training',
      phaseLabel: 'Swarm 协作中 · 2/4 成员',
      steps: [
        { title: 'Stage 0', status: 'done' as const },
        { title: 'Launch Stage 1', status: 'in_progress' as const },
      ],
      doneSteps: 1,
      totalSteps: 2,
      percent: 50,
      currentStep: 'Launch Stage 1',
      scheduleInfo: null,
      swarmInfo: { title: 'Colab GPU', activeWorkers: 2, totalWorkers: 4, postCount: 123 },
      updatedAt: now - 5_000,
    };

    const p291Monitoring = evaluatePaneTransition({
      hostId: 'hongjun-2546c5',
      hostName: 'hongjun',
      raw: raw291,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: conv291,
      plainCapture: 'Swarm running...',
      native: {
        conversationTitle: 'Colab L4 GPU Holomotion Training',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 717,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '/goal 跑通 gen2 v4 tiny',
        lastPromptAtMs: now - 13 * 60_000,
        hasReplyForLatestPrompt: false,
        latestReply: oldReply291,
        goalProgress: activeSwarm291,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: 'hongjun-2546c5::%291',
        unread: false,
        pinned: false,
        customAlias: null,
        lastCompletedAt: now - 22 * 60_000,
        lastReadAt: now - 160 * 60_000,
        lastPromptAt: now - 13 * 60_000,
        latestReply: oldReply291,
        updatedAt: now - 10 * 60_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: now - 5_000,
    });
    expect(p291Monitoring.pane.status).toBe('monitoring');

    const p291Dip = evaluatePaneTransition({
      hostId: 'hongjun-2546c5',
      hostName: 'hongjun',
      raw: raw291,
      isAgent: true,
      agentKind: 'agy2',
      conversationId: conv291,
      plainCapture: 'Waiting for coordinator...',
      native: {
        conversationTitle: 'Colab L4 GPU Holomotion Training',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 724,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '/goal 跑通 gen2 v4 tiny',
        lastPromptAtMs: now - 13 * 60_000,
        hasReplyForLatestPrompt: false,
        latestReply: oldReply291,
        goalProgress: { ...activeSwarm291, active: false },
        source: 'hybrid',
      },
      prev: p291Monitoring.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now,
    });
    expect(p291Dip.pane.status).toBe('idle');
    expect(p291Dip.pane.unread).toBe(false);
    expect(p291Dip.pane.lastCompletedAt).toBe(now - 22 * 60_000);
    expect(p291Dip.emittedEvent).toBeNull();

    // 2. 4090_133::%924 (Go2 Ablation):
    // Already-read background supervisor (reply at 20:47:50, read at 20:48:45).
    // At 22:50:07 a background task finishes and appends SYSTEM_MESSAGE (bumping stepCount 122->128)
    // with the exact same already-read reply, causing a 1-tick monitoring drop before RUNNING ->
    // MUST NOT stamp bogus lastCompletedAt=22:50:07 or emit fake completed!
    const raw924 = makeRawPane({ paneId: '%924', sessionName: 'go2', windowIndex: 1, paneIndex: 4 });
    const conv924 = 'd1b31e29-09b3-4d05-9c62-a4011330312b';
    const readReply924 = {
      format: 'markdown' as const,
      preview: '已完成更新并热重启 go2_collision_supervisor:1.1',
      fullText: '已完成更新并热重启 go2_collision_supervisor:1.1',
      capturedAt: now - 122 * 60_000,
    };
    const bgGoal924 = {
      mode: 'background' as const,
      active: true,
      goalTitle: null,
      phaseLabel: '后台任务持续监控中',
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: null,
      swarmInfo: null,
      updatedAt: now - 5_000,
    };

    const p924Monitoring = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw: raw924,
      isAgent: true,
      agentKind: 'agy',
      conversationId: conv924,
      plainCapture: '1 task(s)',
      native: {
        conversationTitle: 'Implement Go2 collision 5-expert supervisor',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 122,
        isRunning: false,
        isMonitoring: true,
        latestPrompt: '补充更新：允许盯守 CUDA 1',
        lastPromptAtMs: now - 125 * 60_000,
        hasReplyForLatestPrompt: true,
        latestReply: readReply924,
        goalProgress: bgGoal924,
        source: 'hybrid',
      },
      prev: null,
      persisted: {
        paneKey: '4090-133-97dd5d::%924',
        unread: false,
        pinned: false,
        customAlias: 'Go2 Ablation',
        lastCompletedAt: now - 122 * 60_000,
        lastReadAt: now - 121 * 60_000,
        lastPromptAt: now - 125 * 60_000,
        latestReply: readReply924,
        updatedAt: now - 121 * 60_000,
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: now - 5_000,
    });
    expect(p924Monitoring.pane.status).toBe('monitoring');

    const p924Drop = evaluatePaneTransition({
      hostId: '4090-133-97dd5d',
      hostName: '4090_133',
      raw: raw924,
      isAgent: true,
      agentKind: 'agy',
      conversationId: conv924,
      plainCapture: 'System wakeup...',
      native: {
        conversationTitle: 'Implement Go2 collision 5-expert supervisor',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 128,
        isRunning: false,
        isMonitoring: false,
        latestPrompt: '补充更新：允许盯守 CUDA 1',
        lastPromptAtMs: now - 125 * 60_000,
        hasReplyForLatestPrompt: true,
        latestReply: readReply924,
        goalProgress: null,
        source: 'hybrid',
      },
      prev: p924Monitoring.runtime,
      persisted: null,
      isInitialPoll: false,
      silenceThresholdMs: 4000,
      now,
    });
    expect(p924Drop.pane.status).toBe('idle');
    expect(p924Drop.pane.unread).toBe(false);
    expect(p924Drop.pane.lastCompletedAt).toBe(now - 122 * 60_000);
    expect(p924Drop.emittedEvent).toBeNull();
  });

  it('persists monitoringReplyUnread and savedUnreadBeforeActive in SQLite so unread survives mid-blip and mid-wakeup agent-monitor.service restarts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-unread-persist-'));
    const db = new AppDatabase({
      dataDir: tmpDir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });

    try {
      // Scenario A: local::%159 (portal) completes -> unread=true -> transient monitor blip ->
      // service restarts DURING blip -> blip ends after restart -> MUST restore completed + unread=true!
      const raw159 = makeRawPane({ paneId: '%159', sessionName: 'host', windowIndex: 7, paneIndex: 2 });
      const conv159 = 'ca5f18e3-e560-4a36-8879-dad68746a72a';
      const reply159 = {
        format: 'markdown' as const,
        preview: '网页版工作台底栏已更新并完成验收。',
        fullText: '网页版工作台底栏已更新并完成验收。',
        capturedAt: 20_000,
      };

      const s1 = evaluatePaneTransition({
        hostId: 'local',
        hostName: '本机',
        raw: raw159,
        isAgent: true,
        agentKind: 'agy',
        conversationId: conv159,
        plainCapture: 'Working...',
        native: {
          conversationTitle: 'Add Android app for portal',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 494,
          isRunning: true,
          isMonitoring: false,
          latestPrompt: '优先显示打开过的',
          lastPromptAtMs: 10_000,
          hasReplyForLatestPrompt: false,
          source: 'hybrid',
        },
        prev: null,
        persisted: null,
        isInitialPoll: true,
        silenceThresholdMs: 4000,
        now: 15_000,
      });

      const s2Complete = evaluatePaneTransition({
        hostId: 'local',
        hostName: '本机',
        raw: raw159,
        isAgent: true,
        agentKind: 'agy',
        conversationId: conv159,
        plainCapture: '网页版工作台底栏已更新并完成验收。\n> ',
        native: {
          conversationTitle: 'Add Android app for portal',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 496,
          isRunning: false,
          isMonitoring: false,
          latestPrompt: '优先显示打开过的',
          lastPromptAtMs: 10_000,
          hasReplyForLatestPrompt: true,
          latestReply: reply159,
          source: 'hybrid',
        },
        prev: s1.runtime,
        persisted: null,
        isInitialPoll: false,
        silenceThresholdMs: 4000,
        now: 25_000,
      });
      expect(s2Complete.pane.unread).toBe(true);
      db.upsertPaneState('local::%159', buildPersistedPanePatch(s2Complete.runtime), 25_000);

      // Transient post-completion monitor blip -> persists saved_unread=1 even while runtime unread=false
      const s3Blip = evaluatePaneTransition({
        hostId: 'local',
        hostName: '本机',
        raw: raw159,
        isAgent: true,
        agentKind: 'agy',
        conversationId: conv159,
        plainCapture: 'Monitor checking board...',
        native: {
          conversationTitle: 'Add Android app for portal',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 496,
          isRunning: false,
          isMonitoring: true,
          latestPrompt: '优先显示打开过的',
          lastPromptAtMs: 10_000,
          hasReplyForLatestPrompt: true,
          latestReply: reply159,
          source: 'hybrid',
        },
        prev: s2Complete.runtime,
        persisted: null,
        isInitialPoll: false,
        silenceThresholdMs: 4000,
        now: 55_000,
      });
      expect(s3Blip.pane.status).toBe('monitoring');
      expect(s3Blip.runtime.savedUnreadBeforeActive).toBe(true);
      expect(s3Blip.shouldPersist).toBe(true);
      db.upsertPaneState('local::%159', buildPersistedPanePatch(s3Blip.runtime), 55_000);

      const persistedDuringBlip = db.getPaneState('local::%159');
      expect(persistedDuringBlip?.unread).toBe(false);
      expect(persistedDuringBlip?.savedUnreadBeforeActive).toBe(true);

      // Service restarts DURING the monitor blip -> hydrates savedUnreadBeforeActive=true!
      const s4RestartDuringBlip = evaluatePaneTransition({
        hostId: 'local',
        hostName: '本机',
        raw: raw159,
        isAgent: true,
        agentKind: 'agy',
        conversationId: conv159,
        plainCapture: 'Monitor checking board...',
        native: {
          conversationTitle: 'Add Android app for portal',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 496,
          isRunning: false,
          isMonitoring: true,
          latestPrompt: '优先显示打开过的',
          lastPromptAtMs: 10_000,
          hasReplyForLatestPrompt: true,
          latestReply: reply159,
          source: 'hybrid',
        },
        prev: null,
        persisted: persistedDuringBlip,
        isInitialPoll: true,
        silenceThresholdMs: 4000,
        now: 60_000,
      });
      expect(s4RestartDuringBlip.pane.status).toBe('monitoring');
      expect(s4RestartDuringBlip.runtime.savedUnreadBeforeActive).toBe(true);

      // Blip ends after restart -> restores completed + unread=true cleanly with NO duplicate toast!
      const s5AfterBlip = evaluatePaneTransition({
        hostId: 'local',
        hostName: '本机',
        raw: raw159,
        isAgent: true,
        agentKind: 'agy',
        conversationId: conv159,
        plainCapture: '网页版工作台底栏已更新并完成验收。\n> ',
        native: {
          conversationTitle: 'Add Android app for portal',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 496,
          isRunning: false,
          isMonitoring: false,
          latestPrompt: '优先显示打开过的',
          lastPromptAtMs: 10_000,
          hasReplyForLatestPrompt: true,
          latestReply: reply159,
          source: 'hybrid',
        },
        prev: s4RestartDuringBlip.runtime,
        persisted: null,
        isInitialPoll: false,
        silenceThresholdMs: 4000,
        now: 70_000,
      });
      expect(s5AfterBlip.pane.status).toBe('completed');
      expect(s5AfterBlip.pane.unread).toBe(true);
      expect(s5AfterBlip.pane.lastCompletedAt).toBe(25_000);
      expect(s5AfterBlip.emittedEvent).toBeNull();

      // Also verify: if the blip ALREADY ended during the restart gap (status='idle' on first poll),
      // hydration immediately restores completed + unread=true from persisted savedUnreadBeforeActive!
      const s4RestartAfterBlipEnded = evaluatePaneTransition({
        hostId: 'local',
        hostName: '本机',
        raw: raw159,
        isAgent: true,
        agentKind: 'agy',
        conversationId: conv159,
        plainCapture: '网页版工作台底栏已更新并完成验收。\n> ',
        native: {
          conversationTitle: 'Add Android app for portal',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 496,
          isRunning: false,
          isMonitoring: false,
          latestPrompt: '优先显示打开过的',
          lastPromptAtMs: 10_000,
          hasReplyForLatestPrompt: true,
          latestReply: reply159,
          source: 'hybrid',
        },
        prev: null,
        persisted: persistedDuringBlip,
        isInitialPoll: true,
        silenceThresholdMs: 4000,
        now: 75_000,
      });
      expect(s4RestartAfterBlipEnded.pane.status).toBe('completed');
      expect(s4RestartAfterBlipEnded.pane.unread).toBe(true);
      expect(s4RestartAfterBlipEnded.emittedEvent).toBeNull();

      // Scenario B: monitoringReplyUnread on a /goal + Swarm concluded pane with an active 3h timer
      // survives BOTH direct restart AND restart during a routine cron wakeup (running + schedule dispatch)!
      const rawGoal = makeRawPane({ paneId: '%32', sessionName: 'go2', windowIndex: 1, paneIndex: 2 });
      const convGoal = '85f1004a-dac2-415c-8336-9a23ca9a949c';
      const timerGoal = {
        mode: 'schedule' as const,
        active: true,
        goalTitle: null,
        phaseLabel: '定时监督中 · 每 3 小时',
        steps: [],
        doneSteps: 0,
        totalSteps: 0,
        percent: null,
        currentStep: null,
        scheduleInfo: { kind: 'timer' as const, intervalText: '每 3 小时', prompt: 'check', nextWakeAt: 999_999 },
        swarmInfo: null,
        updatedAt: 100_000,
      };
      const goalReply = {
        format: 'markdown' as const,
        preview: 'Swarm 目标已全部完成，继续定时监督训练。',
        fullText: 'Swarm 目标已全部完成，继续定时监督训练。',
        capturedAt: 100_000,
      };

      db.upsertPaneState(
        '4090-133-97dd5d::%32',
        {
          unread: true,
          monitoringReplyUnread: true,
          savedUnreadBeforeActive: false,
          pinned: false,
          customAlias: 'go2 skill moe',
          lastCompletedAt: 100_000,
          lastReadAt: 50_000,
          lastPromptAt: 80_000,
          latestReply: goalReply,
        },
        100_000
      );

      const persistedGoalUnread = db.getPaneState('4090-133-97dd5d::%32');
      expect(persistedGoalUnread?.monitoringReplyUnread).toBe(true);

      // Restart directly into monitoring even with a `/goal` prompt AND dispatchedWorkInCurrentTurn=true (from schedule)!
      const hydratedGoalMon = evaluatePaneTransition({
        hostId: '4090-133-97dd5d',
        hostName: '4090_133',
        raw: rawGoal,
        isAgent: true,
        agentKind: 'agy',
        conversationId: convGoal,
        plainCapture: '3h timer running',
        native: {
          conversationTitle: 'go2 skill moe',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 200,
          isRunning: false,
          isMonitoring: true,
          latestPrompt: '/goal 监督并交付',
          lastPromptAtMs: 80_000,
          hasReplyForLatestPrompt: true,
          dispatchedWorkInCurrentTurn: true,
          latestReply: goalReply,
          goalProgress: timerGoal,
          source: 'hybrid',
        },
        prev: null,
        persisted: persistedGoalUnread,
        isInitialPoll: true,
        silenceThresholdMs: 4000,
        now: 120_000,
      });
      expect(hydratedGoalMon.pane.status).toBe('monitoring');
      expect(hydratedGoalMon.pane.unread).toBe(true);
      expect(hydratedGoalMon.pane.monitoringReplyUnread).toBe(true);
      expect(buildAttentionQueue([hydratedGoalMon.pane]).map((i) => [i.paneKey, i.bucket])).toEqual([
        ['4090-133-97dd5d::%32', 'unread_completed'],
      ]);

      // Restart mid-routine-wakeup (status=running) -> hydrates savedMonitoringReplyUnread=true,
      // then returning to monitoring restores unread=true + monitoringReplyUnread=true!
      const hydratedGoalRunning = evaluatePaneTransition({
        hostId: '4090-133-97dd5d',
        hostName: '4090_133',
        raw: rawGoal,
        isAgent: true,
        agentKind: 'agy',
        conversationId: convGoal,
        plainCapture: '巡检中...',
        native: {
          conversationTitle: 'go2 skill moe',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 202,
          isRunning: true,
          isMonitoring: false,
          latestPrompt: '/goal 监督并交付',
          lastPromptAtMs: 80_000,
          hasReplyForLatestPrompt: true,
          dispatchedWorkInCurrentTurn: true,
          latestReply: goalReply,
          goalProgress: timerGoal,
          source: 'hybrid',
        },
        prev: null,
        persisted: persistedGoalUnread,
        isInitialPoll: true,
        silenceThresholdMs: 4000,
        now: 125_000,
      });
      expect(hydratedGoalRunning.pane.status).toBe('running');
      expect(hydratedGoalRunning.pane.unread).toBe(false);
      expect(hydratedGoalRunning.runtime.savedMonitoringReplyUnread).toBe(true);

      const resumedGoalMon = evaluatePaneTransition({
        hostId: '4090-133-97dd5d',
        hostName: '4090_133',
        raw: rawGoal,
        isAgent: true,
        agentKind: 'agy',
        conversationId: convGoal,
        plainCapture: '定时巡检正常。\n> ',
        native: {
          conversationTitle: 'go2 skill moe',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 205,
          isRunning: false,
          isMonitoring: true,
          latestPrompt: '/goal 监督并交付',
          lastPromptAtMs: 80_000,
          hasReplyForLatestPrompt: true,
          dispatchedWorkInCurrentTurn: true,
          latestReply: { ...goalReply, preview: '定时巡检正常', fullText: '定时巡检正常', capturedAt: 129_000 },
          goalProgress: timerGoal,
          source: 'hybrid',
        },
        prev: hydratedGoalRunning.runtime,
        persisted: null,
        isInitialPoll: false,
        silenceThresholdMs: 4000,
        now: 130_000,
      });
      expect(resumedGoalMon.pane.status).toBe('monitoring');
      expect(resumedGoalMon.pane.unread).toBe(true);
      expect(resumedGoalMon.pane.monitoringReplyUnread).toBe(true);
      expect(resumedGoalMon.emittedEvent).toBeNull();

      // markAllRead clears unread, monitoring_reply_unread, and saved_unread in SQLite
      const cleared = db.markAllRead();
      expect(cleared).toBeGreaterThanOrEqual(2);
      const afterClear159 = db.getPaneState('local::%159');
      const afterClear32 = db.getPaneState('4090-133-97dd5d::%32');
      expect(afterClear159?.unread).toBe(false);
      expect(afterClear159?.savedUnreadBeforeActive).toBe(false);
      expect(afterClear32?.unread).toBe(false);
      expect(afterClear32?.monitoringReplyUnread).toBe(false);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

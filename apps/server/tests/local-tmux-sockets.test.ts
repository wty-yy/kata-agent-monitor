import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applySnapshotDelta,
  computeSnapshotDelta,
  makeScopedTmuxPaneId,
  makeScopedTmuxSessionId,
  makeScopedTmuxWindowId,
  materializeSnapshot,
  normalizeSnapshot,
  parseScopedTmuxPaneId,
  parseScopedTmuxSessionId,
  parseScopedTmuxWindowId,
  type MonitorSnapshot,
} from '@agent-monitor/shared';
import { AppDatabase } from '../src/db.js';
import { LocalTmuxDriver } from '../src/drivers/local-tmux.js';
import {
  discoverLiveExtraTmuxSockets,
  extractTmuxSocketNameFromArgv,
  isEphemeralTestTmuxSocket,
  parseListeningTmuxSocketsFromProcNetUnix,
} from '../src/drivers/local-tmux-sockets.js';
import { MonitorEngine } from '../src/engine/monitor.js';

const execFileAsync = promisify(execFile);

describe('local named tmux socket discovery & scoped IDs', () => {
  it('validates and parses scoped tmux pane/window/session IDs safely', () => {
    const p = makeScopedTmuxPaneId('trainmon_site_ai', '%0');
    const w = makeScopedTmuxWindowId('trainmon_site_ai', '@1');
    const s = makeScopedTmuxSessionId('trainmon_site_ai', '$2');

    expect(parseScopedTmuxPaneId(p)).toEqual({
      socketName: 'trainmon_site_ai',
      rawPaneId: '%0',
    });
    expect(parseScopedTmuxWindowId(w)).toEqual({
      socketName: 'trainmon_site_ai',
      rawWindowId: '@1',
    });
    expect(parseScopedTmuxSessionId(s)).toEqual({
      socketName: 'trainmon_site_ai',
      rawSessionId: '$2',
    });

    // Reject default, path traversal, shell metacharacters, and malformed IDs
    expect(parseScopedTmuxPaneId('sock:default:%0')).toBeNull();
    expect(parseScopedTmuxPaneId('sock:../evil:%0')).toBeNull();
    expect(parseScopedTmuxPaneId('sock:foo;id:%0')).toBeNull();
    expect(parseScopedTmuxPaneId('sock:trainmon_site_ai:@0')).toBeNull();
    expect(parseScopedTmuxPaneId('%0')).toBeNull();
  });

  it('extracts custom -L / -S socket names from tmux server argv and filters ephemeral test sockets', () => {
    expect(
      extractTmuxSocketNameFromArgv([
        'tmux',
        '-L',
        'trainmon_site_ai',
        '-f',
        '/dev/null',
        'new-session',
        '-d',
        '-s',
        'trainmon_site_ai',
      ])
    ).toBe('trainmon_site_ai');

    expect(extractTmuxSocketNameFromArgv(['/usr/bin/tmux', '-u', '-Lcustom-work', 'new-session'])).toBe(
      'custom-work'
    );

    expect(
      extractTmuxSocketNameFromArgv(
        ['tmux', '-S', '/tmp/tmux-1000/trainmon_site_ai', 'new-session'],
        '/tmp/tmux-1000'
      )
    ).toBe('trainmon_site_ai');

    // Default socket or flags appearing after subcommand must not be treated as extra sockets
    expect(extractTmuxSocketNameFromArgv(['tmux', '-u', 'new-session', '-d', '-s', 'main'])).toBeNull();
    expect(extractTmuxSocketNameFromArgv(['tmux', '-L', 'default', 'new-session'])).toBeNull();
    expect(extractTmuxSocketNameFromArgv(['tmux', 'new-session', '-L', 'not-a-socket'])).toBeNull();

    // Ephemeral test sockets are excluded while real tool sockets pass
    expect(isEphemeralTestTmuxSocket('trainmon_site_ai')).toBe(false);
    expect(isEphemeralTestTmuxSocket('my_project')).toBe(false);
    expect(isEphemeralTestTmuxSocket('am_layout_test_12345')).toBe(true);
    expect(isEphemeralTestTmuxSocket('_am_paste_sock_deadbeef')).toBe(true);
    expect(isEphemeralTestTmuxSocket('robot-deploy-test-527603')).toBe(true);
    expect(isEphemeralTestTmuxSocket('trainmon_dbg_2084445')).toBe(true);
    expect(isEphemeralTestTmuxSocket('trainmon_live_selfcheck_1')).toBe(true);
  });

  it('parses only active listening SOCK_STREAM extra tmux sockets from /proc/net/unix', () => {
    const sample = [
      'Num       RefCount Protocol Flags    Type St Inode Path',
      '0000000000000000: 00000002 00000000 00010000 0001 01 100 /tmp/tmux-1000/default',
      '0000000000000000: 00000003 00000000 00000000 0001 03 101 /tmp/tmux-1000/trainmon_site_ai',
      '0000000000000000: 00000002 00000000 00010000 0001 01 102 /tmp/tmux-1000/trainmon_site_ai',
      '0000000000000000: 00000002 00000000 00010000 0001 01 103 /tmp/tmux-1000/custom_agent',
      '0000000000000000: 00000002 00000000 00010000 0001 01 104 /tmp/tmux-1000/am_layout_test_999',
      '0000000000000000: 00000002 00000000 00010000 0001 01 105 /tmp/tmux-2000/other_user_sock',
      '0000000000000000: 00000003 00000000 00000000 0001 03 106 /tmp/tmux-1000/client_only_sock',
    ].join('\n');

    expect(parseListeningTmuxSocketsFromProcNetUnix(sample, '/tmp/tmux-1000')).toEqual([
      'custom_agent',
      'trainmon_site_ai',
    ]);
  });

  it('preserves tmuxSocket on PaneInfo and TmuxSessionTree across WS v2 snapshot deltas', () => {
    const snap: MonitorSnapshot = {
      hosts: [
        {
          id: 'local',
          name: '本机',
          type: 'local',
          enabled: true,
          isLocal: true,
          order: 0,
          connectionState: 'connected',
          lastSeenAt: 1000,
          latencyMs: 3,
          errorMessage: null,
          stats: { totalPanes: 1, agentPanes: 1, needsAttention: 0, unreadCompleted: 0, running: 0 },
        },
      ],
      trees: [
        {
          host: {
            id: 'local',
            name: '本机',
            type: 'local',
            enabled: true,
            isLocal: true,
            order: 0,
            connectionState: 'connected',
            lastSeenAt: 1000,
            latencyMs: 3,
            errorMessage: null,
            stats: { totalPanes: 1, agentPanes: 1, needsAttention: 0, unreadCompleted: 0, running: 0 },
          },
          sessions: [
            {
              sessionId: 'sock:trainmon_site_ai:$0',
              sessionName: 'trainmon_site_ai',
              attached: true,
              tmuxSocket: 'trainmon_site_ai',
              unreadCount: 0,
              attentionCount: 0,
              runningCount: 0,
              monitoringCount: 0,
              agentPaneCount: 1,
              totalPaneCount: 1,
              windows: [
                {
                  windowId: 'sock:trainmon_site_ai:@0',
                  windowIndex: 0,
                  windowName: 'agy',
                  active: true,
                  unreadCount: 0,
                  attentionCount: 0,
                  runningCount: 0,
                  monitoringCount: 0,
                  agentPaneCount: 1,
                  panes: [
                    {
                      key: 'local::sock:trainmon_site_ai:%0',
                      hostId: 'local',
                      hostName: '本机',
                      sessionId: 'sock:trainmon_site_ai:$0',
                      sessionName: 'trainmon_site_ai',
                      windowId: 'sock:trainmon_site_ai:@0',
                      windowIndex: 0,
                      windowName: 'agy',
                      paneId: 'sock:trainmon_site_ai:%0',
                      paneIndex: 0,
                      target: 'trainmon_site_ai:0.0',
                      width: 78,
                      height: 21,
                      active: true,
                      dead: false,
                      currentCommand: 'agy',
                      paneTitle: 'agy',
                      currentPath: '/tmp',
                      pid: 12345,
                      isAgent: true,
                      agentKind: 'agy',
                      conversationId: null,
                      conversationTitle: 'Training Pulse AI',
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
                      tmuxSocket: 'trainmon_site_ai',
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      attentionQueue: [],
      updatedAt: 1000,
    };

    const emptyNorm = normalizeSnapshot({ hosts: snap.hosts, trees: [], attentionQueue: [], updatedAt: 900 });
    const nextNorm = normalizeSnapshot(snap);
    const { delta } = computeSnapshotDelta(emptyNorm, nextNorm, 2, 1);
    const applied = applySnapshotDelta(emptyNorm, 1, delta);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    const materialized = materializeSnapshot(applied.state);
    const sess = materialized.trees[0]?.sessions[0];
    expect(sess?.tmuxSocket).toBe('trainmon_site_ai');
    expect(sess?.windows[0]?.panes[0]?.tmuxSocket).toBe('trainmon_site_ai');
  });

  it('discovers real sockets via /proc/net/unix without crashing on current host', () => {
    const sockets = discoverLiveExtraTmuxSockets();
    expect(Array.isArray(sockets)).toBe(true);
    expect(sockets).not.toContain('default');
  });
});

describe('LocalTmuxDriver extra named socket integration (isolated -L sockets)', () => {
  const sockets: string[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (sockets.length > 0) {
      const sock = sockets.pop()!;
      await execFileAsync('tmux', ['-L', sock, 'kill-server']).catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges extra socket panes with scoped IDs and routes capture/frame/send/paste/kill cleanly', async () => {
    const primarySock = `am_sock_primary_${process.pid}_${Date.now()}`;
    const extraSock = `am_sock_extra_${process.pid}_${Date.now()}`;
    sockets.push(primarySock, extraSock);

    await execFileAsync('tmux', ['-L', primarySock, 'new-session', '-d', '-s', 'main', '-x', '80', '-y', '24']);
    await execFileAsync('tmux', [
      '-L',
      extraSock,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      'embedded_ai',
      '-x',
      '78',
      '-y',
      '21',
    ]);

    // Pin primary socket to an isolated disposable server + enable extra socket discovery
    const driver = new LocalTmuxDriver({
      socketName: primarySock,
      discoverExtraSockets: true,
      extraSocketDiscovery: () => [extraSock],
    });
    const panes = await driver.listPanes();
    expect(panes.length).toBe(2);
    const primaryPane = panes.find((p) => !p.tmuxSocket);
    const extraPane = panes.find((p) => p.tmuxSocket === extraSock);
    expect(primaryPane?.sessionName).toBe('main');
    expect(primaryPane?.paneId).toBe('%0');
    expect(extraPane).toBeDefined();
    expect(extraPane?.sessionName).toBe('embedded_ai');
    expect(extraPane?.paneId).toBe(makeScopedTmuxPaneId(extraSock, '%0'));
    expect(extraPane?.width).toBe(78);
    expect(extraPane?.height).toBe(21);

    // Send command & verify live capture + frame without altering pane dimensions (78x21)
    await driver.sendText(extraPane!.paneId, 'echo __EXTRA_SOCKET_ALIVE__', true);
    await new Promise((r) => setTimeout(r, 450));

    const cap = await driver.capturePane(extraPane!.paneId, 50);
    expect(cap.plain).toContain('__EXTRA_SOCKET_ALIVE__');

    const frame = await driver.capturePaneFrame(extraPane!.paneId, 50);
    expect(frame.width).toBe(78);
    expect(frame.height).toBe(21);
    expect(frame.screenAnsi).toContain('__EXTRA_SOCKET_ALIVE__');

    // Temporary widen & restore on external named socket (e.g. Training Pulse 78x21 -> 140x40 -> 78x21)
    const widened = await driver.resizeWindow(extraPane!.paneId, 140, 40);
    expect(widened.prevWidth).toBe(78);
    expect(widened.prevHeight).toBe(21);
    expect(widened.width).toBe(140);
    expect(widened.height).toBe(40);

    const restored = await driver.resizeWindow(
      extraPane!.paneId,
      widened.prevWidth,
      widened.prevHeight,
      'unset'
    );
    expect(restored.width).toBe(78);
    expect(restored.height).toBe(21);

    // MonitorEngine must accept local scoped paneKey for single-pane terminal streaming
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-extra-sock-'));
    tempDirs.push(dir);
    const db = new AppDatabase({ dataDir: dir });
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: driver,
      feishuMonitor: null,
      kittyDriver: null,
      standaloneMonitor: null,
    });
    try {
      const streamResolved = monitor.getPaneTermStreamDriver(`local::${extraPane!.paneId}`);
      expect(streamResolved.ok).toBe(true);
      if (streamResolved.ok) {
        expect(streamResolved.driver.paneId).toBe(extraPane!.paneId);
      }
    } finally {
      await monitor.stop();
      db.close();
    }

    // killPane targets ONLY the extra socket
    await driver.killPane(extraPane!.paneId);
    const afterKill = await driver.listPanes();
    expect(afterKill.some((p) => p.tmuxSocket === extraSock)).toBe(false);
  });
});

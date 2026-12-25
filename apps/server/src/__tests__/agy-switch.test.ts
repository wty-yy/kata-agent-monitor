import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeSnapshotDelta,
  applySnapshotDelta,
  isAgyAgentKind,
  isValidAgyVariantName,
  normalizeSnapshot,
  type AgyVariantInfo,
  type MonitorSnapshot,
  type PaneInfo,
} from '@agent-monitor/shared';
import { AuthService } from '../auth.js';
import { AppDatabase } from '../db.js';
import {
  AgySwitchError,
  buildAgyLaunchArgs,
  compareAgyVariantNames,
  discoverLocalAgyVariants,
  executeAgySwitch,
  extractPreservedAgyFlags,
  formatShellLaunchCommand,
  parseAccountLabelsEnv,
  resolveShellLaunchCommand,
  type AgySwitchTransport,
  type LivePaneAgyInspection,
} from '../drivers/agy-switch.js';
import { LocalTmuxDriver } from '../drivers/local-tmux.js';
import { delay } from '../drivers/tmux-parser.js';
import type { HostDriver, RawTmuxPane } from '../drivers/types.js';
import { detectAgent } from '../enrichment/agent-detector.js';
import { parseRemoteStandaloneScanOutput } from '../enrichment/remote-standalone.js';
import { MonitorEngine } from '../engine/monitor.js';
import { registerApiRoutes } from '../routes/api.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const socketsToKill: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRawPane(overrides: Partial<RawTmuxPane> = {}): RawTmuxPane {
  return {
    sessionId: '$1',
    sessionName: 'work',
    sessionAttached: true,
    windowId: '@1',
    windowIndex: 1,
    windowName: 'agy',
    windowActive: true,
    paneId: '%1',
    paneIndex: 1,
    width: 120,
    height: 36,
    windowPaneCount: 1,
    windowZoomed: false,
    active: true,
    dead: false,
    currentCommand: 'agy',
    paneTitle: 'Antigravity CLI · Feature work',
    currentPath: '/tmp',
    pid: 1001,
    ...overrides,
  };
}

function createFakeProcEntry(
  procRoot: string,
  pid: number,
  opts: {
    cmdline: string[];
    environ?: Record<string, string>;
    children?: number[];
    fds?: Record<string, string>;
    cwd?: string;
    stat?: string;
  }
): void {
  const pidDir = path.join(procRoot, String(pid));
  fs.mkdirSync(path.join(pidDir, 'task', String(pid)), { recursive: true });
  fs.mkdirSync(path.join(pidDir, 'fd'), { recursive: true });

  fs.writeFileSync(
    path.join(pidDir, 'cmdline'),
    opts.cmdline.length > 0 ? `${opts.cmdline.join('\0')}\0` : ''
  );
  const envEntries = Object.entries(opts.environ ?? {}).map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(
    path.join(pidDir, 'environ'),
    envEntries.length > 0 ? `${envEntries.join('\0')}\0` : ''
  );
  fs.writeFileSync(
    path.join(pidDir, 'task', String(pid), 'children'),
    (opts.children ?? []).join(' ')
  );
  fs.writeFileSync(
    path.join(pidDir, 'stat'),
    opts.stat ?? `${pid} (agy) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100`
  );
  if (opts.cwd) {
    fs.symlinkSync(opts.cwd, path.join(pidDir, 'cwd'));
  }
  for (const [fd, target] of Object.entries(opts.fds ?? {})) {
    fs.symlinkSync(target, path.join(pidDir, 'fd', fd));
  }
}

describe('Interactive agy / agy2 / agy3 account switcher backend', () => {
  const engines: MonitorEngine[] = [];
  const dbs: AppDatabase[] = [];
  const apps: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close().catch(() => {});
    }
    while (engines.length > 0) {
      await engines.pop()!.stop();
    }
    while (dbs.length > 0) {
      dbs.pop()!.close();
    }
    while (socketsToKill.length > 0) {
      const sock = socketsToKill.pop()!;
      await execFileAsync('tmux', ['-L', sock, 'kill-server']).catch(() => {});
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const sockDir = path.join((process.env.TMUX_TMPDIR || '/tmp').replace(/\/+$/, '') || '/tmp', `tmux-${uid}`);
      fs.rmSync(path.join(sockDir, sock), { force: true });
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('validates agy agent kinds, variant names, and snapshot-delta agyVariant diffing', () => {
    expect(isAgyAgentKind('agy')).toBe(true);
    expect(isAgyAgentKind('agy2')).toBe(true);
    expect(isAgyAgentKind('agy3')).toBe(true);
    expect(isAgyAgentKind('agy4')).toBe(true);
    expect(isAgyAgentKind('agy12')).toBe(true);
    expect(isAgyAgentKind('claude')).toBe(false);
    expect(isAgyAgentKind('codex')).toBe(false);
    expect(isAgyAgentKind('agyapp')).toBe(false);
    expect(isAgyAgentKind(null)).toBe(false);
    expect(isAgyAgentKind(undefined)).toBe(false);

    expect(isValidAgyVariantName('agy')).toBe(true);
    expect(isValidAgyVariantName('agy2')).toBe(true);
    expect(isValidAgyVariantName('agy3')).toBe(true);
    expect(isValidAgyVariantName('agy10')).toBe(true);
    expect(isValidAgyVariantName('agy0')).toBe(false);
    expect(isValidAgyVariantName('agy1')).toBe(false);
    expect(isValidAgyVariantName('agy-profile')).toBe(false);
    expect(isValidAgyVariantName('agy2; rm -rf /')).toBe(false);

    expect(['agy10', 'agy3', 'agy', 'agy2'].sort(compareAgyVariantNames)).toEqual([
      'agy',
      'agy2',
      'agy3',
      'agy10',
    ]);

    const makePane = (agentKind: PaneInfo['agentKind'], agyVariant: string): PaneInfo => ({
      key: 'local::%1',
      hostId: 'local',
      hostName: '本机',
      sessionId: '$1',
      sessionName: 'work',
      windowId: '@1',
      windowIndex: 1,
      windowName: 'agy',
      paneId: '%1',
      paneIndex: 1,
      target: 'work:1.1',
      width: 120,
      height: 36,
      active: true,
      dead: false,
      currentCommand: 'agy',
      paneTitle: 'Antigravity CLI',
      currentPath: '/tmp',
      pid: 1001,
      isAgent: true,
      agentKind,
      agyVariant,
      conversationId: '11111111-1111-4111-8111-111111111111',
      conversationTitle: 'Task',
      customAlias: null,
      status: 'idle',
      statusReason: null,
      unread: false,
      pinned: false,
      lastCompletedAt: null,
      lastActivityAt: 1000,
      lastReadAt: null,
      latestReply: null,
      enrichmentSource: 'hybrid',
    });

    const host = {
      id: 'local',
      name: '本机',
      type: 'local' as const,
      enabled: true,
      isLocal: true,
      order: 0,
      connectionState: 'connected' as const,
      lastSeenAt: 1000,
      latencyMs: 5,
      errorMessage: null,
      stats: { totalPanes: 1, agentPanes: 1, needsAttention: 0, unreadCompleted: 0, running: 0 },
    };

    const makeSnap = (pane: PaneInfo): MonitorSnapshot => ({
      hosts: [host],
      trees: [
        {
          host,
          sessions: [
            {
              sessionId: '$1',
              sessionName: 'work',
              attached: true,
              windows: [
                {
                  windowId: '@1',
                  windowIndex: 1,
                  windowName: 'agy',
                  active: true,
                  panes: [pane],
                  unreadCount: 0,
                  attentionCount: 0,
                  runningCount: 0,
                  agentPaneCount: 1,
                },
              ],
              unreadCount: 0,
              attentionCount: 0,
              runningCount: 0,
              agentPaneCount: 1,
              totalPaneCount: 1,
            },
          ],
        },
      ],
      attentionQueue: [],
      updatedAt: 1000,
    });

    const prevNorm = normalizeSnapshot(makeSnap(makePane('agy', 'agy')));
    const nextNorm = normalizeSnapshot(makeSnap(makePane('agy3', 'agy3')));
    const diff = computeSnapshotDelta(prevNorm, nextNorm, 2, 1);
    expect(diff).not.toBeNull();
    expect(diff!.delta.panePatches?.['local::%1']).toEqual({
      agentKind: 'agy3',
      agyVariant: 'agy3',
    });
    const applied = applySnapshotDelta(prevNorm, 1, diff!.delta);
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.state.panes['local::%1'].agyVariant).toBe('agy3');
      expect(applied.state.panes['local::%1'].agentKind).toBe('agy3');
    }
  });

  it('discovers local agy variants, parses account-labels.env, checks sharesConversations, and sorts naturally', () => {
    const labels = parseAccountLabelsEnv(
      [
        '# comment line',
        '',
        'agy1=a0506565429',
        'export agy2="yy1695651"',
        "agy3='wt116633' # trailing",
        'agy10=extra-acct',
        'invalid=ignored',
      ].join('\n')
    );
    expect(labels).toEqual({
      agy: 'a0506565429',
      agy2: 'yy1695651',
      agy3: 'wt116633',
      agy10: 'extra-acct',
    });

    const fakeHome = makeTempDir('am-agy-variants-home-');
    const localBin = path.join(fakeHome, '.local', 'bin');
    const extraBin = path.join(fakeHome, 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    fs.mkdirSync(extraBin, { recursive: true });

    const writeExec = (dir: string, name: string, mode = 0o755) => {
      const fp = path.join(dir, name);
      fs.writeFileSync(fp, '#!/bin/sh\nexit 0\n', { mode });
      return fp;
    };

    const agyBin = writeExec(localBin, 'agy');
    const agy2Bin = writeExec(localBin, 'agy2');
    const agy3Bin = writeExec(localBin, 'agy3');
    const agy10Bin = writeExec(extraBin, 'agy10');
    writeExec(localBin, 'agy-profile');
    // Non-matching & non-executable decoys
    writeExec(localBin, 'agy.1797924089703803096.old');
    writeExec(localBin, 'agy1');
    writeExec(localBin, 'agy4', 0o644);
    fs.mkdirSync(path.join(localBin, 'agy5'));
    // Duplicate agy2 in lower-priority dir must be ignored
    writeExec(extraBin, 'agy2');

    // Primary conversations dir + symlink for agy2; no symlink and no agy-profile in extraBin for agy10
    const primaryConvs = path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
    fs.mkdirSync(primaryConvs, { recursive: true });
    const agy2Cli = path.join(fakeHome, '.agy2-home', '.gemini', 'antigravity-cli');
    fs.mkdirSync(agy2Cli, { recursive: true });
    fs.symlinkSync(primaryConvs, path.join(agy2Cli, 'conversations'));

    const confDir = path.join(fakeHome, '.config', 'antigravity');
    fs.mkdirSync(confDir, { recursive: true });
    fs.writeFileSync(
      path.join(confDir, 'account-labels.env'),
      'agy1=a0506565429\nagy2=yy1695651\nagy3=wt116633\n'
    );

    const variants = discoverLocalAgyVariants({
      homeDir: fakeHome,
      searchDirs: [localBin, extraBin],
    });

    expect(variants).toEqual([
      { name: 'agy', binaryPath: agyBin, label: 'a0506565429', sharesConversations: true },
      { name: 'agy2', binaryPath: agy2Bin, label: 'yy1695651', sharesConversations: true },
      { name: 'agy3', binaryPath: agy3Bin, label: 'wt116633', sharesConversations: true },
      { name: 'agy10', binaryPath: agy10Bin, label: null, sharesConversations: false },
    ]);
  });

  it('detects exact agy2 / agy3 / agy4 variants from /proc/<pid>/environ without title misdetection', () => {
    const fakeProc = makeTempDir('am-fake-proc-');
    const cid2 = '22222222-2222-4222-8222-222222222222';
    const cid3 = '33333333-3333-4333-8333-333333333333';
    const cid4 = '44444444-4444-4444-8444-444444444444';
    const cid1 = '11111111-1111-4111-8111-111111111111';

    // Case 1: Shell hosting agy2 (cmdline only says ~/.local/bin/agy because agy-profile used exec)
    createFakeProcEntry(fakeProc, 100, {
      cmdline: ['-zsh'],
      environ: { HOME: '/home/yy' },
      children: [101],
    });
    createFakeProcEntry(fakeProc, 101, {
      cmdline: ['/home/yy/.local/bin/agy'],
      environ: { HOME: '/home/yy/.agy2-home', SWITCH_AGY_REAL_HOME: '/home/yy' },
      fds: { '7': `/home/yy/.agy2-home/.gemini/antigravity-cli/presence/${cid2}.lock` },
    });

    const det2 = detectAgent(
      makeRawPane({ pid: 100, currentCommand: 'agy', paneTitle: 'Antigravity CLI · Work' }),
      true,
      { procRoot: fakeProc }
    );
    expect(det2).toEqual({
      isAgent: true,
      agentKind: 'agy2',
      conversationId: cid2,
    });

    // Case 2: Direct-exec agy3
    createFakeProcEntry(fakeProc, 200, {
      cmdline: ['/home/yy/.local/bin/agy', `--conversation=${cid3}`],
      environ: { HOME: '/home/yy/.agy3-home' },
    });
    const det3 = detectAgent(
      makeRawPane({ pid: 200, currentCommand: 'agy', paneTitle: 'Antigravity CLI · Paper' }),
      true,
      { procRoot: fakeProc }
    );
    expect(det3).toEqual({
      isAgent: true,
      agentKind: 'agy3',
      conversationId: cid3,
    });

    // Case 3: agy4 via SWITCH_AGY_PROFILE -> agentKind falls back to 'agy' while agyVariant carries 'agy4'
    createFakeProcEntry(fakeProc, 300, {
      cmdline: ['/home/yy/.local/bin/agy', `--conversation=${cid4}`],
      environ: { HOME: '/tmp/custom-home', SWITCH_AGY_PROFILE: 'agy4' },
    });
    const det4 = detectAgent(
      makeRawPane({ pid: 300, currentCommand: 'agy', paneTitle: 'Antigravity CLI' }),
      true,
      { procRoot: fakeProc }
    );
    expect(det4).toEqual({
      isAgent: true,
      agentKind: 'agy',
      agyVariant: 'agy4',
      conversationId: cid4,
    });

    // Case 4: agy1 whose paneTitle AND --project mention "agy2" must NOT be misclassified as agy2!
    createFakeProcEntry(fakeProc, 400, {
      cmdline: ['/home/yy/.local/bin/agy', `--conversation=${cid1}`, '--project', 'agy2'],
      environ: { HOME: '/home/yy' },
    });
    const det1 = detectAgent(
      makeRawPane({
        pid: 400,
        currentCommand: 'agy',
        paneTitle: 'Antigravity CLI · Fix agy2 account switcher',
      }),
      true,
      { procRoot: fakeProc }
    );
    expect(det1).toEqual({
      isAgent: true,
      agentKind: 'agy',
      conversationId: cid1,
    });

    // Also verify remote standalone scan output detects agy3 from HOME=/root/.agy3-home
    const remoteParsed = parseRemoteStandaloneScanOutput({
      candidates: [
        {
          pid: 555,
          ppid: 500,
          comm: 'agy',
          tty: 'pts/2',
          ttyNr: 0,
          cwd: '/root/proj',
          args: ['/root/.local/bin/agy', `--conversation=${cid3}`],
          ancestors: [{ pid: 500, comm: 'zsh', args: ['-zsh'] }],
          env: { HOME: '/root/.agy3-home', SSH_TTY: '/dev/pts/2' },
          startedAt: 1000,
          presenceConvId: cid3,
          agy: null,
        },
      ],
    });
    expect(remoteParsed.sessions).toHaveLength(1);
    expect(remoteParsed.sessions[0].agentKind).toBe('agy3');
    expect(remoteParsed.sessions[0].agyVariant).toBe('agy3');
  });

  it('preserves safe CLI flags while stripping conversation selection flags and quotes launch commands safely', () => {
    const preserved = extractPreservedAgyFlags([
      'env',
      'HOME=/home/yy/.agy2-home',
      '/home/yy/.local/bin/agy',
      '--conversation=old-uuid',
      '--model',
      'gemini-3-pro',
      '--effort=high',
      '--mode',
      'auto',
      '--agent=coder',
      '--project',
      'my project',
      '--add-dir',
      '/data/one',
      '--add-dir=/data/two',
      '--dangerously-skip-permissions',
      '--sandbox',
      '--no-server',
      '--server',
      '--remote-agent',
      '--remote-control',
      '--resume',
      'another-uuid',
      '-r',
      'short-uuid',
      '--continue',
      '-c',
      '--unknown-flag',
      'ignored',
    ]);

    expect(preserved).toEqual([
      '--model',
      'gemini-3-pro',
      '--effort=high',
      '--mode',
      'auto',
      '--agent=coder',
      '--project',
      'my project',
      '--add-dir',
      '/data/one',
      '--add-dir=/data/two',
      '--dangerously-skip-permissions',
      '--sandbox',
      '--no-server',
      '--server',
      '--remote-agent',
      '--remote-control',
    ]);

    const fromWrapper = extractPreservedAgyFlags([
      '/bin/bash',
      '/home/yy/.local/bin/agy-profile',
      'agy2',
      '-r=old-id',
      '--model=claude-sonnet',
    ]);
    expect(fromWrapper).toEqual(['--model=claude-sonnet']);

    const launchArgs = buildAgyLaunchArgs('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', preserved);
    expect(launchArgs[0]).toBe('--conversation=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    const cmdLine = formatShellLaunchCommand('agy2', launchArgs);
    expect(cmdLine).toContain("agy2 --conversation=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(cmdLine).toContain("--project 'my project'");

    const variant: AgyVariantInfo = {
      name: 'agy2',
      binaryPath: '/root/.local/bin/agy2',
      label: null,
      sharesConversations: true,
    };
    expect(resolveShellLaunchCommand(variant, '/root/.local/bin:/usr/bin', false)).toBe('agy2');
    expect(resolveShellLaunchCommand(variant, '/usr/bin:/bin', false)).toBe('/root/.local/bin/agy2');
  });

  it('enforces retry, SIGTERM fallback, abort safety (never launches into live TUI), and remain-on-exit restoration', async () => {
    const cid = '55555555-5555-4555-8555-555555555555';
    const targetVariant: AgyVariantInfo = {
      name: 'agy2',
      binaryPath: '/home/yy/.local/bin/agy2',
      label: 'yy1695651',
      sharesConversations: true,
    };

    const makeInspection = (overrides: Partial<LivePaneAgyInspection> = {}): LivePaneAgyInspection => ({
      panePid: 1000,
      paneDead: false,
      currentCommand: 'agy',
      currentPath: '/tmp/proj',
      agyPid: 1001,
      isDirectExec: false,
      currentVariant: 'agy',
      conversationId: cid,
      cwd: '/tmp/proj',
      argv: ['/home/yy/.local/bin/agy', `--conversation=${cid}`, '--model=pro'],
      shellPathEnv: '/home/yy/.local/bin:/usr/bin',
      ...overrides,
    });

    // 1. Escalates Escape+C-c×2 -> retry C-c×2 -> SIGTERM -> relaunch
    const calls1: string[] = [];
    let waitAttempt = 0;
    const transport1: AgySwitchTransport = {
      inspectPane: async () => makeInspection(),
      getRemainOnExit: async () => null,
      setRemainOnExit: async (v) => {
        calls1.push(`remain:${String(v)}`);
      },
      sendEscapeAndDoubleCtrlC: async () => {
        calls1.push('esc+cc');
      },
      sendDoubleCtrlC: async () => {
        calls1.push('retry-cc');
      },
      sendSigTerm: async (pid) => {
        calls1.push(`sigterm:${pid}`);
      },
      waitForExit: async () => {
        waitAttempt += 1;
        if (waitAttempt < 3) {
          return { exited: false, state: { agyAlive: true, paneDead: false, currentCommand: 'agy' } };
        }
        return { exited: true, state: { agyAlive: false, paneDead: false, currentCommand: 'zsh' } };
      },
      launchInShell: async (cmd) => {
        calls1.push(`launch:${cmd}`);
      },
      respawnPane: async () => {
        calls1.push('respawn');
      },
    };

    const res1 = await executeAgySwitch(transport1, {
      paneKey: 'local::%1',
      targetVariant,
      isLocal: false,
      timings: { pollIntervalMs: 1, firstWaitMs: 5, retryWaitMs: 5, sigTermWaitMs: 5, postExitSettleMs: 0 },
    });
    expect(res1.noop).toBe(false);
    expect(res1.response).toMatchObject({
      ok: true,
      fromVariant: 'agy',
      toVariant: 'agy2',
      conversationId: cid,
      respawned: false,
    });
    expect(calls1).toEqual([
      'esc+cc',
      'retry-cc',
      'sigterm:1001',
      `launch:agy2 --conversation=${cid} --model=pro`,
    ]);

    // 2. Direct-exec process refuses to die even after SIGTERM -> aborts, NEVER launches/respawns, ALWAYS restores remain-on-exit!
    const calls2: string[] = [];
    const transport2: AgySwitchTransport = {
      inspectPane: async () =>
        makeInspection({ panePid: 2000, agyPid: 2000, isDirectExec: true }),
      getRemainOnExit: async () => 'off',
      setRemainOnExit: async (v) => {
        calls2.push(`remain:${String(v)}`);
      },
      sendEscapeAndDoubleCtrlC: async () => {
        calls2.push('esc+cc');
      },
      sendDoubleCtrlC: async () => {
        calls2.push('retry-cc');
      },
      sendSigTerm: async (pid) => {
        calls2.push(`sigterm:${pid}`);
      },
      waitForExit: async () => ({
        exited: false,
        state: { agyAlive: true, paneDead: false, currentCommand: 'agy' },
      }),
      launchInShell: async () => {
        calls2.push('launch-SHOULD-NOT-RUN');
      },
      respawnPane: async () => {
        calls2.push('respawn-SHOULD-NOT-RUN');
      },
    };

    await expect(
      executeAgySwitch(transport2, {
        paneKey: 'local::%2',
        targetVariant,
        isLocal: true,
        timings: { pollIntervalMs: 1, firstWaitMs: 5, retryWaitMs: 5, sigTermWaitMs: 5, postExitSettleMs: 0 },
      })
    ).rejects.toMatchObject({
      name: 'AgySwitchError',
      statusCode: 500,
      code: 'EXIT_TIMEOUT',
    });

    expect(calls2).toEqual(['remain:on', 'esc+cc', 'retry-cc', 'sigterm:2000', 'remain:off']);
  });

  it('enforces HTTP 400/404/409 guards (PANE_BUSY, NO_CONVERSATION_ID, SWITCH_IN_PROGRESS), caching, and alert suppression via API routes', async () => {
    const dir = makeTempDir('am-api-agyswitch-');
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 4000,
    });
    dbs.push(db);

    const cid = '66666666-6666-4666-8666-666666666666';
    let variantScanCount = 0;
    const mockVariants: AgyVariantInfo[] = [
      { name: 'agy', binaryPath: '/home/yy/.local/bin/agy', label: 'a0506565429', sharesConversations: true },
      { name: 'agy2', binaryPath: '/home/yy/.local/bin/agy2', label: 'yy1695651', sharesConversations: true },
      { name: 'agy3', binaryPath: '/home/yy/.local/bin/agy3', label: 'wt116633', sharesConversations: true },
    ];

    let pane1Variant = 'agy';
    let pane1ConvId: string | null = cid;
    let pane1Capture = 'Ready\n';
    let pane3ConvId: string | null = null;
    const holdSwitchGate: { release: (() => void) | null } = { release: null };
    let holdFirstSwitch = false;
    let switchStartedResolve: (() => void) | null = null;
    const switchStarted = new Promise<void>((res) => {
      switchStartedResolve = res;
    });

    const driver: HostDriver = {
      hostId: 'local',
      isLocal: true,
      getStatus: () => ({
        connectionState: 'connected',
        latencyMs: 2,
        lastSeenAt: Date.now(),
        errorMessage: null,
      }),
      async listPanes() {
        return [
          makeRawPane({
            paneId: '%1',
            paneIndex: 1,
            currentCommand: pane1Variant,
            paneTitle: pane1ConvId ? `${pane1Variant} --conversation=${pane1ConvId}` : pane1Variant,
            pid: 999991,
          }),
          makeRawPane({
            paneId: '%2',
            paneIndex: 2,
            currentCommand: 'claude',
            paneTitle: 'Claude Code',
            pid: 999992,
          }),
          makeRawPane({
            paneId: '%3',
            paneIndex: 3,
            currentCommand: 'agy',
            paneTitle: 'Antigravity CLI',
            pid: 999993,
          }),
        ];
      },
      async capturePane(paneId) {
        if (paneId === '%1') return { ansi: pane1Capture, plain: pane1Capture };
        return { ansi: 'Idle\n', plain: 'Idle\n' };
      },
      sendText: async () => {},
      sendKey: async () => {},
      newWindow: async () => {},
      killPane: async () => {},
      reconnect: async () => {},
      dispose: async () => {},
      async listAgyVariants() {
        variantScanCount += 1;
        return mockVariants;
      },
      createAgySwitchTransport(paneId): AgySwitchTransport {
        return {
          async inspectPane(): Promise<LivePaneAgyInspection> {
            const isP1 = paneId === '%1';
            return {
              panePid: isP1 ? 999991 : 999993,
              paneDead: false,
              currentCommand: 'agy',
              currentPath: '/tmp',
              agyPid: isP1 ? 9999910 : 9999930,
              isDirectExec: false,
              currentVariant: isP1 ? pane1Variant : 'agy',
              conversationId: isP1 ? pane1ConvId : pane3ConvId,
              cwd: '/tmp',
              argv: ['/home/yy/.local/bin/agy'],
              shellPathEnv: '/home/yy/.local/bin:/usr/bin',
            };
          },
          getRemainOnExit: async () => null,
          setRemainOnExit: async () => {},
          sendEscapeAndDoubleCtrlC: async () => {
            if (holdFirstSwitch) {
              holdFirstSwitch = false;
              switchStartedResolve?.();
              await new Promise<void>((res) => {
                holdSwitchGate.release = res;
              });
            }
          },
          sendDoubleCtrlC: async () => {},
          sendSigTerm: async () => {},
          waitForExit: async () => ({
            exited: true,
            state: { agyAlive: false, paneDead: false, currentCommand: 'zsh' },
          }),
          launchInShell: async (cmd) => {
            if (paneId === '%1') {
              const m = cmd.match(/(agy\d*)/);
              if (m) pane1Variant = m[1];
            }
          },
          respawnPane: async () => {},
        };
      },
    };

    const engine = new MonitorEngine({
      db,
      localDriver: driver,
      kittyDriver: null,
      standaloneMonitor: null,
      antigravityAppMonitor: null,
      feishuMonitor: null,
      agySwitchTimings: {
        pollIntervalMs: 1,
        firstWaitMs: 5,
        retryWaitMs: 5,
        sigTermWaitMs: 5,
        postExitSettleMs: 0,
        postLaunchRefreshDelayMs: 0,
      },
    });
    engines.push(engine);

    const auth = new AuthService({ dataDir: dir });
    const app = Fastify();
    registerApiRoutes(app, auth, engine);
    await app.ready();
    apps.push(app);

    await engine.pollHost('local');

    // 1. GET /api/hosts/local/agy-variants caches for 60s and bypasses cache on ?refresh=1
    const v1 = await app.inject({ method: 'GET', url: '/api/hosts/local/agy-variants' });
    expect(v1.statusCode).toBe(200);
    expect(v1.json().variants).toHaveLength(3);
    expect(variantScanCount).toBe(1);

    const v2 = await app.inject({ method: 'GET', url: '/api/hosts/local/agy-variants' });
    expect(v2.statusCode).toBe(200);
    expect(variantScanCount).toBe(1);

    const v3 = await app.inject({ method: 'GET', url: '/api/hosts/local/agy-variants?refresh=1' });
    expect(v3.statusCode).toBe(200);
    expect(variantScanCount).toBe(2);

    const vMissing = await app.inject({ method: 'GET', url: '/api/hosts/unknown/agy-variants' });
    expect(vMissing.statusCode).toBe(404);

    // 2. Reject invalid target, non-tmux panes, non-agy panes, and uninstalled variants with 400
    const badTarget = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%251/switch-agy',
      payload: { target: 'agy1' },
    });
    expect(badTarget.statusCode).toBe(400);

    const feishuReject = await app.inject({
      method: 'POST',
      url: '/api/panes/local::feishu:abcdef012345/switch-agy',
      payload: { target: 'agy2' },
    });
    expect(feishuReject.statusCode).toBe(400);

    const agyAppReject = await app.inject({
      method: 'POST',
      url: '/api/panes/local::agyapp:conv-123/switch-agy',
      payload: { target: 'agy2' },
    });
    expect(agyAppReject.statusCode).toBe(400);

    const standaloneReject = await app.inject({
      method: 'POST',
      url: '/api/panes/local::standalone:12345/switch-agy',
      payload: { target: 'agy2' },
    });
    expect(standaloneReject.statusCode).toBe(400);

    const claudeReject = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%252/switch-agy',
      payload: { target: 'agy2' },
    });
    expect(claudeReject.statusCode).toBe(400);

    const uninstalledReject = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%251/switch-agy',
      payload: { target: 'agy9' },
    });
    expect(uninstalledReject.statusCode).toBe(400);

    // 3. No-op when already running target variant
    const noopRes = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%251/switch-agy',
      payload: { target: 'agy' },
    });
    expect(noopRes.statusCode).toBe(200);
    expect(noopRes.json()).toMatchObject({
      ok: true,
      fromVariant: 'agy',
      toVariant: 'agy',
      conversationId: cid,
      respawned: false,
    });

    // 4. NO_CONVERSATION_ID 409 guard on pane %3 unless allowNewSession: true
    const noCidRes = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%253/switch-agy',
      payload: { target: 'agy2' },
    });
    expect(noCidRes.statusCode).toBe(409);
    expect(noCidRes.json().code).toBe('NO_CONVERSATION_ID');

    const allowNewRes = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%253/switch-agy',
      payload: { target: 'agy2', allowNewSession: true },
    });
    expect(allowNewRes.statusCode).toBe(200);
    expect(allowNewRes.json()).toMatchObject({
      ok: true,
      fromVariant: 'agy',
      toVariant: 'agy2',
      conversationId: null,
    });

    // 5. PANE_BUSY 409 guard when pane %1 is actively running (simulate terminal change -> running)
    pane1Capture = 'Thinking...\n⠋ Working on step 1\n';
    await engine.pollHost('local');
    expect(engine.getPane('local::%1')?.status).toBe('running');

    const busyRes = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%251/switch-agy',
      payload: { target: 'agy2' },
    });
    expect(busyRes.statusCode).toBe(409);
    expect(busyRes.json()).toMatchObject({ code: 'PANE_BUSY', status: 'running' });

    // 6. SWITCH_IN_PROGRESS 409 guard when concurrent switch hits same pane
    holdFirstSwitch = true;
    const firstSwitchPromise = app.inject({
      method: 'POST',
      url: '/api/panes/local::%251/switch-agy',
      payload: { target: 'agy2', force: true },
    });
    await switchStarted;

    const concurrentRes = await app.inject({
      method: 'POST',
      url: '/api/panes/local::%251/switch-agy',
      payload: { target: 'agy3', force: true },
    });
    expect(concurrentRes.statusCode).toBe(409);
    expect(concurrentRes.json().code).toBe('SWITCH_IN_PROGRESS');

    holdSwitchGate.release?.();
    const firstSwitchRes = await firstSwitchPromise;
    expect(firstSwitchRes.statusCode).toBe(200);
    expect(firstSwitchRes.json()).toMatchObject({
      ok: true,
      paneKey: 'local::%1',
      fromVariant: 'agy',
      toVariant: 'agy2',
      conversationId: cid,
      respawned: false,
    });
    expect(firstSwitchRes.json().pane?.agyVariant).toBe('agy2');
    expect(firstSwitchRes.json().pane?.agentKind).toBe('agy2');
  });

  it('switches a live shell-hosted mock agy pane (Case A: C-c×2 exit + --conversation relaunch) on an isolated tmux -L socket', async () => {
    const socketName = `_am_test_agyswitch_${crypto.randomBytes(4).toString('hex')}`;
    socketsToKill.push(socketName);

    const tmpRoot = makeTempDir('am-agyswitch-case-a-');
    const binDir = path.join(tmpRoot, 'bin');
    const fakeHome = path.join(tmpRoot, 'home');
    const logPath = path.join(tmpRoot, 'events.jsonl');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.agy2-home', '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.agy3-home', '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    fs.symlinkSync(
      path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations'),
      path.join(fakeHome, '.agy2-home', '.gemini', 'antigravity-cli', 'conversations')
    );
    fs.symlinkSync(
      path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations'),
      path.join(fakeHome, '.agy3-home', '.gemini', 'antigravity-cli', 'conversations')
    );

    const mockAgyPath = path.join(binDir, 'agy');
    fs.writeFileSync(
      mockAgyPath,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        `const logPath = ${JSON.stringify(logPath)};`,
        'fs.appendFileSync(logPath, JSON.stringify({ event: "start", pid: process.pid, home: process.env.HOME, args: process.argv.slice(2) }) + "\\n");',
        'process.stdout.write("MOCK_AGY_READY home=" + process.env.HOME + " args=" + process.argv.slice(2).join(" ") + "\\n");',
        'let lastSigint = 0;',
        'process.on("SIGINT", () => {',
        '  const now = Date.now();',
        '  if (now - lastSigint <= 1500) {',
        '    fs.appendFileSync(logPath, JSON.stringify({ event: "exit_double_sigint", pid: process.pid }) + "\\n");',
        '    process.exit(0);',
        '  }',
        '  lastSigint = now;',
        '  process.stdout.write("Press Ctrl+C again to exit\\n");',
        '});',
        'process.on("SIGTERM", () => {',
        '  fs.appendFileSync(logPath, JSON.stringify({ event: "exit_sigterm", pid: process.pid }) + "\\n");',
        '  process.exit(0);',
        '});',
        'setInterval(() => {}, 10000);',
      ].join('\n'),
      { mode: 0o755 }
    );

    const mockAgy2Path = path.join(binDir, 'agy2');
    fs.writeFileSync(
      mockAgy2Path,
      `#!/usr/bin/env bash\nexec env HOME=${JSON.stringify(path.join(fakeHome, '.agy2-home'))} ${JSON.stringify(mockAgyPath)} "$@"\n`,
      { mode: 0o755 }
    );
    const mockAgy3Path = path.join(binDir, 'agy3');
    fs.writeFileSync(
      mockAgy3Path,
      `#!/usr/bin/env bash\nexec env HOME=${JSON.stringify(path.join(fakeHome, '.agy3-home'))} ${JSON.stringify(mockAgyPath)} "$@"\n`,
      { mode: 0o755 }
    );

    const variants: AgyVariantInfo[] = [
      { name: 'agy', binaryPath: mockAgyPath, label: 'acct1', sharesConversations: true },
      { name: 'agy2', binaryPath: mockAgy2Path, label: 'acct2', sharesConversations: true },
      { name: 'agy3', binaryPath: mockAgy3Path, label: 'acct3', sharesConversations: true },
    ];

    const cid = '77777777-7777-4777-8777-777777777777';
    await execFileAsync('tmux', [
      '-L',
      socketName,
      'new-session',
      '-d',
      '-s',
      'case-a',
      '-x',
      '120',
      '-y',
      '30',
      'bash',
      '--norc',
      '--noprofile',
    ]);

    const driver = new LocalTmuxDriver({
      socketName,
      agyVariantDiscovery: () => variants,
    });
    const panes = await driver.listPanes();
    expect(panes).toHaveLength(1);
    const paneId = panes[0].paneId;
    const paneKey = `local::${paneId}`;

    // Launch mock `agy` inside the shell with a conversation ID and safe flags
    await driver.sendText(
      paneId,
      `HOME=${fakeHome} ${mockAgyPath} --conversation=${cid} --model gemini-3-pro --sandbox`,
      true
    );

    // Wait for mock agy to start up
    const readEvents = () =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { event: string; pid: number; home?: string; args?: string[] })
        : [];

    for (let i = 0; i < 40; i++) {
      if (readEvents().some((e) => e.event === 'start')) break;
      await delay(50);
    }
    expect(readEvents().filter((e) => e.event === 'start')).toHaveLength(1);

    const dbDir = makeTempDir('am-agyswitch-db-a-');
    const db = new AppDatabase({
      dataDir: dbDir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 4000,
    });
    dbs.push(db);

    const engine = new MonitorEngine({
      db,
      localDriver: driver,
      kittyDriver: null,
      standaloneMonitor: null,
      antigravityAppMonitor: null,
      feishuMonitor: null,
    });
    engines.push(engine);

    const emittedEvents: Array<{ event: string; paneKey: string }> = [];
    engine.on('pane_event', (ev: { event: string; pane: PaneInfo }) => {
      emittedEvents.push({ event: ev.event, paneKey: ev.pane.key });
    });

    await engine.pollHost('local');
    const beforePane = engine.getPane(paneKey);
    expect(beforePane).not.toBeNull();
    expect(beforePane!.agentKind).toBe('agy');
    expect(beforePane!.agyVariant).toBe('agy');
    expect(beforePane!.conversationId).toBe(cid);

    // Perform live Case A switch: agy -> agy2
    const switchRes = await engine.switchPaneAgy(paneKey, { target: 'agy2' });
    expect(switchRes).toMatchObject({
      ok: true,
      paneKey,
      fromVariant: 'agy',
      toVariant: 'agy2',
      conversationId: cid,
      respawned: false,
    });

    for (let i = 0; i < 30; i++) {
      if (readEvents().filter((e) => e.event === 'start').length >= 2) break;
      await delay(50);
    }
    await engine.pollHost('local');

    const events = readEvents();
    expect(events.some((e) => e.event === 'exit_double_sigint')).toBe(true);
    const starts = events.filter((e) => e.event === 'start');
    expect(starts).toHaveLength(2);
    expect(starts[1].home).toBe(path.join(fakeHome, '.agy2-home'));
    expect(starts[1].args).toEqual([`--conversation=${cid}`, '--model', 'gemini-3-pro', '--sandbox']);

    const afterPane = engine.getPane(paneKey);
    expect(afterPane?.agentKind).toBe('agy2');
    expect(afterPane?.agyVariant).toBe('agy2');
    expect(afterPane?.conversationId).toBe(cid);

    // Switch agy2 -> agy3 as well (mock script has no SQLite DB so fresh startup output marks running until silenceThreshold; force=true switches cleanly)
    const switch3 = await engine.switchPaneAgy(paneKey, { target: 'agy3', force: true });
    expect(switch3).toMatchObject({
      ok: true,
      fromVariant: 'agy2',
      toVariant: 'agy3',
      conversationId: cid,
      respawned: false,
    });
    for (let i = 0; i < 30; i++) {
      if (readEvents().filter((e) => e.event === 'start').length >= 3) break;
      await delay(50);
    }
    await engine.pollHost('local');
    expect(engine.getPane(paneKey)?.agentKind).toBe('agy3');
    expect(engine.getPane(paneKey)?.agyVariant).toBe('agy3');

    // No spurious 'removed' alerts during switches
    expect(emittedEvents.some((e) => e.event === 'removed')).toBe(false);
  });

  it('switches a direct-exec shell-less mock agy pane (Case B: remain-on-exit + respawn-pane) on an isolated tmux -L socket', async () => {
    const socketName = `_am_test_agyswitch_${crypto.randomBytes(4).toString('hex')}`;
    socketsToKill.push(socketName);

    const tmpRoot = makeTempDir('am-agyswitch-case-b-');
    const binDir = path.join(tmpRoot, 'bin');
    const fakeHome = path.join(tmpRoot, 'home');
    const workDir = path.join(tmpRoot, 'workspace');
    const logPath = path.join(tmpRoot, 'events.jsonl');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.agy2-home', '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    fs.symlinkSync(
      path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations'),
      path.join(fakeHome, '.agy2-home', '.gemini', 'antigravity-cli', 'conversations')
    );

    const mockAgyPath = path.join(binDir, 'agy');
    fs.writeFileSync(
      mockAgyPath,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        `const logPath = ${JSON.stringify(logPath)};`,
        'fs.appendFileSync(logPath, JSON.stringify({ event: "start", pid: process.pid, cwd: process.cwd(), home: process.env.HOME, args: process.argv.slice(2) }) + "\\n");',
        'let lastSigint = 0;',
        'process.on("SIGINT", () => {',
        '  const now = Date.now();',
        '  if (now - lastSigint <= 1500) {',
        '    fs.appendFileSync(logPath, JSON.stringify({ event: "exit_double_sigint", pid: process.pid }) + "\\n");',
        '    process.exit(0);',
        '  }',
        '  lastSigint = now;',
        '});',
        'process.on("SIGTERM", () => process.exit(0));',
        'setInterval(() => {}, 10000);',
      ].join('\n'),
      { mode: 0o755 }
    );

    const mockAgy2Path = path.join(binDir, 'agy2');
    fs.writeFileSync(
      mockAgy2Path,
      `#!/usr/bin/env bash\nexec env HOME=${JSON.stringify(path.join(fakeHome, '.agy2-home'))} ${JSON.stringify(mockAgyPath)} "$@"\n`,
      { mode: 0o755 }
    );

    const variants: AgyVariantInfo[] = [
      { name: 'agy', binaryPath: mockAgyPath, label: null, sharesConversations: true },
      { name: 'agy2', binaryPath: mockAgy2Path, label: null, sharesConversations: true },
    ];

    const cid = '88888888-8888-4888-8888-888888888888';

    // Direct-exec pane: NO intermediate shell! Pane would be destroyed on exit unless remain-on-exit is toggled!
    await execFileAsync('tmux', [
      '-L',
      socketName,
      'new-session',
      '-d',
      '-s',
      'case-b',
      '-c',
      workDir,
      '-e',
      `HOME=${fakeHome}`,
      '-x',
      '120',
      '-y',
      '30',
      '--',
      mockAgyPath,
      `--conversation=${cid}`,
      '--effort=high',
    ]);

    const readEvents = () =>
      fs.existsSync(logPath)
        ? fs
            .readFileSync(logPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(
              (l) =>
                JSON.parse(l) as {
                  event: string;
                  pid: number;
                  cwd?: string;
                  home?: string;
                  args?: string[];
                }
            )
        : [];

    for (let i = 0; i < 40; i++) {
      if (readEvents().some((e) => e.event === 'start')) break;
      await delay(50);
    }

    const driver = new LocalTmuxDriver({
      socketName,
      agyVariantDiscovery: () => variants,
    });
    const panes = await driver.listPanes();
    expect(panes).toHaveLength(1);
    const paneId = panes[0].paneId;
    const paneKey = `local::${paneId}`;

    const dbDir = makeTempDir('am-agyswitch-db-b-');
    const db = new AppDatabase({
      dataDir: dbDir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 4000,
    });
    dbs.push(db);

    const engine = new MonitorEngine({
      db,
      localDriver: driver,
      kittyDriver: null,
      standaloneMonitor: null,
      antigravityAppMonitor: null,
      feishuMonitor: null,
    });
    engines.push(engine);

    await engine.pollHost('local');
    expect(engine.getPane(paneKey)?.agentKind).toBe('agy');
    expect(engine.getPane(paneKey)?.agyVariant).toBe('agy');
    expect(engine.getPane(paneKey)?.conversationId).toBe(cid);

    // Perform live Case B direct-exec switch: agy -> agy2 (uses remain-on-exit + respawn-pane!)
    const switchRes = await engine.switchPaneAgy(paneKey, { target: 'agy2' });
    expect(switchRes).toMatchObject({
      ok: true,
      paneKey,
      fromVariant: 'agy',
      toVariant: 'agy2',
      conversationId: cid,
      respawned: true,
    });

    for (let i = 0; i < 30; i++) {
      if (readEvents().filter((e) => e.event === 'start').length >= 2) break;
      await delay(50);
    }
    await engine.pollHost('local');

    const events = readEvents();
    expect(events.some((e) => e.event === 'exit_double_sigint')).toBe(true);
    const starts = events.filter((e) => e.event === 'start');
    expect(starts).toHaveLength(2);
    expect(starts[1].home).toBe(path.join(fakeHome, '.agy2-home'));
    expect(starts[1].cwd).toBe(workDir);
    expect(starts[1].args).toEqual([`--conversation=${cid}`, '--effort=high']);

    // Pane survived & now runs agy2
    const afterPane = engine.getPane(paneKey);
    expect(afterPane).not.toBeNull();
    expect(afterPane!.dead).toBe(false);
    expect(afterPane!.agentKind).toBe('agy2');
    expect(afterPane!.agyVariant).toBe('agy2');
    expect(afterPane!.conversationId).toBe(cid);

    // Verify remain-on-exit was restored (unset at pane level)
    const remainAfter = (
      await execFileAsync('tmux', ['-L', socketName, 'show-options', '-p', '-v', '-t', paneId, 'remain-on-exit'])
    ).stdout.trim();
    expect(remainAfter).toBe('');
  });
});

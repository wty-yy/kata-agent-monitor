import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  makeAntigravityAppPaneId,
  makeKittyPaneId,
  makePaneKey,
  makeScopedTmuxPaneId,
  makeScopedTmuxWindowId,
  makeStandalonePaneId,
  type MovePaneResponse,
} from '@agent-monitor/shared';
import { AuthService } from '../src/auth.js';
import { AppDatabase } from '../src/db.js';
import { LocalTmuxDriver } from '../src/drivers/local-tmux.js';
import {
  parseCreatedPaneOutput,
  parseMovedPaneOutput,
  parseMoveSourceMeta,
  parseMoveTargetWindowMeta,
  parsePaneGeometries,
  planNextPaneSplit,
  TMUX_WINDOW_PANES_LAYOUT_FORMAT,
  type PaneGeometry,
} from '../src/drivers/pane-layout.js';
import {
  buildRemoteInspectMoveToWindowCommand,
  buildRemoteJoinPaneCommand,
  buildRemoteMovePaneToSessionCommand,
} from '../src/drivers/ssh-tmux.js';
import { MonitorEngine } from '../src/engine/monitor.js';
import { createServer } from '../src/server.js';

const execFileAsync = promisify(execFile);

function makeSocketName(tag: string): string {
  return `am-test-move-${tag}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

async function cleanupTmuxSocket(socketName: string): Promise<void> {
  await execFileAsync('tmux', ['-L', socketName, 'kill-server']).catch(() => {});
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid !== null) {
    const baseTmp = (process.env.TMUX_TMPDIR || '/tmp').replace(/\/+$/, '') || '/tmp';
    try {
      fs.rmSync(path.join(baseTmp, `tmux-${uid}`, socketName), { force: true });
    } catch {
      // ignore
    }
  }
}

async function runRawTmux(socketName: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('tmux', ['-L', socketName, ...args], {
    encoding: 'utf8',
    timeout: 6000,
  });
  return stdout;
}

async function runPosixShWithTmuxSocket(socketName: string, command: string): Promise<string> {
  const wrapped = `tmux() { command tmux -L ${JSON.stringify(socketName)} "$@"; }; ${command}`;
  const { stdout } = await execFileAsync('sh', ['-c', wrapped], {
    encoding: 'utf8',
    timeout: 8000,
  });
  return stdout;
}

async function readWindowLayout(
  socketName: string,
  windowId: string
): Promise<Map<string, PaneGeometry>> {
  const raw = await runRawTmux(socketName, [
    'list-panes',
    '-t',
    windowId,
    '-F',
    TMUX_WINDOW_PANES_LAYOUT_FORMAT,
  ]);
  return new Map(parsePaneGeometries(raw).map((g) => [g.paneId, g]));
}

describe('move-pane parsers & SSH remote command builders', () => {
  const sockets: string[] = [];

  afterEach(async () => {
    while (sockets.length > 0) {
      await cleanupTmuxSocket(sockets.pop()!);
    }
  });

  it('parses move source/target metadata and safely quotes SSH commands against injection', () => {
    expect(parseMoveSourceMeta('%12\t@4\t2\t3\t1\tmy-work\n')).toEqual({
      paneId: '%12',
      windowId: '@4',
      windowIndex: 2,
      windowPanes: 3,
      windowZoomed: true,
      sessionName: 'my-work',
    });

    expect(parseMoveTargetWindowMeta('@9\t5\t0\tprod-sess\n')).toEqual({
      windowId: '@9',
      windowIndex: 5,
      windowZoomed: false,
      sessionName: 'prod-sess',
    });

    expect(parseMovedPaneOutput('%12\t@9\t5\tprod-sess\n')).toEqual({
      paneId: '%12',
      windowId: '@9',
      windowIndex: 5,
      sessionName: 'prod-sess',
    });

    expect(() => parseMoveSourceMeta('')).toThrow();
    expect(() => parseMoveSourceMeta('bad\t@1\t0\t1\t0\ts')).toThrow();
    expect(() => parseMoveTargetWindowMeta('bad\t0\t0\ts')).toThrow();

    const sessCmd = buildRemoteMovePaneToSessionCommand('%3', "my'sess $(touch /tmp/pwn)");
    expect(sessCmd).toContain("'=my'\\''sess $(touch /tmp/pwn)'");
    expect(sessCmd).toContain("'=my'\\''sess $(touch /tmp/pwn):'");
    expect(sessCmd).toContain('tmux move-window -d -s "$_am_swid"');
    expect(sessCmd).toContain("tmux break-pane -d -s '%3'");
    expect(sessCmd).toContain('tmux resize-pane -Z -t "$_am_swid"');

    const inspectCmd = buildRemoteInspectMoveToWindowCommand('%3', "my'sess $(id)", '@7');
    expect(inspectCmd).toContain("tmux display-message -p -t '%3'");
    expect(inspectCmd).toContain("tmux display-message -p -t '@7'");
    expect(inspectCmd).toContain('tmux resize-pane -Z -t "$_am_swid"');
    expect(inspectCmd).toContain('tmux resize-pane -Z -t "$_am_twid"');

    const joinCmd = buildRemoteJoinPaneCommand('%3', {
      targetPaneId: '%8',
      direction: 'h',
      fullWindow: true,
      column: 'right',
      preSplitResize: [{ paneId: '%5', targetHeight: 14 }],
      rebalance: [{ paneId: '%8', targetHeight: 15 }],
    });
    expect(joinCmd).toContain("tmux resize-pane -t '%5' -y 14");
    expect(joinCmd).toContain("tmux join-pane -d -h -f -s '%3' -t '%8' && {");
    expect(joinCmd).toContain("tmux resize-pane -t '%8' -y 15");
    expect(joinCmd).toContain("tmux display-message -p -t '%3'");

    expect(() => buildRemoteMovePaneToSessionCommand('feishu:abc', 's2')).toThrow();
    expect(() => buildRemoteInspectMoveToWindowCommand('%1', 's2', '@agyapp:x')).toThrow();
    expect(() =>
      buildRemoteJoinPaneCommand('%1', {
        targetPaneId: 'bad',
        direction: 'v',
        fullWindow: false,
        column: 'left',
        preSplitResize: [],
        rebalance: [],
      })
    ).toThrow();
  });

  it('executes generated SSH POSIX shell commands cleanly on an isolated tmux socket', async () => {
    const socketName = makeSocketName('sshcmd');
    sockets.push(socketName);

    const p1 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-session',
        '-d',
        '-x',
        '160',
        '-y',
        '48',
        '-s',
        'src',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const p2 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'split-window',
        '-h',
        '-t',
        p1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const dst = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-session',
        '-d',
        '-x',
        '160',
        '-y',
        '48',
        '-s',
        'dst',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );

    // Join p2 into dst's window using the exact SSH inspect + join commands
    const inspectOut = await runPosixShWithTmuxSocket(
      socketName,
      buildRemoteInspectMoveToWindowCommand(p2.paneId, 'dst', dst.windowId)
    );
    expect(inspectOut.startsWith('LAYOUT\n')).toBe(true);
    const plan = planNextPaneSplit(parsePaneGeometries(inspectOut.slice('LAYOUT\n'.length)));
    const joinOut = await runPosixShWithTmuxSocket(
      socketName,
      buildRemoteJoinPaneCommand(p2.paneId, plan)
    );
    const joined = parseMovedPaneOutput(joinOut);
    expect(joined.paneId).toBe(p2.paneId);
    expect(joined.sessionName).toBe('dst');
    expect(joined.windowId).toBe(dst.windowId);

    // Move remaining sole pane p1 into session dst via SSH session-move command (move-window path)
    const moveSessOut = await runPosixShWithTmuxSocket(
      socketName,
      buildRemoteMovePaneToSessionCommand(p1.paneId, 'dst')
    );
    const movedSole = parseMovedPaneOutput(moveSessOut);
    expect(movedSole.paneId).toBe(p1.paneId);
    expect(movedSole.sessionName).toBe('dst');
    expect(movedSole.windowId).not.toBe(dst.windowId);
  });
});

describe('LocalTmuxDriver.movePane on isolated disposable tmux -L sockets', () => {
  const sockets: string[] = [];

  afterEach(async () => {
    while (sockets.length > 0) {
      await cleanupTmuxSocket(sockets.pop()!);
    }
  });

  it('moves panes from Window 1 into existing Window 2 using left-to-right join-pane layout', async () => {
    const socketName = makeSocketName('join');
    sockets.push(socketName);
    const driver = new LocalTmuxDriver({ socketName });

    const w1p1 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-session',
        '-d',
        '-x',
        '160',
        '-y',
        '48',
        '-s',
        'work',
        '-n',
        'win1',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const w1p2 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'split-window',
        '-h',
        '-t',
        w1p1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const w1p3 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'split-window',
        '-v',
        '-t',
        w1p1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const w2p1 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-window',
        '-d',
        '-t',
        '=work',
        '-n',
        'win2',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );

    // Move w1p2 into w2 (1 pane -> 2 panes [L | R])
    const moved1 = await driver.movePane(w1p2.paneId, {
      sessionName: 'work',
      windowId: w2p1.windowId,
    });
    expect(moved1).toEqual({
      paneId: w1p2.paneId,
      sessionName: 'work',
      windowId: w2p1.windowId,
      windowIndex: w2p1.windowIndex,
    });

    const layoutAfter1 = await readWindowLayout(socketName, w2p1.windowId);
    expect(layoutAfter1.size).toBe(2);
    expect(layoutAfter1.get(w2p1.paneId)!.left).toBe(0);
    expect(layoutAfter1.get(w1p2.paneId)!.left).toBeGreaterThan(0);
    expect(layoutAfter1.get(w1p2.paneId)!.top).toBe(0);

    // Move w1p3 into w2 (2 panes -> 3 panes, lands at bottom-left)
    const moved2 = await driver.movePane(w1p3.paneId, {
      sessionName: 'work',
      windowId: w2p1.windowId,
    });
    expect(moved2.windowId).toBe(w2p1.windowId);

    const layoutAfter2 = await readWindowLayout(socketName, w2p1.windowId);
    expect(layoutAfter2.size).toBe(3);
    expect(layoutAfter2.get(w1p3.paneId)!.left).toBe(0);
    expect(layoutAfter2.get(w1p3.paneId)!.top).toBeGreaterThan(layoutAfter2.get(w2p1.paneId)!.top);

    const w1Layout = await readWindowLayout(socketName, w1p1.windowId);
    expect(w1Layout.size).toBe(1);
    expect(w1Layout.has(w1p1.paneId)).toBe(true);

    // Moving into the SAME window is a clean no-op
    const noop = await driver.movePane(w1p3.paneId, {
      sessionName: 'work',
      windowId: w2p1.windowId,
    });
    expect(noop.windowId).toBe(w2p1.windowId);
    expect((await readWindowLayout(socketName, w2p1.windowId)).size).toBe(3);
  });

  it('moves sole pane via move-window and split pane via break-pane when targetWindowId is omitted', async () => {
    const socketName = makeSocketName('sess');
    sockets.push(socketName);
    const driver = new LocalTmuxDriver({ socketName });

    // Session A: Window 1 (sole pane, custom name 'solo-win'), Window 2 (2 split panes)
    const sole = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-session',
        '-d',
        '-x',
        '160',
        '-y',
        '48',
        '-s',
        'sessA',
        '-n',
        'solo-win',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const split1 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-window',
        '-d',
        '-t',
        '=sessA',
        '-n',
        'split-win',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const split2 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'split-window',
        '-h',
        '-t',
        split1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    // Session B
    const sessBInit = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-session',
        '-d',
        '-x',
        '160',
        '-y',
        '48',
        '-s',
        'sessB',
        '-n',
        'base',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );

    // 1. Sole pane moved to sessB -> uses move-window, preserves windowId & window name
    const movedSole = await driver.movePane(sole.paneId, { sessionName: 'sessB' });
    expect(movedSole.paneId).toBe(sole.paneId);
    expect(movedSole.sessionName).toBe('sessB');
    expect(movedSole.windowId).toBe(sole.windowId);
    expect(movedSole.windowId).not.toBe(sessBInit.windowId);

    const movedSoleWinName = (
      await runRawTmux(socketName, ['display-message', '-p', '-t', movedSole.windowId, '#{window_name}'])
    ).trim();
    expect(movedSoleWinName).toBe('solo-win');

    // Moving sole pane onto its OWN session is a clean no-op
    const soleSameSess = await driver.movePane(sole.paneId, { sessionName: 'sessB' });
    expect(soleSameSess).toEqual(movedSole);

    // 2. Split pane moved to sessB -> uses break-pane into a brand-new window, leaving split1 in sessA
    const movedSplit = await driver.movePane(split2.paneId, { sessionName: 'sessB' });
    expect(movedSplit.paneId).toBe(split2.paneId);
    expect(movedSplit.sessionName).toBe('sessB');
    expect(movedSplit.windowId).not.toBe(split1.windowId);
    expect(movedSplit.windowId).not.toBe(sessBInit.windowId);
    expect(movedSplit.windowId).not.toBe(movedSole.windowId);

    // Verify split1 is still in sessA and now sole pane of its window
    const split1After = parseMovedPaneOutput(
      await runRawTmux(socketName, [
        'display-message',
        '-p',
        '-t',
        split1.paneId,
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    expect(split1After.sessionName).toBe('sessA');
    expect((await readWindowLayout(socketName, split1.windowId)).size).toBe(1);
  });

  it('safely unzooms zoomed source and zoomed target windows before moving panes', async () => {
    const socketName = makeSocketName('zoom');
    sockets.push(socketName);
    const driver = new LocalTmuxDriver({ socketName });

    // Window 1 (2 panes, zoomed on w1p1)
    const w1p1 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-session',
        '-d',
        '-x',
        '160',
        '-y',
        '48',
        '-s',
        'z',
        '-n',
        'w1',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const w1p2 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'split-window',
        '-h',
        '-t',
        w1p1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const w1p3 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'split-window',
        '-v',
        '-t',
        w1p2.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );

    // Window 2 (2 panes, zoomed on w2p1)
    const w2p1 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'new-window',
        '-d',
        '-t',
        '=z',
        '-n',
        'w2',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const w2p2 = parseCreatedPaneOutput(
      await runRawTmux(socketName, [
        'split-window',
        '-h',
        '-t',
        w2p1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );

    // Zoom BOTH w1 (on w1p1) and w2 (on w2p1)
    await runRawTmux(socketName, ['select-pane', '-t', w1p1.paneId]);
    await runRawTmux(socketName, ['resize-pane', '-Z', '-t', w1p1.paneId]);
    await runRawTmux(socketName, ['select-pane', '-t', w2p1.paneId]);
    await runRawTmux(socketName, ['resize-pane', '-Z', '-t', w2p1.paneId]);

    expect(
      (await runRawTmux(socketName, ['display-message', '-p', '-t', w1p1.windowId, '#{window_zoomed_flag}'])).trim()
    ).toBe('1');
    expect(
      (await runRawTmux(socketName, ['display-message', '-p', '-t', w2p1.windowId, '#{window_zoomed_flag}'])).trim()
    ).toBe('1');

    // Move hidden non-active pane w1p3 from zoomed w1 into zoomed w2
    const moved = await driver.movePane(w1p3.paneId, {
      sessionName: 'z',
      windowId: w2p1.windowId,
    });
    expect(moved.windowId).toBe(w2p1.windowId);

    // Both windows must be unzoomed and layouts intact
    expect(
      (await runRawTmux(socketName, ['display-message', '-p', '-t', w1p1.windowId, '#{window_zoomed_flag}'])).trim()
    ).toBe('0');
    expect(
      (await runRawTmux(socketName, ['display-message', '-p', '-t', w2p1.windowId, '#{window_zoomed_flag}'])).trim()
    ).toBe('0');
    expect((await readWindowLayout(socketName, w1p1.windowId)).size).toBe(2);
    expect((await readWindowLayout(socketName, w2p1.windowId)).size).toBe(3);

    // Also zoom w1 again and break out the zoomed active pane w1p1 into a new window in session z
    await runRawTmux(socketName, ['select-pane', '-t', w1p1.paneId]);
    await runRawTmux(socketName, ['resize-pane', '-Z', '-t', w1p1.paneId]);
    const broke = await driver.movePane(w1p1.paneId, { sessionName: 'z' });
    expect(broke.sessionName).toBe('z');
    expect(broke.windowId).not.toBe(w1p1.windowId);
    expect((await readWindowLayout(socketName, w1p2.windowId)).size).toBe(1);
    expect(w2p2.paneId).toBeTruthy();
  });

  it('supports moving panes within an extra named -L socket and rejects cross-socket moves', async () => {
    const primarySock = makeSocketName('prim');
    const extraSock = makeSocketName('extra');
    sockets.push(primarySock, extraSock);

    const primP1 = parseCreatedPaneOutput(
      await runRawTmux(primarySock, [
        'new-session',
        '-d',
        '-x',
        '120',
        '-y',
        '40',
        '-s',
        'main',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const extraW1P1 = parseCreatedPaneOutput(
      await runRawTmux(extraSock, [
        '-f',
        '/dev/null',
        'new-session',
        '-d',
        '-x',
        '120',
        '-y',
        '40',
        '-s',
        'ext_sess',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const extraW1P2 = parseCreatedPaneOutput(
      await runRawTmux(extraSock, [
        'split-window',
        '-h',
        '-t',
        extraW1P1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const extraW2 = parseCreatedPaneOutput(
      await runRawTmux(extraSock, [
        'new-window',
        '-d',
        '-t',
        '=ext_sess',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );

    const driver = new LocalTmuxDriver({
      socketName: primarySock,
      discoverExtraSockets: true,
      extraSocketDiscovery: () => [extraSock],
    });

    const scopedExtraPane = makeScopedTmuxPaneId(extraSock, extraW1P2.paneId);
    const scopedExtraWin2 = makeScopedTmuxWindowId(extraSock, extraW2.windowId);

    // Same extra socket move succeeds and returns scoped paneId + windowId
    const movedExtra = await driver.movePane(scopedExtraPane, {
      sessionName: 'ext_sess',
      windowId: scopedExtraWin2,
    });
    expect(movedExtra.paneId).toBe(scopedExtraPane);
    expect(movedExtra.windowId).toBe(scopedExtraWin2);
    expect(movedExtra.sessionName).toBe('ext_sess');

    // Cross-socket: primary pane -> extra window must fail
    await expect(
      driver.movePane(primP1.paneId, {
        sessionName: 'ext_sess',
        windowId: scopedExtraWin2,
      })
    ).rejects.toThrow(/different tmux sockets/i);

    // Cross-socket: extra pane -> primary window must fail
    await expect(
      driver.movePane(scopedExtraPane, {
        sessionName: 'main',
        windowId: primP1.windowId,
      })
    ).rejects.toThrow(/different tmux sockets/i);
  });
});

describe('POST /api/tmux/move-pane API integration & guardrails', () => {
  const sockets: string[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (sockets.length > 0) {
      await cleanupTmuxSocket(sockets.pop()!);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('moves tmux panes over HTTP and strictly rejects non-tmux sources, non-tmux targets, cross-host, and cross-socket moves with 400', async () => {
    const primarySock = makeSocketName('api');
    const extraSock = makeSocketName('apiext');
    sockets.push(primarySock, extraSock);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-move-api-'));
    tempDirs.push(dir);

    // Set up primary socket: session alpha (win1 with 2 panes, win2 with 1 pane) + session beta (1 pane)
    const a1p1 = parseCreatedPaneOutput(
      await runRawTmux(primarySock, [
        'new-session',
        '-d',
        '-x',
        '160',
        '-y',
        '48',
        '-s',
        'alpha',
        '-n',
        'w1',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const a1p2 = parseCreatedPaneOutput(
      await runRawTmux(primarySock, [
        'split-window',
        '-h',
        '-t',
        a1p1.paneId,
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    const a2p1 = parseCreatedPaneOutput(
      await runRawTmux(primarySock, [
        'new-window',
        '-d',
        '-t',
        '=alpha',
        '-n',
        'w2',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );
    await runRawTmux(primarySock, ['new-session', '-d', '-x', '160', '-y', '48', '-s', 'beta']);

    // Set up extra socket session 'ext_only'
    const extPane = parseCreatedPaneOutput(
      await runRawTmux(extraSock, [
        '-f',
        '/dev/null',
        'new-session',
        '-d',
        '-x',
        '120',
        '-y',
        '40',
        '-s',
        'ext_only',
        '-P',
        '-F',
        '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
      ])
    );

    const driver = new LocalTmuxDriver({
      socketName: primarySock,
      discoverExtraSockets: true,
      extraSocketDiscovery: () => [extraSock],
    });
    const db = new AppDatabase({ dataDir: dir });
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: driver,
      feishuMonitor: null,
      kittyDriver: null,
      standaloneMonitor: null,
      antigravityAppMonitor: null,
    });
    const auth = new AuthService({ dataDir: dir, envPassword: 'move-secret-pass' });
    const { app, cleanupWs } = await createServer({
      monitor,
      auth,
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'move-secret-pass',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 60_000,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-web'),
      },
    });

    try {
      await monitor.pollHost('local');

      // 1. Unauthenticated request -> 401
      const unauth = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        payload: {
          sourcePaneKey: makePaneKey('local', a1p2.paneId),
          targetHostId: 'local',
          targetSessionName: 'alpha',
          targetWindowId: a2p1.windowId,
        },
      });
      expect(unauth.statusCode).toBe(401);

      // Login
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'move-secret-pass' },
      });
      expect(loginRes.statusCode).toBe(200);
      const cookie = String(loginRes.headers['set-cookie']).split(';')[0];

      // 2. Reject non-tmux source panes with HTTP 400
      const nonTmuxSources = [
        makePaneKey('local', makeAntigravityAppPaneId('conv-123')),
        makePaneKey('local', 'feishu:oc_chat_1'),
        makePaneKey('local', makeKittyPaneId(4010, 11)),
        makePaneKey('local', makeStandalonePaneId(7101)),
      ];
      for (const sourcePaneKey of nonTmuxSources) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/tmux/move-pane',
          headers: { cookie },
          payload: {
            sourcePaneKey,
            targetHostId: 'local',
            targetSessionName: 'alpha',
            targetWindowId: a2p1.windowId,
          },
        });
        expect(res.statusCode).toBe(400);
        expect((res.json() as { error: string }).error).toMatch(/Only tmux terminal panes can be moved/i);
      }

      // 3. Reject special non-tmux target sessions with HTTP 400
      const nonTmuxTargetSessions = [
        'antigravity-app',
        'feishu-agent',
        'kitty-native',
        'standalone-agents',
        'kitty',
        'standalone',
      ];
      for (const targetSessionName of nonTmuxTargetSessions) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/tmux/move-pane',
          headers: { cookie },
          payload: {
            sourcePaneKey: makePaneKey('local', a1p2.paneId),
            targetHostId: 'local',
            targetSessionName,
          },
        });
        expect(res.statusCode).toBe(400);
      }

      // 4. Reject cross-host move with HTTP 400
      const crossHostRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: {
          sourcePaneKey: makePaneKey('local', a1p2.paneId),
          targetHostId: 'remote-4090',
          targetSessionName: 'alpha',
        },
      });
      expect(crossHostRes.statusCode).toBe(400);
      expect((crossHostRes.json() as { error: string }).error).toMatch(/different hosts/i);

      // 5. Reject cross-socket moves (both window target and session-header target) with HTTP 400
      const scopedExtPaneKey = makePaneKey('local', makeScopedTmuxPaneId(extraSock, extPane.paneId));
      const scopedExtWinId = makeScopedTmuxWindowId(extraSock, extPane.windowId);

      const crossSockWinRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: {
          sourcePaneKey: makePaneKey('local', a1p2.paneId),
          targetHostId: 'local',
          targetSessionName: 'ext_only',
          targetWindowId: scopedExtWinId,
        },
      });
      expect(crossSockWinRes.statusCode).toBe(400);
      expect((crossSockWinRes.json() as { error: string }).error).toMatch(/different tmux sockets/i);

      const crossSockSessRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: {
          sourcePaneKey: makePaneKey('local', a1p2.paneId),
          targetHostId: 'local',
          targetSessionName: 'ext_only',
        },
      });
      expect(crossSockSessRes.statusCode).toBe(400);
      expect((crossSockSessRes.json() as { error: string }).error).toMatch(/different tmux sockets/i);

      const crossSockReverseRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: {
          sourcePaneKey: scopedExtPaneKey,
          targetHostId: 'local',
          targetSessionName: 'alpha',
        },
      });
      expect(crossSockReverseRes.statusCode).toBe(400);
      expect((crossSockReverseRes.json() as { error: string }).error).toMatch(/different tmux sockets/i);

      // 6. Happy path: move a1p2 into window a2 via HTTP POST /api/tmux/move-pane
      const moveToWinRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: {
          sourcePaneKey: makePaneKey('local', a1p2.paneId),
          targetHostId: 'local',
          targetSessionName: 'alpha',
          targetWindowId: a2p1.windowId,
        },
      });
      expect(moveToWinRes.statusCode).toBe(200);
      const movedToWin = moveToWinRes.json() as MovePaneResponse;
      expect(movedToWin).toEqual({
        ok: true,
        paneKey: makePaneKey('local', a1p2.paneId),
        sessionName: 'alpha',
        windowId: a2p1.windowId,
        windowIndex: a2p1.windowIndex,
      });
      // Snapshot must already be re-polled with updated location
      expect(monitor.getPane(movedToWin.paneKey)?.windowId).toBe(a2p1.windowId);

      // 7. Happy path: move a1p2 (now a split pane in alpha:w2) onto session beta (break-pane)
      const moveToSessRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: {
          sourcePaneKey: makePaneKey('local', a1p2.paneId),
          targetHostId: 'local',
          targetSessionName: 'beta',
        },
      });
      expect(moveToSessRes.statusCode).toBe(200);
      const movedToSess = moveToSessRes.json() as MovePaneResponse;
      expect(movedToSess.ok).toBe(true);
      expect(movedToSess.paneKey).toBe(makePaneKey('local', a1p2.paneId));
      expect(movedToSess.sessionName).toBe('beta');
      expect(movedToSess.windowId).not.toBe(a2p1.windowId);
      expect(monitor.getPane(movedToSess.paneKey)?.sessionName).toBe('beta');
      expect(monitor.getPane(movedToSess.paneKey)?.windowId).toBe(movedToSess.windowId);

      // 8. Also verify missing/invalid payload fields return 400
      const missingFieldsRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: { sourcePaneKey: '', targetHostId: 'local', targetSessionName: 'beta' },
      });
      expect(missingFieldsRes.statusCode).toBe(400);

      const badWinIdRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/move-pane',
        headers: { cookie },
        payload: {
          sourcePaneKey: makePaneKey('local', a1p2.paneId),
          targetHostId: 'local',
          targetSessionName: 'beta',
          targetWindowId: '@agyapp:default',
        },
      });
      expect(badWinIdRes.statusCode).toBe(400);
    } finally {
      await cleanupWs();
      await app.close();
      await monitor.stop();
      db.close();
    }
  });

  it('clears and toggles monitoringReplyUnread properly in MonitorEngine.setPaneRead and markAllRead', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-move-read-'));
    tempDirs.push(dir);

    const db = new AppDatabase({ dataDir: dir });
    const mockDriver = {
      hostId: 'local',
      isLocal: true,
      getStatus: () => ({
        connectionState: 'connected' as const,
        latencyMs: 1,
        lastSeenAt: Date.now(),
        errorMessage: null,
      }),
      listPanes: async () => [
        {
          sessionId: '$0',
          sessionName: 'goal-sess',
          sessionAttached: true,
          windowId: '@0',
          windowIndex: 0,
          windowName: 'swarm',
          windowActive: true,
          paneId: '%1',
          paneIndex: 0,
          width: 120,
          height: 40,
          active: true,
          dead: false,
          currentCommand: 'agy',
          paneTitle: 'agy',
          currentPath: '/tmp',
          pid: 12345,
        },
      ],
      capturePane: async () => ({ ansi: '', plain: '' }),
      sendText: async () => {},
      sendKey: async () => {},
      newWindow: async () => {},
      killPane: async () => {},
      reconnect: async () => {},
      dispose: async () => {},
    };

    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: mockDriver,
      feishuMonitor: null,
      kittyDriver: null,
      standaloneMonitor: null,
      antigravityAppMonitor: null,
    });

    try {
      await monitor.pollHost('local');
      const key = makePaneKey('local', '%1');

      // Seed monitoring runtime state with a reply to verify setPaneRead & markAllRead
      const internal = monitor as unknown as {
        paneRuntime: Map<string, Record<string, unknown>>;
        paneByKey: Map<string, Record<string, unknown>>;
      };
      const runtime = internal.paneRuntime.get(key)!;
      const pane = internal.paneByKey.get(key)!;
      runtime.status = 'monitoring';
      runtime.unread = true;
      runtime.monitoringReplyUnread = true;
      runtime.savedMonitoringReplyUnread = true;
      runtime.hasReplyForLatestPrompt = true;
      runtime.latestReply = {
        format: 'markdown',
        preview: '4cm平底指...',
        fullText: '4cm平底指...',
        capturedAt: Date.now(),
      };
      pane.status = 'monitoring';
      pane.unread = true;
      pane.monitoringReplyUnread = true;
      pane.hasReplyForLatestPrompt = true;
      pane.latestReply = runtime.latestReply;

      // Mark read -> clears monitoringReplyUnread and savedMonitoringReplyUnread
      const readPane = monitor.setPaneRead(key, false);
      expect(readPane?.unread).toBe(false);
      expect(readPane?.monitoringReplyUnread).toBeUndefined();
      expect(runtime.monitoringReplyUnread).toBe(false);
      expect(runtime.savedMonitoringReplyUnread).toBe(false);

      // Mark unread again while monitoring with reply -> sets monitoringReplyUnread = true
      const unreadPane = monitor.setPaneRead(key, true);
      expect(unreadPane?.unread).toBe(true);
      expect(unreadPane?.monitoringReplyUnread).toBe(true);
      expect(runtime.monitoringReplyUnread).toBe(true);

      // markAllRead -> clears monitoringReplyUnread
      const count = monitor.markAllRead('local');
      expect(count).toBeGreaterThanOrEqual(1);
      expect(monitor.getPane(key)?.unread).toBe(false);
      expect(monitor.getPane(key)?.monitoringReplyUnread).toBeUndefined();
      expect(runtime.monitoringReplyUnread).toBe(false);
      expect(runtime.savedMonitoringReplyUnread).toBe(false);
    } finally {
      await monitor.stop();
      db.close();
    }
  });
});

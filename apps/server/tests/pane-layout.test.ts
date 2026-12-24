import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth.js';
import { AppDatabase } from '../src/db.js';
import { LocalTmuxDriver } from '../src/drivers/local-tmux.js';
import {
  expandLocalTilde,
  parseCreatedPaneOutput,
  parsePaneGeometries,
  planNextPaneSplit,
  shellQuoteRemotePath,
  TMUX_WINDOW_PANES_LAYOUT_FORMAT,
  validateTmuxWindowId,
  type PaneGeometry,
} from '../src/drivers/pane-layout.js';
import {
  buildRemoteCreateWindowCommand,
  buildRemoteInspectAndUnzoomWindowCommand,
  buildRemoteSplitPaneCommand,
} from '../src/drivers/ssh-tmux.js';
import { MonitorEngine } from '../src/engine/monitor.js';
import { createServer } from '../src/server.js';

const execFileAsync = promisify(execFile);

describe('pane-layout pure planner', () => {
  it('plans 1 -> 2 -> 3 -> 4 -> 5 -> 6 left-to-right bottom-left -> bottom-right splits with rebalancing', () => {
    // 1 pane -> horizontal split to form right column [L | R]
    const p1: PaneGeometry[] = [{ paneId: '%1', left: 0, top: 0, width: 160, height: 48 }];
    const plan1 = planNextPaneSplit(p1);
    expect(plan1).toEqual({
      targetPaneId: '%1',
      direction: 'h',
      fullWindow: false,
      column: 'right',
      preSplitResize: [],
      rebalance: [],
    });

    // 2 panes [L | R] -> leftCol(1) <= rightCol(1) -> vertical split on bottom-left (%1)
    const p2: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 80, height: 48 },
      { paneId: '%2', left: 81, top: 0, width: 79, height: 48 },
    ];
    const plan2 = planNextPaneSplit(p2);
    expect(plan2).toEqual({
      targetPaneId: '%1',
      direction: 'v',
      fullWindow: false,
      column: 'left',
      preSplitResize: [],
      rebalance: [],
    });

    // 3 panes (2 left, 1 right) -> rightCol(1) < leftCol(2) -> vertical split on bottom-right (%2)
    const p3: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 80, height: 24 },
      { paneId: '%3', left: 0, top: 25, width: 80, height: 23 },
      { paneId: '%2', left: 81, top: 0, width: 79, height: 48 },
    ];
    const plan3 = planNextPaneSplit(p3);
    expect(plan3).toEqual({
      targetPaneId: '%2',
      direction: 'v',
      fullWindow: false,
      column: 'right',
      preSplitResize: [],
      rebalance: [],
    });

    // 4 panes (2x2) -> leftCol(2) <= rightCol(2) -> vertical split on bottom-left (%3) + rebalance leftCol to [16, 15] (+15 new)
    const p4: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 80, height: 24 },
      { paneId: '%3', left: 0, top: 25, width: 80, height: 23 },
      { paneId: '%2', left: 81, top: 0, width: 79, height: 24 },
      { paneId: '%4', left: 81, top: 25, width: 79, height: 23 },
    ];
    const plan4 = planNextPaneSplit(p4);
    expect(plan4.targetPaneId).toBe('%3');
    expect(plan4.direction).toBe('v');
    expect(plan4.column).toBe('left');
    expect(plan4.rebalance).toEqual([
      { paneId: '%1', targetHeight: 16 },
      { paneId: '%3', targetHeight: 15 },
    ]);

    // 5 panes (3 left, 2 right) -> rightCol(2) < leftCol(3) -> vertical split on bottom-right (%4) + rebalance rightCol
    const p5: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 80, height: 16 },
      { paneId: '%3', left: 0, top: 17, width: 80, height: 15 },
      { paneId: '%5', left: 0, top: 33, width: 80, height: 15 },
      { paneId: '%2', left: 81, top: 0, width: 79, height: 24 },
      { paneId: '%4', left: 81, top: 25, width: 79, height: 23 },
    ];
    const plan5 = planNextPaneSplit(p5);
    expect(plan5.targetPaneId).toBe('%4');
    expect(plan5.direction).toBe('v');
    expect(plan5.column).toBe('right');
    expect(plan5.rebalance).toEqual([
      { paneId: '%2', targetHeight: 16 },
      { paneId: '%4', targetHeight: 15 },
    ]);

    // 6 panes (3x3) -> leftCol(3) <= rightCol(3) -> vertical split on bottom-left (%5) + rebalance 3 existing panes
    const p6: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 80, height: 16 },
      { paneId: '%3', left: 0, top: 17, width: 80, height: 15 },
      { paneId: '%5', left: 0, top: 33, width: 80, height: 15 },
      { paneId: '%2', left: 81, top: 0, width: 79, height: 16 },
      { paneId: '%4', left: 81, top: 17, width: 79, height: 15 },
      { paneId: '%6', left: 81, top: 33, width: 79, height: 15 },
    ];
    const plan6 = planNextPaneSplit(p6);
    expect(plan6.targetPaneId).toBe('%5');
    expect(plan6.direction).toBe('v');
    expect(plan6.column).toBe('left');
    expect(plan6.rebalance).toEqual([
      { paneId: '%1', targetHeight: 12 },
      { paneId: '%3', targetHeight: 11 },
      { paneId: '%5', targetHeight: 11 },
    ]);
  });

  it('creates a full-height right column when all existing panes are stacked in one vertical column', () => {
    const stacked: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 160, height: 24 },
      { paneId: '%2', left: 0, top: 25, width: 160, height: 23 },
    ];
    const plan = planNextPaneSplit(stacked);
    expect(plan).toEqual({
      targetPaneId: '%2',
      direction: 'h',
      fullWindow: true,
      column: 'right',
      preSplitResize: [],
      rebalance: [],
    });
  });

  it('handles asymmetric horizontal dividers cleanly (e.g. 25%/75% or 75%/25%)', () => {
    const narrowLeft: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 35, height: 48 },
      { paneId: '%2', left: 36, top: 0, width: 124, height: 48 },
    ];
    expect(planNextPaneSplit(narrowLeft).targetPaneId).toBe('%1');
    expect(planNextPaneSplit(narrowLeft).column).toBe('left');

    const wideLeft: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 125, height: 24 },
      { paneId: '%3', left: 0, top: 25, width: 125, height: 23 },
      { paneId: '%2', left: 126, top: 0, width: 34, height: 48 },
    ];
    expect(planNextPaneSplit(wideLeft).targetPaneId).toBe('%2');
    expect(planNextPaneSplit(wideLeft).column).toBe('right');
  });

  it('adds preSplitResize when bottom pane in a column is squished below 3 rows', () => {
    const squished: PaneGeometry[] = [
      { paneId: '%1', left: 0, top: 0, width: 80, height: 45 },
      { paneId: '%3', left: 0, top: 46, width: 80, height: 2 },
      { paneId: '%2', left: 81, top: 0, width: 79, height: 24 },
      { paneId: '%4', left: 81, top: 25, width: 79, height: 23 },
    ];
    const plan = planNextPaneSplit(squished);
    expect(plan.targetPaneId).toBe('%3');
    expect(plan.preSplitResize).toEqual([{ paneId: '%1', targetHeight: 15 }]);
    expect(plan.rebalance).toEqual([
      { paneId: '%1', targetHeight: 16 },
      { paneId: '%3', targetHeight: 15 },
    ]);
  });

  it('expands local ~ and safely shell-quotes remote paths and SSH commands without injection', () => {
    expect(expandLocalTilde('~', '/home/alice')).toBe('/home/alice');
    expect(expandLocalTilde('~/', '/home/alice')).toBe('/home/alice');
    expect(expandLocalTilde('~/Coding/GitHub', '/home/alice')).toBe('/home/alice/Coding/GitHub');
    expect(expandLocalTilde('~///foo/bar', '/home/alice')).toBe('/home/alice/foo/bar');
    expect(expandLocalTilde('/opt/work', '/home/alice')).toBe('/opt/work');

    expect(shellQuoteRemotePath('~')).toBe('"$HOME"');
    expect(shellQuoteRemotePath('~/')).toBe('"$HOME"');
    expect(shellQuoteRemotePath('~/Coding/GitHub')).toBe('"$HOME/"\'Coding/GitHub\'');
    expect(shellQuoteRemotePath("~/a'b/$(rm -rf /)")).toBe('"$HOME/"\'a\'\\\'\'b/$(rm -rf /)\'');
    expect(shellQuoteRemotePath('/tmp/$(whoami)')).toBe("'/tmp/$(whoami)'");
    expect(() => expandLocalTilde('~/bad\npath')).toThrow();
    expect(() => shellQuoteRemotePath('~/bad\0path')).toThrow();

    expect(() => validateTmuxWindowId('@12')).not.toThrow();
    expect(() => validateTmuxWindowId('12')).toThrow();
    expect(() => validateTmuxWindowId('@1; rm -rf /')).toThrow();

    const winCmd = buildRemoteCreateWindowCommand("my'sess", {
      windowName: 'win $(id)',
      cwd: '~/dir with spaces/`id`',
      command: 'agy --model "foo"',
    });
    expect(winCmd).toContain('"$HOME/"\'dir with spaces/`id`\'');
    expect(winCmd).toContain("'win $(id)'");
    // Startup command must NOT be passed directly to tmux new-window (non-interactive shell lacks ~/.local/bin)
    expect(winCmd).not.toContain("-- 'agy --model \"foo\"';");
    expect(winCmd).toContain("tmux send-keys -t \"$_am_pid\" -l -- 'agy --model \"foo\"' && tmux send-keys -t \"$_am_pid\" C-m");

    const winCmdShellOnly = buildRemoteCreateWindowCommand('work', { cwd: '~/' });
    expect(winCmdShellOnly).not.toContain('send-keys');
    expect(winCmdShellOnly).toContain('"$HOME"');

    const inspectCmd = buildRemoteInspectAndUnzoomWindowCommand('@7');
    expect(inspectCmd).toContain('tmux resize-pane -Z -t "$_am_wid"');
    expect(inspectCmd).toContain('tmux list-panes -t "$_am_wid"');

    const splitCmd = buildRemoteSplitPaneCommand(
      {
        targetPaneId: '%3',
        direction: 'v',
        fullWindow: false,
        column: 'left',
        preSplitResize: [],
        rebalance: [
          { paneId: '%1', targetHeight: 16 },
          { paneId: '%3', targetHeight: 15 },
        ],
      },
      { cwd: '~/proj/$(touch /tmp/pwn)', command: 'claude' }
    );
    expect(splitCmd).toContain("tmux split-window -v -P -F");
    expect(splitCmd).toContain('"$HOME/"\'proj/$(touch /tmp/pwn)\'');
    expect(splitCmd).toContain("tmux resize-pane -t '%1' -y 16");
    expect(splitCmd).toContain("tmux resize-pane -t '%3' -y 15");
    expect(splitCmd).toContain("tmux send-keys -t \"$_am_pid\" -l -- 'claude' && tmux send-keys -t \"$_am_pid\" C-m");
    // Rebalancing must happen before send-keys launches the TUI command
    expect(splitCmd.indexOf("resize-pane -t '%3' -y 15")).toBeLessThan(
      splitCmd.indexOf("send-keys -t \"$_am_pid\" -l -- 'claude'")
    );

    expect(parsePaneGeometries('%1\t0\t0\t80\t48\n%2\t81\t0\t79\t48\n')).toEqual([
      { paneId: '%1', left: 0, top: 0, width: 80, height: 48 },
      { paneId: '%2', left: 81, top: 0, width: 79, height: 48 },
    ]);
    expect(parseCreatedPaneOutput('%9\t@3\t2\twork\n')).toEqual({
      paneId: '%9',
      windowId: '@3',
      windowIndex: 2,
      sessionName: 'work',
    });
  });
});

describe('isolated -L disposable tmux socket layout & API integration', () => {
  const sockets: string[] = [];
  const tempDirs: string[] = [];

  async function runRawTmux(socketName: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('tmux', ['-L', socketName, ...args], {
      encoding: 'utf8',
      timeout: 5000,
    });
    return stdout;
  }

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

  it('places 1->2->3->4->5->6 panes left-to-right bottom-left -> bottom-right and unzooms before creating pane #7', async () => {
    const socketName = `am_layout_test_${process.pid}_${Date.now()}`;
    sockets.push(socketName);
    const driver = new LocalTmuxDriver({ socketName });

    // Create isolated disposable session with fixed 160x48 window
    const initOut = await runRawTmux(socketName, [
      'new-session',
      '-d',
      '-x',
      '160',
      '-y',
      '48',
      '-s',
      'demo',
      '-n',
      'work',
      '-P',
      '-F',
      '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
    ]);
    const p1 = parseCreatedPaneOutput(initOut);
    const windowId = p1.windowId;

    const readLayout = async (): Promise<Map<string, PaneGeometry>> => {
      const raw = await runRawTmux(socketName, [
        'list-panes',
        '-t',
        windowId,
        '-F',
        TMUX_WINDOW_PANES_LAYOUT_FORMAT,
      ]);
      return new Map(parsePaneGeometries(raw).map((g) => [g.paneId, g]));
    };

    // Pane #2: right column (top-right)
    const p2 = await driver.createPaneInWindow(
      { sessionName: 'demo', windowId },
      { cwd: '~' }
    );
    let geom = await readLayout();
    expect(geom.size).toBe(2);
    expect(geom.get(p1.paneId)!.left).toBe(0);
    expect(geom.get(p2.paneId)!.left).toBeGreaterThan(0);
    expect(geom.get(p2.paneId)!.top).toBe(0);

    // Verify `~` cwd expanded to real os.homedir()
    const p2Cwd = (
      await runRawTmux(socketName, ['display-message', '-p', '-t', p2.paneId, '#{pane_current_path}'])
    ).trim();
    expect(p2Cwd).toBe(os.homedir());

    // Pane #3: bottom-left (左下角)
    const p3 = await driver.createPaneInWindow({ sessionName: 'demo', windowId });
    geom = await readLayout();
    expect(geom.size).toBe(3);
    expect(geom.get(p3.paneId)!.left).toBe(0);
    expect(geom.get(p3.paneId)!.top).toBeGreaterThan(geom.get(p1.paneId)!.top);

    // Pane #4: bottom-right (右下角)
    const p4 = await driver.createPaneInWindow({ sessionName: 'demo', windowId });
    geom = await readLayout();
    expect(geom.size).toBe(4);
    expect(geom.get(p4.paneId)!.left).toBe(geom.get(p2.paneId)!.left);
    expect(geom.get(p4.paneId)!.top).toBeGreaterThan(geom.get(p2.paneId)!.top);

    // Pane #5: bottom-left (左下角) + left column rebalanced evenly
    const p5 = await driver.createPaneInWindow({ sessionName: 'demo', windowId });
    geom = await readLayout();
    expect(geom.size).toBe(5);
    expect(geom.get(p5.paneId)!.left).toBe(0);
    expect(geom.get(p5.paneId)!.top).toBeGreaterThan(geom.get(p3.paneId)!.top);
    const leftHeights5 = [p1.paneId, p3.paneId, p5.paneId].map((id) => geom.get(id)!.height);
    expect(Math.max(...leftHeights5) - Math.min(...leftHeights5)).toBeLessThanOrEqual(2);

    // Pane #6: bottom-right (右下角) + right column rebalanced evenly
    const p6 = await driver.createPaneInWindow({ sessionName: 'demo', windowId });
    geom = await readLayout();
    expect(geom.size).toBe(6);
    expect(geom.get(p6.paneId)!.left).toBe(geom.get(p2.paneId)!.left);
    expect(geom.get(p6.paneId)!.top).toBeGreaterThan(geom.get(p4.paneId)!.top);
    const rightHeights6 = [p2.paneId, p4.paneId, p6.paneId].map((id) => geom.get(id)!.height);
    expect(Math.max(...rightHeights6) - Math.min(...rightHeights6)).toBeLessThanOrEqual(2);

    // Zoom pane #1 before creating pane #7 -> must unzoom first and place pane #7 at bottom-left
    await runRawTmux(socketName, ['select-pane', '-t', p1.paneId]);
    await runRawTmux(socketName, ['resize-pane', '-Z', '-t', p1.paneId]);
    const zoomedFlag = (
      await runRawTmux(socketName, ['display-message', '-p', '-t', windowId, '#{window_zoomed_flag}'])
    ).trim();
    expect(zoomedFlag).toBe('1');

    const p7 = await driver.createPaneInWindow({ sessionName: 'demo', windowId });
    const unzoomedFlag = (
      await runRawTmux(socketName, ['display-message', '-p', '-t', windowId, '#{window_zoomed_flag}'])
    ).trim();
    expect(unzoomedFlag).toBe('0');

    geom = await readLayout();
    expect(geom.size).toBe(7);
    expect(geom.get(p7.paneId)!.left).toBe(0);
    expect(geom.get(p7.paneId)!.top).toBeGreaterThan(geom.get(p5.paneId)!.top);
    const leftHeights7 = [p1.paneId, p3.paneId, p5.paneId, p7.paneId].map(
      (id) => geom.get(id)!.height
    );
    expect(Math.max(...leftHeights7) - Math.min(...leftHeights7)).toBeLessThanOrEqual(2);
  });

  it('forms a full-height right column via -h -f when existing panes are stacked vertically in 1 column', async () => {
    const socketName = `am_stacked_test_${process.pid}_${Date.now()}`;
    sockets.push(socketName);
    const driver = new LocalTmuxDriver({ socketName });

    const initOut = await runRawTmux(socketName, [
      'new-session',
      '-d',
      '-x',
      '160',
      '-y',
      '48',
      '-s',
      'stacked',
      '-P',
      '-F',
      '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}',
    ]);
    const p1 = parseCreatedPaneOutput(initOut);
    await runRawTmux(socketName, ['split-window', '-v', '-t', p1.paneId]);

    // Existing panes are 2 vertically stacked panes at left=0 -> pane #3 must form full-height right column
    const p3 = await driver.createPaneInWindow({ sessionName: 'stacked', windowId: p1.windowId });
    const raw3 = await runRawTmux(socketName, [
      'list-panes',
      '-t',
      p1.windowId,
      '-F',
      TMUX_WINDOW_PANES_LAYOUT_FORMAT,
    ]);
    const geom3 = new Map(parsePaneGeometries(raw3).map((g) => [g.paneId, g]));
    expect(geom3.size).toBe(3);
    expect(geom3.get(p3.paneId)!.left).toBeGreaterThan(0);
    expect(geom3.get(p3.paneId)!.top).toBe(0);
    expect(geom3.get(p3.paneId)!.height).toBe(48);

    // Pane #4: leftCol(2) > rightCol(1) -> lands at bottom-right
    const p4 = await driver.createPaneInWindow({ sessionName: 'stacked', windowId: p1.windowId });
    const raw4 = await runRawTmux(socketName, [
      'list-panes',
      '-t',
      p1.windowId,
      '-F',
      TMUX_WINDOW_PANES_LAYOUT_FORMAT,
    ]);
    const geom4 = new Map(parsePaneGeometries(raw4).map((g) => [g.paneId, g]));
    expect(geom4.size).toBe(4);
    expect(geom4.get(p4.paneId)!.left).toBe(geom3.get(p3.paneId)!.left);
    expect(geom4.get(p4.paneId)!.top).toBeGreaterThan(0);
  });

  it('enforces auth and returns paneKey immediately after polling on /api/tmux/new-window & /api/tmux/new-pane', async () => {
    const socketName = `am_api_test_${process.pid}_${Date.now()}`;
    sockets.push(socketName);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-pane-api-'));
    tempDirs.push(dir);

    const driver = new LocalTmuxDriver({ socketName });
    const db = new AppDatabase({ dataDir: dir });
    const monitor = new MonitorEngine({ db, dataDir: dir, localDriver: driver, feishuMonitor: null });
    const auth = new AuthService({ dataDir: dir, envPassword: 'secret-pass' });
    const { app, cleanupWs } = await createServer({
      monitor,
      auth,
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'secret-pass',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-web'),
      },
    });

    try {
      // Unauthenticated requests must be rejected with 401
      const unauthWin = await app.inject({
        method: 'POST',
        url: '/api/tmux/new-window',
        payload: { hostId: 'local', sessionName: 's1' },
      });
      expect(unauthWin.statusCode).toBe(401);

      const unauthPane = await app.inject({
        method: 'POST',
        url: '/api/tmux/new-pane',
        payload: { hostId: 'local', sessionName: 's1', windowId: '@0' },
      });
      expect(unauthPane.statusCode).toBe(401);

      // Login to get session cookie
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'secret-pass' },
      });
      expect(loginRes.statusCode).toBe(200);
      const cookieHeader = String(loginRes.headers['set-cookie']).split(';')[0];

      // Missing windowId/windowIndex in mode: 'pane' -> 400
      const badPaneRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/new-window',
        headers: { cookie: cookieHeader },
        payload: { hostId: 'local', sessionName: 'demo', mode: 'pane' },
      });
      expect(badPaneRes.statusCode).toBe(400);

      // mode: 'window' auto-creates session 'fresh' if absent and returns paneKey
      const createdWinRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/new-window',
        headers: { cookie: cookieHeader },
        payload: {
          hostId: 'local',
          sessionName: 'fresh',
          mode: 'window',
          windowName: 'main',
          cwd: '~',
        },
      });
      expect(createdWinRes.statusCode).toBe(200);
      const createdWin = createdWinRes.json() as {
        ok: boolean;
        mode: string;
        paneId: string;
        paneKey: string;
        sessionName: string;
        windowId: string;
        windowIndex: number;
      };
      expect(createdWin.ok).toBe(true);
      expect(createdWin.mode).toBe('window');
      expect(createdWin.sessionName).toBe('fresh');
      expect(createdWin.paneKey).toBe(`local::${createdWin.paneId}`);
      expect(monitor.getPane(createdWin.paneKey)).not.toBeNull();

      // mode: 'pane' splits inside that exact window and immediately refreshes snapshot
      const createdPaneRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/new-window',
        headers: { cookie: cookieHeader },
        payload: {
          hostId: 'local',
          sessionName: 'fresh',
          mode: 'pane',
          windowId: createdWin.windowId,
          cwd: '~/',
        },
      });
      expect(createdPaneRes.statusCode).toBe(200);
      const createdPane = createdPaneRes.json() as typeof createdWin;
      expect(createdPane.ok).toBe(true);
      expect(createdPane.mode).toBe('pane');
      expect(createdPane.windowId).toBe(createdWin.windowId);
      expect(createdPane.paneId).not.toBe(createdWin.paneId);
      expect(monitor.getPane(createdPane.paneKey)).not.toBeNull();

      // Alias endpoint /api/tmux/new-pane works identically
      const aliasPaneRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/new-pane',
        headers: { cookie: cookieHeader },
        payload: {
          hostId: 'local',
          sessionName: 'fresh',
          windowIndex: createdWin.windowIndex,
        },
      });
      expect(aliasPaneRes.statusCode).toBe(200);
      const aliasPane = aliasPaneRes.json() as typeof createdWin;
      expect(aliasPane.ok).toBe(true);
      expect(aliasPane.mode).toBe('pane');
      expect(aliasPane.windowId).toBe(createdWin.windowId);
      expect(aliasPane.paneId).not.toBe(createdWin.paneId);
      expect(monitor.getPane(aliasPane.paneKey)).not.toBeNull();

      // Creating a pane with a startup command (even a missing command) runs inside an interactive
      // shell via send-keys so the pane never vanishes immediately with exit status 127.
      const cmdPaneRes = await app.inject({
        method: 'POST',
        url: '/api/tmux/new-pane',
        headers: { cookie: cookieHeader },
        payload: {
          hostId: 'local',
          sessionName: 'fresh',
          windowId: createdWin.windowId,
          command: 'am_nonexistent_cmd_regression_check_12345',
        },
      });
      expect(cmdPaneRes.statusCode).toBe(200);
      const cmdPane = cmdPaneRes.json() as typeof createdWin;
      expect(cmdPane.ok).toBe(true);
      expect(monitor.getPane(cmdPane.paneKey)).not.toBeNull();

      // Give the interactive shell a moment to process the failing command and verify pane survives
      await new Promise((r) => setTimeout(r, 400));
      const aliveCheck = await runRawTmux(socketName, [
        'list-panes',
        '-t',
        createdWin.windowId,
        '-F',
        '#{pane_id}',
      ]);
      expect(aliveCheck.split(/\r?\n/).map((l) => l.trim())).toContain(cmdPane.paneId);
    } finally {
      await cleanupWs();
      await app.close();
      await monitor.stop();
      db.close();
    }
  });
});

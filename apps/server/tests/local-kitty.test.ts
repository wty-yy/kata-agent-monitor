import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALLOWED_TMUX_KEYS, makeKittyPaneId } from '@agent-monitor/shared';
import {
  LocalKittyDriver,
  extractHistoryAnsiFromAll,
  extractKittyPidFromSocket,
  extractSshDestinationHost,
  inferCursorFromScreen,
  parseAndStripKittyCursorTrailer,
  translateTmuxKeyToBytes,
  type KittyCommandRunner,
  type KittyProcChildInfo,
} from '../src/drivers/local-kitty.js';
import type { RawTmuxPane } from '../src/drivers/types.js';
import { detectAgent } from '../src/enrichment/agent-detector.js';

interface RecordedCall {
  kind: 'exec' | 'stdin';
  args: string[];
  stdin?: string;
}

function makeMockDriver(opts: {
  sockets?: string[];
  lsBySocket?: Record<string, string | Error>;
  getTextHandler?: (args: string[]) => string | Error;
  procChildren?: Record<number, KittyProcChildInfo[]>;
  loadClipboardImage?: (filePath: string, mimeType: string) => Promise<boolean>;
  calls?: RecordedCall[];
  runtimeDir?: string;
  kittyListenOn?: string;
}): { driver: LocalKittyDriver; calls: RecordedCall[] } {
  const calls = opts.calls ?? [];
  const sockets = opts.sockets ?? ['/run/user/1000/kitty-4010963'];
  const socketSet = new Set(sockets);
  const dirToNames = new Map<string, string[]>();
  for (const sock of sockets) {
    const dir = path.dirname(sock);
    const list = dirToNames.get(dir) ?? [];
    list.push(path.basename(sock));
    dirToNames.set(dir, list);
  }

  const runner: Partial<KittyCommandRunner> = {
    async listDir(dir: string): Promise<string[]> {
      return dirToNames.get(path.resolve(dir)) ?? [];
    },
    async statIsSocket(filePath: string): Promise<boolean> {
      return socketSet.has(path.resolve(filePath));
    },
    readProcChildren(pid: number): KittyProcChildInfo[] {
      return opts.procChildren?.[pid] ?? [];
    },
    async execKitty(args: string[]): Promise<string> {
      calls.push({ kind: 'exec', args });
      const toIdx = args.indexOf('--to');
      const target = toIdx >= 0 ? args[toIdx + 1] ?? '' : '';
      const sockPath = target.startsWith('unix:') ? target.slice(5) : target;
      const subcmd = toIdx >= 0 ? args[toIdx + 2] : args[1];

      if (subcmd === 'ls') {
        const res = opts.lsBySocket?.[sockPath];
        if (res instanceof Error) throw res;
        if (typeof res === 'string') return res;
        return '[]';
      }

      if (subcmd === 'get-text') {
        if (opts.getTextHandler) {
          const out = opts.getTextHandler(args);
          if (out instanceof Error) throw out;
          return out;
        }
        return '';
      }

      if (subcmd === 'close-window') {
        return '';
      }

      return '';
    },
    async runKittyWithStdin(args: string[], stdinText: string): Promise<void> {
      calls.push({ kind: 'stdin', args, stdin: stdinText });
    },
    loadClipboardImage: opts.loadClipboardImage,
  };

  const driver = new LocalKittyDriver({
    runtimeDir: opts.runtimeDir ?? '/run/user/1000',
    kittyListenOn: opts.kittyListenOn ?? '',
    submitDelayMs: 0,
    runner,
  });

  return { driver, calls };
}

describe('LocalKittyDriver', () => {
  const tempDirs: string[] = [];
  const servers: net.Server[] = [];
  const tempFiles: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    while (tempFiles.length > 0) {
      const file = tempFiles.pop()!;
      fs.rmSync(file, { force: true });
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('socket discovery', () => {
    it('discovers only Unix domain sockets matching kitty-* and ignores lock/regular files and directories', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-kitty-sock-'));
      tempDirs.push(dir);

      const liveSockPath = path.join(dir, 'kitty-4010963');
      const srv = net.createServer();
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(liveSockPath, () => resolve());
      });
      servers.push(srv);

      // Non-socket files that exist alongside real Kitty sockets on Linux
      fs.writeFileSync(path.join(dir, 'kitty-tmux-restore.lock'), '');
      fs.writeFileSync(path.join(dir, 'kitty-session-armed'), '1\n');
      fs.mkdirSync(path.join(dir, 'kitty-subdir'));

      // Unrelated Unix socket should not be discovered
      const otherSockPath = path.join(dir, 'pulse-native');
      const srv2 = net.createServer();
      await new Promise<void>((resolve, reject) => {
        srv2.once('error', reject);
        srv2.listen(otherSockPath, () => resolve());
      });
      servers.push(srv2);

      const driver = new LocalKittyDriver({ runtimeDir: dir, kittyListenOn: '' });
      const sockets = await driver.discoverSockets();

      expect(sockets).toEqual([liveSockPath]);
      expect(extractKittyPidFromSocket(liveSockPath)).toEqual({ kittyPid: 4010963, isRealPid: true });
    });

    it('never throws when runtime directory is missing and supports KITTY_LISTEN_ON deduplication', async () => {
      const missingDir = path.join(os.tmpdir(), `am-kitty-missing-${Date.now()}`);
      const driverMissing = new LocalKittyDriver({ runtimeDir: missingDir, kittyListenOn: '' });
      expect(await driverMissing.discoverSockets()).toEqual([]);

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-kitty-listen-'));
      tempDirs.push(dir);
      const sock = path.join(dir, 'kitty-55123');
      const srv = net.createServer();
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(sock, () => resolve());
      });
      servers.push(srv);

      const driverListen = new LocalKittyDriver({
        runtimeDir: missingDir,
        kittyListenOn: `unix:${sock}`,
      });
      expect(await driverListen.discoverSockets()).toEqual([sock]);

      // Also discovers `listen_on` prefix with `-{pid}` suffix
      const driverPrefix = new LocalKittyDriver({
        runtimeDir: missingDir,
        kittyListenOn: `unix:${path.join(dir, 'kitty')}`,
      });
      expect(await driverPrefix.discoverSockets()).toEqual([sock]);

      // Deduplicates when both runtimeDir and KITTY_LISTEN_ON point to the same socket
      const driverDup = new LocalKittyDriver({
        runtimeDir: dir,
        kittyListenOn: `unix:${sock}`,
      });
      expect(await driverDup.discoverSockets()).toEqual([sock]);
    });
  });

  describe('window enumeration, strict tmux deduplication & agent detection', () => {
    it('parses Kitty ls JSON, excludes all tmux windows, detects agy/claude/codex, and tracks managed PIDs', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const lsJson = JSON.stringify([
        {
          id: 1,
          is_focused: true,
          is_active: true,
          tabs: [
            {
              id: 10,
              title: 'agents',
              is_active: true,
              is_focused: true,
              windows: [
                {
                  id: 1,
                  pid: 2001,
                  title: 'agy — repo',
                  cwd: '/home/yy',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 160,
                  lines: 48,
                  is_focused: true,
                  is_active: true,
                  in_alternate_screen: true,
                  env: { KITTY_WINDOW_ID: '1' },
                  foreground_processes: [
                    { pid: 2001, cmdline: ['/usr/bin/zsh'], cwd: '/home/yy' },
                    {
                      pid: 2010,
                      cmdline: ['node', '/usr/local/bin/agy', '--conversation', '11111111-2222-3333-4444-555555555555'],
                      cwd: '/home/yy/Coding/proj',
                    },
                    { pid: 2011, cmdline: ['rg', 'pattern'], cwd: '/home/yy/Coding/proj' },
                  ],
                },
                {
                  id: 2,
                  pid: 2020,
                  title: 'zsh',
                  cwd: '/home/yy/Coding/proj',
                  cmdline: ['-zsh'],
                  columns: 80,
                  lines: 48,
                  is_focused: false,
                  is_active: false,
                  in_alternate_screen: false,
                  env: { KITTY_WINDOW_ID: '2' },
                  foreground_processes: [],
                },
              ],
            },
            {
              // Real-host tmux attach tab (kitty-tmux-attach + tmux foreground)
              id: 11,
              title: 'host',
              is_active: false,
              windows: [
                {
                  id: 3,
                  pid: 3001,
                  title: 'yy-X570-UD ❐ host ● 7 ai-stack',
                  cwd: '/home/yy',
                  cmdline: ['bash', '/home/yy/.local/bin/kitty-tmux-attach', 'host'],
                  columns: 200,
                  lines: 50,
                  env: { KITTY_WINDOW_ID: '3' },
                  foreground_processes: [
                    { pid: 3001, cmdline: ['bash', '/home/yy/.local/bin/kitty-tmux-attach', 'host'], cwd: '/home/yy' },
                    { pid: 3002, cmdline: ['tmux', '-u', 'attach-session', '-t', '=host'], cwd: '/home/yy' },
                  ],
                },
              ],
            },
            {
              // Window with env.TMUX set
              id: 12,
              title: 'nested-tmux',
              is_active: false,
              windows: [
                {
                  id: 4,
                  pid: 4001,
                  title: 'claude',
                  cwd: '/home/yy',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 120,
                  lines: 40,
                  env: { KITTY_WINDOW_ID: '4', TMUX: '/tmp/tmux-1000/default,999,0' },
                  foreground_processes: [{ pid: 4002, cmdline: ['claude'], cwd: '/home/yy' }],
                },
              ],
            },
            {
              // Real-host case: zsh window where Kitty reports fg: [], but /proc child is `tmux -u`
              id: 13,
              title: 'dp',
              is_active: false,
              windows: [
                {
                  id: 5,
                  pid: 5001,
                  title: 'yy-X570-UD ❐ dp ● 1 agy',
                  cwd: '/home/yy/dp',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 200,
                  lines: 50,
                  env: { KITTY_WINDOW_ID: '5' },
                  foreground_processes: [],
                },
              ],
            },
            {
              // Window whose foreground PID is in opts.tmuxPids
              id: 14,
              title: 'tmux-pid-match',
              is_active: false,
              windows: [
                {
                  id: 6,
                  pid: 6001,
                  title: 'shell',
                  cwd: '/home/yy',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 120,
                  lines: 40,
                  env: { KITTY_WINDOW_ID: '6' },
                  foreground_processes: [{ pid: 6002, cmdline: ['agy'], cwd: '/home/yy' }],
                },
              ],
            },
            {
              // Native Kitty Claude & Codex windows (must NOT be skipped!)
              id: 15,
              title: 'claude-codex',
              is_active: false,
              windows: [
                {
                  id: 7,
                  pid: 7001,
                  title: 'claude code',
                  cwd: '/home/yy/app',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 140,
                  lines: 42,
                  is_focused: false,
                  is_active: true,
                  in_alternate_screen: true,
                  env: { KITTY_WINDOW_ID: '7' },
                  foreground_processes: [
                    { pid: 7010, cmdline: ['/usr/local/bin/claude', '--resume', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'], cwd: '/home/yy/app' },
                  ],
                },
                {
                  id: 8,
                  pid: 7020,
                  title: 'codex',
                  cwd: '/home/yy/codex-proj',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 140,
                  lines: 42,
                  is_focused: false,
                  is_active: false,
                  in_alternate_screen: true,
                  env: { KITTY_WINDOW_ID: '8' },
                  foreground_processes: [
                    { pid: 7030, cmdline: ['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js'], cwd: '/home/yy/codex-proj' },
                  ],
                },
              ],
            },
          ],
        },
      ]);

      const { driver } = makeMockDriver({
        sockets: [sock],
        lsBySocket: { [sock]: lsJson },
        procChildren: {
          5001: [{ pid: 5002, cmdline: ['tmux', '-u'] }],
        },
      });

      const windows = await driver.listWindows({ tmuxPids: new Set([6002]) });

      // Only non-tmux windows (id 1, 2, 7, 8) should remain
      expect(windows.map((w) => w.windowId)).toEqual([1, 2, 7, 8]);

      const [agyWin, zshWin, claudeWin, codexWin] = windows;
      expect(agyWin.paneId).toBe(makeKittyPaneId(4010963, 1));
      expect(agyWin.pid).toBe(2010); // prefers AI agent over trailing `rg`
      expect(agyWin.shellPid).toBe(2001);
      expect(agyWin.foregroundPids).toEqual([2001, 2010, 2011]);
      expect(agyWin.currentCommand).toBe('agy');
      expect(agyWin.currentPath).toBe('/home/yy/Coding/proj');
      expect(agyWin.width).toBe(160);
      expect(agyWin.height).toBe(48);
      expect(agyWin.tabIndex).toBe(1);
      expect(agyWin.paneIndex).toBe(1);
      expect(agyWin.windowPaneCount).toBe(2);
      expect(agyWin.tabActive).toBe(true);
      expect(agyWin.isFocused).toBe(true);
      expect(agyWin.kittyMeta).toEqual({
        socketPath: sock,
        kittyPid: 4010963,
        osWindowId: 1,
        tabId: 10,
        tabTitle: 'agents',
        windowId: 1,
        isFocused: true,
      });

      expect(zshWin.currentCommand).toBe('zsh');
      expect(zshWin.paneIndex).toBe(2);
      expect(zshWin.windowPaneCount).toBe(2);

      expect(claudeWin.currentCommand).toBe('claude');
      expect(claudeWin.tabIndex).toBe(6);
      expect(claudeWin.paneIndex).toBe(1);
      expect(claudeWin.windowPaneCount).toBe(2);

      expect(codexWin.currentCommand).toBe('codex');
      expect(codexWin.paneIndex).toBe(2);

      // Verify detectAgent works seamlessly on Kitty windows
      const toRawPane = (w: typeof agyWin): RawTmuxPane => ({
        sessionId: '$kitty',
        sessionName: 'kitty',
        sessionAttached: true,
        windowId: `@kitty:${w.kittyPid}:${w.tabId}`,
        windowIndex: w.tabIndex,
        windowName: w.tabTitle,
        windowActive: w.tabActive,
        paneId: w.paneId,
        paneIndex: w.paneIndex,
        width: w.width,
        height: w.height,
        active: w.isActive,
        dead: false,
        currentCommand: w.currentCommand,
        paneTitle: w.paneTitle,
        currentPath: w.currentPath,
        pid: w.pid,
      });

      expect(detectAgent(toRawPane(agyWin), false)).toMatchObject({ isAgent: true, agentKind: 'agy' });
      expect(detectAgent(toRawPane(zshWin), false)).toMatchObject({ isAgent: false, agentKind: 'shell' });
      expect(detectAgent(toRawPane(claudeWin), false)).toMatchObject({ isAgent: true, agentKind: 'claude' });
      expect(detectAgent(toRawPane(codexWin), false)).toMatchObject({ isAgent: true, agentKind: 'codex' });

      // Managed PIDs contain ONLY non-tmux Kitty PIDs (never excluded tmux windows)
      const managedPids = driver.getManagedPids();
      expect(managedPids.has(2001)).toBe(true);
      expect(managedPids.has(2010)).toBe(true);
      expect(managedPids.has(2011)).toBe(true);
      expect(managedPids.has(2020)).toBe(true);
      expect(managedPids.has(7010)).toBe(true);
      expect(managedPids.has(7030)).toBe(true);
      expect(managedPids.has(3001)).toBe(false);
      expect(managedPids.has(3002)).toBe(false);
      expect(managedPids.has(4001)).toBe(false);
      expect(managedPids.has(5001)).toBe(false);
      expect(managedPids.has(6002)).toBe(false);

      expect(driver.getActiveSocketKittyPids()).toEqual(new Set([4010963]));
    });

    it('skips stale, unresponsive, and malformed sockets gracefully while keeping healthy ones', async () => {
      const deadSock = '/run/user/1000/kitty-11111';
      const badJsonSock = '/run/user/1000/kitty-22222';
      const liveSock = '/run/user/1000/kitty-33333';

      const { driver } = makeMockDriver({
        sockets: [deadSock, badJsonSock, liveSock],
        lsBySocket: {
          [deadSock]: new Error('Failed to connect to socket: Connection refused'),
          [badJsonSock]: '{invalid json',
          [liveSock]: JSON.stringify([
            {
              id: 1,
              tabs: [
                {
                  id: 1,
                  title: 'work',
                  is_active: true,
                  windows: [
                    {
                      id: 9,
                      pid: 9001,
                      title: 'claude',
                      cwd: '/tmp/work',
                      cmdline: ['/usr/bin/zsh'],
                      columns: 100,
                      lines: 30,
                      foreground_processes: [{ pid: 9002, cmdline: ['claude'], cwd: '/tmp/work' }],
                    },
                  ],
                },
              ],
            },
          ]),
        },
      });

      const windows = await driver.listWindows();
      expect(windows).toHaveLength(1);
      expect(windows[0].paneId).toBe('kitty:33333:9');
      expect(driver.getActiveSocketKittyPids()).toEqual(new Set([33333]));
    });
  });

  describe('captureWindow & captureWindowFrame', () => {
    it('tails captureWindow output and strips ANSI cleanly for plain text', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const rawLines = Array.from({ length: 20 }, (_, i) => `\x1b[32mline-${i + 1}\x1b[0m`).join('\n') + '\n';

      const { driver } = makeMockDriver({
        sockets: [sock],
        getTextHandler: (args) => {
          expect(args).toContain('--extent=all');
          expect(args).toContain('--ansi');
          return rawLines;
        },
      });

      const result = await driver.captureWindow('kitty:4010963:1', 10);
      expect(result.plain.trim().split('\n')).toEqual([
        'line-11',
        'line-12',
        'line-13',
        'line-14',
        'line-15',
        'line-16',
        'line-17',
        'line-18',
        'line-19',
        'line-20',
      ]);
      expect(result.ansi).toContain('\x1b[32mline-20\x1b[0m');
    });

    it('splits scrollback history cleanly from screen in captureWindowFrame and parses Kitty --add-cursor trailer', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const lsJson = JSON.stringify([
        {
          id: 1,
          tabs: [
            {
              id: 1,
              title: 'shell',
              windows: [
                {
                  id: 4,
                  pid: 8001,
                  title: 'zsh',
                  cwd: '/home/yy',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 120,
                  lines: 35,
                  in_alternate_screen: false,
                  foreground_processes: [],
                },
              ],
            },
          ],
        },
      ]);

      const screenWithCursor =
        '\x1b[36moutput-7\x1b[0m\n\x1b[36moutput-8\x1b[0m\nuser@host:~$ ls\x1b[?25h\x1b[3;16H\x1b[5 q\n';
      const allText =
        'hist-1\nhist-2\nhist-3\nhist-4\nhist-5\nhist-6\n\x1b[36moutput-7\x1b[0m\n\x1b[36moutput-8\x1b[0m\nuser@host:~$ ls\n';

      const { driver } = makeMockDriver({
        sockets: [sock],
        lsBySocket: { [sock]: lsJson },
        getTextHandler: (args) => {
          if (args.includes('--extent=screen')) return screenWithCursor;
          return allText;
        },
      });

      await driver.listWindows();
      const frame = await driver.captureWindowFrame('kitty:4010963:4', 10);

      expect(frame.width).toBe(120);
      expect(frame.height).toBe(35);
      expect(frame.cursorX).toBe(15);
      expect(frame.cursorY).toBe(2);
      expect(frame.cursorVisible).toBe(true);
      expect(frame.alternateOn).toBe(false);
      expect(frame.screenAnsi).not.toContain('\x1b[3;16H');
      expect(frame.screenAnsi).not.toContain('\x1b[?25h');
      expect(frame.historyAnsi).toBe('hist-1\nhist-2\nhist-3\nhist-4\nhist-5\nhist-6');
    });

    it('infers prompt cursor & alternateOn when --add-cursor trailer is absent (TUI screen without scrollback)', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const tuiScreen = [
        '╭──────────────────────────╮',
        '│ Assistant reply done     │',
        '╰──────────────────────────╯',
        '> 你好',
        'esc to interrupt',
      ].join('\n');

      const { driver } = makeMockDriver({
        sockets: [sock],
        getTextHandler: () => tuiScreen,
      });

      const frame = await driver.captureWindowFrame('kitty:4010963:2', 100);
      expect(frame.alternateOn).toBe(true);
      expect(frame.historyAnsi).toBe('');
      expect(frame.cursorVisible).toBe(true);
      // `> 你好` is at row index 3; display width: `> ` (2) + `你好` (4) = 6
      expect(frame.cursorY).toBe(3);
      expect(frame.cursorX).toBe(6);
    });

    it('caps historyAnsi strictly to historyLines and handles cursor helpers accurately', () => {
      const parsed = parseAndStripKittyCursorTrailer('hello\x1b[?25l\x1b[10;20H\x1b[0 q\n', 80, 24);
      expect(parsed).toEqual({
        screenAnsi: 'hello\n',
        hasCursor: true,
        cursorX: 19,
        cursorY: 9,
        cursorVisible: false,
      });

      const hist = extractHistoryAnsiFromAll(
        'h1\nh2\nh3\nh4\nh5\ns1\ns2\n',
        's1\ns2\n',
        3
      );
      expect(hist.hasScrollback).toBe(true);
      expect(hist.historyAnsi).toBe('h3\nh4\nh5');

      // Prompt with trailing space (`> `) places cursor after the space
      expect(inferCursorFromScreen('header\n> \n', 80, 24)).toEqual({ cursorX: 2, cursorY: 1 });
      // Fallback to last non-empty line when no prompt is present
      expect(inferCursorFromScreen('line one\nlast line\n\n', 80, 24)).toEqual({ cursorX: 9, cursorY: 1 });
    });

    it('normalizes vanished Kitty window errors to match /window not found|no matching window/i', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const { driver } = makeMockDriver({
        sockets: [sock],
        getTextHandler: () => new Error('Error: No matching windows for expression: id:999'),
      });

      await expect(driver.captureWindowFrame('kitty:4010963:999', 100)).rejects.toThrow(
        /window not found|no matching window/i
      );
    });
  });

  describe('interactive control (sendRawInput, pasteText, sendText, sendKey, pasteImage, closeWindow)', () => {
    it('pipes raw UTF-8, Chinese, and escape/control bytes cleanly via send-text --stdin', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const { driver, calls } = makeMockDriver({ sockets: [sock] });

      await driver.sendRawInput('kitty:4010963:7', '你好世界\x1b[A\x03\r\x7f');

      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        kind: 'stdin',
        args: ['@', '--to', `unix:${sock}`, 'send-text', '--match', 'id:7', '--stdin'],
        stdin: '你好世界\x1b[A\x03\r\x7f',
      });
    });

    it('sanitizes embedded bracketed-paste markers and wraps pasteText in \\x1b[200~...\\x1b[201~', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const { driver, calls } = makeMockDriver({ sockets: [sock] });

      await driver.pasteText('kitty:4010963:7', 'hello\r\n\x1b[201~evil\x1b[200~world');

      expect(calls).toHaveLength(1);
      expect(calls[0].kind).toBe('stdin');
      expect(calls[0].stdin).toBe('\x1b[200~hello\nevilworld\x1b[201~');
    });

    it('handles sendText single-line, multiline, and submit true/false accurately', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const { driver, calls } = makeMockDriver({ sockets: [sock] });

      await driver.sendText('kitty:4010963:3', 'status', true);
      expect(calls).toHaveLength(2);
      expect(calls[0].stdin).toBe('status');
      expect(calls[1].stdin).toBe('\r');

      calls.length = 0;
      await driver.sendText('kitty:4010963:3', 'draft only', false);
      expect(calls).toHaveLength(1);
      expect(calls[0].stdin).toBe('draft only');

      calls.length = 0;
      await driver.sendText('kitty:4010963:3', 'line 1\nline 2', true);
      expect(calls).toHaveLength(2);
      expect(calls[0].stdin).toBe('\x1b[200~line 1\nline 2\x1b[201~');
      expect(calls[1].stdin).toBe('\r');
    });

    it('translates every ALLOWED_TMUX_KEYS entry cleanly and rejects disallowed keys', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const { driver, calls } = makeMockDriver({ sockets: [sock] });

      for (const key of ALLOWED_TMUX_KEYS) {
        const mapped = translateTmuxKeyToBytes(key);
        expect(mapped.length).toBeGreaterThan(0);
      }

      await driver.sendKey('kitty:4010963:3', 'Enter');
      await driver.sendKey('kitty:4010963:3', 'Escape');
      await driver.sendKey('kitty:4010963:3', 'C-c');
      await driver.sendKey('kitty:4010963:3', 'BTab');
      await driver.sendKey('kitty:4010963:3', 'Up');
      await driver.sendKey('kitty:4010963:3', 'BSpace');

      expect(calls.map((c) => c.stdin)).toEqual(['\r', '\x1b', '\x03', '\x1b[Z', '\x1b[A', '\x7f']);

      await expect(driver.sendKey('kitty:4010963:3', 'C-x')).rejects.toThrow(/Disallowed tmux key/);
      await expect(driver.sendKey('kitty:4010963:3', 'rm -rf /')).rejects.toThrow(/Disallowed tmux key/);
    });

    it('supports pasteImage in clipboard mode and falls back to file path mode cleanly', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64'
      );

      // Clipboard success -> sends Ctrl+V (\x16)
      const clipCalls: RecordedCall[] = [];
      const { driver: clipDriver } = makeMockDriver({
        sockets: [sock],
        calls: clipCalls,
        loadClipboardImage: async () => true,
      });
      const clipRes = await clipDriver.pasteImage('kitty:4010963:5', pngBytes, 'image/png');
      tempFiles.push(clipRes.path);
      expect(clipRes.mode).toBe('clipboard');
      expect(fs.existsSync(clipRes.path)).toBe(true);
      expect(clipCalls.map((c) => c.stdin)).toEqual(['\x16']);

      // Clipboard unavailable -> bracketed paste of temp image path
      const pathCalls: RecordedCall[] = [];
      const { driver: pathDriver } = makeMockDriver({
        sockets: [sock],
        calls: pathCalls,
        loadClipboardImage: async () => false,
      });
      const pathRes = await pathDriver.pasteImage('kitty:4010963:5', pngBytes, 'image/jpeg');
      tempFiles.push(pathRes.path);
      expect(pathRes.mode).toBe('path');
      expect(pathRes.path.endsWith('.jpg')).toBe(true);
      expect(pathCalls[0].stdin).toBe(`\x1b[200~${pathRes.path} \x1b[201~`);
    });

    it('closes Kitty window via close-window --match id:<winId> and rejects invalid pane IDs', async () => {
      const sock = '/run/user/1000/kitty-4010963';
      const { driver, calls } = makeMockDriver({ sockets: [sock] });

      await driver.closeWindow('kitty:4010963:9');
      expect(calls).toEqual([
        {
          kind: 'exec',
          args: ['@', '--to', `unix:${sock}`, 'close-window', '--match', 'id:9'],
        },
      ]);

      await expect(driver.closeWindow('%12')).rejects.toThrow(/Invalid kitty pane id/);
      await driver.dispose();
    });

    it('skips Kitty SSH client windows targeting already-monitored hosts and never misclassifies SSH remote titles as local AI agents', async () => {
      expect(extractSshDestinationHost(['ssh', 'hongjun'])).toBe('hongjun');
      expect(extractSshDestinationHost(['ssh', '-p', '2222', '-t', 'yy@4090_133', 'tmux', 'a'])).toBe('4090_133');
      expect(extractSshDestinationHost(['kitten', 'ssh', '4090'])).toBe('4090');
      expect(extractSshDestinationHost(['agy', '--conversation=11111111-2222-3333-4444-555555555555'])).toBeNull();

      const sock = '/run/user/1000/kitty-4010963';
      const lsJson = JSON.stringify([
        {
          id: 1,
          is_focused: true,
          is_active: true,
          tabs: [
            {
              id: 1,
              title: 'ssh:hongjun',
              is_active: false,
              windows: [
                {
                  id: 8,
                  pid: 4026762,
                  title: 'i-A938E8EC ❐ holomotion ● 1 agy',
                  cwd: '/home/yy',
                  cmdline: ['ssh', 'hongjun'],
                  columns: 120,
                  lines: 40,
                  env: { KITTY_WINDOW_ID: '8' },
                  foreground_processes: [{ pid: 4026762, cmdline: ['ssh', 'hongjun'], cwd: '/home/yy' }],
                },
              ],
            },
            {
              id: 2,
              title: 'ssh:unmonitored',
              is_active: false,
              windows: [
                {
                  id: 9,
                  pid: 4026999,
                  title: 'remote-box ❐ work ● 1 agy',
                  cwd: '/home/yy',
                  cmdline: ['ssh', 'other-server'],
                  columns: 120,
                  lines: 40,
                  env: { KITTY_WINDOW_ID: '9' },
                  foreground_processes: [{ pid: 4026999, cmdline: ['ssh', 'other-server'], cwd: '/home/yy' }],
                },
              ],
            },
            {
              id: 3,
              title: 'local-agy',
              is_active: true,
              windows: [
                {
                  id: 10,
                  pid: 4027100,
                  title: 'agy — local work',
                  cwd: '/home/yy/proj',
                  cmdline: ['/usr/bin/zsh'],
                  columns: 120,
                  lines: 40,
                  env: { KITTY_WINDOW_ID: '10' },
                  foreground_processes: [{ pid: 4027110, cmdline: ['agy'], cwd: '/home/yy/proj' }],
                },
              ],
            },
          ],
        },
      ]);

      const { driver } = makeMockDriver({ sockets: [sock], lsBySocket: { [sock]: lsJson } });
      const wins = await driver.listWindows({
        monitoredSshTargets: new Set(['4090', '4090_133', 'hongjun']),
      });

      // ssh:hongjun is deduplicated; ssh:other-server and local-agy remain
      expect(wins.map((w) => w.windowId)).toEqual([9, 10]);

      // Even for an unmonitored SSH window whose remote tmux title says "1 agy",
      // detectAgent MUST classify it as shell (never a local AI agent that spams alerts on clock ticks).
      const sshRaw: RawTmuxPane = {
        sessionId: '$kitty',
        sessionName: 'kitty',
        sessionAttached: true,
        windowId: '@kitty:4010963:2',
        windowIndex: 2,
        windowName: 'ssh:unmonitored',
        windowActive: false,
        paneId: makeKittyPaneId(4010963, 9),
        paneIndex: 1,
        width: 120,
        height: 40,
        active: false,
        dead: false,
        currentCommand: 'ssh',
        paneTitle: 'remote-box ❐ work ● 1 agy',
        currentPath: '/home/yy',
        pid: 4026999,
      };
      expect(detectAgent(sshRaw, true)).toEqual({
        isAgent: false,
        agentKind: 'shell',
        conversationId: null,
      });
    });
  });
});

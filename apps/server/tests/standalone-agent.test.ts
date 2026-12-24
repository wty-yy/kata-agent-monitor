import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyEnricher } from '../src/enrichment/agy-enricher.js';
import {
  StandaloneAgentMonitor,
  decodePtsFromTtyNr,
  detectStandaloneAgentFromArgs,
  parseClaudeTranscriptTurns,
  parseCodexTranscriptTurns,
  parseProcStat,
  type StandaloneExcludeContext,
} from '../src/enrichment/standalone-agent.js';

interface FakeProcSpec {
  pid: number;
  ppid: number;
  comm: string;
  args: string[];
  state?: string;
  ttyNr?: number;
  startTicks?: number;
  cwd?: string;
  env?: Record<string, string>;
  fd0Target?: string | null; // null => create fd/ without fd/0; undefined => skip creating fd/
  extraFds?: Record<string, string>;
}

const BOOT_TIME_SEC = 1_790_000_000;

function writeFakeProc(procRoot: string, spec: FakeProcSpec): void {
  const dir = path.join(procRoot, String(spec.pid));
  fs.mkdirSync(dir, { recursive: true });

  const cmdlineBuf =
    spec.args.length > 0 ? Buffer.from(`${spec.args.join('\0')}\0`, 'utf8') : Buffer.alloc(0);
  fs.writeFileSync(path.join(dir, 'cmdline'), cmdlineBuf);

  const state = spec.state ?? 'S';
  const ttyNr = spec.ttyNr ?? 0;
  const startTicks = spec.startTicks ?? 100_000;
  // Fields after `(comm)`: 3:state 4:ppid 5:pgrp 6:session 7:tty_nr 8..21(14 zeros) 22:starttime
  const statFields = [
    state,
    String(spec.ppid),
    String(spec.pid),
    String(spec.pid),
    String(ttyNr),
    ...Array.from({ length: 14 }, () => '0'),
    String(startTicks),
    '0',
  ];
  fs.writeFileSync(path.join(dir, 'stat'), `${spec.pid} (${spec.comm}) ${statFields.join(' ')}\n`);

  if (spec.cwd) {
    fs.symlinkSync(spec.cwd, path.join(dir, 'cwd'));
  }

  const envEntries = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`);
  const envBuf =
    envEntries.length > 0 ? Buffer.from(`${envEntries.join('\0')}\0`, 'utf8') : Buffer.alloc(0);
  fs.writeFileSync(path.join(dir, 'environ'), envBuf);

  if (spec.fd0Target !== undefined || spec.extraFds) {
    const fdDir = path.join(dir, 'fd');
    fs.mkdirSync(fdDir, { recursive: true });
    if (typeof spec.fd0Target === 'string') {
      fs.symlinkSync(spec.fd0Target, path.join(fdDir, '0'));
    }
    if (spec.extraFds) {
      for (const [fdNum, target] of Object.entries(spec.extraFds)) {
        fs.symlinkSync(target, path.join(fdDir, fdNum));
      }
    }
  }
}

function emptyExclude(overrides?: Partial<StandaloneExcludeContext>): StandaloneExcludeContext {
  return {
    tmuxPids: new Set(),
    managedKittyPids: new Set(),
    managedKittySocketPids: new Set(),
    feishuPids: new Set(),
    feishuConversationIds: new Set(),
    ...overrides,
  };
}

function createAgySummaryDb(
  agyBaseDir: string,
  rows: Array<{
    conversation_id: string;
    title: string;
    preview?: string;
    step_count?: number;
    last_modified_time: string;
    workspace_uris: string[];
    status: string;
    not_fully_idle?: number;
    last_user_input_time?: string;
    parent_conversation_id?: string;
  }>
): void {
  fs.mkdirSync(agyBaseDir, { recursive: true });
  const dbPath = path.join(agyBaseDir, 'conversation_summaries.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT 0,
      last_user_input_time datetime NOT NULL DEFAULT "0001-01-01 00:00:00+00:00",
      parent_conversation_id text NOT NULL DEFAULT ""
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, not_fully_idle, last_user_input_time, parent_conversation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    insert.run(
      r.conversation_id,
      r.title,
      r.preview ?? '',
      r.step_count ?? 1,
      r.last_modified_time,
      JSON.stringify(r.workspace_uris),
      r.status,
      r.not_fully_idle ?? 0,
      r.last_user_input_time ?? r.last_modified_time,
      r.parent_conversation_id ?? ''
    );
  }
  db.close();
}

describe('StandaloneAgentMonitor', () => {
  const tempRoots: string[] = [];
  const monitors: StandaloneAgentMonitor[] = [];
  const enrichers: AgyEnricher[] = [];

  afterEach(() => {
    while (monitors.length > 0) {
      monitors.pop()!.close();
    }
    while (enrichers.length > 0) {
      enrichers.pop()!.close();
    }
    while (tempRoots.length > 0) {
      fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempSandbox(): {
    root: string;
    procRoot: string;
    agyBaseDir: string;
    claudeProjectsDir: string;
    codexSessionsDir: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-standalone-test-'));
    tempRoots.push(root);
    const procRoot = path.join(root, 'proc');
    const agyBaseDir = path.join(root, 'agy-cli');
    const claudeProjectsDir = path.join(root, 'claude-projects');
    const codexSessionsDir = path.join(root, 'codex-sessions');
    fs.mkdirSync(procRoot, { recursive: true });
    fs.mkdirSync(agyBaseDir, { recursive: true });
    fs.mkdirSync(claudeProjectsDir, { recursive: true });
    fs.mkdirSync(codexSessionsDir, { recursive: true });
    fs.writeFileSync(path.join(procRoot, 'stat'), `cpu  0 0 0 0\nbtime ${BOOT_TIME_SEC}\n`);
    return { root, procRoot, agyBaseDir, claudeProjectsDir, codexSessionsDir };
  }

  it('parses /proc/<pid>/stat with spaces and nested parentheses and decodes tty_nr', () => {
    const parsed = parseProcStat(
      '110343 (tmux: (server)) S 3131639 110343 110343 34876 0 0 0 0 0 0 0 0 0 0 0 0 0 0 66007567 12345\n'
    );
    expect(parsed).toEqual({
      pid: 110343,
      comm: 'tmux: (server)',
      state: 'S',
      ppid: 3131639,
      ttyNr: 34876,
      startTimeTicks: 66007567,
    });
    expect(decodePtsFromTtyNr(34876)).toBe('pts/60');
    expect(decodePtsFromTtyNr(0)).toBeNull();
  });

  it('identifies interactive AI CLI invocations and rejects headless/MCP/daemon/non-agent processes', () => {
    expect(detectStandaloneAgentFromArgs(['/home/yy/.local/bin/agy'])?.agentKind).toBe('agy');
    expect(detectStandaloneAgentFromArgs(['/home/yy/.local/bin/agy2'])?.agentKind).toBe('agy2');
    expect(
      detectStandaloneAgentFromArgs(['bash', '/home/yy/.local/bin/agy-profile', 'agy2'])?.agentKind
    ).toBe('agy2');
    expect(
      detectStandaloneAgentFromArgs([
        'node',
        '--no-warnings',
        '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js',
        '--resume',
        '11111111-1111-1111-1111-111111111111',
      ])?.agentKind
    ).toBe('claude');
    expect(
      detectStandaloneAgentFromArgs(['env', 'FOO=1', 'node', '/opt/codex/bin/codex.js', '-m', 'o3'])
        ?.agentKind
    ).toBe('codex');
    expect(detectStandaloneAgentFromArgs(['/home/yy/.opencode/bin/opencode'])?.agentKind).toBe(
      'opencode'
    );

    // Reject headless / MCP / daemon / print / non-agent helpers
    expect(detectStandaloneAgentFromArgs(['agy', '-p', 'hi', '--output-format', 'stream-json'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['claude', '--headless'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['claude', 'mcp', 'serve'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['codex', 'exec', 'do thing'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['codex', 'mcp-server'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['opencode', '--daemon'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['/usr/bin/earlyoom', '--avoid', 'kitty|agy|code'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['/home/yy/Programs/Antigravity/antigravity-app'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['node', '-e', 'console.log("claude")'])).toBeNull();
    expect(detectStandaloneAgentFromArgs(['bash', '-lc', 'agy'])).toBeNull();
  });

  it('detects GNOME Terminal, VS Code, Alacritty, and unmanaged Kitty while strictly excluding tmux, managed Kitty, feishu-agent, self, and non-TTY processes', () => {
    const sb = makeTempSandbox();
    const selfPid = 9900;

    // Base init
    writeFakeProc(sb.procRoot, { pid: 1, ppid: 0, comm: 'systemd', args: ['/sbin/init'] });

    // 1. GNOME Terminal (with 15-char truncated comm `gnome-terminal-`) -> bash -> agy (SHOULD DETECT)
    writeFakeProc(sb.procRoot, {
      pid: 100,
      ppid: 1,
      comm: 'gnome-terminal-',
      args: ['/usr/libexec/gnome-terminal-server'],
    });
    writeFakeProc(sb.procRoot, { pid: 101, ppid: 100, comm: 'zsh', args: ['-zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 102,
      ppid: 101,
      comm: 'agy',
      args: ['/home/yy/.local/bin/agy'],
      cwd: '/home/yy/workspace/demo',
      fd0Target: '/dev/pts/4',
      env: { HOME: '/home/yy/.agy2-home' }, // upgraded to agy2 via profile HOME
      startTicks: 50_000,
    });
    // Child MCP server under agy (SHOULD BE IGNORED, and must not exclude parent agy!)
    writeFakeProc(sb.procRoot, {
      pid: 103,
      ppid: 102,
      comm: 'feishu-agent',
      args: ['/venv/bin/python', '/venv/bin/feishu-agent', 'mcp-server'],
      fd0Target: 'pipe:[12345]',
    });

    // 2. VS Code -> zsh -> node claude (SHOULD DETECT)
    writeFakeProc(sb.procRoot, { pid: 200, ppid: 1, comm: 'code', args: ['/usr/share/code/code'] });
    writeFakeProc(sb.procRoot, { pid: 201, ppid: 200, comm: 'zsh', args: ['/usr/bin/zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 202,
      ppid: 201,
      comm: 'node',
      args: ['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'],
      cwd: '/home/yy/workspace/web',
      fd0Target: '/dev/pts/5',
      startTicks: 60_000,
    });

    // 3. Alacritty -> zsh -> codex (SHOULD DETECT)
    writeFakeProc(sb.procRoot, { pid: 300, ppid: 1, comm: 'alacritty', args: ['/usr/bin/alacritty'] });
    writeFakeProc(sb.procRoot, { pid: 301, ppid: 300, comm: 'zsh', args: ['-zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 302,
      ppid: 301,
      comm: 'codex',
      args: ['/usr/local/bin/codex'],
      cwd: '/home/yy/workspace/api',
      fd0Target: '/dev/pts/6',
      startTicks: 70_000,
    });

    // 4. Unmanaged Kitty (NO active remote-control socket -> SHOULD FALL BACK TO STANDALONE!)
    writeFakeProc(sb.procRoot, { pid: 400, ppid: 1, comm: 'kitty', args: ['/usr/bin/kitty'] });
    writeFakeProc(sb.procRoot, { pid: 401, ppid: 400, comm: 'zsh', args: ['-zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 402,
      ppid: 401,
      comm: 'opencode',
      args: ['/home/yy/.opencode/bin/opencode'],
      cwd: '/home/yy/workspace/unmanaged-kitty',
      fd0Target: '/dev/pts/7',
      env: { KITTY_WINDOW_ID: '1', KITTY_PID: '400' },
      startTicks: 80_000,
    });

    // 5. Managed Kitty (PID 500 IS in managedKittySocketPids -> MUST BE EXCLUDED)
    writeFakeProc(sb.procRoot, { pid: 500, ppid: 1, comm: 'kitty', args: ['/usr/bin/kitty', '--listen-on', 'unix:/tmp/mykitty'] });
    writeFakeProc(sb.procRoot, { pid: 501, ppid: 500, comm: 'zsh', args: ['-zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 502,
      ppid: 501,
      comm: 'claude',
      args: ['/usr/local/bin/claude'],
      cwd: '/home/yy/workspace/managed-kitty',
      fd0Target: '/dev/pts/8',
      env: { KITTY_WINDOW_ID: '2', KITTY_PID: '500' },
    });

    // 6. tmux by TMUX= env (MUST BE EXCLUDED)
    writeFakeProc(sb.procRoot, {
      pid: 602,
      ppid: 101,
      comm: 'claude',
      args: ['/usr/local/bin/claude'],
      cwd: '/home/yy/workspace/tmux-env',
      fd0Target: '/dev/pts/9',
      env: { TMUX: '/tmp/tmux-1000/default,700,0' },
    });

    // 7. tmux by `tmux: server` ancestor WITHOUT TMUX= env (MUST BE EXCLUDED)
    writeFakeProc(sb.procRoot, { pid: 700, ppid: 1, comm: 'tmux: server', args: ['tmux', 'new-session'] });
    writeFakeProc(sb.procRoot, { pid: 701, ppid: 700, comm: 'zsh', args: ['-zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 702,
      ppid: 701,
      comm: 'codex',
      args: ['/usr/local/bin/codex'],
      cwd: '/home/yy/workspace/tmux-ancestor',
      fd0Target: '/dev/pts/10',
    });

    // 8. feishu-agent exclusions (ancestor, FEISHU_ env, feishuConversationIds, feishuPids)
    writeFakeProc(sb.procRoot, {
      pid: 800,
      ppid: 1,
      comm: 'python3',
      args: ['/venv/bin/python3', '/opt/feishu-agent/bin/feishu-agent'],
    });
    writeFakeProc(sb.procRoot, {
      pid: 801,
      ppid: 800,
      comm: 'agy',
      args: ['/home/yy/.local/bin/agy'],
      fd0Target: '/dev/pts/11',
    });
    writeFakeProc(sb.procRoot, {
      pid: 802,
      ppid: 101,
      comm: 'agy',
      args: ['/home/yy/.local/bin/agy'],
      fd0Target: '/dev/pts/12',
      env: { FEISHU_CHAT_ID: 'oc_12345' },
    });
    const feishuConvId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    writeFakeProc(sb.procRoot, {
      pid: 803,
      ppid: 101,
      comm: 'agy',
      args: ['/home/yy/.local/bin/agy', `--conversation=${feishuConvId}`],
      fd0Target: '/dev/pts/13',
    });
    writeFakeProc(sb.procRoot, {
      pid: 804,
      ppid: 101,
      comm: 'agy',
      args: ['/home/yy/.local/bin/agy'],
      fd0Target: '/dev/pts/14',
    });

    // 9. Non-TTY background agent (fd/0 -> /dev/null -> MUST BE EXCLUDED)
    writeFakeProc(sb.procRoot, {
      pid: 900,
      ppid: 101,
      comm: 'claude',
      args: ['/usr/local/bin/claude'],
      fd0Target: '/dev/null',
    });

    // 10. Descendant of selfPid (MUST BE EXCLUDED)
    writeFakeProc(sb.procRoot, { pid: selfPid, ppid: 1, comm: 'node', args: ['node', 'server.js'] });
    writeFakeProc(sb.procRoot, {
      pid: 9901,
      ppid: selfPid,
      comm: 'agy',
      args: ['/home/yy/.local/bin/agy'],
      fd0Target: '/dev/pts/15',
    });

    // 11. Broken / vanished process dir (missing stat -> must not crash)
    fs.mkdirSync(path.join(sb.procRoot, '9999'), { recursive: true });
    fs.writeFileSync(path.join(sb.procRoot, '9999', 'cmdline'), 'claude\0');

    const monitor = new StandaloneAgentMonitor({
      procRoot: sb.procRoot,
      agyBaseDir: sb.agyBaseDir,
      claudeProjectsDir: sb.claudeProjectsDir,
      codexSessionsDir: sb.codexSessionsDir,
      selfPid,
    });
    monitors.push(monitor);

    const sessions = monitor.listAgents(
      emptyExclude({
        managedKittySocketPids: new Set([500]),
        feishuPids: new Set([804]),
        feishuConversationIds: new Set([feishuConvId]),
      })
    );

    const byPid = new Map(sessions.map((s) => [s.pid, s]));
    expect(Array.from(byPid.keys()).sort((a, b) => a - b)).toEqual([102, 202, 302, 402]);

    expect(byPid.get(102)).toMatchObject({
      paneId: 'standalone:102',
      agentKind: 'agy2',
      currentCommand: 'agy2',
      cwd: '/home/yy/workspace/demo',
      meta: {
        pid: 102,
        ppid: 101,
        tty: 'pts/4',
        terminalApp: 'gnome-terminal',
        terminalLabel: 'GNOME Terminal',
        canSendInput: false,
        startedAt: (BOOT_TIME_SEC + 500) * 1000,
      },
    });

    expect(byPid.get(202)).toMatchObject({
      paneId: 'standalone:202',
      agentKind: 'claude',
      cwd: '/home/yy/workspace/web',
      meta: {
        tty: 'pts/5',
        terminalApp: 'vscode',
        terminalLabel: 'VS Code',
        canSendInput: false,
      },
    });

    expect(byPid.get(302)).toMatchObject({
      paneId: 'standalone:302',
      agentKind: 'codex',
      cwd: '/home/yy/workspace/api',
      meta: {
        tty: 'pts/6',
        terminalApp: 'alacritty',
        terminalLabel: 'Alacritty',
        canSendInput: false,
      },
    });

    expect(byPid.get(402)).toMatchObject({
      paneId: 'standalone:402',
      agentKind: 'opencode',
      cwd: '/home/yy/workspace/unmanaged-kitty',
      meta: {
        tty: 'pts/7',
        terminalApp: 'kitty',
        terminalLabel: 'Kitty',
        transcriptSource: 'none',
        canSendInput: false,
      },
    });

    // Managed Kitty PID must never leak through readTranscript either
    expect(() => monitor.readTranscript('local::standalone:502', 'standalone:502')).toThrow(
      /not found/i
    );
    expect(() => monitor.readTranscript('local::standalone:999999', 'standalone:999999')).toThrow(
      /not found/i
    );
  });

  it('extracts agy status, title, model, progress, and structured turns while excluding claimed conversationIds', () => {
    const sb = makeTempSandbox();
    const now = Date.now();
    const convRunning = '11111111-2222-3333-4444-555555555555';
    const convClaimed = '22222222-2222-3333-4444-555555555555';
    const convByCwd = '33333333-2222-3333-4444-555555555555';
    const convSubagent = '44444444-2222-3333-4444-555555555555';

    createAgySummaryDb(sb.agyBaseDir, [
      {
        conversation_id: convRunning,
        title: 'Refactor Auth Middleware',
        step_count: 14,
        last_modified_time: new Date(now - 2000).toISOString(),
        workspace_uris: ['file:///home/yy/proj-a'],
        status: 'CASCADE_RUN_STATUS_RUNNING',
      },
      {
        conversation_id: convClaimed,
        title: 'Already Claimed By Tmux',
        step_count: 20,
        last_modified_time: new Date(now - 1000).toISOString(),
        workspace_uris: ['file:///home/yy/proj-b'],
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
      {
        conversation_id: convSubagent,
        title: 'Swarm Worker Subagent',
        step_count: 25,
        last_modified_time: new Date(now - 500).toISOString(),
        workspace_uris: ['file:///home/yy/proj-b'],
        status: 'CASCADE_RUN_STATUS_RUNNING',
        parent_conversation_id: convClaimed,
      },
      {
        conversation_id: convByCwd,
        title: 'Standalone CWD Session',
        step_count: 8,
        last_modified_time: new Date(now - 5000).toISOString(),
        workspace_uris: ['file:///home/yy/proj-b'],
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
    ]);

    // Write transcript for running agy (with a malformed line mixed in)
    const runLogsDir = path.join(sb.agyBaseDir, 'brain', convRunning, '.system_generated', 'logs');
    fs.mkdirSync(runLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(runLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          created_at: new Date(now - 10_000).toISOString(),
          content: '<USER_REQUEST>Refactor auth middleware</USER_REQUEST>',
        }),
        '{{{ malformed json line should be ignored',
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          model: 'gemini-2.5-pro',
          thinking: 'Inspecting auth.ts first',
          created_at: new Date(now - 3000).toISOString(),
          tool_calls: [{ name: 'read_file', arguments: JSON.stringify({ Path: '/home/yy/proj-a/auth.ts' }) }],
        }),
      ].join('\n') + '\n'
    );

    // Write transcript for completed cwd-matched agy
    const cwdLogsDir = path.join(sb.agyBaseDir, 'brain', convByCwd, '.system_generated', 'logs');
    fs.mkdirSync(cwdLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(cwdLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          created_at: new Date(now - 20_000).toISOString(),
          content: 'Summarize README',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'claude-opus-4-6',
          created_at: new Date(now - 5000).toISOString(),
          content: 'Here is the **README** summary.',
        }),
      ].join('\n') + '\n'
    );

    writeFakeProc(sb.procRoot, { pid: 1, ppid: 0, comm: 'systemd', args: ['/sbin/init'] });
    writeFakeProc(sb.procRoot, {
      pid: 100,
      ppid: 1,
      comm: 'gnome-terminal-',
      args: ['/usr/libexec/gnome-terminal-server'],
    });
    writeFakeProc(sb.procRoot, { pid: 101, ppid: 100, comm: 'zsh', args: ['-zsh'] });

    // PID 110 matched via open presence lock fd
    writeFakeProc(sb.procRoot, {
      pid: 110,
      ppid: 101,
      comm: 'agy',
      args: ['agy'],
      cwd: '/home/yy/proj-a',
      fd0Target: '/dev/pts/20',
      extraFds: { '17': path.join(sb.agyBaseDir, 'presence', `${convRunning}.lock`) },
      startTicks: Math.round((now / 1000 - BOOT_TIME_SEC - 30) * 100),
    });

    // PID 111 has no flag/lock -> matches convByCwd (skips convClaimed and convSubagent!)
    writeFakeProc(sb.procRoot, {
      pid: 111,
      ppid: 101,
      comm: 'agy',
      args: ['agy'],
      cwd: '/home/yy/proj-b',
      fd0Target: '/dev/pts/21',
      startTicks: Math.round((now / 1000 - BOOT_TIME_SEC - 30) * 100),
    });

    const agyEnricher = new AgyEnricher(sb.agyBaseDir);
    enrichers.push(agyEnricher);

    const monitor = new StandaloneAgentMonitor({
      procRoot: sb.procRoot,
      agyBaseDir: sb.agyBaseDir,
      claudeProjectsDir: sb.claudeProjectsDir,
      codexSessionsDir: sb.codexSessionsDir,
      selfPid: 99999,
      now: () => now,
    });
    monitors.push(monitor);

    const sessions = monitor.listAgents(
      emptyExclude({ claimedConversationIds: new Set([convClaimed]) }),
      agyEnricher
    );

    const sRun = sessions.find((s) => s.pid === 110)!;
    expect(sRun.conversationId).toBe(convRunning);
    expect(sRun.isRunning).toBe(true);
    expect(sRun.sessionTitle).toBe('Refactor Auth Middleware');
    expect(sRun.model).toBe('gemini-2.5-pro');
    expect(sRun.latestPrompt).toBe('Refactor auth middleware');
    expect(sRun.currentProgress).toContain('auth.ts');
    expect(sRun.stepCount).toBe(14);
    expect(sRun.meta.transcriptSource).toBe('agy');

    const sDone = sessions.find((s) => s.pid === 111)!;
    expect(sDone.conversationId).toBe(convByCwd);
    expect(sDone.isRunning).toBe(false);
    expect(sDone.sessionTitle).toBe('Standalone CWD Session');
    expect(sDone.model).toBe('claude-opus-4-6');
    expect(sDone.latestPrompt).toBe('Summarize README');
    expect(sDone.latestReply?.fullText).toBe('Here is the **README** summary.');
    expect(sDone.hasReplyForLatestPrompt).toBe(true);

    const tr = monitor.readTranscript('local::standalone:110', 'standalone:110', agyEnricher, 20);
    expect(tr.paneKey).toBe('local::standalone:110');
    expect(tr.conversationId).toBe(convRunning);
    expect(tr.transcriptSource).toBe('agy');
    expect(tr.model).toBe('gemini-2.5-pro');
    expect(tr.terminalApp).toBe('gnome-terminal');
    expect(tr.turns).toHaveLength(1);
    expect(tr.turns[0].userPrompt).toBe('Refactor auth middleware');
    expect(tr.turns[0].toolSteps).toHaveLength(1);
    expect(tr.turns[0].toolSteps[0].name).toBe('read_file');
    expect(tr.turns[0].isRunning).toBe(true);
  });

  it('extracts claude running vs completed status, tool_use/tool_result turns, and prefers JSONL modified >= startedAt - 60s', () => {
    const sb = makeTempSandbox();
    const now = Date.now();
    const cwd = '/home/yy/projects/my-app';
    const encoded = '-home-yy-projects-my-app';
    const projDir = path.join(sb.claudeProjectsDir, encoded);
    fs.mkdirSync(projDir, { recursive: true });

    // Older completed JSONL
    const oldFile = path.join(projDir, 'old-session.jsonl');
    fs.writeFileSync(
      oldFile,
      [
        JSON.stringify({
          type: 'user',
          timestamp: new Date(now - 3_600_000).toISOString(),
          message: { role: 'user', content: 'Old question' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 3_590_000).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Old answer' }],
          },
        }),
      ].join('\n') + '\n'
    );
    const oldDate = new Date(now - 3_600_000);
    fs.utimesSync(oldFile, oldDate, oldDate);

    // Newer active JSONL with active tool_use + malformed line
    const activeFile = path.join(projDir, 'active-session.jsonl');
    fs.writeFileSync(
      activeFile,
      [
        JSON.stringify({ type: 'ai-title', aiTitle: 'Fix Vitest Timeout' }),
        JSON.stringify({
          type: 'user',
          sessionId: 'active-session',
          timestamp: new Date(now - 4000).toISOString(),
          message: { role: 'user', content: 'Why is the server test timing out?' },
        }),
        'not-valid-json',
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 2000).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-opus-4-6',
            stop_reason: 'tool_use',
            content: [
              { type: 'thinking', thinking: 'Checking vitest logs' },
              {
                type: 'tool_use',
                id: 'tu_1',
                name: 'Bash',
                input: { command: 'pnpm test' },
              },
            ],
          },
        }),
      ].join('\n') + '\n'
    );

    writeFakeProc(sb.procRoot, { pid: 1, ppid: 0, comm: 'systemd', args: ['/sbin/init'] });
    writeFakeProc(sb.procRoot, { pid: 200, ppid: 1, comm: 'code', args: ['/usr/share/code/code'] });
    writeFakeProc(sb.procRoot, { pid: 201, ppid: 200, comm: 'zsh', args: ['-zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 210,
      ppid: 201,
      comm: 'claude',
      args: ['/usr/local/bin/claude'],
      cwd,
      fd0Target: '/dev/pts/30',
      startTicks: Math.round((now / 1000 - BOOT_TIME_SEC - 10) * 100),
    });

    const monitor = new StandaloneAgentMonitor({
      procRoot: sb.procRoot,
      agyBaseDir: sb.agyBaseDir,
      claudeProjectsDir: sb.claudeProjectsDir,
      codexSessionsDir: sb.codexSessionsDir,
      selfPid: 99999,
      now: () => now,
    });
    monitors.push(monitor);

    // 1. While tool_use is pending -> running
    let sessions = monitor.listAgents(emptyExclude());
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      paneId: 'standalone:210',
      agentKind: 'claude',
      conversationId: 'active-session',
      sessionTitle: 'Fix Vitest Timeout',
      model: 'claude-opus-4-6',
      isRunning: true,
      latestPrompt: 'Why is the server test timing out?',
      hasReplyForLatestPrompt: false,
      meta: {
        terminalApp: 'vscode',
        transcriptSource: 'claude',
      },
    });
    expect(sessions[0].currentProgress).toContain('pnpm test');

    // 2. Append tool_result + final assistant text -> completed/idle
    fs.appendFileSync(
      activeFile,
      [
        JSON.stringify({
          type: 'user',
          timestamp: new Date(now - 1000).toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'All 12 tests passed' }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 500).toISOString(),
          message: {
            role: 'assistant',
            model: 'claude-opus-4-6',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Found it! The mock socket was never closed.' }],
          },
        }),
      ].join('\n') + '\n'
    );

    sessions = monitor.listAgents(emptyExclude());
    expect(sessions[0].isRunning).toBe(false);
    expect(sessions[0].hasReplyForLatestPrompt).toBe(true);
    expect(sessions[0].latestReply?.fullText).toBe('Found it! The mock socket was never closed.');

    const tr = monitor.readTranscript('local::standalone:210', 'standalone:210', undefined, 40);
    expect(tr.transcriptSource).toBe('claude');
    expect(tr.totalTurns).toBe(1);
    expect(tr.turns).toHaveLength(1);
    expect(tr.turns[0].userPrompt).toBe('Why is the server test timing out?');
    expect(tr.turns[0].toolSteps).toHaveLength(1);
    expect(tr.turns[0].toolSteps[0].status).toBe('done');
    expect(tr.turns[0].toolSteps[0].outputPreview).toContain('All 12 tests passed');
    expect(tr.turns[0].assistantReply).toBe('Found it! The mock socket was never closed.');
    expect(tr.turns[0].isRunning).toBe(false);

    // Also test recent-write running detection when user just sent prompt (< 6s vs > 6s)
    const recentUserOnly = JSON.stringify({
      type: 'user',
      timestamp: new Date(now - 1000).toISOString(),
      message: { role: 'user', content: 'Run build' },
    });
    expect(parseClaudeTranscriptTurns(recentUserOnly, { mtimeMs: now - 2000, now }).isRunning).toBe(
      true
    );
    expect(parseClaudeTranscriptTurns(recentUserOnly, { mtimeMs: now - 15_000, now }).isRunning).toBe(
      false
    );
  });

  it('extracts codex rollout JSONL turns, deduplicates user messages, and tracks running vs completed', () => {
    const sb = makeTempSandbox();
    const now = Date.now();
    const cwd = '/home/yy/projects/codex-lab';
    const dayDir = path.join(sb.codexSessionsDir, '2026', '12', '23');
    fs.mkdirSync(dayDir, { recursive: true });

    const rolloutPath = path.join(dayDir, 'rollout-2026-12-23T16-00-00-abc123.jsonl');
    fs.writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: new Date(now - 20_000).toISOString(),
          type: 'session_meta',
          payload: { id: 'codex-sess-1', cwd, model: 'gpt-5-codex' },
        }),
        JSON.stringify({
          timestamp: new Date(now - 18_000).toISOString(),
          type: 'event_msg',
          payload: { type: 'task_started' },
        }),
        JSON.stringify({
          timestamp: new Date(now - 17_000).toISOString(),
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Add healthcheck endpoint' },
        }),
        // Duplicate response_item user message for same prompt -> should NOT create 2 turns
        JSON.stringify({
          timestamp: new Date(now - 17_000).toISOString(),
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Add healthcheck endpoint' }],
          },
        }),
        '{broken json line',
        JSON.stringify({
          timestamp: new Date(now - 10_000).toISOString(),
          type: 'response_item',
          payload: {
            type: 'function_call',
            call_id: 'call_1',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: 'vitest run' }),
          },
        }),
      ].join('\n') + '\n'
    );

    writeFakeProc(sb.procRoot, { pid: 1, ppid: 0, comm: 'systemd', args: ['/sbin/init'] });
    writeFakeProc(sb.procRoot, { pid: 300, ppid: 1, comm: 'alacritty', args: ['/usr/bin/alacritty'] });
    writeFakeProc(sb.procRoot, { pid: 301, ppid: 300, comm: 'zsh', args: ['-zsh'] });
    writeFakeProc(sb.procRoot, {
      pid: 310,
      ppid: 301,
      comm: 'codex',
      args: ['/usr/local/bin/codex'],
      cwd,
      fd0Target: '/dev/pts/40',
      startTicks: Math.round((now / 1000 - BOOT_TIME_SEC - 25) * 100),
    });

    const monitor = new StandaloneAgentMonitor({
      procRoot: sb.procRoot,
      agyBaseDir: sb.agyBaseDir,
      claudeProjectsDir: sb.claudeProjectsDir,
      codexSessionsDir: sb.codexSessionsDir,
      selfPid: 99999,
      now: () => now,
    });
    monitors.push(monitor);

    // 1. Running while task_started & function_call open
    let sessions = monitor.listAgents(emptyExclude());
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      paneId: 'standalone:310',
      agentKind: 'codex',
      conversationId: 'codex-sess-1',
      model: 'gpt-5-codex',
      isRunning: true,
      latestPrompt: 'Add healthcheck endpoint',
      hasReplyForLatestPrompt: false,
      meta: {
        terminalApp: 'alacritty',
        terminalLabel: 'Alacritty',
        transcriptSource: 'codex',
      },
    });
    expect(sessions[0].currentProgress).toContain('vitest run');

    // 2. Append tool output + assistant reply + task_complete -> completed
    fs.appendFileSync(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: new Date(now - 5000).toISOString(),
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call_1',
            output: [{ type: 'text', text: 'PASS 5/5' }],
          },
        }),
        JSON.stringify({
          timestamp: new Date(now - 2000).toISOString(),
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Added `/api/health` and all tests pass.' }],
          },
        }),
        JSON.stringify({
          timestamp: new Date(now - 1000).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            last_agent_message: 'Added `/api/health` and all tests pass.',
          },
        }),
      ].join('\n') + '\n'
    );

    sessions = monitor.listAgents(emptyExclude());
    expect(sessions[0].isRunning).toBe(false);
    expect(sessions[0].hasReplyForLatestPrompt).toBe(true);
    expect(sessions[0].latestReply?.fullText).toBe('Added `/api/health` and all tests pass.');

    const tr = monitor.readTranscript('local::standalone:310', 'standalone:310', undefined, 40);
    expect(tr.transcriptSource).toBe('codex');
    expect(tr.totalTurns).toBe(1);
    expect(tr.turns).toHaveLength(1);
    expect(tr.turns[0].userPrompt).toBe('Add healthcheck endpoint');
    expect(tr.turns[0].toolSteps).toHaveLength(1);
    expect(tr.turns[0].toolSteps[0].status).toBe('done');
    expect(tr.turns[0].toolSteps[0].outputPreview).toBe('PASS 5/5');
    expect(tr.turns[0].assistantReply).toBe('Added `/api/health` and all tests pass.');
    expect(tr.turns[0].isRunning).toBe(false);

    // Direct parser test for maxTurns truncation flag
    const twoTurnsJsonl = [
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Turn 1' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Reply 1' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Turn 2' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Reply 2' } }),
    ].join('\n');
    const sliced = parseCodexTranscriptTurns(twoTurnsJsonl, { maxTurns: 1, now });
    expect(sliced.totalTurns).toBe(2);
    expect(sliced.turns).toHaveLength(1);
    expect(sliced.turns[0].userPrompt).toBe('Turn 2');
    expect(sliced.truncated).toBe(true);
  });

  it('classifies WezTerm, Konsole, Cursor, Windsurf, foot/xterm fallback, deduplicates wrapper->child pairs, and detects agy monitoring mode', () => {
    const sb = makeTempSandbox();
    const now = Date.now();
    const convMonitoring = '55555555-6666-7777-8888-999999999999';

    createAgySummaryDb(sb.agyBaseDir, [
      {
        conversation_id: convMonitoring,
        title: 'Nightly CI Watch',
        step_count: 6,
        last_modified_time: new Date(now - 3000).toISOString(),
        workspace_uris: ['file:///home/yy/ci-watch'],
        status: 'CASCADE_RUN_STATUS_IDLE',
        not_fully_idle: 1,
      },
    ]);
    const monLogsDir = path.join(sb.agyBaseDir, 'brain', convMonitoring, '.system_generated', 'logs');
    fs.mkdirSync(monLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(monLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          created_at: new Date(now - 10_000).toISOString(),
          content: '/goal Watch CI until green',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'gemini-2.5-pro',
          created_at: new Date(now - 3000).toISOString(),
          tool_calls: [
            {
              name: 'schedule',
              arguments: JSON.stringify({ DurationSeconds: 300, Prompt: 'Check CI status' }),
            },
          ],
          content: 'Scheduled a 5-minute check.',
        }),
      ].join('\n') + '\n'
    );

    writeFakeProc(sb.procRoot, { pid: 1, ppid: 0, comm: 'systemd', args: ['/sbin/init'] });
    writeFakeProc(sb.procRoot, { pid: 400, ppid: 1, comm: 'wezterm-gui', args: ['/usr/bin/wezterm-gui'] });
    writeFakeProc(sb.procRoot, { pid: 401, ppid: 400, comm: 'bash', args: ['bash', '/home/yy/.local/bin/agy2'], fd0Target: '/dev/pts/50', cwd: '/home/yy/ci-watch' });
    writeFakeProc(sb.procRoot, {
      pid: 402,
      ppid: 401,
      comm: 'agy',
      args: ['/home/yy/.local/bin/agy', `--conversation=${convMonitoring}`],
      env: { HOME: '/home/yy/.agy2-home' },
      fd0Target: '/dev/pts/50',
      cwd: '/home/yy/ci-watch',
    });

    writeFakeProc(sb.procRoot, { pid: 500, ppid: 1, comm: 'konsole', args: ['/usr/bin/konsole'] });
    writeFakeProc(sb.procRoot, { pid: 501, ppid: 500, comm: 'claude', args: ['claude'], fd0Target: '/dev/pts/51', cwd: '/tmp' });

    writeFakeProc(sb.procRoot, { pid: 600, ppid: 1, comm: 'cursor', args: ['/opt/cursor/cursor'] });
    writeFakeProc(sb.procRoot, { pid: 601, ppid: 600, comm: 'codex', args: ['codex'], fd0Target: '/dev/pts/52', cwd: '/tmp' });

    writeFakeProc(sb.procRoot, { pid: 700, ppid: 1, comm: 'foot', args: ['/usr/bin/foot'] });
    writeFakeProc(sb.procRoot, { pid: 701, ppid: 700, comm: 'opencode', args: ['opencode'], fd0Target: '/dev/pts/53', cwd: '/tmp' });

    const agyEnricher = new AgyEnricher(sb.agyBaseDir);
    enrichers.push(agyEnricher);

    const monitor = new StandaloneAgentMonitor({
      procRoot: sb.procRoot,
      agyBaseDir: sb.agyBaseDir,
      claudeProjectsDir: sb.claudeProjectsDir,
      codexSessionsDir: sb.codexSessionsDir,
      selfPid: 99999,
      now: () => now,
    });
    monitors.push(monitor);

    const sessions = monitor.listAgents(emptyExclude(), agyEnricher);
    const byPid = new Map(sessions.map((s) => [s.pid, s]));

    // Wrapper PID 401 should be deduplicated in favor of child PID 402
    expect(byPid.has(401)).toBe(false);
    expect(byPid.get(402)).toMatchObject({
      agentKind: 'agy2',
      isRunning: false,
      isMonitoring: true,
      sessionTitle: 'Nightly CI Watch',
      meta: { terminalApp: 'wezterm', terminalLabel: 'WezTerm' },
    });
    expect(byPid.get(402)?.goalProgress?.active).toBe(true);
    expect(byPid.get(501)?.meta).toMatchObject({ terminalApp: 'konsole', terminalLabel: 'Konsole' });
    expect(byPid.get(601)?.meta).toMatchObject({ terminalApp: 'vscode', terminalLabel: 'VS Code' });
    expect(byPid.get(701)?.meta).toMatchObject({ terminalApp: 'terminal', terminalLabel: 'Terminal' });
  });

  it('safely scans real host /proc without throwing or hanging', () => {
    const monitor = new StandaloneAgentMonitor();
    monitors.push(monitor);
    const t0 = Date.now();
    const sessions = monitor.listAgents(emptyExclude());
    const elapsedMs = Date.now() - t0;
    expect(Array.isArray(sessions)).toBe(true);
    expect(elapsedMs).toBeLessThan(2000);
  });
});

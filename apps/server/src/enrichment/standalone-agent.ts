import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type {
  AgentKind,
  ConversationToolStep,
  ConversationTurnItem,
  GoalProgress,
  LatestReplySummary,
  StandalonePaneMeta,
  StandaloneTranscriptResponse,
  StandaloneTranscriptSource,
} from '@agent-monitor/shared';
import {
  isAgyAgentKind,
  makeStandalonePaneId,
  parseStandalonePaneId,
} from '@agent-monitor/shared';
import {
  agyVariantToAgentKind,
  detectAgyVariantFromEnv,
  extractConversationId,
  normalizeAgyVariantName,
} from './agent-detector.js';
import {
  AgyEnricher,
  discoverProfileDbPaths,
  parseAgyTimestamp,
  readTailUtf8,
} from './agy-enricher.js';
import { parseAgyTranscriptTurns } from './feishu-agent.js';
import {
  buildCompactPreview,
  cleanSingleLineText,
  extractRawUserPromptText,
  formatToolCallProgress,
} from './terminal-cleaner.js';

export interface StandaloneExcludeContext {
  tmuxPids: ReadonlySet<number>;
  managedKittyPids: ReadonlySet<number>;
  managedKittySocketPids: ReadonlySet<number>;
  feishuPids: ReadonlySet<number>;
  feishuConversationIds: ReadonlySet<string>;
  claimedConversationIds?: ReadonlySet<string>;
}

export interface StandaloneAgentSession {
  paneId: string;
  pid: number;
  ppid: number;
  agentKind: AgentKind;
  agyVariant?: string | null;
  currentCommand: string;
  cwd: string;
  conversationId: string | null;
  sessionTitle: string | null;
  model: string | null;
  isRunning: boolean;
  isMonitoring: boolean;
  waitingForUser: boolean;
  promptHint: string | null;
  latestPrompt: string | null;
  latestReply: LatestReplySummary | null;
  hasReplyForLatestPrompt: boolean;
  dispatchedWorkInCurrentTurn?: boolean;
  swarmConcluded?: boolean;
  currentProgress: string | null;
  goalProgress: GoalProgress | null;
  stepCount: number | null;
  lastModifiedMs: number | null;
  lastPromptAtMs?: number | null;
  meta: StandalonePaneMeta;
}

export interface StandaloneAgentMonitorOptions {
  procRoot?: string;
  agyBaseDir?: string;
  claudeProjectsDir?: string;
  codexSessionsDir?: string;
  selfPid?: number;
  clockTicksPerSec?: number;
  bootTimeSec?: number;
  now?: () => number;
}

export interface ParsedProcStat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  ttyNr: number;
  startTimeTicks: number | null;
}

export interface HostTerminalInfo {
  terminalApp: string;
  terminalLabel: string;
}

export interface ParsedTranscriptResult {
  totalTurns: number;
  turns: ConversationTurnItem[];
  truncated: boolean;
  model: string | null;
  sessionTitle: string | null;
  sessionId: string | null;
  isRunning: boolean;
  latestPrompt: string | null;
  latestReply: LatestReplySummary | null;
  hasReplyForLatestPrompt: boolean;
  currentProgress: string | null;
  lastEntryAtMs: number | null;
  lastPromptAtMs: number | null;
}

const POLL_TAIL_BYTES = 512 * 1024;
const TRANSCRIPT_READ_MAX_BYTES = 2 * 1024 * 1024;
const RECENT_WRITE_RUNNING_MS = 6_000;
const ACTIVE_TOOL_STALE_MS = 5 * 60_000;
const PROCESS_START_MATCH_GRACE_MS = 60_000;

const PRESENCE_LOCK_REGEX =
  /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const SESSION_FLAG_UUID_REGEX =
  /--(?:conversation|resume|session-id)(?:=|\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const PTS_PATH_REGEX = /^\/dev\/(pts\/\d+)$/;

const RUNTIME_EXES = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node']);
const SHELL_EXES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const UNIVERSAL_NON_INTERACTIVE_FLAGS = new Set([
  '--headless',
  '--daemon',
  '--mcp',
  '--stdio',
  '--serve',
  '--server',
  '--version',
  '-v',
  '-V',
  '--help',
  '-h',
]);

const UNIVERSAL_NON_INTERACTIVE_SUBCOMMANDS = new Set([
  'mcp',
  'mcp-server',
  'mcp-serve',
  'daemon',
  'serve',
  'server',
  'app-server',
  'login',
  'logout',
  'auth',
  'update',
  'upgrade',
  'doctor',
  'help',
  'version',
]);

const PRINT_MODE_FLAGS = new Set(['-p', '--print', '--output-format']);

const CODEX_NON_INTERACTIVE_SUBCOMMANDS = new Set([
  'exec',
  'e',
  'mcp',
  'mcp-server',
  'app-server',
  'completion',
  'sandbox',
  'debug',
]);

const CODEX_CONTEXT_ONLY_PATTERNS: RegExp[] = [
  /^<permissions\s+instructions>/i,
  /^<collaboration_mode>/i,
  /^<skills_instructions>/i,
  /^<turn_aborted>/i,
  /^<multi_agent_/i,
];

/**
 * Safely parses `/proc/<pid>/stat`, handling spaces and parentheses inside `(comm)`.
 */
export function parseProcStat(raw: string): ParsedProcStat | null {
  if (!raw) return null;
  const firstParen = raw.indexOf('(');
  const lastParen = raw.lastIndexOf(')');
  if (firstParen < 0 || lastParen <= firstParen) return null;

  const pid = Number.parseInt(raw.slice(0, firstParen).trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0) return null;

  const comm = raw.slice(firstParen + 1, lastParen);
  const rest = raw
    .slice(lastParen + 1)
    .trim()
    .split(/\s+/);
  if (rest.length < 5) return null;

  const state = rest[0] ?? '';
  const ppid = Number.parseInt(rest[1] ?? '', 10);
  const ttyNr = Number.parseInt(rest[4] ?? '', 10);
  const startRaw = rest.length > 19 ? Number.parseInt(rest[19] ?? '', 10) : NaN;

  if (!Number.isFinite(ppid) || ppid < 0) return null;

  return {
    pid,
    comm,
    state,
    ppid,
    ttyNr: Number.isFinite(ttyNr) ? ttyNr : 0,
    startTimeTicks: Number.isFinite(startRaw) && startRaw >= 0 ? startRaw : null,
  };
}

/**
 * Decodes a Linux `tty_nr` from `/proc/<pid>/stat` into `pts/N` when it refers
 * to a Unix98 PTY device (major 136..143).
 */
export function decodePtsFromTtyNr(ttyNr: number): string | null {
  if (!Number.isFinite(ttyNr) || ttyNr <= 0) return null;
  const major = (ttyNr >> 8) & 0xfff;
  if (major < 136 || major > 143) return null;
  const minor = (ttyNr & 0xff) | ((ttyNr >> 12) & 0xfff00);
  return `pts/${minor}`;
}

/**
 * Parses a NUL-separated `/proc/<pid>/environ` buffer into a key/value map.
 */
export function parseProcEnviron(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!raw) return env;
  for (const part of raw.split('\0')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    env[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return env;
}

function normalizeExeBasename(arg: string): string {
  const trimmed = arg.trim();
  if (!trimmed) return '';
  const base = path.posix.basename(trimmed.replace(/\\/g, '/'));
  return base.toLowerCase();
}

function classifyDirectExe(exeBase: string, fullArg: string): { kind: AgentKind; command: string } | null {
  const agyNumMatch = exeBase.match(/^(agy(?:[2-9]|[1-9]\d+)?)(?:\.(?:m?js|cjs))?$/);
  if (agyNumMatch) {
    const variant = normalizeAgyVariantName(agyNumMatch[1]) ?? 'agy';
    return { kind: agyVariantToAgentKind(variant), command: variant };
  }
  if (exeBase === 'antigravity-cli') {
    return { kind: 'agy', command: 'agy' };
  }
  if (
    exeBase === 'claude' ||
    exeBase === 'claude-code' ||
    exeBase === 'claude.js' ||
    exeBase === 'claude.mjs' ||
    exeBase === 'claude.cjs'
  ) {
    return { kind: 'claude', command: 'claude' };
  }
  if (
    exeBase === 'codex' ||
    exeBase === 'codex.js' ||
    exeBase === 'codex.mjs' ||
    exeBase === 'codex.cjs'
  ) {
    return { kind: 'codex', command: 'codex' };
  }
  if (exeBase === 'opencode' || exeBase === 'opencode.js' || exeBase === 'opencode.mjs') {
    return { kind: 'opencode', command: 'opencode' };
  }

  // Match package-path script invocations like `node .../node_modules/@anthropic-ai/claude-code/cli.js`
  const norm = fullArg.replace(/\\/g, '/').toLowerCase();
  if (norm.includes('@anthropic-ai/claude-code/') || norm.includes('/claude-code/cli.js')) {
    return { kind: 'claude', command: 'claude' };
  }
  if (norm.includes('@openai/codex/') || norm.includes('/codex/bin/codex')) {
    return { kind: 'codex', command: 'codex' };
  }
  if (norm.includes('/opencode-ai/') || norm.includes('/opencode/bin/opencode')) {
    return { kind: 'opencode', command: 'opencode' };
  }
  if (norm.includes('/antigravity-cli/') && !norm.includes('antigravity-app')) {
    return { kind: 'agy', command: 'agy' };
  }

  return null;
}

function unwrapEnvArgs(args: string[]): string[] {
  if (args.length === 0) return args;
  const base = normalizeExeBasename(args[0]);
  if (base !== 'env') return args;

  let i = 1;
  while (i < args.length) {
    const token = args[i];
    if (token === '--') {
      i += 1;
      break;
    }
    if (token.startsWith('-')) {
      i += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i += 1;
      continue;
    }
    break;
  }
  return args.slice(i);
}

export interface DetectedStandaloneProcess {
  agentKind: AgentKind;
  currentCommand: string;
  agentArgs: string[];
}

/**
 * Classifies an interactive AI CLI agent process from its `/proc/<pid>/cmdline` argv array.
 * Returns `null` for non-agent processes or headless/MCP/daemon/one-shot invocations.
 */
export function detectStandaloneAgentFromArgs(rawArgs: string[]): DetectedStandaloneProcess | null {
  if (rawArgs.length === 0) return null;
  const args = unwrapEnvArgs(rawArgs);
  if (args.length === 0) return null;

  const firstBase = normalizeExeBasename(args[0]);
  let matched: { kind: AgentKind; command: string } | null = null;
  let agentArgs: string[] = [];

  const direct = classifyDirectExe(firstBase, args[0]);
  if (direct) {
    matched = direct;
    agentArgs = args.slice(1);
  } else if (RUNTIME_EXES.has(firstBase)) {
    // Skip runtime flags to locate the script argument (reject -e/--eval/-p/--print)
    let i = 1;
    while (i < args.length) {
      const token = args[i];
      if (token === '-e' || token === '--eval' || token === '-p' || token === '--print') {
        return null;
      }
      if (
        token === '-r' ||
        token === '--require' ||
        token === '--import' ||
        token === '--loader' ||
        token === '--conditions'
      ) {
        i += 2;
        continue;
      }
      if (token.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    if (i < args.length) {
      const scriptArg = args[i];
      const scriptBase = normalizeExeBasename(scriptArg);
      const fromScript = classifyDirectExe(scriptBase, scriptArg);
      if (fromScript) {
        matched = fromScript;
        agentArgs = args.slice(i + 1);
      }
    }
  } else if (SHELL_EXES.has(firstBase)) {
    // Allow thin wrapper scripts like `bash ~/.local/bin/agy2` or `bash ~/.local/bin/agy-profile agy2`,
    // while strictly rejecting inline commands (`bash -c ...`).
    let i = 1;
    while (i < args.length && args[i].startsWith('-')) {
      if (args[i] === '-c' || /^-[^-]*c/.test(args[i])) return null;
      i += 1;
    }
    if (i < args.length) {
      const scriptArg = args[i];
      const scriptBase = normalizeExeBasename(scriptArg);
      if (scriptBase === 'agy-profile') {
        const profileArg = normalizeAgyVariantName(args[i + 1]) ?? 'agy';
        matched = {
          kind: agyVariantToAgentKind(profileArg),
          command: profileArg,
        };
        agentArgs = args.slice(i + 2);
      } else {
        const fromScript = classifyDirectExe(scriptBase, scriptArg);
        if (fromScript) {
          matched = fromScript;
          agentArgs = args.slice(i + 1);
        }
      }
    }
  }

  if (!matched) return null;

  // Reject non-interactive / headless / MCP / daemon / print-mode invocations
  for (let i = 0; i < agentArgs.length; i++) {
    const rawTok = agentArgs[i];
    const tok = rawTok.toLowerCase();
    const flagName = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;

    if (UNIVERSAL_NON_INTERACTIVE_FLAGS.has(flagName)) {
      return null;
    }
    if (
      (isAgyAgentKind(matched.kind) || matched.kind === 'claude') &&
      PRINT_MODE_FLAGS.has(flagName)
    ) {
      return null;
    }
    // Check subcommands (positional args before `--`, ignoring values of flags like `--model`)
    if (!tok.startsWith('-')) {
      const prev = i > 0 ? agentArgs[i - 1].toLowerCase() : '';
      const prevTakesValue =
        prev === '--model' ||
        prev === '-m' ||
        prev === '--conversation' ||
        prev === '--resume' ||
        prev === '--session-id' ||
        prev === '--mode' ||
        prev === '--profile' ||
        prev === '-p' ||
        prev === '--cwd' ||
        prev === '-C' ||
        prev === '--config';
      if (!prevTakesValue) {
        if (UNIVERSAL_NON_INTERACTIVE_SUBCOMMANDS.has(tok)) {
          return null;
        }
        if (matched.kind === 'codex' && CODEX_NON_INTERACTIVE_SUBCOMMANDS.has(tok)) {
          return null;
        }
      }
    }
  }

  return {
    agentKind: matched.kind,
    currentCommand: matched.command,
    agentArgs,
  };
}

function classifySingleAncestorTerminal(comm: string, args: string[]): HostTerminalInfo | null {
  const commLower = comm.trim().toLowerCase();
  const exeBase = args.length > 0 ? normalizeExeBasename(args[0]) : '';
  const joinedLower = args.join(' ').toLowerCase();

  // Note: Linux /proc/<pid>/stat truncates comm to 15 chars (`gnome-terminal-server` -> `gnome-terminal-`).
  if (
    exeBase === 'gnome-terminal-server' ||
    exeBase === 'gnome-terminal' ||
    commLower === 'gnome-terminal-server' ||
    commLower === 'gnome-terminal-' ||
    commLower === 'gnome-terminal'
  ) {
    return { terminalApp: 'gnome-terminal', terminalLabel: 'GNOME Terminal' };
  }

  if (exeBase === 'kitty' || commLower === 'kitty') {
    return { terminalApp: 'kitty', terminalLabel: 'Kitty' };
  }

  if (
    exeBase === 'code' ||
    exeBase === 'code-insiders' ||
    exeBase === 'code-oss' ||
    exeBase === 'codium' ||
    exeBase === 'cursor' ||
    exeBase === 'windsurf' ||
    commLower === 'code' ||
    commLower === 'code-insiders' ||
    commLower === 'code-oss' ||
    commLower === 'codium' ||
    commLower === 'cursor' ||
    commLower === 'windsurf' ||
    (joinedLower.includes('ptyhost') &&
      (joinedLower.includes('vscode') ||
        joinedLower.includes('code') ||
        joinedLower.includes('cursor') ||
        joinedLower.includes('windsurf')))
  ) {
    return { terminalApp: 'vscode', terminalLabel: 'VS Code' };
  }

  if (exeBase === 'alacritty' || commLower === 'alacritty') {
    return { terminalApp: 'alacritty', terminalLabel: 'Alacritty' };
  }

  if (
    exeBase === 'wezterm-gui' ||
    exeBase === 'wezterm' ||
    exeBase === 'wezterm-mux-server' ||
    commLower === 'wezterm-gui' ||
    commLower === 'wezterm' ||
    commLower === 'wezterm-mux-ser'
  ) {
    return { terminalApp: 'wezterm', terminalLabel: 'WezTerm' };
  }

  if (exeBase === 'konsole' || commLower === 'konsole') {
    return { terminalApp: 'konsole', terminalLabel: 'Konsole' };
  }

  if (
    exeBase === 'foot' ||
    exeBase === 'footclient' ||
    exeBase === 'tilix' ||
    exeBase === 'terminator' ||
    exeBase === 'xfce4-terminal' ||
    exeBase === 'xterm' ||
    exeBase === 'lxterminal' ||
    exeBase === 'mate-terminal' ||
    exeBase === 'st' ||
    exeBase === 'urxvt' ||
    exeBase === 'rxvt' ||
    exeBase === 'ghostty' ||
    commLower === 'foot' ||
    commLower === 'tilix' ||
    commLower === 'terminator' ||
    commLower === 'xfce4-terminal' ||
    commLower === 'xterm' ||
    commLower === 'ghostty'
  ) {
    return { terminalApp: 'terminal', terminalLabel: 'Terminal' };
  }

  return null;
}

/**
 * Classifies the host terminal emulator from ancestor process chain (nearest match wins),
 * falling back to environment variables only if ancestors do not match a known emulator.
 */
export function classifyHostTerminal(
  ancestors: Array<{ pid: number; comm: string; args: string[] }>,
  env: Record<string, string>
): HostTerminalInfo {
  for (const anc of ancestors) {
    const hit = classifySingleAncestorTerminal(anc.comm, anc.args);
    if (hit) return hit;
  }

  const termProg = (env.TERM_PROGRAM ?? '').toLowerCase();
  if (termProg === 'vscode' || env.VSCODE_IPC_HOOK_CLI || env.VSCODE_GIT_ASKPASS_NODE) {
    return { terminalApp: 'vscode', terminalLabel: 'VS Code' };
  }
  if (termProg === 'wezterm' || env.WEZTERM_PANE) {
    return { terminalApp: 'wezterm', terminalLabel: 'WezTerm' };
  }
  if (env.GNOME_TERMINAL_SCREEN || env.GNOME_TERMINAL_SERVICE) {
    return { terminalApp: 'gnome-terminal', terminalLabel: 'GNOME Terminal' };
  }
  if (env.ALACRITTY_SOCKET || env.ALACRITTY_WINDOW_ID) {
    return { terminalApp: 'alacritty', terminalLabel: 'Alacritty' };
  }
  if (env.KONSOLE_VERSION || env.KONSOLE_DBUS_SESSION) {
    return { terminalApp: 'konsole', terminalLabel: 'Konsole' };
  }
  if (env.KITTY_WINDOW_ID) {
    return { terminalApp: 'kitty', terminalLabel: 'Kitty' };
  }

  return { terminalApp: 'terminal', terminalLabel: 'Terminal' };
}

function isTmuxAncestor(comm: string, args: string[]): boolean {
  const c = comm.trim().toLowerCase();
  const exe = args.length > 0 ? normalizeExeBasename(args[0]) : '';
  return (
    c === 'tmux' ||
    c.startsWith('tmux:') ||
    c.startsWith('tmux ') ||
    exe === 'tmux'
  );
}

function isKittyAncestor(comm: string, args: string[]): boolean {
  const c = comm.trim().toLowerCase();
  const exe = args.length > 0 ? normalizeExeBasename(args[0]) : '';
  return c === 'kitty' || exe === 'kitty';
}

function isFeishuAgentAncestor(comm: string, args: string[]): boolean {
  const c = comm.trim().toLowerCase();
  if (c === 'feishu-agent' || c === 'feishu_agent') return true;
  for (const arg of args.slice(0, 4)) {
    const base = normalizeExeBasename(arg);
    if (base === 'feishu-agent' || base === 'feishu_agent') return true;
    if (/(?:^|[\\/])feishu[-_]agent(?:$|[\\/])/.test(arg.toLowerCase())) return true;
  }
  return false;
}

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function summarizeArgsPreview(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === '') continue;
    const str = typeof v === 'string' ? v : JSON.stringify(v);
    if (!str) continue;
    const compact = str.replace(/\s+/g, ' ').trim();
    parts.push(`${k}=${compact.length > 90 ? `${compact.slice(0, 89)}…` : compact}`);
    if (parts.length >= 3) break;
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function extractTextFromUnknownOutput(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (typeof rec.output === 'string') return rec.output;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (typeof rec.output === 'string') return rec.output;
    try {
      return JSON.stringify(raw);
    } catch {
      return '';
    }
  }
  return '';
}

function clipPreview(raw: string, maxChars = 600): string | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function extractTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = parseAgyTimestamp(raw) ?? Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

interface ClaudeContentBlock {
  type?: string;
  id?: string;
  tool_use_id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  thinking?: string;
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeLogLine {
  type?: string;
  timestamp?: string;
  sessionId?: string;
  aiTitle?: string;
  title?: string;
  summary?: string;
  lastPrompt?: string;
  message?: {
    role?: string;
    model?: string;
    stop_reason?: string | null;
    content?: string | ClaudeContentBlock[];
  };
}

/**
 * Parses a Claude Code JSONL transcript chunk into structured turns and live status.
 */
export function parseClaudeTranscriptTurns(
  jsonlText: string,
  opts?: { maxTurns?: number; mtimeMs?: number | null; now?: number; tailTruncated?: boolean }
): ParsedTranscriptResult {
  const maxTurns = opts?.maxTurns ?? 40;
  const now = opts?.now ?? Date.now();
  const mtimeMs = opts?.mtimeMs ?? null;
  const lines = jsonlText.split('\n');

  const turns: ConversationTurnItem[] = [];
  let current: ConversationTurnItem | null = null;
  const toolStepById = new Map<string, ConversationToolStep>();
  const pendingToolUseIds = new Set<string>();

  let sessionTitle: string | null = null;
  let sessionId: string | null = null;
  let latestModel: string | null = null;
  let fallbackLastPrompt: string | null = null;
  let lastEntryAtMs: number | null = mtimeMs;
  let lastMeaningfulKind:
    | 'user'
    | 'assistant_text'
    | 'assistant_tool_use'
    | 'tool_result'
    | 'assistant_thinking'
    | null = null;
  let lastStopReason: string | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const trimmed = lines[lineIdx].trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;

    let entry: ClaudeLogLine;
    try {
      entry = JSON.parse(trimmed) as ClaudeLogLine;
    } catch {
      continue;
    }

    const ts = extractTimestampMs(entry.timestamp);
    if (ts !== null) lastEntryAtMs = ts;

    if (!sessionId && typeof entry.sessionId === 'string' && entry.sessionId.trim()) {
      sessionId = entry.sessionId.trim();
    }

    if (entry.type === 'ai-title') {
      const t = (entry.aiTitle ?? entry.title ?? '').trim();
      if (t) sessionTitle = t;
      continue;
    }
    if (entry.type === 'summary' && typeof entry.summary === 'string' && entry.summary.trim()) {
      if (!sessionTitle) sessionTitle = entry.summary.trim();
      continue;
    }
    if (entry.type === 'last-prompt' && typeof entry.lastPrompt === 'string') {
      const cleaned = extractRawUserPromptText(entry.lastPrompt);
      if (cleaned) fallbackLastPrompt = cleaned;
      continue;
    }

    const isUser = entry.type === 'user' || entry.message?.role === 'user';
    if (isUser && entry.message?.content !== undefined) {
      const content = entry.message.content;

      // First attach any tool_result blocks to pending tool_use steps in the active turn
      if (Array.isArray(content)) {
        for (const blk of content) {
          if (!blk || blk.type !== 'tool_result') continue;
          const toolUseId = typeof blk.tool_use_id === 'string' ? blk.tool_use_id : '';
          if (toolUseId) {
            pendingToolUseIds.delete(toolUseId);
          }
          const step = toolUseId ? toolStepById.get(toolUseId) : undefined;
          const outPreview = clipPreview(extractTextFromUnknownOutput(blk.content));
          if (step) {
            step.status = blk.is_error ? 'error' : 'done';
            if (outPreview) step.outputPreview = outPreview;
          }
          lastMeaningfulKind = 'tool_result';
        }
      }

      const prompt = extractRawUserPromptText(content);
      if (prompt) {
        if (current) {
          current.isRunning = false;
        }
        current = {
          turnIndex: turns.length,
          stepIndex: lineIdx,
          userPrompt: prompt,
          createdAt: ts,
          completedAt: null,
          model: null,
          thinkingBlocks: [],
          toolSteps: [],
          assistantReply: null,
          isRunning: false,
        };
        turns.push(current);
        pendingToolUseIds.clear();
        lastMeaningfulKind = 'user';
        lastStopReason = null;
      }
      continue;
    }

    const isAssistant = entry.type === 'assistant' || entry.message?.role === 'assistant';
    if (isAssistant && entry.message?.content !== undefined) {
      if (!current) {
        current = {
          turnIndex: turns.length,
          stepIndex: lineIdx,
          userPrompt: '（更早轮次的后续进展）',
          createdAt: ts,
          completedAt: null,
          model: null,
          thinkingBlocks: [],
          toolSteps: [],
          assistantReply: null,
          isRunning: false,
        };
        turns.push(current);
      }

      if (typeof entry.message.model === 'string' && entry.message.model.trim()) {
        const m = entry.message.model.trim();
        current.model = m;
        latestModel = m;
      }
      if (typeof entry.message.stop_reason === 'string' && entry.message.stop_reason.trim()) {
        lastStopReason = entry.message.stop_reason.trim();
      } else {
        lastStopReason = null;
      }

      const content = entry.message.content;
      if (typeof content === 'string') {
        const text = content.trim();
        if (text) {
          current.assistantReply = text;
          current.completedAt = ts ?? current.completedAt;
          lastMeaningfulKind = 'assistant_text';
        }
      } else if (Array.isArray(content)) {
        const textParts: string[] = [];
        let sawToolUse = false;
        let sawThinking = false;

        for (let bIdx = 0; bIdx < content.length; bIdx++) {
          const blk = content[bIdx];
          if (!blk || typeof blk !== 'object') continue;

          if (blk.type === 'thinking') {
            const rawThought =
              typeof blk.thinking === 'string'
                ? blk.thinking.trim()
                : typeof blk.text === 'string'
                  ? blk.text.trim()
                  : '';
            if (rawThought) {
              const clipped = rawThought.length > 1600 ? `${rawThought.slice(0, 1599)}…` : rawThought;
              current.thinkingBlocks.push(clipped);
              sawThinking = true;
            }
          } else if (blk.type === 'tool_use') {
            const name = typeof blk.name === 'string' && blk.name.trim() ? blk.name.trim() : 'tool';
            const args = parseMaybeJsonObject(blk.input);
            const id = typeof blk.id === 'string' && blk.id ? blk.id : `${lineIdx}-${bIdx}`;
            const step: ConversationToolStep = {
              id,
              name,
              summary: formatToolCallProgress(name, args),
              argsPreview: summarizeArgsPreview(args),
              outputPreview: null,
              status: 'running',
              exitCode: null,
              createdAt: ts,
            };
            current.toolSteps.push(step);
            toolStepById.set(id, step);
            pendingToolUseIds.add(id);
            sawToolUse = true;
          } else if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
            textParts.push(blk.text.trim());
          }
        }

        if (textParts.length > 0) {
          current.assistantReply = textParts.join('\n\n');
          current.completedAt = ts ?? current.completedAt;
        }
        if (sawToolUse) {
          lastMeaningfulKind = 'assistant_tool_use';
        } else if (textParts.length > 0) {
          lastMeaningfulKind = 'assistant_text';
        } else if (sawThinking) {
          lastMeaningfulKind = 'assistant_thinking';
        }
      }
    }
  }

  const recentlyModified = mtimeMs !== null && now - mtimeMs <= RECENT_WRITE_RUNNING_MS;
  const moderatelyRecent = mtimeMs === null || now - mtimeMs <= ACTIVE_TOOL_STALE_MS;

  let isRunning = false;
  if ((pendingToolUseIds.size > 0 || lastStopReason === 'tool_use') && moderatelyRecent) {
    isRunning = true;
  } else if (
    (lastMeaningfulKind === 'user' ||
      lastMeaningfulKind === 'tool_result' ||
      lastMeaningfulKind === 'assistant_thinking') &&
    recentlyModified
  ) {
    isRunning = true;
  }

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const isLast = i === turns.length - 1;
    t.isRunning = isLast && isRunning;
    for (const step of t.toolSteps) {
      if (step.status === 'running' && (!t.isRunning || !pendingToolUseIds.has(step.id))) {
        step.status = 'done';
      }
    }
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestPrompt = lastTurn
    ? cleanSingleLineText(lastTurn.userPrompt, 180)
    : fallbackLastPrompt
      ? cleanSingleLineText(fallbackLastPrompt, 180)
      : null;

  let latestReply: LatestReplySummary | null = null;
  for (let i = turns.length - 1; i >= 0; i--) {
    const replyText = turns[i].assistantReply;
    if (replyText) {
      latestReply = {
        format: 'markdown',
        preview: buildCompactPreview(replyText, 3, 240),
        fullText: replyText.slice(0, 24_000),
        capturedAt: turns[i].completedAt ?? mtimeMs ?? now,
      };
      break;
    }
  }

  const hasReplyForLatestPrompt = Boolean(
    lastTurn?.assistantReply && !isRunning && lastMeaningfulKind === 'assistant_text'
  );

  let currentProgress: string | null = null;
  if (isRunning || (lastTurn && !hasReplyForLatestPrompt && lastTurn.toolSteps.length > 0)) {
    const activeStep = lastTurn?.toolSteps[lastTurn.toolSteps.length - 1];
    const latestThought = lastTurn?.thinkingBlocks[lastTurn.thinkingBlocks.length - 1];
    if (activeStep) {
      currentProgress = activeStep.summary;
    } else if (latestThought) {
      const cleaned = cleanSingleLineText(latestThought, 110);
      currentProgress = cleaned ? `思考中：${cleaned}` : '正在思考并处理中...';
    } else if (isRunning) {
      currentProgress = '正在思考并处理中...';
    }
  }

  const totalTurns = turns.length;
  const sliced = totalTurns > maxTurns ? turns.slice(totalTurns - maxTurns) : turns;

  return {
    totalTurns,
    turns: sliced,
    truncated: Boolean(opts?.tailTruncated) || totalTurns > sliced.length,
    model: latestModel,
    sessionTitle,
    sessionId,
    isRunning,
    latestPrompt,
    latestReply,
    hasReplyForLatestPrompt,
    currentProgress,
    lastEntryAtMs,
    lastPromptAtMs: lastTurn?.createdAt ?? null,
  };
}

interface CodexLogLine {
  timestamp?: string;
  type?: string;
  payload?: {
    id?: string;
    session_id?: string;
    cwd?: string;
    model?: string;
    type?: string;
    role?: string;
    phase?: string;
    name?: string;
    call_id?: string;
    arguments?: unknown;
    input?: unknown;
    output?: unknown;
    message?: string;
    text?: string;
    last_agent_message?: string;
    summary?: string | Array<{ text?: string }>;
    content?: string | Array<{ type?: string; text?: string }>;
  };
}

function extractCodexUserPrompt(raw: unknown): string | null {
  const prompt = extractRawUserPromptText(raw);
  if (!prompt) return null;
  if (CODEX_CONTEXT_ONLY_PATTERNS.some((re) => re.test(prompt))) {
    return null;
  }
  return prompt;
}

/**
 * Parses a Codex rollout JSONL chunk into structured turns and live status.
 */
export function parseCodexTranscriptTurns(
  jsonlText: string,
  opts?: { maxTurns?: number; mtimeMs?: number | null; now?: number; tailTruncated?: boolean }
): ParsedTranscriptResult {
  const maxTurns = opts?.maxTurns ?? 40;
  const now = opts?.now ?? Date.now();
  const mtimeMs = opts?.mtimeMs ?? null;
  const lines = jsonlText.split('\n');

  const turns: ConversationTurnItem[] = [];
  const toolStepByCallId = new Map<string, ConversationToolStep>();
  const pendingCallIds = new Set<string>();

  type CodexMeaningfulKind =
    | 'user'
    | 'assistant_text'
    | 'assistant_commentary'
    | 'tool_call'
    | 'tool_output'
    | 'reasoning'
    | 'task_started'
    | 'task_complete'
    | 'turn_aborted'
    | null;

  const state: {
    current: ConversationTurnItem | null;
    sessionId: string | null;
    latestModel: string | null;
    lastEntryAtMs: number | null;
    hasActiveTask: boolean | null;
    lastMeaningfulKind: CodexMeaningfulKind;
  } = {
    current: null,
    sessionId: null,
    latestModel: null,
    lastEntryAtMs: mtimeMs,
    hasActiveTask: null,
    lastMeaningfulKind: null,
  };

  const startTurnIfNew = (prompt: string, lineIdx: number, ts: number | null): void => {
    // Deduplicate consecutive identical user_message + response_item(role=user)
    if (
      state.current &&
      state.current.userPrompt === prompt &&
      state.current.toolSteps.length === 0 &&
      !state.current.assistantReply
    ) {
      return;
    }
    if (state.current) {
      state.current.isRunning = false;
    }
    state.current = {
      turnIndex: turns.length,
      stepIndex: lineIdx,
      userPrompt: prompt,
      createdAt: ts,
      completedAt: null,
      model: state.latestModel,
      thinkingBlocks: [],
      toolSteps: [],
      assistantReply: null,
      isRunning: false,
    };
    turns.push(state.current);
    pendingCallIds.clear();
    state.lastMeaningfulKind = 'user';
  };

  const ensureCurrentTurn = (lineIdx: number, ts: number | null): ConversationTurnItem => {
    if (!state.current) {
      state.current = {
        turnIndex: turns.length,
        stepIndex: lineIdx,
        userPrompt: '（更早轮次的后续进展）',
        createdAt: ts,
        completedAt: null,
        model: state.latestModel,
        thinkingBlocks: [],
        toolSteps: [],
        assistantReply: null,
        isRunning: false,
      };
      turns.push(state.current);
    }
    return state.current;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const trimmed = lines[lineIdx].trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;

    let entry: CodexLogLine;
    try {
      entry = JSON.parse(trimmed) as CodexLogLine;
    } catch {
      continue;
    }

    const ts = extractTimestampMs(entry.timestamp);
    if (ts !== null) state.lastEntryAtMs = ts;

    const p = entry.payload;
    if (!p) continue;

    if (entry.type === 'session_meta') {
      const sid = (p.id ?? p.session_id ?? '').trim();
      if (sid) state.sessionId = sid;
      if (typeof p.model === 'string' && p.model.trim()) state.latestModel = p.model.trim();
      continue;
    }

    if (entry.type === 'turn_context') {
      if (typeof p.model === 'string' && p.model.trim()) {
        state.latestModel = p.model.trim();
        if (state.current && !state.current.model) state.current.model = state.latestModel;
      }
      continue;
    }

    if (entry.type === 'event_msg') {
      if (p.type === 'task_started') {
        state.hasActiveTask = true;
        state.lastMeaningfulKind = 'task_started';
      } else if (p.type === 'task_complete') {
        state.hasActiveTask = false;
        pendingCallIds.clear();
        state.lastMeaningfulKind = 'task_complete';
        if (typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) {
          const turn = ensureCurrentTurn(lineIdx, ts);
          turn.assistantReply = p.last_agent_message.trim();
          turn.completedAt = ts ?? turn.completedAt;
        }
      } else if (p.type === 'turn_aborted') {
        state.hasActiveTask = false;
        pendingCallIds.clear();
        state.lastMeaningfulKind = 'turn_aborted';
      } else if (p.type === 'user_message') {
        const prompt = extractCodexUserPrompt(p.message ?? p.text ?? null);
        if (prompt) startTurnIfNew(prompt, lineIdx, ts);
      } else if (p.type === 'agent_message') {
        const text = String(p.message ?? p.text ?? '').trim();
        if (text) {
          const turn = ensureCurrentTurn(lineIdx, ts);
          turn.assistantReply = text;
          turn.completedAt = ts ?? turn.completedAt;
          state.lastMeaningfulKind = 'assistant_text';
        }
      } else if (p.type === 'agent_reasoning') {
        const text = String(p.text ?? p.message ?? '').trim();
        if (text) {
          const turn = ensureCurrentTurn(lineIdx, ts);
          turn.thinkingBlocks.push(text.length > 1600 ? `${text.slice(0, 1599)}…` : text);
          state.lastMeaningfulKind = 'reasoning';
        }
      }
      continue;
    }

    if (entry.type === 'response_item') {
      if (p.type === 'message' && p.role === 'user') {
        const prompt = extractCodexUserPrompt(p.content ?? null);
        if (prompt) startTurnIfNew(prompt, lineIdx, ts);
        continue;
      }

      if (p.type === 'message' && p.role === 'assistant') {
        let text = '';
        if (typeof p.content === 'string') {
          text = p.content.trim();
        } else if (Array.isArray(p.content)) {
          text = p.content
            .filter(
              (blk) =>
                blk &&
                (blk.type === 'output_text' || blk.type === 'text') &&
                typeof blk.text === 'string'
            )
            .map((blk) => blk.text!.trim())
            .filter(Boolean)
            .join('\n\n')
            .trim();
        }
        if (text) {
          const turn = ensureCurrentTurn(lineIdx, ts);
          turn.assistantReply = text;
          turn.completedAt = ts ?? turn.completedAt;
          state.lastMeaningfulKind =
            p.phase === 'commentary' ? 'assistant_commentary' : 'assistant_text';
        }
        continue;
      }

      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const turn = ensureCurrentTurn(lineIdx, ts);
        const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : 'tool';
        const args = parseMaybeJsonObject(p.arguments ?? p.input);
        const callId = typeof p.call_id === 'string' && p.call_id ? p.call_id : `${lineIdx}`;
        const rawInputPreview =
          !args && typeof p.input === 'string' && p.input.trim()
            ? clipPreview(p.input.replace(/\s+/g, ' '), 120)
            : summarizeArgsPreview(args);
        const step: ConversationToolStep = {
          id: callId,
          name,
          summary: formatToolCallProgress(name, args),
          argsPreview: rawInputPreview,
          outputPreview: null,
          status: 'running',
          exitCode: null,
          createdAt: ts,
        };
        turn.toolSteps.push(step);
        toolStepByCallId.set(callId, step);
        pendingCallIds.add(callId);
        state.lastMeaningfulKind = 'tool_call';
        continue;
      }

      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const callId = typeof p.call_id === 'string' ? p.call_id : '';
        if (callId) pendingCallIds.delete(callId);
        const step = callId ? toolStepByCallId.get(callId) : undefined;
        const outText = extractTextFromUnknownOutput(p.output);
        const outPreview = clipPreview(outText);
        if (step) {
          step.status = 'done';
          if (outPreview) step.outputPreview = outPreview;
        }
        state.lastMeaningfulKind = 'tool_output';
        continue;
      }

      if (p.type === 'reasoning') {
        const sum = p.summary;
        const sumText =
          typeof sum === 'string'
            ? sum.trim()
            : Array.isArray(sum)
              ? sum
                  .map((s) => (typeof s?.text === 'string' ? s.text.trim() : ''))
                  .filter(Boolean)
                  .join('\n')
              : '';
        if (sumText) {
          const turn = ensureCurrentTurn(lineIdx, ts);
          turn.thinkingBlocks.push(sumText.length > 1600 ? `${sumText.slice(0, 1599)}…` : sumText);
        }
        state.lastMeaningfulKind = 'reasoning';
      }
    }
  }

  const recentlyModified = mtimeMs !== null && now - mtimeMs <= RECENT_WRITE_RUNNING_MS;
  const moderatelyRecent = mtimeMs === null || now - mtimeMs <= ACTIVE_TOOL_STALE_MS;

  let isRunning = false;
  if (state.hasActiveTask === true) {
    isRunning = moderatelyRecent;
  } else if (state.hasActiveTask === false) {
    isRunning = false;
  } else if (pendingCallIds.size > 0 && moderatelyRecent) {
    isRunning = true;
  } else if (
    (state.lastMeaningfulKind === 'user' ||
      state.lastMeaningfulKind === 'tool_output' ||
      state.lastMeaningfulKind === 'reasoning' ||
      state.lastMeaningfulKind === 'assistant_commentary') &&
    recentlyModified
  ) {
    isRunning = true;
  }

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const isLast = i === turns.length - 1;
    t.isRunning = isLast && isRunning;
    for (const step of t.toolSteps) {
      if (step.status === 'running' && (!t.isRunning || !pendingCallIds.has(step.id))) {
        step.status = 'done';
      }
    }
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestPrompt = lastTurn ? cleanSingleLineText(lastTurn.userPrompt, 180) : null;

  let latestReply: LatestReplySummary | null = null;
  for (let i = turns.length - 1; i >= 0; i--) {
    const replyText = turns[i].assistantReply;
    if (replyText) {
      latestReply = {
        format: 'markdown',
        preview: buildCompactPreview(replyText, 3, 240),
        fullText: replyText.slice(0, 24_000),
        capturedAt: turns[i].completedAt ?? mtimeMs ?? now,
      };
      break;
    }
  }

  const hasReplyForLatestPrompt = Boolean(
    lastTurn?.assistantReply &&
      !isRunning &&
      (state.lastMeaningfulKind === 'assistant_text' || state.lastMeaningfulKind === 'task_complete')
  );

  let currentProgress: string | null = null;
  if (isRunning || (lastTurn && !hasReplyForLatestPrompt && lastTurn.toolSteps.length > 0)) {
    const activeStep = lastTurn?.toolSteps[lastTurn.toolSteps.length - 1];
    const latestThought = lastTurn?.thinkingBlocks[lastTurn.thinkingBlocks.length - 1];
    if (activeStep) {
      currentProgress = activeStep.summary;
    } else if (latestThought) {
      const cleaned = cleanSingleLineText(latestThought, 110);
      currentProgress = cleaned ? `思考中：${cleaned}` : '正在思考并分析中...';
    } else if (isRunning) {
      currentProgress = '正在思考并分析中...';
    }
  }

  const totalTurns = turns.length;
  const sliced = totalTurns > maxTurns ? turns.slice(totalTurns - maxTurns) : turns;

  return {
    totalTurns,
    turns: sliced,
    truncated: Boolean(opts?.tailTruncated) || totalTurns > sliced.length,
    model: state.latestModel,
    sessionTitle: null,
    sessionId: state.sessionId,
    isRunning,
    latestPrompt,
    latestReply,
    hasReplyForLatestPrompt,
    currentProgress,
    lastEntryAtMs: state.lastEntryAtMs,
    lastPromptAtMs: lastTurn?.createdAt ?? null,
  };
}

interface CodexMetaCacheEntry {
  mtimeMs: number;
  cwd: string | null;
  sessionId: string | null;
  model: string | null;
}

interface ParsedFileCacheEntry {
  mtimeMs: number;
  size: number;
  maxBytes: number;
  result: ParsedTranscriptResult;
}

interface AgyModelCacheEntry {
  mtimeMs: number;
  size: number;
  model: string | null;
  inferredRunning: boolean;
  latestPrompt: string | null;
  lastPromptAtMs: number | null;
  latestReply: LatestReplySummary | null;
  hasReplyForLatestPrompt: boolean;
  currentProgress: string | null;
}

interface CachedStandaloneSessionEntry {
  session: StandaloneAgentSession;
  transcriptPath: string | null;
  procHome: string | null;
}

interface ScannedCandidate {
  pid: number;
  ppid: number;
  agentKind: AgentKind;
  agyVariant: string | null;
  currentCommand: string;
  cmdline: string;
  args: string[];
  cwd: string;
  tty: string;
  startedAt: number | null;
  terminal: HostTerminalInfo;
  env: Record<string, string>;
  directConversationId: string | null;
  ancestorPids: Set<number>;
}

function parseWorkspaceUriPath(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return decodeURIComponent(trimmed.slice('file://'.length));
    }
  }
  return trimmed;
}

function formatSessionTitleFallback(
  rawTitle: string | null | undefined,
  latestPrompt: string | null | undefined
): string | null {
  if (rawTitle && rawTitle.trim()) {
    return rawTitle.trim().slice(0, 80);
  }
  if (latestPrompt && latestPrompt.trim()) {
    const compact = latestPrompt.replace(/\s+/g, ' ').trim();
    return compact.length > 64 ? `${compact.slice(0, 63)}…` : compact;
  }
  return null;
}

export class StandaloneAgentMonitor {
  private readonly procRoot: string;
  private readonly agyBaseDir: string;
  private readonly claudeProjectsDir: string;
  private readonly codexSessionsDir: string;
  private readonly selfPid: number;
  private readonly clockTicksPerSec: number;
  private readonly nowFn: () => number;

  private bootTimeSec: number | null;
  private bootTimeChecked = false;
  private internalAgyEnricher: AgyEnricher | null = null;
  private readonly agyDbs = new Map<string, Database.Database>();
  private readonly agyDbOpenAttemptAt = new Map<string, number>();

  private readonly codexMetaCache = new Map<string, CodexMetaCacheEntry>();
  private readonly parsedFileCache = new Map<string, ParsedFileCacheEntry>();
  private readonly agyModelCache = new Map<string, AgyModelCacheEntry>();
  private readonly lastSessionsByPid = new Map<number, CachedStandaloneSessionEntry>();
  private lastExcludeContext: StandaloneExcludeContext | null = null;

  constructor(options: StandaloneAgentMonitorOptions = {}) {
    this.procRoot = options.procRoot ?? '/proc';
    this.agyBaseDir =
      options.agyBaseDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
    this.claudeProjectsDir =
      options.claudeProjectsDir ?? path.join(os.homedir(), '.claude', 'projects');
    this.codexSessionsDir =
      options.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');
    this.selfPid = options.selfPid ?? process.pid;
    this.clockTicksPerSec = options.clockTicksPerSec ?? 100;
    this.bootTimeSec = options.bootTimeSec ?? null;
    this.bootTimeChecked = options.bootTimeSec !== undefined;
    this.nowFn = options.now ?? (() => Date.now());
  }

  private getBootTimeSec(): number | null {
    if (this.bootTimeChecked) return this.bootTimeSec;
    this.bootTimeChecked = true;
    try {
      const raw = fs.readFileSync(path.join(this.procRoot, 'stat'), 'utf8');
      const m = raw.match(/^btime\s+(\d+)/m);
      if (m) {
        const parsed = Number.parseInt(m[1], 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          this.bootTimeSec = parsed;
        }
      }
    } catch {
      // Ignore if /proc/stat is unreadable
    }
    return this.bootTimeSec;
  }

  private computeStartedAtMs(startTimeTicks: number | null): number | null {
    if (startTimeTicks === null) return null;
    const btime = this.getBootTimeSec();
    if (btime === null) return null;
    return Math.round((btime + startTimeTicks / this.clockTicksPerSec) * 1000);
  }

  private readProcCmdlineArgs(pid: number): string[] {
    try {
      const buf = fs.readFileSync(path.join(this.procRoot, String(pid), 'cmdline'));
      if (buf.length === 0) return [];
      return buf
        .toString('utf8')
        .split('\0')
        .filter((s) => s.length > 0);
    } catch {
      return [];
    }
  }

  private readProcStat(pid: number): ParsedProcStat | null {
    try {
      const raw = fs.readFileSync(path.join(this.procRoot, String(pid), 'stat'), 'utf8');
      return parseProcStat(raw);
    } catch {
      return null;
    }
  }

  private readProcEnviron(pid: number): Record<string, string> {
    try {
      const raw = fs.readFileSync(path.join(this.procRoot, String(pid), 'environ'), 'utf8');
      return parseProcEnviron(raw);
    } catch {
      return {};
    }
  }

  private readProcCwd(pid: number, env: Record<string, string>): string {
    try {
      return fs.readlinkSync(path.join(this.procRoot, String(pid), 'cwd'));
    } catch {
      return env.PWD ?? '';
    }
  }

  /**
   * Resolves an interactive `/dev/pts/N` controlling TTY for a candidate process.
   * Returns `null` if stdin is redirected to `/dev/null`, a pipe, a socket, or lacks a PTY.
   */
  private readInteractiveTty(pid: number, ttyNr: number): string | null {
    const fdDir = path.join(this.procRoot, String(pid), 'fd');
    const fd0 = path.join(fdDir, '0');
    try {
      const target = fs.readlinkSync(fd0);
      const m = target.match(PTS_PATH_REGEX);
      return m ? m[1] : null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') {
        return null;
      }
      // If `fd/` exists on real Linux and `fd/0` is absent, stdin is closed (non-interactive).
      // Only fall back to `tty_nr` when `fd/` itself does not exist (e.g. minimal fixture).
      if (fs.existsSync(fdDir)) {
        return null;
      }
      return decodePtsFromTtyNr(ttyNr);
    }
  }

  private readPresenceLockConversationId(pid: number): string | null {
    const fdDir = path.join(this.procRoot, String(pid), 'fd');
    try {
      const entries = fs.readdirSync(fdDir);
      for (const fd of entries) {
        try {
          const target = fs.readlinkSync(path.join(fdDir, fd));
          const m = target.match(PRESENCE_LOCK_REGEX);
          if (m) return m[1].toLowerCase();
        } catch {
          // Ignore closed or inaccessible fd
        }
      }
    } catch {
      // Ignore inaccessible fd dir
    }
    return null;
  }

  private inspectSingleCandidate(
    pid: number,
    args: string[],
    exclude: StandaloneExcludeContext,
    ancestorCache: Map<number, { stat: ParsedProcStat | null; args: string[] }>
  ): ScannedCandidate | null {
    if (pid === this.selfPid) return null;

    const detected = detectStandaloneAgentFromArgs(args);
    if (!detected) return null;

    const stat = this.readProcStat(pid);
    if (!stat) return null;
    if (stat.state === 'Z') return null; // Ignore zombie processes

    const tty = this.readInteractiveTty(pid, stat.ttyNr);
    if (!tty) return null;

    // Only read `environ` for confirmed interactive AI CLI candidates
    const env = this.readProcEnviron(pid);

    // 1. Exclude `tmux` by env (`TMUX=`) or explicit PID set
    if (env.TMUX && env.TMUX.trim().length > 0) return null;
    if (exclude.tmuxPids.has(pid)) return null;

    // 2. Exclude managed Kitty by explicit PID set
    if (exclude.managedKittyPids.has(pid)) return null;

    // 3. Exclude `feishu-agent` by explicit PID set or `FEISHU_*` env
    if (exclude.feishuPids.has(pid)) return null;
    for (const key of Object.keys(env)) {
      if (key.startsWith('FEISHU_') && env[key].trim().length > 0) {
        return null;
      }
    }

    // 4. Walk ancestor chain up to PID 1 (lazily cached per scan)
    const ancestors: Array<{ pid: number; comm: string; args: string[] }> = [];
    const ancestorPids = new Set<number>();
    let curPid = stat.ppid;
    let depth = 0;

    while (curPid > 0 && depth < 64 && !ancestorPids.has(curPid)) {
      ancestorPids.add(curPid);

      if (curPid === this.selfPid) return null;
      if (exclude.tmuxPids.has(curPid)) return null;
      if (exclude.managedKittyPids.has(curPid)) return null;
      if (exclude.feishuPids.has(curPid)) return null;

      let cached = ancestorCache.get(curPid);
      if (!cached) {
        cached = {
          stat: this.readProcStat(curPid),
          args: this.readProcCmdlineArgs(curPid),
        };
        ancestorCache.set(curPid, cached);
      }

      const comm = cached.stat?.comm ?? '';
      const ancArgs = cached.args;

      if (isTmuxAncestor(comm, ancArgs)) return null;
      if (isFeishuAgentAncestor(comm, ancArgs)) return null;

      // Managed Kitty socket exclusion: ONLY exclude Kitty descendants whose Kitty instance
      // has an active remote-control socket! Unmanaged Kitty falls through as standalone.
      if (isKittyAncestor(comm, ancArgs) && exclude.managedKittySocketPids.has(curPid)) {
        return null;
      }

      ancestors.push({ pid: curPid, comm, args: ancArgs });
      if (!cached.stat || cached.stat.ppid <= 0 || cached.stat.ppid === curPid) break;
      curPid = cached.stat.ppid;
      depth += 1;
    }

    // Also check `KITTY_WINDOW_ID` + `KITTY_PID` env against active managed Kitty sockets
    if (env.KITTY_WINDOW_ID && env.KITTY_WINDOW_ID.trim().length > 0) {
      const envKittyPid = env.KITTY_PID ? Number.parseInt(env.KITTY_PID, 10) : NaN;
      if (Number.isFinite(envKittyPid) && exclude.managedKittySocketPids.has(envKittyPid)) {
        return null;
      }
    }

    // Resolve exact agy variant (`agy`, `agy2`, `agy3`, `agy4+`) from ~/.agyN-home or SWITCH_AGY_PROFILE
    let agentKind = detected.agentKind;
    let currentCommand = detected.currentCommand;
    let agyVariant: string | null = isAgyAgentKind(agentKind)
      ? normalizeAgyVariantName(detected.currentCommand) ?? agentKind
      : null;
    if (isAgyAgentKind(agentKind)) {
      const envVariant = detectAgyVariantFromEnv(env);
      if (envVariant) {
        agyVariant = envVariant;
        agentKind = agyVariantToAgentKind(envVariant);
        currentCommand = envVariant;
      }
    }

    const cmdline = args.join(' ').slice(0, 512);
    const cwd = this.readProcCwd(pid, env);
    const startedAt = this.computeStartedAtMs(stat.startTimeTicks);
    const terminal = classifyHostTerminal(ancestors, env);

    // Resolve direct conversationId (explicit flag or open presence lock fd)
    let directConversationId: string | null = extractConversationId(cmdline);
    if (!directConversationId) {
      const m = cmdline.match(SESSION_FLAG_UUID_REGEX);
      if (m) directConversationId = m[1].toLowerCase();
    }
    if (!directConversationId && isAgyAgentKind(agentKind)) {
      directConversationId = this.readPresenceLockConversationId(pid);
    }

    if (
      directConversationId &&
      exclude.feishuConversationIds.has(directConversationId.toLowerCase())
    ) {
      return null;
    }

    return {
      pid,
      ppid: stat.ppid,
      agentKind,
      agyVariant,
      currentCommand,
      cmdline,
      args,
      cwd,
      tty,
      startedAt,
      terminal,
      env,
      directConversationId,
      ancestorPids,
    };
  }

  private getOrCreateAgyEnricher(passed?: AgyEnricher): AgyEnricher {
    if (passed) return passed;
    if (!this.internalAgyEnricher) {
      this.internalAgyEnricher = new AgyEnricher(this.agyBaseDir);
    }
    return this.internalAgyEnricher;
  }

  private getReadonlyAgyDb(dbPath: string): Database.Database | null {
    const existing = this.agyDbs.get(dbPath);
    if (existing) return existing;

    const now = this.nowFn();
    const lastAttempt = this.agyDbOpenAttemptAt.get(dbPath) ?? 0;
    if (now - lastAttempt < 5000) return null;
    this.agyDbOpenAttemptAt.set(dbPath, now);

    if (!fs.existsSync(dbPath)) return null;
    try {
      const db = new Database(dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 1500,
      });
      this.agyDbs.set(dbPath, db);
      return db;
    } catch {
      return null;
    }
  }

  private getAgyProfileDirs(procHome?: string | null): string[] {
    const dirs = new Set<string>();
    dirs.add(this.agyBaseDir);
    for (const dbPath of discoverProfileDbPaths(this.agyBaseDir)) {
      dirs.add(path.dirname(dbPath));
    }
    if (procHome && procHome.trim()) {
      const candidate = path.join(procHome.trim(), '.gemini', 'antigravity-cli');
      if (fs.existsSync(candidate)) {
        dirs.add(candidate);
      }
    }
    return Array.from(dirs);
  }

  private resolveAgyTranscriptFile(conversationId: string, procHome?: string | null): string | null {
    let bestPath: string | null = null;
    let bestMtime = -1;

    for (const profileDir of this.getAgyProfileDirs(procHome)) {
      const logsDir = path.join(profileDir, 'brain', conversationId, '.system_generated', 'logs');
      for (const filename of ['transcript.jsonl', 'transcript_full.jsonl']) {
        const candidate = path.join(logsDir, filename);
        try {
          const st = fs.statSync(candidate);
          // Prefer compact transcript.jsonl over transcript_full.jsonl when both exist in same dir
          if (st.mtimeMs > bestMtime) {
            bestMtime = st.mtimeMs;
            bestPath = candidate;
          }
          break;
        } catch {
          // Not present in this profile
        }
      }
    }

    return bestPath;
  }

  private matchAgyConversationByCwdOrPresence(
    cwd: string,
    startedAt: number | null,
    procHome: string | null,
    excludedConvIds: ReadonlySet<string>
  ): string | null {
    const normalizedCwd = cwd ? path.resolve(cwd) : null;
    const profileDirs = this.getAgyProfileDirs(procHome);

    // 1. Query conversation_summaries.db by workspace_uris matching cwd (excluding subagents/workers)
    if (normalizedCwd) {
      let bestId: string | null = null;
      let bestScore = -1;
      let bestModMs = -1;

      for (const profileDir of profileDirs) {
        const dbPath = path.join(profileDir, 'conversation_summaries.db');
        const db = this.getReadonlyAgyDb(dbPath);
        if (!db) continue;

        type Row = {
          conversation_id: string;
          workspace_uris?: string;
          status?: string;
          last_modified_time?: string;
          parent_conversation_id?: string;
        };

        let rows: Row[] = [];
        try {
          rows = db
            .prepare(
              `SELECT conversation_id, workspace_uris, status, last_modified_time, parent_conversation_id
               FROM conversation_summaries
               ORDER BY last_modified_time DESC
               LIMIT 80`
            )
            .all() as Row[];
        } catch {
          try {
            rows = db
              .prepare(
                `SELECT conversation_id, workspace_uris, status, last_modified_time
                 FROM conversation_summaries
                 ORDER BY last_modified_time DESC
                 LIMIT 80`
              )
              .all() as Row[];
          } catch {
            continue;
          }
        }

        for (const row of rows) {
          const cid = row.conversation_id?.trim().toLowerCase();
          if (!cid || excludedConvIds.has(cid)) continue;
          if (row.parent_conversation_id && row.parent_conversation_id.trim().length > 0) continue;
          if (!row.workspace_uris) continue;

          let uris: string[] = [];
          try {
            const parsed = JSON.parse(row.workspace_uris);
            if (Array.isArray(parsed)) {
              uris = parsed.filter((u): u is string => typeof u === 'string');
            }
          } catch {
            uris = [row.workspace_uris];
          }

          const matchesCwd = uris.some((u) => {
            const p = parseWorkspaceUriPath(u);
            return p !== null && path.resolve(p) === normalizedCwd;
          });
          if (!matchesCwd) continue;

          const modMs = parseAgyTimestamp(row.last_modified_time) ?? 0;
          const isRunning = row.status === 'CASCADE_RUN_STATUS_RUNNING';
          const isAfterStart = startedAt !== null && modMs >= startedAt - PROCESS_START_MATCH_GRACE_MS;
          const score = (isRunning ? 4 : 0) + (isAfterStart ? 2 : 0);

          if (score > bestScore || (score === bestScore && modMs > bestModMs)) {
            bestScore = score;
            bestModMs = modMs;
            bestId = cid;
          }
        }
      }

      if (bestId) return bestId;
    }

    // 2. Fallback when no DB matched: check recent presence/*.lock files with matching brain transcript
    let bestLockId: string | null = null;
    let bestLockMtime = -1;
    for (const profileDir of profileDirs) {
      const presenceDir = path.join(profileDir, 'presence');
      try {
        const files = fs.readdirSync(presenceDir);
        const candidates: Array<{ id: string; mtimeMs: number }> = [];
        for (const file of files) {
          const m = file.match(
            /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i
          );
          if (!m) continue;
          const cid = m[1].toLowerCase();
          if (excludedConvIds.has(cid)) continue;
          try {
            const st = fs.statSync(path.join(presenceDir, file));
            if (startedAt !== null && st.mtimeMs < startedAt - PROCESS_START_MATCH_GRACE_MS) {
              continue;
            }
            candidates.push({ id: cid, mtimeMs: st.mtimeMs });
          } catch {
            // Ignore stat race
          }
        }

        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const cand of candidates.slice(0, 15)) {
          const tp = this.resolveAgyTranscriptFile(cand.id, procHome);
          if (tp && cand.mtimeMs > bestLockMtime) {
            bestLockMtime = cand.mtimeMs;
            bestLockId = cand.id;
            break;
          }
        }
      } catch {
        // Ignore missing presence dir
      }
    }

    return bestLockId;
  }

  private readAgyModelAndFallbackInfo(
    transcriptPath: string,
    now: number
  ): AgyModelCacheEntry {
    const empty: AgyModelCacheEntry = {
      model: null,
      inferredRunning: false,
      latestPrompt: null,
      lastPromptAtMs: null,
      latestReply: null,
      hasReplyForLatestPrompt: false,
      currentProgress: null,
      mtimeMs: 0,
      size: 0,
    };

    try {
      const st = fs.statSync(transcriptPath);
      const cached = this.agyModelCache.get(transcriptPath);
      if (
        cached &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size &&
        (!cached.inferredRunning || now - st.mtimeMs <= RECENT_WRITE_RUNNING_MS)
      ) {
        return cached;
      }

      const tail = readTailUtf8(transcriptPath, POLL_TAIL_BYTES);
      const parsed = parseAgyTranscriptTurns(tail, { maxTurns: 12 });

      let model: string | null = null;
      for (let i = parsed.turns.length - 1; i >= 0; i--) {
        if (parsed.turns[i].model) {
          model = parsed.turns[i].model;
          break;
        }
      }

      const lastTurn = parsed.turns.length > 0 ? parsed.turns[parsed.turns.length - 1] : null;
      const latestPrompt = lastTurn ? cleanSingleLineText(lastTurn.userPrompt, 180) : null;
      let latestReply: LatestReplySummary | null = null;
      for (let i = parsed.turns.length - 1; i >= 0; i--) {
        const reply = parsed.turns[i].assistantReply;
        if (reply) {
          latestReply = {
            format: 'markdown',
            preview: buildCompactPreview(reply, 3, 240),
            fullText: reply.slice(0, 24_000),
            capturedAt: parsed.turns[i].completedAt ?? Math.round(st.mtimeMs),
          };
          break;
        }
      }

      const lastToolStep = lastTurn?.toolSteps[lastTurn.toolSteps.length - 1];
      const hasRunningStep = Boolean(lastToolStep && lastToolStep.status === 'running');
      const hasReplyForLatestPrompt = Boolean(lastTurn?.assistantReply) && !hasRunningStep;
      const recentlyModified = now - st.mtimeMs <= RECENT_WRITE_RUNNING_MS;
      const inferredRunning =
        hasRunningStep ||
        (Boolean(lastTurn) && !hasReplyForLatestPrompt && (recentlyModified || Boolean(lastToolStep && !lastToolStep.outputPreview)));

      const currentProgress = inferredRunning
        ? lastToolStep?.summary ?? '正在思考并处理中...'
        : null;

      const entry: AgyModelCacheEntry = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        model,
        inferredRunning,
        latestPrompt,
        lastPromptAtMs: lastTurn?.createdAt ?? null,
        latestReply,
        hasReplyForLatestPrompt,
        currentProgress,
      };

      if (this.agyModelCache.size > 128) {
        this.agyModelCache.clear();
      }
      this.agyModelCache.set(transcriptPath, entry);
      return entry;
    } catch {
      return empty;
    }
  }

  private findClaudeTranscriptFile(
    cwd: string,
    startedAt: number | null,
    directSessionId: string | null,
    claimedPaths: ReadonlySet<string>
  ): string | null {
    if (!cwd) return null;
    try {
      if (!fs.existsSync(this.claudeProjectsDir)) return null;

      const normalized = cwd.length > 1 ? cwd.replace(/\/+$/, '') : cwd;
      const candidateDirNames = Array.from(
        new Set([
          normalized.replace(/\//g, '-'),
          normalized.replace(/[^a-zA-Z0-9-]/g, '-'),
          normalized.replace(/[/_.\s]/g, '-'),
        ])
      );

      let projectDir: string | null = null;
      for (const name of candidateDirNames) {
        const full = path.join(this.claudeProjectsDir, name);
        try {
          if (fs.statSync(full).isDirectory()) {
            projectDir = full;
            break;
          }
        } catch {
          // Try next candidate
        }
      }
      if (!projectDir) return null;

      if (directSessionId) {
        const directFile = path.join(projectDir, `${directSessionId}.jsonl`);
        if (fs.existsSync(directFile)) return directFile;
      }

      const files = fs
        .readdirSync(projectDir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => {
          const fp = path.join(projectDir!, f);
          try {
            const st = fs.statSync(fp);
            if (!st.isFile()) return null;
            return { fp, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((item): item is { fp: string; mtimeMs: number } => item !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      if (files.length === 0) return null;

      const unclaimed = files.filter((f) => !claimedPaths.has(f.fp));
      const pool = unclaimed.length > 0 ? unclaimed : files;

      if (startedAt !== null) {
        const activeAfterStart = pool.find(
          (f) => f.mtimeMs >= startedAt - PROCESS_START_MATCH_GRACE_MS
        );
        if (activeAfterStart) return activeAfterStart.fp;
      }

      return pool[0].fp;
    } catch {
      return null;
    }
  }

  private collectRecentCodexFiles(limit: number): Array<{ fp: string; mtimeMs: number; size: number }> {
    const collected: Array<{ fp: string; mtimeMs: number; size: number }> = [];
    const safeDescDirs = (dir: string): string[] => {
      try {
        return fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
          .reverse();
      } catch {
        return [];
      }
    };

    const years = safeDescDirs(this.codexSessionsDir).slice(0, 2);
    for (const year of years) {
      const yearDir = path.join(this.codexSessionsDir, year);
      const months = safeDescDirs(yearDir).slice(0, 4);
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        const days = safeDescDirs(monthDir).slice(0, 10);
        for (const day of days) {
          const dayDir = path.join(monthDir, day);
          try {
            const entries = fs.readdirSync(dayDir);
            for (const name of entries) {
              if (!name.endsWith('.jsonl')) continue;
              const fp = path.join(dayDir, name);
              try {
                const st = fs.statSync(fp);
                if (!st.isFile()) continue;
                collected.push({ fp, mtimeMs: st.mtimeMs, size: st.size });
              } catch {
                // Ignore race
              }
            }
          } catch {
            // Ignore
          }
          if (collected.length >= limit * 2) break;
        }
        if (collected.length >= limit * 2) break;
      }
      if (collected.length >= limit * 2) break;
    }

    return collected.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
  }

  private readCodexSessionMeta(filePath: string, mtimeMs: number): CodexMetaCacheEntry {
    const cached = this.codexMetaCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached;
    }

    const entry: CodexMetaCacheEntry = {
      mtimeMs,
      cwd: null,
      sessionId: null,
      model: null,
    };

    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(8192);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const chunk = buf.subarray(0, bytesRead).toString('utf8');
        const firstLine = chunk.split('\n')[0]?.trim();
        if (firstLine && firstLine.startsWith('{')) {
          const parsed = JSON.parse(firstLine) as CodexLogLine;
          if (parsed.type === 'session_meta' && parsed.payload) {
            if (typeof parsed.payload.cwd === 'string' && parsed.payload.cwd.trim()) {
              entry.cwd = parsed.payload.cwd.trim();
            }
            const sid = (parsed.payload.id ?? parsed.payload.session_id ?? '').trim();
            if (sid) entry.sessionId = sid;
            if (typeof parsed.payload.model === 'string' && parsed.payload.model.trim()) {
              entry.model = parsed.payload.model.trim();
            }
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore read errors
    }

    if (this.codexMetaCache.size > 256) {
      this.codexMetaCache.clear();
    }
    this.codexMetaCache.set(filePath, entry);
    return entry;
  }

  private findCodexTranscriptFile(
    cwd: string,
    startedAt: number | null,
    directSessionId: string | null,
    claimedPaths: ReadonlySet<string>
  ): { fp: string; meta: CodexMetaCacheEntry } | null {
    if (!cwd) return null;
    try {
      if (!fs.existsSync(this.codexSessionsDir)) return null;
      const recent = this.collectRecentCodexFiles(40);
      if (recent.length === 0) return null;

      const normalizedTarget = path.resolve(cwd);
      const matching: Array<{ fp: string; mtimeMs: number; meta: CodexMetaCacheEntry }> = [];

      for (const file of recent) {
        const meta = this.readCodexSessionMeta(file.fp, file.mtimeMs);
        if (directSessionId && meta.sessionId?.toLowerCase() === directSessionId.toLowerCase()) {
          return { fp: file.fp, meta };
        }
        if (meta.cwd && path.resolve(meta.cwd) === normalizedTarget) {
          matching.push({ fp: file.fp, mtimeMs: file.mtimeMs, meta });
        }
      }

      if (matching.length === 0) return null;

      const unclaimed = matching.filter((m) => !claimedPaths.has(m.fp));
      const pool = unclaimed.length > 0 ? unclaimed : matching;

      if (startedAt !== null) {
        const activeAfterStart = pool.find(
          (m) => m.mtimeMs >= startedAt - PROCESS_START_MATCH_GRACE_MS
        );
        if (activeAfterStart) return { fp: activeAfterStart.fp, meta: activeAfterStart.meta };
      }

      return { fp: pool[0].fp, meta: pool[0].meta };
    } catch {
      return null;
    }
  }

  private parseTranscriptFileCached(
    kind: 'claude' | 'codex',
    filePath: string,
    maxBytes: number,
    maxTurns: number,
    now: number
  ): { parsed: ParsedTranscriptResult; mtimeMs: number } | null {
    try {
      const st = fs.statSync(filePath);
      const cacheKey = `${kind}:${filePath}:${maxBytes}:${maxTurns}`;
      const cached = this.parsedFileCache.get(cacheKey);
      // Do not rely on stale cached `isRunning: true` once time advances past RECENT_WRITE_RUNNING_MS
      const canUseCache =
        cached &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size &&
        cached.maxBytes === maxBytes &&
        (!cached.result.isRunning || now - st.mtimeMs <= RECENT_WRITE_RUNNING_MS);
      if (canUseCache) {
        return { parsed: cached.result, mtimeMs: Math.round(st.mtimeMs) };
      }

      const tail = readTailUtf8(filePath, maxBytes);
      const tailTruncated = st.size > maxBytes;
      const parsed =
        kind === 'claude'
          ? parseClaudeTranscriptTurns(tail, {
              maxTurns,
              mtimeMs: Math.round(st.mtimeMs),
              now,
              tailTruncated,
            })
          : parseCodexTranscriptTurns(tail, {
              maxTurns,
              mtimeMs: Math.round(st.mtimeMs),
              now,
              tailTruncated,
            });

      if (this.parsedFileCache.size > 128) {
        this.parsedFileCache.clear();
      }
      this.parsedFileCache.set(cacheKey, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        maxBytes,
        result: parsed,
      });

      return { parsed, mtimeMs: Math.round(st.mtimeMs) };
    } catch {
      return null;
    }
  }

  private buildSessionForCandidate(
    cand: ScannedCandidate,
    agyEnricher: AgyEnricher,
    excludedAgyConvIds: Set<string>,
    claimedTranscriptPaths: Set<string>,
    now: number
  ): CachedStandaloneSessionEntry {
    const paneId = makeStandalonePaneId(cand.pid);
    const procHome = cand.env.HOME ?? null;

    let conversationId: string | null = cand.directConversationId;
    let transcriptPath: string | null = null;
    let transcriptSource: StandaloneTranscriptSource = 'none';
    let sessionTitle: string | null = null;
    let model: string | null = null;
    let isRunning = false;
    let isMonitoring = false;
    let waitingForUser = false;
    let promptHint: string | null = null;
    let latestPrompt: string | null = null;
    let latestReply: LatestReplySummary | null = null;
    let hasReplyForLatestPrompt = false;
    let currentProgress: string | null = null;
    let goalProgress: GoalProgress | null = null;
    let stepCount: number | null = null;
    let lastModifiedMs: number | null = cand.startedAt;
    let lastPromptAtMs: number | null = null;

    if (isAgyAgentKind(cand.agentKind)) {
      if (!conversationId) {
        conversationId = this.matchAgyConversationByCwdOrPresence(
          cand.cwd,
          cand.startedAt,
          procHome,
          excludedAgyConvIds
        );
      }

      if (conversationId) {
        excludedAgyConvIds.add(conversationId.toLowerCase());
        transcriptPath = this.resolveAgyTranscriptFile(conversationId, procHome);
        const agy = agyEnricher.enrich(conversationId, now);
        const fallbackInfo = transcriptPath
          ? this.readAgyModelAndFallbackInfo(transcriptPath, now)
          : null;

        if (transcriptPath || agy) {
          transcriptSource = 'agy';
        }
        model = fallbackInfo?.model ?? null;

        if (agy) {
          const hasAuthoritativeDbStatus = Boolean(agy.status && agy.status.length > 0);
          isRunning = hasAuthoritativeDbStatus
            ? agy.isRunning
            : Boolean(fallbackInfo?.inferredRunning);
          isMonitoring = agy.isMonitoring;
          waitingForUser = agy.waitingForUser;
          promptHint = agy.promptHint;
          latestPrompt = agy.latestPrompt ?? fallbackInfo?.latestPrompt ?? null;
          latestReply = agy.latestReply ?? fallbackInfo?.latestReply ?? null;
          hasReplyForLatestPrompt = hasAuthoritativeDbStatus
            ? agy.hasReplyForLatestPrompt
            : Boolean(fallbackInfo?.hasReplyForLatestPrompt ?? agy.hasReplyForLatestPrompt);
          currentProgress = agy.currentProgress ?? fallbackInfo?.currentProgress ?? null;
          goalProgress = agy.goalProgress;
          stepCount = agy.stepCount > 0 ? agy.stepCount : null;
          lastModifiedMs = agy.lastModifiedMs ?? lastModifiedMs;
          lastPromptAtMs = agy.lastPromptAtMs ?? fallbackInfo?.lastPromptAtMs ?? null;
          sessionTitle = formatSessionTitleFallback(agy.title, latestPrompt);
        } else if (fallbackInfo) {
          isRunning = fallbackInfo.inferredRunning;
          latestPrompt = fallbackInfo.latestPrompt;
          latestReply = fallbackInfo.latestReply;
          hasReplyForLatestPrompt = fallbackInfo.hasReplyForLatestPrompt;
          currentProgress = fallbackInfo.currentProgress;
          lastModifiedMs = fallbackInfo.mtimeMs || lastModifiedMs;
          lastPromptAtMs = fallbackInfo.lastPromptAtMs;
          sessionTitle = formatSessionTitleFallback(null, latestPrompt);
        }
      }
    } else if (cand.agentKind === 'claude') {
      transcriptPath = this.findClaudeTranscriptFile(
        cand.cwd,
        cand.startedAt,
        cand.directConversationId,
        claimedTranscriptPaths
      );
      if (transcriptPath) {
        claimedTranscriptPaths.add(transcriptPath);
        transcriptSource = 'claude';
        const res = this.parseTranscriptFileCached('claude', transcriptPath, POLL_TAIL_BYTES, 20, now);
        if (res) {
          const { parsed, mtimeMs } = res;
          conversationId =
            parsed.sessionId ??
            cand.directConversationId ??
            path.basename(transcriptPath, '.jsonl');
          model = parsed.model;
          isRunning = parsed.isRunning;
          latestPrompt = parsed.latestPrompt;
          latestReply = parsed.latestReply;
          hasReplyForLatestPrompt = parsed.hasReplyForLatestPrompt;
          currentProgress = parsed.currentProgress;
          lastModifiedMs = parsed.lastEntryAtMs ?? mtimeMs;
          lastPromptAtMs = parsed.lastPromptAtMs;
          sessionTitle = formatSessionTitleFallback(parsed.sessionTitle, latestPrompt);
        }
      }
    } else if (cand.agentKind === 'codex') {
      const found = this.findCodexTranscriptFile(
        cand.cwd,
        cand.startedAt,
        cand.directConversationId,
        claimedTranscriptPaths
      );
      if (found) {
        transcriptPath = found.fp;
        claimedTranscriptPaths.add(transcriptPath);
        transcriptSource = 'codex';
        const res = this.parseTranscriptFileCached('codex', transcriptPath, POLL_TAIL_BYTES, 20, now);
        if (res) {
          const { parsed, mtimeMs } = res;
          conversationId = parsed.sessionId ?? found.meta.sessionId ?? cand.directConversationId;
          model = parsed.model ?? found.meta.model;
          isRunning = parsed.isRunning;
          latestPrompt = parsed.latestPrompt;
          latestReply = parsed.latestReply;
          hasReplyForLatestPrompt = parsed.hasReplyForLatestPrompt;
          currentProgress = parsed.currentProgress;
          lastModifiedMs = parsed.lastEntryAtMs ?? mtimeMs;
          lastPromptAtMs = parsed.lastPromptAtMs;
          sessionTitle = formatSessionTitleFallback(parsed.sessionTitle, latestPrompt);
        }
      }
    }

    const meta: StandalonePaneMeta = {
      pid: cand.pid,
      ppid: cand.ppid,
      tty: cand.tty,
      terminalApp: cand.terminal.terminalApp,
      terminalLabel: cand.terminal.terminalLabel,
      cmdline: cand.cmdline,
      startedAt: cand.startedAt,
      transcriptSource,
      canSendInput: false,
    };

    const session: StandaloneAgentSession = {
      paneId,
      pid: cand.pid,
      ppid: cand.ppid,
      agentKind: cand.agentKind,
      ...(cand.agyVariant ? { agyVariant: cand.agyVariant } : {}),
      currentCommand: cand.currentCommand,
      cwd: cand.cwd,
      conversationId,
      sessionTitle,
      model,
      isRunning,
      isMonitoring,
      waitingForUser,
      promptHint,
      latestPrompt,
      latestReply,
      hasReplyForLatestPrompt,
      currentProgress,
      goalProgress,
      stepCount,
      lastModifiedMs,
      lastPromptAtMs,
      meta,
    };

    return { session, transcriptPath, procHome };
  }

  private async readProcCmdlineArgsAsync(pid: number): Promise<string[]> {
    try {
      const buf = await fsp.readFile(path.join(this.procRoot, String(pid), 'cmdline'));
      if (buf.length === 0) return [];
      return buf
        .toString('utf8')
        .split('\0')
        .filter((tok) => tok.length > 0);
    } catch {
      return [];
    }
  }

  private finalizeScannedCandidates(
    rawCandidates: ScannedCandidate[],
    exclude: StandaloneExcludeContext,
    agyEnricher: AgyEnricher | undefined,
    now: number
  ): StandaloneAgentSession[] {
    // Deduplicate thin wrapper -> child agent process pairs sharing the same agentKind & TTY
    // (keep the leafmost actual agent process).
    const suppressedWrapperPids = new Set<number>();
    for (const child of rawCandidates) {
      for (const maybeParent of rawCandidates) {
        if (maybeParent.pid === child.pid) continue;
        if (
          child.ancestorPids.has(maybeParent.pid) &&
          maybeParent.agentKind === child.agentKind &&
          maybeParent.tty === child.tty
        ) {
          suppressedWrapperPids.add(maybeParent.pid);
        }
      }
    }

    const candidates = rawCandidates.filter((c) => !suppressedWrapperPids.has(c.pid));
    candidates.sort((a, b) => {
      const appDiff = a.terminal.terminalApp.localeCompare(b.terminal.terminalApp);
      if (appDiff !== 0) return appDiff;
      const startDiff = (a.startedAt ?? 0) - (b.startedAt ?? 0);
      if (startDiff !== 0) return startDiff;
      return a.pid - b.pid;
    });

    const excludedAgyConvIds = new Set<string>();
    for (const cid of exclude.feishuConversationIds) {
      excludedAgyConvIds.add(cid.toLowerCase());
    }
    if (exclude.claimedConversationIds) {
      for (const cid of exclude.claimedConversationIds) {
        excludedAgyConvIds.add(cid.toLowerCase());
      }
    }
    // Pre-reserve direct conversationIds so heuristic matching never steals them from another standalone process
    for (const c of candidates) {
      if (isAgyAgentKind(c.agentKind) && c.directConversationId) {
        excludedAgyConvIds.add(c.directConversationId.toLowerCase());
      }
    }

    const claimedTranscriptPaths = new Set<string>();
    const enricher = this.getOrCreateAgyEnricher(agyEnricher);

    this.lastSessionsByPid.clear();
    const sessions: StandaloneAgentSession[] = [];

    for (const cand of candidates) {
      const built = this.buildSessionForCandidate(
        cand,
        enricher,
        excludedAgyConvIds,
        claimedTranscriptPaths,
        now
      );
      this.lastSessionsByPid.set(cand.pid, built);
      sessions.push(built.session);
    }

    return sessions;
  }

  public listAgents(
    exclude: StandaloneExcludeContext,
    agyEnricher?: AgyEnricher
  ): StandaloneAgentSession[] {
    this.lastExcludeContext = exclude;
    const now = this.nowFn();
    let entries: string[];
    try {
      entries = fs.readdirSync(this.procRoot);
    } catch {
      this.lastSessionsByPid.clear();
      return [];
    }

    const ancestorCache = new Map<number, { stat: ParsedProcStat | null; args: string[] }>();
    const rawCandidates: ScannedCandidate[] = [];

    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number.parseInt(name, 10);
      if (!Number.isFinite(pid) || pid <= 0 || pid === this.selfPid) continue;

      const args = this.readProcCmdlineArgs(pid);
      if (args.length === 0) continue;

      const cand = this.inspectSingleCandidate(pid, args, exclude, ancestorCache);
      if (cand) {
        rawCandidates.push(cand);
      }
    }

    return this.finalizeScannedCandidates(rawCandidates, exclude, agyEnricher, now);
  }

  /**
   * Non-blocking async `/proc` scan for production polling: reads `/proc/<pid>/cmdline`
   * in async chunks via `fs.promises` so scanning 1,000+ host PIDs never stalls the Node
   * event loop.
   */
  public async listAgentsAsync(
    exclude: StandaloneExcludeContext,
    agyEnricher?: AgyEnricher
  ): Promise<StandaloneAgentSession[]> {
    this.lastExcludeContext = exclude;
    const now = this.nowFn();
    let entries: string[];
    try {
      entries = await fsp.readdir(this.procRoot);
    } catch {
      this.lastSessionsByPid.clear();
      return [];
    }

    const pids: number[] = [];
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number.parseInt(name, 10);
      if (Number.isFinite(pid) && pid > 0 && pid !== this.selfPid) {
        pids.push(pid);
      }
    }

    const ancestorCache = new Map<number, { stat: ParsedProcStat | null; args: string[] }>();
    const rawCandidates: ScannedCandidate[] = [];
    const CHUNK_SIZE = 64;

    for (let offset = 0; offset < pids.length; offset += CHUNK_SIZE) {
      const slice = pids.slice(offset, offset + CHUNK_SIZE);
      const argLists = await Promise.all(slice.map((pid) => this.readProcCmdlineArgsAsync(pid)));
      for (let i = 0; i < slice.length; i++) {
        const args = argLists[i];
        if (args.length === 0) continue;
        // Fast pure-JS pre-check before touching /proc/<pid>/stat or environ
        if (!detectStandaloneAgentFromArgs(args)) continue;
        const cand = this.inspectSingleCandidate(slice[i], args, exclude, ancestorCache);
        if (cand) {
          rawCandidates.push(cand);
        }
      }
    }

    return this.finalizeScannedCandidates(rawCandidates, exclude, agyEnricher, now);
  }

  public readTranscript(
    paneKey: string,
    paneId: string,
    agyEnricher?: AgyEnricher,
    maxTurns = 40
  ): StandaloneTranscriptResponse {
    const parsedId = parseStandalonePaneId(paneId);
    if (!parsedId) {
      throw new Error(`Invalid standalone paneId: ${paneId}`);
    }

    const { pid } = parsedId;
    const now = this.nowFn();
    const clampedMaxTurns = Math.max(1, Math.min(200, Math.floor(maxTurns || 40)));
    const enricher = this.getOrCreateAgyEnricher(agyEnricher);

    // Ensure process still exists in procRoot
    const procDir = path.join(this.procRoot, String(pid));
    const procAlive = fs.existsSync(procDir);

    let cachedEntry = this.lastSessionsByPid.get(pid) ?? null;
    if (!procAlive) {
      this.lastSessionsByPid.delete(pid);
      throw new Error(`Standalone session not found: ${paneId}`);
    }

    if (!cachedEntry) {
      // Direct cold call without a prior `listAgents()`: probe this specific PID
      const args = this.readProcCmdlineArgs(pid);
      const fallbackExclude: StandaloneExcludeContext = this.lastExcludeContext ?? {
        tmuxPids: new Set(),
        managedKittyPids: new Set(),
        managedKittySocketPids: new Set(),
        feishuPids: new Set(),
        feishuConversationIds: new Set(),
      };
      const cand = this.inspectSingleCandidate(pid, args, fallbackExclude, new Map());
      if (!cand) {
        throw new Error(`Standalone session not found: ${paneId}`);
      }
      cachedEntry = this.buildSessionForCandidate(cand, enricher, new Set(), new Set(), now);
      this.lastSessionsByPid.set(pid, cachedEntry);
    }

    const session = cachedEntry.session;
    let transcriptPath = cachedEntry.transcriptPath;
    let transcriptSource: StandaloneTranscriptSource = session.meta.transcriptSource;
    let conversationId = session.conversationId;
    let sessionTitle = session.sessionTitle;
    let model = session.model;
    let turns: ConversationTurnItem[] = [];
    let totalTurns = 0;
    let truncated = false;

    if (isAgyAgentKind(session.agentKind)) {
      if (!conversationId) {
        conversationId =
          this.readPresenceLockConversationId(pid) ??
          this.matchAgyConversationByCwdOrPresence(
            session.cwd,
            session.meta.startedAt,
            cachedEntry.procHome,
            new Set()
          );
      }
      if (conversationId && !transcriptPath) {
        transcriptPath = this.resolveAgyTranscriptFile(conversationId, cachedEntry.procHome);
      }
      const agy = conversationId ? enricher.enrich(conversationId, now) : null;
      if (transcriptPath && fs.existsSync(transcriptPath)) {
        transcriptSource = 'agy';
        try {
          const st = fs.statSync(transcriptPath);
          const tail = readTailUtf8(transcriptPath, TRANSCRIPT_READ_MAX_BYTES);
          const parsed = parseAgyTranscriptTurns(tail, {
            maxTurns: clampedMaxTurns,
            isCurrentlyRunning: agy?.status
              ? agy.isRunning
              : session.isRunning,
          });
          totalTurns = parsed.totalTurns;
          turns = parsed.turns;
          truncated = st.size > TRANSCRIPT_READ_MAX_BYTES || totalTurns > turns.length;

          for (let i = turns.length - 1; i >= 0; i--) {
            if (turns[i].model) {
              model = turns[i].model;
              break;
            }
          }
          const latestPrompt =
            agy?.latestPrompt ??
            (turns.length > 0 ? cleanSingleLineText(turns[turns.length - 1].userPrompt, 180) : null);
          sessionTitle = formatSessionTitleFallback(agy?.title ?? sessionTitle, latestPrompt);
        } catch {
          // Return graceful empty turns on transient read error
        }
      } else if (agy) {
        transcriptSource = 'agy';
        sessionTitle = formatSessionTitleFallback(agy.title ?? sessionTitle, agy.latestPrompt);
      }
    } else if (session.agentKind === 'claude') {
      if (!transcriptPath || !fs.existsSync(transcriptPath)) {
        transcriptPath = this.findClaudeTranscriptFile(
          session.cwd,
          session.meta.startedAt,
          conversationId,
          new Set()
        );
      }
      if (transcriptPath) {
        transcriptSource = 'claude';
        const res = this.parseTranscriptFileCached(
          'claude',
          transcriptPath,
          TRANSCRIPT_READ_MAX_BYTES,
          clampedMaxTurns,
          now
        );
        if (res) {
          const { parsed } = res;
          conversationId = parsed.sessionId ?? conversationId ?? path.basename(transcriptPath, '.jsonl');
          turns = parsed.turns;
          totalTurns = parsed.totalTurns;
          truncated = parsed.truncated;
          model = parsed.model ?? model;
          sessionTitle = formatSessionTitleFallback(
            parsed.sessionTitle ?? sessionTitle,
            parsed.latestPrompt
          );
        }
      }
    } else if (session.agentKind === 'codex') {
      if (!transcriptPath || !fs.existsSync(transcriptPath)) {
        const found = this.findCodexTranscriptFile(
          session.cwd,
          session.meta.startedAt,
          conversationId,
          new Set()
        );
        transcriptPath = found?.fp ?? null;
        if (found?.meta.model && !model) model = found.meta.model;
        if (found?.meta.sessionId && !conversationId) conversationId = found.meta.sessionId;
      }
      if (transcriptPath) {
        transcriptSource = 'codex';
        const res = this.parseTranscriptFileCached(
          'codex',
          transcriptPath,
          TRANSCRIPT_READ_MAX_BYTES,
          clampedMaxTurns,
          now
        );
        if (res) {
          const { parsed } = res;
          conversationId = parsed.sessionId ?? conversationId;
          turns = parsed.turns;
          totalTurns = parsed.totalTurns;
          truncated = parsed.truncated;
          model = parsed.model ?? model;
          sessionTitle = formatSessionTitleFallback(
            parsed.sessionTitle ?? sessionTitle,
            parsed.latestPrompt
          );
        }
      }
    }

    const updatedMeta: StandalonePaneMeta = {
      ...session.meta,
      transcriptSource,
    };

    return {
      paneKey,
      conversationId,
      sessionTitle,
      model,
      cwd: session.cwd,
      agentType: session.agentKind,
      updatedAt: now,
      turns,
      totalTurns,
      truncated,
      terminalApp: updatedMeta.terminalApp,
      terminalLabel: updatedMeta.terminalLabel,
      pid: updatedMeta.pid,
      tty: updatedMeta.tty,
      transcriptSource,
      standaloneMeta: updatedMeta,
    };
  }

  public close(): void {
    if (this.internalAgyEnricher) {
      this.internalAgyEnricher.close();
      this.internalAgyEnricher = null;
    }
    for (const db of this.agyDbs.values()) {
      try {
        db.close();
      } catch {
        // Ignore
      }
    }
    this.agyDbs.clear();
    this.lastSessionsByPid.clear();
    this.parsedFileCache.clear();
    this.codexMetaCache.clear();
    this.agyModelCache.clear();
  }
}

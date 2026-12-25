import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ALLOWED_TMUX_KEYS,
  makeKittyPaneId,
  normalizePasteForTmux,
  parseKittyPaneId,
  shouldUseAtomicPaste,
  type KittyPaneMeta,
} from '@agent-monitor/shared';
import { stripAnsi } from '../enrichment/terminal-cleaner.js';
import { clampCaptureLines, delay } from './tmux-parser.js';
import type { CaptureResult, PaneFrameResult, PasteImageResult } from './types.js';

const execFileAsync = promisify(execFile);

const XCLIP_SAFE_MAX_BYTES = 3 * 1024 * 1024;
const DEFAULT_LS_TIMEOUT_MS = 2500;
const DEFAULT_CAPTURE_TIMEOUT_MS = 4000;
const DEFAULT_ACTION_TIMEOUT_MS = 5000;
const DEFAULT_STDIN_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

interface ExecError extends Error {
  code?: string | number;
  stderr?: string;
  stdout?: string;
}

interface RawKittyForegroundProcess {
  pid?: unknown;
  cmdline?: unknown;
  cwd?: unknown;
}

interface RawKittyWindowJson {
  id?: unknown;
  pid?: unknown;
  title?: unknown;
  cwd?: unknown;
  cmdline?: unknown;
  columns?: unknown;
  lines?: unknown;
  is_focused?: unknown;
  is_active?: unknown;
  in_alternate_screen?: unknown;
  at_prompt?: unknown;
  env?: unknown;
  foreground_processes?: unknown;
}

interface RawKittyTabJson {
  id?: unknown;
  title?: unknown;
  is_focused?: unknown;
  is_active?: unknown;
  windows?: unknown;
}

interface RawKittyOsWindowJson {
  id?: unknown;
  is_focused?: unknown;
  is_active?: unknown;
  tabs?: unknown;
}

interface CachedKittyWindow {
  socketPath: string;
  kittyPid: number;
  windowId: number;
  width: number;
  height: number;
  inAlternateScreen?: boolean;
  isAgentTui?: boolean;
}

export interface KittyRawWindow {
  paneId: string;
  socketPath: string;
  kittyPid: number;
  osWindowId: number;
  tabId: number;
  tabIndex: number;
  tabTitle: string;
  windowId: number;
  paneIndex: number;
  windowPaneCount: number;
  width: number;
  height: number;
  isFocused: boolean;
  isActive: boolean;
  tabActive: boolean;
  currentCommand: string;
  paneTitle: string;
  currentPath: string;
  pid: number;
  shellPid: number;
  foregroundPids: number[];
  kittyMeta: KittyPaneMeta;
}

export interface KittyListWindowsOptions {
  tmuxPids?: ReadonlySet<number>;
  /**
   * Lowercase host aliases / SSH hostnames already monitored directly via SshTmuxDriver.
   * Kitty windows running `ssh <target>` to any of these hosts are skipped to avoid
   * duplicating remote tmux sessions (and their nested status bars) under local Kitty.
   */
  monitoredSshTargets?: ReadonlySet<string>;
}

export interface KittyProcChildInfo {
  pid: number;
  cmdline: string[];
}

export interface KittyCommandRunner {
  execKitty(args: string[], timeoutMs: number): Promise<string>;
  runKittyWithStdin(args: string[], stdinText: string, timeoutMs: number): Promise<void>;
  listDir(dir: string): Promise<string[]>;
  statIsSocket(filePath: string): Promise<boolean>;
  readProcChildren(pid: number): KittyProcChildInfo[];
  loadClipboardImage?(filePath: string, mimeType: string): Promise<boolean>;
}

export interface LocalKittyDriverOptions {
  runtimeDir?: string;
  kittyListenOn?: string;
  kittyBin?: string;
  submitDelayMs?: number;
  runner?: Partial<KittyCommandRunner>;
}

export const TMUX_KEY_TO_BYTES: Readonly<Record<string, string>> = Object.freeze({
  Enter: '\r',
  Escape: '\x1b',
  Tab: '\t',
  BTab: '\x1b[Z',
  Space: ' ',
  BSpace: '\x7f',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Left: '\x1b[D',
  Right: '\x1b[C',
  Home: '\x1b[H',
  End: '\x1b[F',
  PPage: '\x1b[5~',
  NPage: '\x1b[6~',
  'C-a': '\x01',
  'C-c': '\x03',
  'C-d': '\x04',
  'C-e': '\x05',
  'C-l': '\x0c',
  'C-u': '\x15',
  'C-z': '\x1a',
  y: 'y',
  n: 'n',
  Y: 'Y',
  N: 'N',
  '1': '1',
  '2': '2',
  '3': '3',
  '4': '4',
  '5': '5',
});

export function translateTmuxKeyToBytes(tmuxKey: string): string {
  if (!ALLOWED_TMUX_KEYS.has(tmuxKey)) {
    throw new Error(`Disallowed tmux key: ${tmuxKey}`);
  }
  const seq = TMUX_KEY_TO_BYTES[tmuxKey];
  if (seq === undefined) {
    throw new Error(`Unsupported Kitty key mapping: ${tmuxKey}`);
  }
  return seq;
}

const AGENT_CMDLINE_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'agy2', re: /(?:^|[\s/\\])agy2(?:\b|[\s.=_-])/i },
  { name: 'agy', re: /(?:^|[\s/\\])agy(?:\b|[\s.=_-])|antigravity-cli|antigravity\b/i },
  { name: 'claude', re: /(?:^|[\s/\\])claude(?:-code)?(?:\b|[\s.=_-])|@anthropic-ai\/claude-code/i },
  { name: 'codex', re: /(?:^|[\s/\\])codex(?:\b|[\s.=_-])|@openai\/codex/i },
  { name: 'opencode', re: /(?:^|[\s/\\])opencode(?:\b|[\s.=_-])/i },
  { name: 'aider', re: /(?:^|[\s/\\])aider(?:\b|[\s.=_-])/i },
  { name: 'goose', re: /(?:^|[\s/\\])goose(?:\b|[\s.=_-])/i },
  { name: 'cline', re: /(?:^|[\s/\\])cline(?:\b|[\s.=_-])/i },
  { name: 'roo-code', re: /(?:^|[\s/\\])roo-code(?:\b|[\s.=_-])/i },
  { name: 'kimi-cli', re: /(?:^|[\s/\\])kimi-cli(?:\b|[\s.=_-])/i },
  { name: 'qwen-code', re: /(?:^|[\s/\\])qwen-code(?:\b|[\s.=_-])/i },
  { name: 'gemini-cli', re: /(?:^|[\s/\\])gemini-cli(?:\b|[\s.=_-])/i },
  { name: 'amp-cli', re: /(?:^|[\s/\\])amp-cli(?:\b|[\s.=_-])/i },
];

const SHELL_BASENAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh']);
const WRAPPER_INTERPRETERS = new Set(['node', 'bun', 'deno', 'python', 'python3', 'env']);

const KITTY_CURSOR_TRAILER_RE =
  /((?:\x1b\[\?25[hl]|\x1b\[\d+;\d+H|\x1b\[\d*\s*q)+)(\r?\n)?$/;

const TUI_BOX_OR_CHROME_RE =
  /[╭╮╰╯┌┐└┘]|[─━═]{8,}|(?:esc(?:ape)?\s+to\s+interrupt|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|--\s*(?:INSERT|NORMAL|VISUAL|REPLACE)\s*--)/i;

const AGENT_TUI_SCREEN_HINT_RE =
  /(?:esc(?:ape)?\s+to\s+interrupt|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|antigravity|claude\s*code|codex)/i;

const AGENT_TUI_PROMPT_LINE_RE = /^\s*(?:[│┃║|]\s*)?[❯›>](?:\s|$)/m;

function normalizeExeName(arg: string): string {
  const trimmed = arg.trim();
  if (!trimmed) return '';
  return path.basename(trimmed).replace(/^-+/, '');
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) {
      result.push(item);
    }
  }
  return result;
}

function toPositiveInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function stableHashPositiveInt(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash & 0x7fffffff) || 1;
}

export function extractKittyPidFromSocket(socketPath: string): { kittyPid: number; isRealPid: boolean } {
  const base = path.basename(socketPath);
  const match = base.match(/^kitty(?:[^/]*?)-(\d+)$/);
  if (match) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { kittyPid: parsed, isRealPid: true };
    }
  }
  return { kittyPid: stableHashPositiveInt(socketPath), isRealPid: false };
}

const SSH_OPTIONS_WITH_ARG = new Set([
  '-B',
  '-b',
  '-c',
  '-D',
  '-E',
  '-e',
  '-F',
  '-I',
  '-i',
  '-J',
  '-L',
  '-l',
  '-m',
  '-O',
  '-o',
  '-P',
  '-p',
  '-Q',
  '-R',
  '-S',
  '-W',
  '-w',
]);

function normalizeSshTargetToken(token: string): string | null {
  let cleaned = token.trim();
  if (!cleaned || cleaned.startsWith('-')) return null;
  if (cleaned.startsWith('ssh://')) {
    cleaned = cleaned.slice('ssh://'.length);
  }
  const slashIdx = cleaned.indexOf('/');
  if (slashIdx >= 0) cleaned = cleaned.slice(0, slashIdx);
  const atIdx = cleaned.lastIndexOf('@');
  if (atIdx >= 0) cleaned = cleaned.slice(atIdx + 1);
  // Strip optional `:port` (for non-bracketed IPv4/hostname) or `[ipv6]:port`
  if (cleaned.startsWith('[')) {
    const closeIdx = cleaned.indexOf(']');
    if (closeIdx > 1) cleaned = cleaned.slice(1, closeIdx);
  } else {
    const colonIdx = cleaned.indexOf(':');
    if (colonIdx > 0) cleaned = cleaned.slice(0, colonIdx);
  }
  cleaned = cleaned.trim().toLowerCase();
  return cleaned || null;
}

export function extractSshDestinationHost(cmdline: string[]): string | null {
  if (cmdline.length === 0) return null;
  let startIdx = 0;
  let first = normalizeExeName(cmdline[0]).toLowerCase();

  // Unwrap `/usr/bin/env ...`
  if (first === 'env') {
    for (let i = 1; i < cmdline.length; i++) {
      const tok = cmdline[i];
      if (!tok || tok.startsWith('-') || tok.includes('=')) continue;
      startIdx = i;
      first = normalizeExeName(tok).toLowerCase();
      break;
    }
  }

  // Unwrap `kitty +kitten ssh ...` / `kitten ssh ...`
  if (first === 'kitten' || first === 'kitty') {
    const sshIdx = cmdline.findIndex(
      (tok, idx) => idx > startIdx && normalizeExeName(tok).toLowerCase() === 'ssh'
    );
    if (sshIdx >= 0) {
      startIdx = sshIdx;
      first = 'ssh';
    } else {
      return null;
    }
  }

  // Unwrap `bash -c "ssh hongjun ..."`
  if (SHELL_BASENAMES.has(first) && cmdline.length >= startIdx + 3) {
    for (let i = startIdx + 1; i < cmdline.length - 1; i++) {
      if (cmdline[i] === '-c' || cmdline[i] === '-lc') {
        const script = (cmdline[i + 1] ?? '').trim();
        const m = script.match(/^(?:exec\s+)?(?:\/[^\s]*\/)?(?:ssh|slogin|mosh)\s+(.+)$/i);
        if (!m) return null;
        return extractSshDestinationHost(['ssh', ...m[1].split(/\s+/).filter(Boolean)]);
      }
    }
    return null;
  }

  if (first !== 'ssh' && first !== 'slogin' && first !== 'mosh' && first !== 'mosh-client') {
    return null;
  }

  for (let i = startIdx + 1; i < cmdline.length; i++) {
    const tok = cmdline[i];
    if (!tok) continue;
    if (tok === '--') {
      const next = cmdline[i + 1];
      return next ? normalizeSshTargetToken(next) : null;
    }
    if (tok.startsWith('-')) {
      if (SSH_OPTIONS_WITH_ARG.has(tok)) {
        i += 1; // skip option value
      }
      continue;
    }
    return normalizeSshTargetToken(tok);
  }
  return null;
}

function isTmuxCmdline(cmdline: string[]): boolean {
  if (cmdline.length === 0) return false;
  const first = normalizeExeName(cmdline[0]).toLowerCase();
  if (first === 'tmux' || first === 'kitty-tmux-attach') {
    return true;
  }

  // Handle `/usr/bin/env tmux ...`
  if (first === 'env') {
    for (let i = 1; i < cmdline.length; i++) {
      const token = cmdline[i];
      if (!token || token.startsWith('-') || token.includes('=')) continue;
      const bin = normalizeExeName(token).toLowerCase();
      return bin === 'tmux' || bin === 'kitty-tmux-attach';
    }
    return false;
  }

  // Handle shell wrappers like `bash /home/yy/.local/bin/kitty-tmux-attach host`
  // or `zsh -c "tmux attach -t dev"`
  if (SHELL_BASENAMES.has(first) && cmdline.length >= 2) {
    for (let i = 1; i < cmdline.length; i++) {
      const arg = cmdline[i];
      if (arg === '-c' || arg === '-lc') {
        const script = (cmdline[i + 1] ?? '').trim();
        if (/^(?:exec\s+)?(?:\/[^\s]*\/)?tmux(?:\s|$)/i.test(script)) {
          return true;
        }
        return false;
      }
      if (arg.startsWith('-')) continue;
      const scriptName = normalizeExeName(arg).toLowerCase();
      return scriptName === 'kitty-tmux-attach' || scriptName === 'tmux';
    }
  }

  return false;
}

function matchAgentName(cmdline: string[]): string | null {
  if (cmdline.length === 0) return null;
  const combined = cmdline.join(' ');
  for (const entry of AGENT_CMDLINE_PATTERNS) {
    if (entry.re.test(combined)) {
      return entry.name;
    }
  }
  return null;
}

function extractCurrentCommand(cmdline: string[], fallbackCmdline: string[]): string {
  const chosen = cmdline.length > 0 ? cmdline : fallbackCmdline;
  if (chosen.length === 0) return 'shell';

  let idx = 0;
  let exe = normalizeExeName(chosen[0]);
  if (exe.toLowerCase() === 'env') {
    for (let i = 1; i < chosen.length; i++) {
      const token = chosen[i];
      if (!token || token.startsWith('-') || token.includes('=')) continue;
      idx = i;
      exe = normalizeExeName(token);
      break;
    }
  }

  if (WRAPPER_INTERPRETERS.has(exe.toLowerCase())) {
    const agent = matchAgentName(chosen.slice(idx));
    if (agent) return agent;
  }

  return exe || 'shell';
}

function defaultReadProcChildren(pid: number): KittyProcChildInfo[] {
  if (!Number.isFinite(pid) || pid <= 0) return [];
  const results: KittyProcChildInfo[] = [];
  const visited = new Set<number>([pid]);
  const queue: Array<{ currentPid: number; depth: number }> = [{ currentPid: pid, depth: 0 }];

  while (queue.length > 0 && results.length < 24) {
    const { currentPid, depth } = queue.shift()!;
    if (depth >= 2) continue;

    let taskIds: string[];
    try {
      taskIds = fsSync.readdirSync(`/proc/${currentPid}/task`);
    } catch {
      continue;
    }

    for (const tid of taskIds) {
      let rawChildren = '';
      try {
        rawChildren = fsSync.readFileSync(`/proc/${currentPid}/task/${tid}/children`, 'utf8').trim();
      } catch {
        continue;
      }
      if (!rawChildren) continue;
      for (const token of rawChildren.split(/\s+/)) {
        const childPid = Number.parseInt(token, 10);
        if (!Number.isFinite(childPid) || childPid <= 0 || visited.has(childPid)) continue;
        visited.add(childPid);

        let cmdline: string[] = [];
        try {
          const buf = fsSync.readFileSync(`/proc/${childPid}/cmdline`);
          if (buf.length > 0) {
            cmdline = buf
              .toString('utf8')
              .split('\0')
              .filter((part) => part.length > 0);
          }
        } catch {
          // Process may have exited
        }

        results.push({ pid: childPid, cmdline });
        if (depth + 1 < 2) {
          queue.push({ currentPid: childPid, depth: depth + 1 });
        }
      }
    }
  }

  return results;
}

function splitLinesWithoutTrailingSentinel(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function tailLines(text: string, maxLines: number): string {
  if (!text) return '';
  const hasTrailingNewline = text.endsWith('\n');
  const lines = splitLinesWithoutTrailingSentinel(text);
  if (lines.length <= maxLines) return text;
  const sliced = lines.slice(-maxLines).join('\n');
  return hasTrailingNewline ? `${sliced}\n` : sliced;
}

function charDisplayWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  // CJK Unified Ideographs, Hiragana, Katakana, Hangul, Fullwidth Forms, common Emoji
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function visualDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      width += charDisplayWidth(cp);
    }
  }
  return width;
}

export interface ParsedKittyCursorTrailer {
  screenAnsi: string;
  hasCursor: boolean;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
}

export function parseAndStripKittyCursorTrailer(
  rawScreen: string,
  width: number,
  height: number
): ParsedKittyCursorTrailer {
  const match = rawScreen.match(KITTY_CURSOR_TRAILER_RE);
  if (!match) {
    return {
      screenAnsi: rawScreen,
      hasCursor: false,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
    };
  }

  const trailer = match[1];
  const trailingNewline = match[2] ?? '';
  const cupMatches = Array.from(trailer.matchAll(/\x1b\[(\d+);(\d+)H/g));
  if (cupMatches.length === 0) {
    return {
      screenAnsi: rawScreen,
      hasCursor: false,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
    };
  }

  const lastCup = cupMatches[cupMatches.length - 1];
  const row = Number.parseInt(lastCup[1], 10);
  const col = Number.parseInt(lastCup[2], 10);

  let cursorVisible = true;
  for (const visMatch of trailer.matchAll(/\x1b\[\?25([hl])/g)) {
    cursorVisible = visMatch[1] === 'h';
  }

  const strippedScreen =
    rawScreen.slice(0, rawScreen.length - match[0].length) + trailingNewline;

  return {
    screenAnsi: strippedScreen,
    hasCursor: true,
    cursorX: Math.max(0, Math.min(Math.max(0, width - 1), (Number.isFinite(col) ? col : 1) - 1)),
    cursorY: Math.max(0, Math.min(Math.max(0, height - 1), (Number.isFinite(row) ? row : 1) - 1)),
    cursorVisible,
  };
}

export function inferCursorFromScreen(
  screenAnsi: string,
  width: number,
  height: number
): { cursorX: number; cursorY: number } {
  const plainLines = splitLinesWithoutTrailingSentinel(stripAnsi(screenAnsi));
  const maxX = Math.max(0, width - 1);
  const maxY = Math.max(0, height - 1);

  if (plainLines.length === 0) {
    return { cursorX: 0, cursorY: 0 };
  }

  let lastNonEmptyIdx = -1;
  for (let i = plainLines.length - 1; i >= 0; i--) {
    if (plainLines[i].trim().length > 0) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  if (lastNonEmptyIdx < 0) {
    return { cursorX: 0, cursorY: 0 };
  }

  // Search from bottom up near the active viewport tail for an input prompt line
  const promptSearchStart = Math.max(0, lastNonEmptyIdx - 8);
  for (let i = lastNonEmptyIdx; i >= promptSearchStart; i--) {
    const rawLine = plainLines[i];
    // Strip optional right-side TUI box border so cursor sits inside the input box
    const withoutRightBorder = rawLine.replace(/\s+[│┃|]\s*$/, '');
    const trimmedRight = withoutRightBorder.replace(/\s+$/, '');
    if (!trimmedRight) continue;

    // Match TUI prompt (`> ...`, `❯ ...`, `› ...`, `│ > ...`) or shell prompt (`user@host:~$ ...`)
    const isTuiPrompt = /^\s*(?:[│┃|]\s*)?[❯›>➜λ](?:\s.*)?$/.test(trimmedRight);
    const isShellPrompt = /^\s*[^\s@]+@[^\s:]+[:\s~/$%#.-]*[$#%❯›>](?:\s.*)?$/.test(trimmedRight);

    if (isTuiPrompt || isShellPrompt) {
      const endsWithPromptGlyph = /[❯›>$#%➜λ]$/.test(trimmedRight);
      const hadTrailingSpace = withoutRightBorder.length > trimmedRight.length;
      const col = visualDisplayWidth(trimmedRight) + (endsWithPromptGlyph && hadTrailingSpace ? 1 : 0);
      return {
        cursorX: Math.max(0, Math.min(maxX, col)),
        cursorY: Math.max(0, Math.min(maxY, i)),
      };
    }
  }

  const lastLine = plainLines[lastNonEmptyIdx].replace(/\s+$/, '');
  return {
    cursorX: Math.max(0, Math.min(maxX, visualDisplayWidth(lastLine))),
    cursorY: Math.max(0, Math.min(maxY, lastNonEmptyIdx)),
  };
}

function linesRoughlyEqual(a: string, b: string): boolean {
  if (a === b) return true;
  return stripAnsi(a).trimEnd() === stripAnsi(b).trimEnd();
}

export function extractHistoryAnsiFromAll(
  allRaw: string,
  screenAnsi: string,
  maxHistoryLines: number
): { historyAnsi: string; allLineCount: number; screenLineCount: number; hasScrollback: boolean } {
  const screenLines = splitLinesWithoutTrailingSentinel(screenAnsi);
  const allLines = splitLinesWithoutTrailingSentinel(allRaw);

  if (allLines.length === 0 || allLines.length <= screenLines.length) {
    return {
      historyAnsi: '',
      allLineCount: allLines.length,
      screenLineCount: screenLines.length,
      hasScrollback: false,
    };
  }

  const trimTrailingBlank = (lines: string[]): string[] => {
    let end = lines.length;
    while (end > 0 && stripAnsi(lines[end - 1]).trim().length === 0) {
      end--;
    }
    return lines.slice(0, end);
  };

  let prefixLines: string[] | null = null;
  const directSplit = allLines.length - screenLines.length;
  if (screenLines.length > 0) {
    let directMatches = true;
    for (let i = 0; i < screenLines.length; i++) {
      if (!linesRoughlyEqual(allLines[directSplit + i], screenLines[i])) {
        directMatches = false;
        break;
      }
    }
    if (directMatches) {
      prefixLines = allLines.slice(0, directSplit);
    }
  }

  if (prefixLines === null) {
    const trimmedAll = trimTrailingBlank(allLines);
    const trimmedScreen = trimTrailingBlank(screenLines);
    if (trimmedScreen.length > 0 && trimmedAll.length > trimmedScreen.length) {
      const candidateStart = trimmedAll.length - trimmedScreen.length;
      const minSearch = Math.max(0, candidateStart - 4);
      for (let start = candidateStart; start >= minSearch; start--) {
        let matched = true;
        for (let i = 0; i < trimmedScreen.length; i++) {
          if (!linesRoughlyEqual(trimmedAll[start + i], trimmedScreen[i])) {
            matched = false;
            break;
          }
        }
        if (matched) {
          prefixLines = trimmedAll.slice(0, start);
          break;
        }
      }
    }
  }

  if (prefixLines === null) {
    prefixLines = allLines.slice(0, Math.max(0, directSplit));
  }

  const hasScrollback = prefixLines.length > 0;
  if (!hasScrollback || maxHistoryLines <= 0) {
    return {
      historyAnsi: '',
      allLineCount: allLines.length,
      screenLineCount: screenLines.length,
      hasScrollback,
    };
  }

  const capped = prefixLines.slice(-maxHistoryLines);
  return {
    historyAnsi: capped.join('\n'),
    allLineCount: allLines.length,
    screenLineCount: screenLines.length,
    hasScrollback: true,
  };
}

function isWindowNotFoundError(message: string): boolean {
  return /no matching window|window not found|could not find|no such file or directory|connection refused|failed to connect/i.test(
    message
  );
}

function createDefaultRunner(kittyBin: string): KittyCommandRunner {
  return {
    async execKitty(args: string[], timeoutMs: number): Promise<string> {
      const { stdout } = await execFileAsync(kittyBin, args, {
        timeout: timeoutMs,
        maxBuffer: DEFAULT_MAX_BUFFER,
        encoding: 'utf8',
      });
      return stdout;
    },

    runKittyWithStdin(args: string[], stdinText: string, timeoutMs: number): Promise<void> {
      return new Promise((resolve, reject) => {
        const child = spawn(kittyBin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        let stderr = '';
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          reject(new Error(`kitty ${args[0] ?? '@'} timed out`));
        }, timeoutMs);

        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });

        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });

        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(stderr.trim() || `kitty exited with code ${code}`));
          }
        });

        child.stdin.on('error', () => {
          // Ignore EPIPE if kitty exits before consuming all stdin; close handler reports exit code
        });

        child.stdin.write(stdinText, 'utf8');
        child.stdin.end();
      });
    },

    async listDir(dir: string): Promise<string[]> {
      return fs.readdir(dir);
    },

    async statIsSocket(filePath: string): Promise<boolean> {
      try {
        const stat = await fs.stat(filePath);
        return stat.isSocket();
      } catch {
        return false;
      }
    },

    readProcChildren(pid: number): KittyProcChildInfo[] {
      return defaultReadProcChildren(pid);
    },
  };
}

export class LocalKittyDriver {
  private readonly runtimeDir: string;
  private readonly kittyListenOnOverride?: string;
  private readonly submitDelayMs: number;
  private readonly runner: KittyCommandRunner;

  private readonly socketByKittyPid = new Map<number, string>();
  private readonly windowCache = new Map<string, CachedKittyWindow>();
  private managedPids = new Set<number>();
  private activeSocketKittyPids = new Set<number>();
  private lastXclipPgid: number | null = null;

  constructor(options?: LocalKittyDriverOptions) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    this.runtimeDir = options?.runtimeDir ?? process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
    this.kittyListenOnOverride = options?.kittyListenOn;
    this.submitDelayMs = options?.submitDelayMs ?? 50;

    const baseRunner = createDefaultRunner(options?.kittyBin ?? 'kitty');
    this.runner = {
      ...baseRunner,
      ...options?.runner,
    };
  }

  public async discoverSockets(): Promise<string[]> {
    const found = new Set<string>();

    // 1. Scan XDG_RUNTIME_DIR for kitty-* Unix domain sockets (strictly skipping non-socket files like .lock)
    try {
      const entries = await this.runner.listDir(this.runtimeDir);
      for (const name of entries) {
        if (!/^kitty(?:-.+)?$/.test(name)) continue;
        const fullPath = path.resolve(this.runtimeDir, name);
        if (await this.runner.statIsSocket(fullPath)) {
          found.add(fullPath);
        }
      }
    } catch {
      // Missing or inaccessible runtime dir — never throw
    }

    // 2. Also inspect KITTY_LISTEN_ON (unix:...) if set
    const listenOn = (this.kittyListenOnOverride ?? process.env.KITTY_LISTEN_ON ?? '').trim();
    if (listenOn.startsWith('unix:')) {
      const rawTarget = listenOn.slice('unix:'.length).trim();
      if (rawTarget) {
        if (rawTarget.startsWith('@')) {
          // Linux abstract namespace socket
          found.add(rawTarget);
        } else {
          const resolved = path.resolve(rawTarget);
          if (await this.runner.statIsSocket(resolved)) {
            found.add(resolved);
          } else {
            // Kitty appends `-{kitty_pid}` to listen_on paths when configured without `{kitty_pid}`
            const dir = path.dirname(resolved);
            const prefix = `${path.basename(resolved)}-`;
            try {
              const siblings = await this.runner.listDir(dir);
              for (const name of siblings) {
                if (!name.startsWith(prefix)) continue;
                const candidate = path.resolve(dir, name);
                if (await this.runner.statIsSocket(candidate)) {
                  found.add(candidate);
                }
              }
            } catch {
              // Ignore missing dir
            }
          }
        }
      }
    }

    const sorted = Array.from(found).sort();
    for (const sock of sorted) {
      const { kittyPid } = extractKittyPidFromSocket(sock);
      this.socketByKittyPid.set(kittyPid, sock);
    }
    return sorted;
  }

  public getManagedPids(): Set<number> {
    return new Set(this.managedPids);
  }

  public getActiveSocketKittyPids(): Set<number> {
    return new Set(this.activeSocketKittyPids);
  }

  public async listWindows(opts?: KittyListWindowsOptions): Promise<KittyRawWindow[]> {
    const sockets = await this.discoverSockets();
    const tmuxPids = opts?.tmuxPids;
    const monitoredSshTargets = opts?.monitoredSshTargets;

    const nextWindows: KittyRawWindow[] = [];
    const nextManagedPids = new Set<number>();
    const nextActiveSocketKittyPids = new Set<number>();
    const nextWindowCache = new Map<string, CachedKittyWindow>();
    const nextSocketByPid = new Map<number, string>();

    for (const socketPath of sockets) {
      const { kittyPid, isRealPid } = extractKittyPidFromSocket(socketPath);
      let rawJson = '';
      try {
        rawJson = await this.runner.execKitty(
          ['@', '--to', `unix:${socketPath}`, 'ls'],
          DEFAULT_LS_TIMEOUT_MS
        );
      } catch {
        // Stale, unresponsive, or permission-denied socket — skip gracefully
        continue;
      }

      let osWindows: unknown;
      try {
        osWindows = JSON.parse(rawJson);
      } catch {
        continue;
      }
      if (!Array.isArray(osWindows)) continue;

      nextSocketByPid.set(kittyPid, socketPath);
      if (isRealPid) {
        nextActiveSocketKittyPids.add(kittyPid);
      }

      let tabIndexCounter = 0;
      for (const rawOs of osWindows as RawKittyOsWindowJson[]) {
        const osWindowId = toPositiveInt(rawOs?.id, 1);
        const tabs = Array.isArray(rawOs?.tabs) ? (rawOs.tabs as RawKittyTabJson[]) : [];

        for (const rawTab of tabs) {
          tabIndexCounter += 1;
          const tabId = toPositiveInt(rawTab?.id, tabIndexCounter);
          const tabActive = Boolean(rawTab?.is_active);
          const rawTabTitle = typeof rawTab?.title === 'string' ? rawTab.title.trim() : '';
          const tabWindows = Array.isArray(rawTab?.windows)
            ? (rawTab.windows as RawKittyWindowJson[])
            : [];

          const keptInTab: Array<{
            windowId: number;
            width: number;
            height: number;
            isFocused: boolean;
            isActive: boolean;
            inAlternateScreen?: boolean;
            isAgentTui: boolean;
            currentCommand: string;
            paneTitle: string;
            currentPath: string;
            pid: number;
            shellPid: number;
            foregroundPids: number[];
          }> = [];

          for (const rawWin of tabWindows) {
            const windowId = toPositiveInt(rawWin?.id, 0);
            if (windowId <= 0) continue;

            const shellPid = toPositiveInt(rawWin?.pid, 0);
            const winCmdline = toStringArray(rawWin?.cmdline);
            const winCwd = typeof rawWin?.cwd === 'string' ? rawWin.cwd : '';
            const winTitle = typeof rawWin?.title === 'string' ? rawWin.title : '';
            const envObj =
              rawWin?.env && typeof rawWin.env === 'object'
                ? (rawWin.env as Record<string, unknown>)
                : {};

            const fgRawList = Array.isArray(rawWin?.foreground_processes)
              ? (rawWin.foreground_processes as RawKittyForegroundProcess[])
              : [];

            const fgEntries = fgRawList
              .map((fg) => ({
                pid: toPositiveInt(fg?.pid, 0),
                cmdline: toStringArray(fg?.cmdline),
                cwd: typeof fg?.cwd === 'string' ? fg.cwd : '',
              }))
              .filter((fg) => fg.pid > 0 || fg.cmdline.length > 0);

            if (
              this.shouldSkipTmuxWindow(
                shellPid,
                winCmdline,
                envObj,
                fgEntries,
                tmuxPids,
                monitoredSshTargets
              )
            ) {
              continue;
            }

            const foregroundPids = Array.from(
              new Set(fgEntries.map((fg) => fg.pid).filter((pid) => pid > 0))
            );

            // Pick the most relevant foreground process: prefer AI agent, else non-shell fg, else last fg, else win.pid
            const selectedFg = this.selectBestForegroundProcess(fgEntries);
            const chosenPid = selectedFg && selectedFg.pid > 0 ? selectedFg.pid : shellPid;
            const chosenCmdline = selectedFg && selectedFg.cmdline.length > 0 ? selectedFg.cmdline : winCmdline;
            const currentCommand = extractCurrentCommand(chosenCmdline, winCmdline);
            const isAgentTui =
              matchAgentName(chosenCmdline) !== null ||
              matchAgentName(winCmdline) !== null ||
              fgEntries.some((fg) => matchAgentName(fg.cmdline) !== null);
            const currentPath = (selectedFg?.cwd || winCwd || '').trim();
            const width = Math.max(1, toPositiveInt(rawWin?.columns, 80));
            const height = Math.max(1, toPositiveInt(rawWin?.lines, 24));

            keptInTab.push({
              windowId,
              width,
              height,
              isFocused: Boolean(rawWin?.is_focused),
              isActive: Boolean(rawWin?.is_active),
              inAlternateScreen:
                typeof rawWin?.in_alternate_screen === 'boolean'
                  ? rawWin.in_alternate_screen
                  : undefined,
              isAgentTui,
              currentCommand,
              paneTitle: winTitle || currentCommand,
              currentPath,
              pid: chosenPid,
              shellPid,
              foregroundPids,
            });
          }

          const windowPaneCount = keptInTab.length;
          for (let i = 0; i < keptInTab.length; i++) {
            const win = keptInTab[i];
            const paneId = makeKittyPaneId(kittyPid, win.windowId);
            const tabTitle = rawTabTitle || win.paneTitle || `tab-${tabId}`;

            if (win.shellPid > 0) nextManagedPids.add(win.shellPid);
            if (win.pid > 0) nextManagedPids.add(win.pid);
            for (const fgPid of win.foregroundPids) {
              nextManagedPids.add(fgPid);
            }

            nextWindowCache.set(paneId, {
              socketPath,
              kittyPid,
              windowId: win.windowId,
              width: win.width,
              height: win.height,
              inAlternateScreen: win.inAlternateScreen,
              isAgentTui: win.isAgentTui,
            });

            nextWindows.push({
              paneId,
              socketPath,
              kittyPid,
              osWindowId,
              tabId,
              tabIndex: tabIndexCounter,
              tabTitle,
              windowId: win.windowId,
              paneIndex: i + 1,
              windowPaneCount,
              width: win.width,
              height: win.height,
              isFocused: win.isFocused,
              isActive: win.isActive,
              tabActive,
              currentCommand: win.currentCommand,
              paneTitle: win.paneTitle,
              currentPath: win.currentPath,
              pid: win.pid,
              shellPid: win.shellPid,
              foregroundPids: win.foregroundPids,
              kittyMeta: {
                socketPath,
                kittyPid,
                osWindowId,
                tabId,
                tabTitle,
                windowId: win.windowId,
                isFocused: win.isFocused,
              },
            });
          }
        }
      }
    }

    this.managedPids = nextManagedPids;
    this.activeSocketKittyPids = nextActiveSocketKittyPids;
    this.windowCache.clear();
    for (const [k, v] of nextWindowCache.entries()) {
      this.windowCache.set(k, v);
    }
    this.socketByKittyPid.clear();
    for (const [k, v] of nextSocketByPid.entries()) {
      this.socketByKittyPid.set(k, v);
    }

    return nextWindows;
  }

  private shouldSkipTmuxWindow(
    shellPid: number,
    winCmdline: string[],
    envObj: Record<string, unknown>,
    fgEntries: Array<{ pid: number; cmdline: string[]; cwd: string }>,
    tmuxPids?: ReadonlySet<number>,
    monitoredSshTargets?: ReadonlySet<string>
  ): boolean {
    const isMonitoredSsh = (cmdline: string[]): boolean => {
      if (!monitoredSshTargets || monitoredSshTargets.size === 0) return false;
      const dest = extractSshDestinationHost(cmdline);
      return dest !== null && monitoredSshTargets.has(dest);
    };

    // 1. Window itself has TMUX env set
    if (typeof envObj.TMUX === 'string' && envObj.TMUX.trim().length > 0) {
      return true;
    }

    // 2. Window root cmdline launches tmux, kitty-tmux-attach, or ssh to an already-monitored host
    if (isTmuxCmdline(winCmdline) || isMonitoredSsh(winCmdline)) {
      return true;
    }

    // 3. Window PID or any foreground PID is known to belong to tmux
    if (tmuxPids && shellPid > 0 && tmuxPids.has(shellPid)) {
      return true;
    }

    // 4. Any foreground process is tmux (or wrapper), in tmuxPids, or ssh to an already-monitored host
    for (const fg of fgEntries) {
      if (tmuxPids && fg.pid > 0 && tmuxPids.has(fg.pid)) {
        return true;
      }
      if (isTmuxCmdline(fg.cmdline) || isMonitoredSsh(fg.cmdline)) {
        return true;
      }
    }

    // 5. Fallback for Kitty windows where foreground_processes is empty (e.g. interactive `tmux -u`
    //    spawned inside a zsh tab): inspect direct /proc children of shellPid safely.
    if (shellPid > 0) {
      const children = this.runner.readProcChildren(shellPid);
      for (const child of children) {
        if (tmuxPids && tmuxPids.has(child.pid)) {
          return true;
        }
        if (isTmuxCmdline(child.cmdline) || isMonitoredSsh(child.cmdline)) {
          return true;
        }
      }
    }

    return false;
  }

  private selectBestForegroundProcess(
    fgEntries: Array<{ pid: number; cmdline: string[]; cwd: string }>
  ): { pid: number; cmdline: string[]; cwd: string } | null {
    if (fgEntries.length === 0) return null;

    // Prefer an explicit AI agent foreground process (searching from latest/innermost)
    for (let i = fgEntries.length - 1; i >= 0; i--) {
      if (matchAgentName(fgEntries[i].cmdline)) {
        return fgEntries[i];
      }
    }

    // Otherwise prefer the last non-shell foreground process
    for (let i = fgEntries.length - 1; i >= 0; i--) {
      const exe = fgEntries[i].cmdline[0] ? normalizeExeName(fgEntries[i].cmdline[0]).toLowerCase() : '';
      if (exe && !SHELL_BASENAMES.has(exe)) {
        return fgEntries[i];
      }
    }

    return fgEntries[fgEntries.length - 1];
  }

  private async resolveTarget(paneId: string): Promise<{
    socketPath: string;
    kittyPid: number;
    windowId: number;
    cached?: CachedKittyWindow;
  }> {
    const parsed = parseKittyPaneId(paneId);
    if (!parsed) {
      throw new Error(`Invalid kitty pane id: ${paneId}`);
    }

    const cached = this.windowCache.get(paneId);
    if (cached) {
      return {
        socketPath: cached.socketPath,
        kittyPid: parsed.kittyPid,
        windowId: parsed.windowId,
        cached,
      };
    }

    let socketPath = this.socketByKittyPid.get(parsed.kittyPid);
    if (!socketPath) {
      const sockets = await this.discoverSockets();
      for (const sock of sockets) {
        const { kittyPid } = extractKittyPidFromSocket(sock);
        if (kittyPid === parsed.kittyPid) {
          socketPath = sock;
          break;
        }
      }
    }

    if (!socketPath) {
      throw new Error(`Kitty window not found: ${paneId}`);
    }

    return {
      socketPath,
      kittyPid: parsed.kittyPid,
      windowId: parsed.windowId,
    };
  }

  private wrapKittyError(paneId: string, err: unknown): Error {
    const e = err as ExecError;
    const rawMsg = `${e?.stderr ?? ''} ${e?.message ?? ''}`.trim() || String(err);
    if (isWindowNotFoundError(rawMsg)) {
      this.windowCache.delete(paneId);
      return new Error(`Kitty window not found: ${paneId} (${rawMsg})`);
    }
    return new Error(rawMsg);
  }

  public async captureWindow(paneId: string, lines = 300): Promise<CaptureResult> {
    const { socketPath, windowId } = await this.resolveTarget(paneId);
    const n = clampCaptureLines(lines);
    try {
      const raw = await this.runner.execKitty(
        [
          '@',
          '--to',
          `unix:${socketPath}`,
          'get-text',
          '--match',
          `id:${windowId}`,
          '--extent=all',
          '--ansi',
        ],
        DEFAULT_CAPTURE_TIMEOUT_MS
      );
      const ansi = tailLines(raw, n);
      return {
        ansi,
        plain: stripAnsi(ansi),
      };
    } catch (err) {
      throw this.wrapKittyError(paneId, err);
    }
  }

  private async fetchScreenText(socketPath: string, windowId: number): Promise<string> {
    try {
      return await this.runner.execKitty(
        [
          '@',
          '--to',
          `unix:${socketPath}`,
          'get-text',
          '--match',
          `id:${windowId}`,
          '--extent=screen',
          '--ansi',
          '--add-cursor',
        ],
        DEFAULT_CAPTURE_TIMEOUT_MS
      );
    } catch (err) {
      const e = err as ExecError;
      const msg = `${e?.stderr ?? ''} ${e?.message ?? ''}`;
      if (/add-cursor|unknown option|unrecognized/i.test(msg)) {
        return this.runner.execKitty(
          [
            '@',
            '--to',
            `unix:${socketPath}`,
            'get-text',
            '--match',
            `id:${windowId}`,
            '--extent=screen',
            '--ansi',
          ],
          DEFAULT_CAPTURE_TIMEOUT_MS
        );
      }
      throw err;
    }
  }

  public async captureWindowFrame(paneId: string, historyLines = 400): Promise<PaneFrameResult> {
    const target = await this.resolveTarget(paneId);
    let cached = target.cached;

    // Populate width/height/inAlternateScreen on cache miss (best-effort)
    if (!cached) {
      try {
        const lsRaw = await this.runner.execKitty(
          ['@', '--to', `unix:${target.socketPath}`, 'ls', '--match', `id:${target.windowId}`],
          DEFAULT_LS_TIMEOUT_MS
        );
        const parsed = JSON.parse(lsRaw) as RawKittyOsWindowJson[];
        for (const osWin of Array.isArray(parsed) ? parsed : []) {
          for (const tab of Array.isArray(osWin?.tabs) ? (osWin.tabs as RawKittyTabJson[]) : []) {
            for (const win of Array.isArray(tab?.windows) ? (tab.windows as RawKittyWindowJson[]) : []) {
              if (toPositiveInt(win?.id, 0) === target.windowId) {
                const winCmd = toStringArray(win?.cmdline);
                const fgRawList = Array.isArray(win?.foreground_processes)
                  ? (win.foreground_processes as RawKittyForegroundProcess[])
                  : [];
                const isAgentTui =
                  matchAgentName(winCmd) !== null ||
                  fgRawList.some((fg) => matchAgentName(toStringArray(fg?.cmdline)) !== null);
                cached = {
                  socketPath: target.socketPath,
                  kittyPid: target.kittyPid,
                  windowId: target.windowId,
                  width: Math.max(1, toPositiveInt(win?.columns, 80)),
                  height: Math.max(1, toPositiveInt(win?.lines, 24)),
                  inAlternateScreen:
                    typeof win?.in_alternate_screen === 'boolean'
                      ? win.in_alternate_screen
                      : undefined,
                  isAgentTui,
                };
                this.windowCache.set(paneId, cached);
              }
            }
          }
        }
      } catch {
        // Non-fatal: fall back to 80x24 defaults
      }
    }

    const width = Math.max(20, cached?.width ?? 80);
    const height = Math.max(5, cached?.height ?? 24);
    const clampedHistory = historyLines <= 0 ? 0 : clampCaptureLines(historyLines);
    // Skip redundant `--extent=all` capture when Kitty explicitly reports alternate screen
    const skipAllExtent = cached?.inAlternateScreen === true;

    let rawScreen = '';
    let rawAll: string | null = null;
    try {
      if (clampedHistory > 0 && !skipAllExtent) {
        const [screenOut, allOut] = await Promise.all([
          this.fetchScreenText(target.socketPath, target.windowId),
          this.runner
            .execKitty(
              [
                '@',
                '--to',
                `unix:${target.socketPath}`,
                'get-text',
                '--match',
                `id:${target.windowId}`,
                '--extent=all',
                '--ansi',
              ],
              DEFAULT_CAPTURE_TIMEOUT_MS
            )
            .catch(() => null),
        ]);
        rawScreen = screenOut;
        rawAll = allOut;
      } else {
        rawScreen = await this.fetchScreenText(target.socketPath, target.windowId);
      }
    } catch (err) {
      throw this.wrapKittyError(paneId, err);
    }

    const parsedCursor = parseAndStripKittyCursorTrailer(rawScreen, width, height);
    const screenAnsi = parsedCursor.screenAnsi;

    let cursorX: number;
    let cursorY: number;
    let cursorVisible: boolean;
    if (parsedCursor.hasCursor) {
      cursorX = parsedCursor.cursorX;
      cursorY = parsedCursor.cursorY;
      cursorVisible = parsedCursor.cursorVisible;
    } else {
      const inferred = inferCursorFromScreen(screenAnsi, width, height);
      cursorX = inferred.cursorX;
      cursorY = inferred.cursorY;
      cursorVisible = true;
    }

    const historyInfo =
      rawAll !== null
        ? extractHistoryAnsiFromAll(rawAll, screenAnsi, clampedHistory)
        : {
            historyAnsi: '',
            allLineCount: 0,
            screenLineCount: splitLinesWithoutTrailingSentinel(screenAnsi).length,
            hasScrollback: false,
          };

    const plainScreen = stripAnsi(screenAnsi);
    const hasTuiBoxOrChrome = TUI_BOX_OR_CHROME_RE.test(plainScreen);

    let alternateOn: boolean;
    if (historyInfo.hasScrollback) {
      alternateOn = false;
    } else if (cached?.inAlternateScreen === true) {
      alternateOn = true;
    } else if (hasTuiBoxOrChrome) {
      alternateOn = true;
    } else if (cached?.inAlternateScreen === false) {
      alternateOn = false;
    } else {
      alternateOn =
        rawAll !== null &&
        historyInfo.screenLineCount > 0 &&
        historyInfo.allLineCount === historyInfo.screenLineCount;
    }

    // Kitty `ls` does not expose DEC 1000/1006 mouse-tracking flags, so infer SGR mouse support
    // when an alt-screen AI agent TUI (`agy`/`claude`/`codex`/etc.) is detected; otherwise
    // wheel scrolling would degrade to Up/Down arrow keys cycling input history.
    const inferredAgentMouse =
      alternateOn &&
      (cached?.isAgentTui === true ||
        AGENT_TUI_SCREEN_HINT_RE.test(plainScreen) ||
        (hasTuiBoxOrChrome && AGENT_TUI_PROMPT_LINE_RE.test(plainScreen)));

    return {
      width,
      height,
      cursorX,
      cursorY,
      cursorVisible,
      alternateOn,
      mouseEnabled: inferredAgentMouse,
      mouseSgr: inferredAgentMouse,
      historyAnsi: alternateOn ? '' : historyInfo.historyAnsi,
      screenAnsi,
    };
  }

  public async sendRawInput(paneId: string, data: string): Promise<void> {
    const { socketPath, windowId } = await this.resolveTarget(paneId);
    if (!data) return;
    try {
      await this.runner.runKittyWithStdin(
        [
          '@',
          '--to',
          `unix:${socketPath}`,
          'send-text',
          '--match',
          `id:${windowId}`,
          '--stdin',
        ],
        data,
        DEFAULT_STDIN_TIMEOUT_MS
      );
    } catch (err) {
      throw this.wrapKittyError(paneId, err);
    }
  }

  public async sendRawInputAndCapture(
    paneId: string,
    data: string,
    historyLines = 400
  ): Promise<PaneFrameResult> {
    if (data) {
      await this.sendRawInput(paneId, data);
      await delay(18);
    }
    return this.captureWindowFrame(paneId, historyLines);
  }

  public async pasteText(paneId: string, text: string): Promise<void> {
    const { socketPath, windowId } = await this.resolveTarget(paneId);
    const normalized = normalizePasteForTmux(text);
    if (!normalized) return;

    const bracketed = `\x1b[200~${normalized}\x1b[201~`;
    try {
      await this.runner.runKittyWithStdin(
        [
          '@',
          '--to',
          `unix:${socketPath}`,
          'send-text',
          '--match',
          `id:${windowId}`,
          '--stdin',
        ],
        bracketed,
        DEFAULT_STDIN_TIMEOUT_MS
      );
    } catch (err) {
      throw this.wrapKittyError(paneId, err);
    }
  }

  public async pasteTextAndCapture(
    paneId: string,
    text: string,
    historyLines = 400
  ): Promise<PaneFrameResult> {
    const normalized = normalizePasteForTmux(text);
    if (normalized) {
      await this.pasteText(paneId, normalized);
      await delay(25);
    }
    return this.captureWindowFrame(paneId, historyLines);
  }

  public async sendText(paneId: string, text: string, submit = true): Promise<void> {
    await this.resolveTarget(paneId);
    const normalized = text.replace(/\r\n/g, '\n');

    if (normalized.length > 0) {
      const hasLineBreak = normalized.includes('\n') || normalized.includes('\r');
      if (hasLineBreak || shouldUseAtomicPaste(normalized, { allowBareLineBreak: true })) {
        await this.pasteText(paneId, normalized);
      } else {
        await this.sendRawInput(paneId, normalized);
      }
    }

    if (submit) {
      if (this.submitDelayMs > 0) {
        await delay(this.submitDelayMs);
      }
      await this.sendRawInput(paneId, '\r');
    }
  }

  public async sendKey(paneId: string, tmuxKey: string): Promise<void> {
    await this.resolveTarget(paneId);
    const seq = translateTmuxKeyToBytes(tmuxKey);
    await this.sendRawInput(paneId, seq);
  }

  private terminateTrackedXclip(): void {
    if (this.lastXclipPgid === null) return;
    const pgid = this.lastXclipPgid;
    this.lastXclipPgid = null;
    try {
      process.kill(-pgid, 'SIGTERM');
    } catch {
      // Already exited when another clipboard owner replaced it
    }
  }

  private probeXclipTargets(expectedMime: string, timeoutMs = 600): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        const child = spawn('xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], {
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        let out = '';
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        };
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(false);
        }, timeoutMs);
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        child.on('error', () => finish(false));
        child.on('close', (code) => {
          finish(code === 0 && out.includes(expectedMime));
        });
      } catch {
        resolve(false);
      }
    });
  }

  private async defaultLoadClipboardImage(filePath: string, safeMime: string): Promise<boolean> {
    if (!process.env.DISPLAY) return false;
    this.terminateTrackedXclip();
    const loadedPgid = await new Promise<number | null>((resolve) => {
      try {
        const child = spawn('xclip', ['-selection', 'clipboard', '-t', safeMime, '-i', filePath], {
          stdio: 'ignore',
          detached: true,
        });
        const pid = child.pid ?? null;
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok ? pid : null);
        };
        const timer = setTimeout(() => {
          if (pid) {
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              // ignore
            }
          }
          finish(false);
        }, 1500);
        child.on('error', () => finish(false));
        child.on('exit', (code) => finish(code === 0));
        child.unref();
      } catch {
        resolve(null);
      }
    });

    if (loadedPgid === null) return false;
    this.lastXclipPgid = loadedPgid;
    await delay(35);
    const healthy = await this.probeXclipTargets(safeMime, 600);
    if (healthy) {
      return true;
    }
    this.terminateTrackedXclip();
    return false;
  }

  public async pasteImage(
    paneId: string,
    imageBytes: Buffer,
    mimeType: string
  ): Promise<PasteImageResult> {
    await this.resolveTarget(paneId);

    const extMap: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
    };
    const safeMime = extMap[mimeType] ? mimeType : 'image/png';
    const ext = extMap[safeMime] ?? 'png';

    const dir = '/tmp/am-paste';
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(
      dir,
      `img-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`
    );
    await fs.writeFile(filePath, imageBytes, { mode: 0o600 });

    if (imageBytes.length <= XCLIP_SAFE_MAX_BYTES) {
      const loaded = this.runner.loadClipboardImage
        ? await this.runner.loadClipboardImage(filePath, safeMime)
        : await this.defaultLoadClipboardImage(filePath, safeMime);
      if (loaded) {
        await this.sendRawInput(paneId, '\x16');
        return { mode: 'clipboard', path: filePath };
      }
    }

    await this.pasteText(paneId, `${filePath} `);
    return { mode: 'path', path: filePath };
  }

  public async closeWindow(paneId: string): Promise<void> {
    const { socketPath, windowId } = await this.resolveTarget(paneId);
    try {
      await this.runner.execKitty(
        [
          '@',
          '--to',
          `unix:${socketPath}`,
          'close-window',
          '--match',
          `id:${windowId}`,
        ],
        DEFAULT_ACTION_TIMEOUT_MS
      );
      this.windowCache.delete(paneId);
    } catch (err) {
      throw this.wrapKittyError(paneId, err);
    }
  }

  public async dispose(): Promise<void> {
    this.terminateTrackedXclip();
    this.windowCache.clear();
    this.socketByKittyPid.clear();
    this.managedPids.clear();
    this.activeSocketKittyPids.clear();
  }
}

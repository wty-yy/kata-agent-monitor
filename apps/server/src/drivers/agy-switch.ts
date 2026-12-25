import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AGY_VARIANT_NAME_RE,
  type AgyVariantInfo,
  type HostAgyVariantsResponse,
  type PaneActivityStatus,
  type SwitchAgyErrorCode,
  type SwitchAgyResponse,
} from '@agent-monitor/shared';
import {
  extractAgyVariantFromArgv,
  extractConversationId,
  isAgyProcessArgv,
  normalizeAgyVariantName,
  readProcAgyEnviron,
} from '../enrichment/agent-detector.js';
import { delay, shellQuote, validateTmuxPaneId } from './tmux-parser.js';

const execFileAsync = promisify(execFile);

export const AGY_VARIANTS_CACHE_TTL_MS = 60_000;

const PRESENCE_LOCK_REGEX =
  /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const SHORT_RESUME_REGEX = /(?:^|\s)-r(?:=|\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

const SHELL_COMMAND_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ash',
  'ksh',
  'tcsh',
  'csh',
]);

const SCRIPT_RUNNER_NAMES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'node',
  'nodejs',
  'bun',
  'deno',
  'python',
  'python3',
]);

const SAFE_VALUE_FLAGS = new Set([
  '--model',
  '--effort',
  '--mode',
  '--agent',
  '--project',
  '--add-dir',
]);

const SAFE_BOOL_OR_OPT_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--sandbox',
  '--no-server',
  '--server',
  '--remote-agent',
  '--remote-control',
]);

const STRIP_VALUE_FLAGS = new Set(['--conversation', '--resume', '-r']);
const STRIP_BOOL_FLAGS = new Set(['--continue', '-c']);

export class AgySwitchError extends Error {
  public readonly statusCode: number;
  public readonly code?: SwitchAgyErrorCode | 'EXIT_TIMEOUT';
  public readonly extra?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode: number,
    code?: SwitchAgyErrorCode | 'EXIT_TIMEOUT',
    extra?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AgySwitchError';
    this.statusCode = statusCode;
    this.code = code;
    this.extra = extra;
  }
}

export interface LivePaneAgyInspection {
  panePid: number;
  paneDead: boolean;
  currentCommand: string;
  currentPath: string;
  agyPid: number | null;
  isDirectExec: boolean;
  currentVariant: string | null;
  conversationId: string | null;
  cwd: string;
  argv: string[];
  shellPathEnv: string | null;
}

export interface PaneExitPollState {
  agyAlive: boolean;
  paneDead: boolean;
  currentCommand: string;
}

export interface AgySwitchTransport {
  inspectPane(): Promise<LivePaneAgyInspection>;
  getRemainOnExit(): Promise<string | null>;
  setRemainOnExit(value: string | null): Promise<void>;
  sendEscapeAndDoubleCtrlC(): Promise<void>;
  sendDoubleCtrlC(): Promise<void>;
  sendSigTerm(pid: number): Promise<void>;
  waitForExit(
    agyPid: number,
    isDirectExec: boolean,
    timeoutMs: number,
    pollIntervalMs: number
  ): Promise<{ exited: boolean; state: PaneExitPollState }>;
  launchInShell(commandLine: string): Promise<void>;
  respawnPane(cwd: string, binaryPath: string, args: string[]): Promise<void>;
}

export interface AgySwitchTimings {
  escapeToCtrlCMs?: number;
  doubleCtrlCGapMs?: number;
  pollIntervalMs?: number;
  firstWaitMs?: number;
  retryWaitMs?: number;
  sigTermWaitMs?: number;
  postExitSettleMs?: number;
  clearLineToLaunchMs?: number;
  postLaunchRefreshDelayMs?: number;
}

export interface ExecuteAgySwitchOptions {
  paneKey: string;
  targetVariant: AgyVariantInfo;
  isLocal: boolean;
  fallbackConversationId?: string | null;
  fallbackVariant?: string | null;
  paneStatus?: PaneActivityStatus;
  hasActiveGoal?: boolean;
  force?: boolean;
  allowNewSession?: boolean;
  timings?: AgySwitchTimings;
}

export interface ExecuteAgySwitchResult {
  noop: boolean;
  response: SwitchAgyResponse;
}

export interface DiscoverLocalAgyVariantsOptions {
  homeDir?: string;
  searchDirs?: string[];
  labelsPath?: string;
  includeProcessPath?: boolean;
}

export function isShellCommand(rawCommand: string): boolean {
  const firstToken = rawCommand.trim().split(/\s+/)[0] ?? '';
  if (!firstToken) return false;
  const base = path.posix.basename(firstToken).replace(/^-+/, '').toLowerCase();
  return SHELL_COMMAND_NAMES.has(base);
}

export function agyVariantSortNumber(name: string): number {
  if (name === 'agy') return 1;
  const m = name.match(/^agy(\d+)$/);
  if (!m) return Number.MAX_SAFE_INTEGER;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

export function compareAgyVariantNames(a: string, b: string): number {
  const diff = agyVariantSortNumber(a) - agyVariantSortNumber(b);
  if (diff !== 0) return diff;
  return a.localeCompare(b);
}

/**
 * Parses `~/.config/antigravity/account-labels.env` (`agy1=...`, `agy2=...`, `agy3=...`).
 * Maps `agy1` and `agy` to `'agy'`, and `agyN` to `'agyN'`.
 */
export function parseAccountLabelsEnv(content: string): Record<string, string> {
  const labels: Record<string, string> = {};
  if (!content) return labels;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.replace(/^export\s+/, '');
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;

    const rawKey = withoutExport.slice(0, eq).trim();
    const normKey = normalizeAgyVariantName(rawKey);
    if (!normKey) continue;

    let rawVal = withoutExport.slice(eq + 1).trim();
    const doubleQuoted = rawVal.match(/^"([^"]*)"(?:\s+#.*)?$/);
    const singleQuoted = !doubleQuoted ? rawVal.match(/^'([^']*)'(?:\s+#.*)?$/) : null;
    if (doubleQuoted) {
      rawVal = doubleQuoted[1];
    } else if (singleQuoted) {
      rawVal = singleQuoted[1];
    } else {
      const commentIdx = rawVal.indexOf(' #');
      if (commentIdx >= 0) {
        rawVal = rawVal.slice(0, commentIdx).trim();
      }
    }

    const cleanedVal = rawVal.trim();
    if (cleanedVal) {
      labels[normKey] = cleanedVal;
    }
  }

  return labels;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isSymlinkPath(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Discovers installed `agy` / `agy2` / `agy3` / ... variants on the local host.
 * Explicitly scans `~/.local/bin`, `/usr/local/bin`, `~/bin` first (independent of PATH).
 */
export function discoverLocalAgyVariants(
  options?: DiscoverLocalAgyVariantsOptions
): AgyVariantInfo[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const labelsPath =
    options?.labelsPath ?? path.join(homeDir, '.config', 'antigravity', 'account-labels.env');

  let labels: Record<string, string> = {};
  try {
    if (fs.existsSync(labelsPath)) {
      labels = parseAccountLabelsEnv(fs.readFileSync(labelsPath, 'utf8'));
    }
  } catch {
    labels = {};
  }

  const dirsToScan: string[] = [];
  const seenDirs = new Set<string>();
  const addDir = (dir: string | undefined) => {
    if (!dir) return;
    const cleaned = dir.trim();
    if (!cleaned) return;
    const resolved = path.resolve(cleaned);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);
    dirsToScan.push(resolved);
  };

  if (options?.searchDirs) {
    for (const d of options.searchDirs) addDir(d);
  } else {
    addDir(path.join(homeDir, '.local', 'bin'));
    addDir('/usr/local/bin');
    addDir(path.join(homeDir, 'bin'));
    if (options?.includeProcessPath !== false && process.env.PATH) {
      for (const p of process.env.PATH.split(path.delimiter)) {
        addDir(p);
      }
    }
  }

  const byName = new Map<string, AgyVariantInfo>();

  for (const dir of dirsToScan) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }

    for (const name of entries) {
      if (!AGY_VARIANT_NAME_RE.test(name)) continue;
      if (byName.has(name)) continue;

      const binaryPath = path.join(dir, name);
      if (!isExecutableFile(binaryPath)) continue;

      const sharesConversations =
        name === 'agy'
          ? true
          : isSymlinkPath(
              path.join(homeDir, `.${name}-home`, '.gemini', 'antigravity-cli', 'conversations')
            ) || isExecutableFile(path.join(dir, 'agy-profile'));

      byName.set(name, {
        name,
        binaryPath,
        label: labels[name] ?? null,
        sharesConversations,
      });
    }
  }

  return Array.from(byName.values()).sort((a, b) => compareAgyVariantNames(a.name, b.name));
}

const REMOTE_DISCOVER_VARIANTS_PY = [
  'import json, os, re',
  'home = os.path.expanduser("~")',
  'VAR_RE = re.compile(r"^agy([2-9]|[1-9]\\d+)?$")',
  'labels = {}',
  'lpath = os.path.join(home, ".config", "antigravity", "account-labels.env")',
  'if os.path.isfile(lpath):',
  '  try:',
  '    for raw in open(lpath, "r", encoding="utf-8", errors="ignore"):',
  '      s = raw.strip()',
  '      if not s or s.startswith("#"): continue',
  '      if s.startswith("export "): s = s[7:].strip()',
  '      if "=" not in s: continue',
  '      k, v = s.split("=", 1)',
  '      k = k.strip().lower()',
  '      if k in ("agy1", "default"): k = "agy"',
  '      if not VAR_RE.match(k): continue',
  '      v = v.strip()',
  '      qm = re.match(r"^\\"([^\\"]*)\\"(?:\\s+#.*)?$", v) or re.match(r"^\'([^\']*)\'(?:\\s+#.*)?$", v)',
  '      if qm: v = qm.group(1)',
  '      elif " #" in v: v = v.split(" #", 1)[0].strip()',
  '      v = v.strip()',
  '      if v: labels[k] = v',
  '  except Exception: pass',
  'search = [os.path.join(home, ".local", "bin"), "/usr/local/bin", os.path.join(home, "bin")]',
  'for p in os.environ.get("PATH", "").split(":"):',
  '  if p and p not in search: search.append(p)',
  'seen_dirs = set()',
  'found = {}',
  'for d in search:',
  '  try: rd = os.path.realpath(d)',
  '  except Exception: rd = d',
  '  if rd in seen_dirs or not os.path.isdir(d): continue',
  '  seen_dirs.add(rd)',
  '  try: names = os.listdir(d)',
  '  except Exception: continue',
  '  for nm in names:',
  '    if not VAR_RE.match(nm) or nm in found: continue',
  '    fp = os.path.join(d, nm)',
  '    if not (os.path.isfile(fp) and os.access(fp, os.X_OK)): continue',
  '    if nm == "agy":',
  '      shares = True',
  '    else:',
  '      conv_link = os.path.join(home, f".{nm}-home", ".gemini", "antigravity-cli", "conversations")',
  '      prof_bin = os.path.join(d, "agy-profile")',
  '      shares = os.path.islink(conv_link) or (os.path.isfile(prof_bin) and os.access(prof_bin, os.X_OK))',
  '    found[nm] = {"name": nm, "binaryPath": fp, "label": labels.get(nm), "sharesConversations": bool(shares)}',
  'print(json.dumps(list(found.values()), ensure_ascii=False))',
].join('\n');

export async function discoverRemoteAgyVariants(
  execRemote: (cmd: string, timeoutMs?: number) => Promise<string>
): Promise<AgyVariantInfo[]> {
  const cmd = `python3 -c ${shellQuote(REMOTE_DISCOVER_VARIANTS_PY)}`;
  const stdout = await execRemote(cmd, 8000);
  const parsed = JSON.parse(stdout) as unknown;
  if (!Array.isArray(parsed)) return [];

  const valid: AgyVariantInfo[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const binaryPath = typeof rec.binaryPath === 'string' ? rec.binaryPath.trim() : '';
    if (!AGY_VARIANT_NAME_RE.test(name) || !binaryPath) continue;
    valid.push({
      name,
      binaryPath,
      label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : null,
      sharesConversations: Boolean(rec.sharesConversations),
    });
  }

  return valid.sort((a, b) => compareAgyVariantNames(a.name, b.name));
}

/**
 * Unwraps leading `env ...`, script runners (`bash /path/agy`), and `agy-profile <name>`,
 * returning only the CLI flags/args passed to `agy`.
 */
export function unwrapAgyCliArgs(rawArgv: readonly string[]): string[] {
  if (rawArgv.length === 0) return [];
  let idx = 0;

  const firstBase = path.posix.basename((rawArgv[0] ?? '').replace(/\\/g, '/')).toLowerCase();
  if (firstBase === 'env') {
    idx = 1;
    while (idx < rawArgv.length) {
      const tok = rawArgv[idx] ?? '';
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1;
        continue;
      }
      break;
    }
  }
  if (idx >= rawArgv.length) return [];

  const exeBase = path.posix.basename((rawArgv[idx] ?? '').replace(/\\/g, '/')).replace(/^-+/, '').toLowerCase();
  if (SCRIPT_RUNNER_NAMES.has(exeBase)) {
    idx += 1;
    while (idx < rawArgv.length) {
      const tok = rawArgv[idx] ?? '';
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok.startsWith('-')) {
        idx += 1;
        continue;
      }
      break;
    }
  }
  if (idx >= rawArgv.length) return [];

  const scriptBase = path.posix.basename((rawArgv[idx] ?? '').replace(/\\/g, '/')).toLowerCase();
  idx += 1;
  if (scriptBase === 'agy-profile' && idx < rawArgv.length) {
    // Skip the profile name argument (e.g. `agy-profile agy2 --model ...`)
    idx += 1;
  }

  return rawArgv.slice(idx);
}

/**
 * Extracts safe CLI flags to preserve across an account switch while stripping
 * conversation selection flags (`--conversation`, `--resume`, `-r`, `--continue`, `-c`).
 */
export function extractPreservedAgyFlags(rawArgv: readonly string[]): string[] {
  const args = unwrapAgyCliArgs(rawArgv);
  const preserved: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const tok = args[i] ?? '';
    if (!tok || tok === '--') break;
    if (/[\0\r\n]/.test(tok)) continue;

    const eqIdx = tok.indexOf('=');
    const flagName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
    const hasInlineValue = eqIdx >= 0;

    if (STRIP_VALUE_FLAGS.has(flagName)) {
      if (!hasInlineValue && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }

    if (STRIP_BOOL_FLAGS.has(flagName)) {
      continue;
    }

    if (SAFE_VALUE_FLAGS.has(flagName)) {
      if (hasInlineValue) {
        const val = tok.slice(eqIdx + 1);
        if (!/[\0\r\n]/.test(val)) {
          preserved.push(tok);
        }
      } else if (i + 1 < args.length) {
        const val = args[i + 1] ?? '';
        if (!/[\0\r\n]/.test(val)) {
          preserved.push(flagName, val);
        }
        i += 1;
      }
      continue;
    }

    if (SAFE_BOOL_OR_OPT_FLAGS.has(flagName)) {
      if (hasInlineValue) {
        const val = tok.slice(eqIdx + 1);
        if (!/[\0\r\n]/.test(val)) {
          preserved.push(tok);
        }
      } else {
        preserved.push(flagName);
      }
      continue;
    }
  }

  return preserved;
}

export function buildAgyLaunchArgs(
  conversationId: string | null,
  preservedFlags: readonly string[]
): string[] {
  const args: string[] = [];
  if (conversationId) {
    args.push(`--conversation=${conversationId}`);
  }
  for (const flag of preservedFlags) {
    args.push(flag);
  }
  return args;
}

export function resolveShellLaunchCommand(
  targetVariant: AgyVariantInfo,
  shellPathEnv: string | null,
  isLocal: boolean
): string {
  if (!shellPathEnv) return targetVariant.binaryPath;

  const entries = shellPathEnv
    .split(':')
    .map((d) => d.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (entries.length === 0) return targetVariant.binaryPath;

  const targetDir = path.posix.dirname(targetVariant.binaryPath).replace(/\/+$/, '');
  if (isLocal) {
    const resolvedTarget = path.resolve(targetVariant.binaryPath);
    for (const dir of entries) {
      const candidate = path.join(dir, targetVariant.name);
      if (isExecutableFile(candidate)) {
        return path.resolve(candidate) === resolvedTarget
          ? targetVariant.name
          : targetVariant.binaryPath;
      }
    }
    return targetVariant.binaryPath;
  }

  return entries.includes(targetDir) ? targetVariant.name : targetVariant.binaryPath;
}

export function formatShellLaunchCommand(
  targetCmd: string,
  args: readonly string[]
): string {
  const quoteToken = (tok: string): string =>
    /^[A-Za-z0-9._/@:=+-]+$/.test(tok) ? tok : shellQuote(tok);
  return [quoteToken(targetCmd), ...args.map(quoteToken)].join(' ');
}

function extractConversationIdFromArgv(argv: readonly string[]): string | null {
  const joined = argv.join(' ');
  const primary = extractConversationId(joined);
  if (primary) return primary;
  const shortMatch = joined.match(SHORT_RESUME_REGEX);
  return shortMatch ? shortMatch[1].toLowerCase() : null;
}

function readLocalProcCmdlineArgs(pid: number, procRoot = '/proc'): string[] {
  try {
    const buf = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'));
    if (buf.length === 0) return [];
    return buf
      .toString('utf8')
      .split('\0')
      .filter((tok) => tok.length > 0);
  } catch {
    return [];
  }
}

function readLocalProcChildren(pid: number, procRoot = '/proc'): number[] {
  const children: number[] = [];
  try {
    const taskDir = path.join(procRoot, String(pid), 'task');
    for (const tid of fs.readdirSync(taskDir)) {
      try {
        const raw = fs.readFileSync(path.join(taskDir, tid, 'children'), 'utf8').trim();
        if (!raw) continue;
        for (const tok of raw.split(/\s+/)) {
          const cp = Number.parseInt(tok, 10);
          if (Number.isFinite(cp) && cp > 0) children.push(cp);
        }
      } catch {
        // Ignore vanished thread
      }
    }
  } catch {
    // Ignore vanished process
  }
  return children;
}

function readLocalPresenceLockConvId(pid: number, procRoot = '/proc'): string | null {
  try {
    const fdDir = path.join(procRoot, String(pid), 'fd');
    for (const fd of fs.readdirSync(fdDir)) {
      try {
        const target = fs.readlinkSync(path.join(fdDir, fd));
        const m = target.match(PRESENCE_LOCK_REGEX);
        if (m) return m[1].toLowerCase();
      } catch {
        // Ignore closed fd
      }
    }
  } catch {
    // Ignore inaccessible fd dir
  }
  return null;
}

export function isLocalPidAlive(pid: number, procRoot = '/proc'): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const lastParen = raw.lastIndexOf(')');
    if (lastParen < 0) return true;
    const state = raw.slice(lastParen + 1).trim().split(/\s+/)[0] ?? '';
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

/**
 * Inspects a local tmux pane's live process tree in `/proc` without mutating anything.
 */
export function inspectLocalPaneProcTree(
  paneMeta: { panePid: number; paneDead: boolean; currentCommand: string; currentPath: string },
  procRoot = '/proc'
): LivePaneAgyInspection {
  const { panePid, paneDead, currentCommand, currentPath } = paneMeta;
  const shellPathEnv = panePid > 0 ? readProcAgyEnviron(panePid, procRoot).pathEnv : null;

  let agyPid: number | null = null;
  let agyArgv: string[] = [];
  let presenceConvId: string | null = null;
  let envVariant: string | null = null;
  let sawDefaultHome = false;

  if (panePid > 0 && !paneDead) {
    const visited = new Set<number>();
    const queue: Array<{ pid: number; depth: number }> = [{ pid: panePid, depth: 0 }];

    while (queue.length > 0 && visited.size < 48) {
      const cur = queue.shift()!;
      if (visited.has(cur.pid)) continue;
      visited.add(cur.pid);

      const argv = readLocalProcCmdlineArgs(cur.pid, procRoot);
      const fdConvId = readLocalPresenceLockConvId(cur.pid, procRoot);
      const looksAgy = fdConvId !== null || isAgyProcessArgv(argv);

      if (looksAgy) {
        if (agyPid === null) {
          agyPid = cur.pid;
          agyArgv = argv;
        }
        if (fdConvId && !presenceConvId) {
          presenceConvId = fdConvId;
        }
        if (!envVariant) {
          const envInfo = readProcAgyEnviron(cur.pid, procRoot);
          if (envInfo.variant && envInfo.variant !== 'agy') {
            envVariant = envInfo.variant;
          } else if (envInfo.variant === 'agy' || envInfo.hasHomeOrProfile) {
            sawDefaultHome = true;
          }
        }
      }

      if (cur.depth < 5) {
        for (const childPid of readLocalProcChildren(cur.pid, procRoot)) {
          if (!visited.has(childPid)) {
            queue.push({ pid: childPid, depth: cur.depth + 1 });
          }
        }
      }
    }
  }

  let cwd = currentPath;
  const cwdPid = agyPid ?? (panePid > 0 ? panePid : null);
  if (cwdPid !== null) {
    try {
      const link = fs.readlinkSync(path.join(procRoot, String(cwdPid), 'cwd'));
      if (link) cwd = link;
    } catch {
      // Fall back to tmux pane_current_path
    }
  }

  let currentVariant: string | null = null;
  if (envVariant) {
    currentVariant = envVariant;
  } else if (agyPid !== null) {
    const fromArgv = extractAgyVariantFromArgv(agyArgv);
    currentVariant = fromArgv && fromArgv !== 'agy' ? fromArgv : sawDefaultHome ? 'agy' : (fromArgv ?? 'agy');
  }

  const conversationId = presenceConvId ?? extractConversationIdFromArgv(agyArgv);

  return {
    panePid,
    paneDead,
    currentCommand,
    currentPath,
    agyPid,
    isDirectExec: agyPid !== null && agyPid === panePid,
    currentVariant,
    conversationId,
    cwd,
    argv: agyArgv,
    shellPathEnv,
  };
}

export interface LocalTmuxTransportOptions {
  rawPaneId: string;
  socketName?: string;
  procRoot?: string;
  timings?: AgySwitchTimings;
}

export function createLocalAgySwitchTransport(
  options: LocalTmuxTransportOptions
): AgySwitchTransport {
  const { rawPaneId, socketName, procRoot = '/proc', timings } = options;
  validateTmuxPaneId(rawPaneId);

  const escapeToCtrlCMs = timings?.escapeToCtrlCMs ?? 100;
  const doubleCtrlCGapMs = timings?.doubleCtrlCGapMs ?? 220;
  const clearLineToLaunchMs = timings?.clearLineToLaunchMs ?? 40;

  const execTmux = async (args: string[], timeoutMs = 5000): Promise<string> => {
    const fullArgs = socketName ? ['-L', socketName, ...args] : args;
    const { stdout } = await execFileAsync('tmux', fullArgs, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    });
    return stdout;
  };

  const readTmuxPaneStatus = async (): Promise<{
    panePid: number;
    paneDead: boolean;
    currentCommand: string;
    currentPath: string;
  }> => {
    const out = await execTmux(
      [
        'display-message',
        '-p',
        '-t',
        rawPaneId,
        '#{pane_pid}\t#{pane_dead}\t#{pane_current_command}\t#{pane_current_path}',
      ],
      4000
    );
    const parts = out.replace(/\r?\n$/, '').split('\t');
    return {
      panePid: Number.parseInt(parts[0] ?? '0', 10) || 0,
      paneDead: parts[1] === '1',
      currentCommand: parts[2] ?? '',
      currentPath: parts[3] ?? '',
    };
  };

  return {
    async inspectPane(): Promise<LivePaneAgyInspection> {
      const meta = await readTmuxPaneStatus();
      return inspectLocalPaneProcTree(meta, procRoot);
    },

    async getRemainOnExit(): Promise<string | null> {
      try {
        const out = (await execTmux(['show-options', '-p', '-v', '-t', rawPaneId, 'remain-on-exit'], 4000)).trim();
        return out === 'on' || out === 'off' || out === 'failed' ? out : null;
      } catch {
        return null;
      }
    },

    async setRemainOnExit(value: string | null): Promise<void> {
      if (value === null) {
        await execTmux(['set-option', '-p', '-u', '-t', rawPaneId, 'remain-on-exit'], 4000);
      } else {
        await execTmux(['set-option', '-p', '-t', rawPaneId, 'remain-on-exit', value], 4000);
      }
    },

    async sendEscapeAndDoubleCtrlC(): Promise<void> {
      await execTmux(['send-keys', '-t', rawPaneId, 'Escape'], 4000);
      if (escapeToCtrlCMs > 0) await delay(escapeToCtrlCMs);
      await execTmux(['send-keys', '-t', rawPaneId, 'C-c'], 4000);
      if (doubleCtrlCGapMs > 0) await delay(doubleCtrlCGapMs);
      await execTmux(['send-keys', '-t', rawPaneId, 'C-c'], 4000);
    },

    async sendDoubleCtrlC(): Promise<void> {
      await execTmux(['send-keys', '-t', rawPaneId, 'C-c'], 4000);
      if (doubleCtrlCGapMs > 0) await delay(doubleCtrlCGapMs);
      await execTmux(['send-keys', '-t', rawPaneId, 'C-c'], 4000);
    },

    async sendSigTerm(pid: number): Promise<void> {
      if (!Number.isInteger(pid) || pid <= 0) return;
      try {
        process.kill(pid, 'SIGTERM');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ESRCH') {
          throw err;
        }
      }
    },

    async waitForExit(
      agyPid: number,
      isDirectExec: boolean,
      timeoutMs: number,
      pollIntervalMs: number
    ): Promise<{ exited: boolean; state: PaneExitPollState }> {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      let lastState: PaneExitPollState = {
        agyAlive: true,
        paneDead: false,
        currentCommand: '',
      };

      while (true) {
        const agyAlive = isLocalPidAlive(agyPid, procRoot);
        let paneDead = false;
        let currentCommand = '';
        try {
          const meta = await readTmuxPaneStatus();
          paneDead = meta.paneDead;
          currentCommand = meta.currentCommand;
        } catch {
          // Pane vanished unexpectedly
          return {
            exited: false,
            state: { agyAlive, paneDead: true, currentCommand: '' },
          };
        }

        lastState = { agyAlive, paneDead, currentCommand };

        const exited = isDirectExec
          ? !agyAlive && paneDead
          : !agyAlive && (paneDead || isShellCommand(currentCommand));
        if (exited) {
          return { exited: true, state: lastState };
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return { exited: false, state: lastState };
        }
        await delay(Math.min(Math.max(20, pollIntervalMs), remaining));
      }
    },

    async launchInShell(commandLine: string): Promise<void> {
      await execTmux(['send-keys', '-t', rawPaneId, 'C-u'], 4000);
      if (clearLineToLaunchMs > 0) await delay(clearLineToLaunchMs);
      await execTmux(['send-keys', '-t', rawPaneId, '-l', '--', commandLine], 5000);
      await execTmux(['send-keys', '-t', rawPaneId, 'Enter'], 4000);
    },

    async respawnPane(cwd: string, binaryPath: string, args: string[]): Promise<void> {
      const cmdArgs = ['respawn-pane', '-k', '-t', rawPaneId];
      if (cwd) {
        cmdArgs.push('-c', cwd);
      }
      cmdArgs.push('--', binaryPath, ...args);
      await execTmux(cmdArgs, 6000);
    },
  };
}

const REMOTE_INSPECT_PANE_PY = [
  'import json, os, re, subprocess, sys',
  'pane_id = sys.argv[1]',
  'out = subprocess.check_output(["tmux", "display-message", "-p", "-t", pane_id, "#{pane_pid}\\t#{pane_dead}\\t#{pane_current_command}\\t#{pane_current_path}"], text=True).rstrip("\\r\\n")',
  'parts = out.split("\\t")',
  'pane_pid = int(parts[0]) if len(parts) > 0 and parts[0].isdigit() else 0',
  'pane_dead = (len(parts) > 1 and parts[1] == "1")',
  'cur_cmd = parts[2] if len(parts) > 2 else ""',
  'cur_path = parts[3] if len(parts) > 3 else ""',
  'VAR_RE = re.compile(r"^agy([2-9]|[1-9]\\d+)?$")',
  'HOME_RE = re.compile(r"/\\.agy([2-9]|[1-9]\\d+)-home/?$")',
  'PRES_RE = re.compile(r"/presence/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.lock$", re.I)',
  'RUNNERS = {"sh","bash","zsh","dash","ksh","node","nodejs","bun","deno","python","python3"}',
  'def read_env(pid):',
  '  d = {}',
  '  try:',
  '    for kv in open(f"/proc/{pid}/environ", "rb").read().split(b"\\x00"):',
  '      if b"=" not in kv: continue',
  '      k, v = kv.split(b"=", 1)',
  '      ks = k.decode("utf-8", "ignore")',
  '      if ks in ("HOME", "SWITCH_AGY_PROFILE", "PATH"): d[ks] = v.decode("utf-8", "ignore")',
  '  except Exception: pass',
  '  return d',
  'def is_agy_argv(argv):',
  '  if not argv: return False',
  '  idx = 0',
  '  if os.path.basename(argv[0]).lower() == "env":',
  '    idx = 1',
  '    while idx < len(argv):',
  '      t = argv[idx]',
  '      if t == "--": idx += 1; break',
  '      if t.startswith("-") or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", t): idx += 1; continue',
  '      break',
  '  if idx >= len(argv): return False',
  '  def match_exe(tok):',
  '    b = os.path.basename(tok).lstrip("-").lower()',
  '    low = tok.lower()',
  '    return bool(VAR_RE.match(b) or re.match(r"^agy([2-9]|[1-9]\\d+)?\\.(?:m?js|cjs|sh|py)$", b) or b in ("antigravity-cli","agy-profile") or ("/antigravity-cli/" in low and "antigravity-app" not in low))',
  '  if match_exe(argv[idx]): return True',
  '  b0 = os.path.basename(argv[idx]).lstrip("-").lower()',
  '  if b0 in RUNNERS:',
  '    i = idx + 1',
  '    while i < len(argv):',
  '      t = argv[i]',
  '      if t in ("-c","-e","--eval") or re.match(r"^-[^-]*c", t): return False',
  '      if t == "--": i += 1; break',
  '      if t.startswith("-"): i += 1; continue',
  '      break',
  '    if i < len(argv): return match_exe(argv[i])',
  '  return False',
  'shell_path = read_env(pane_pid).get("PATH") if pane_pid > 0 else None',
  'agy_pid = None; agy_argv = []; pres_cid = None; env_var = None; saw_def = False',
  'if pane_pid > 0 and not pane_dead:',
  '  vis, q = set(), [(pane_pid, 0)]',
  '  while q and len(vis) < 48:',
  '    p, d = q.pop(0)',
  '    if p in vis: continue',
  '    vis.add(p)',
  '    argv = []',
  '    try: argv = [a.decode("utf-8", "ignore") for a in open(f"/proc/{p}/cmdline", "rb").read().split(b"\\x00") if a]',
  '    except Exception: pass',
  '    fd_cid = None',
  '    try:',
  '      for fd in os.listdir(f"/proc/{p}/fd"):',
  '        try:',
  '          m = PRES_RE.search(os.readlink(f"/proc/{p}/fd/{fd}"))',
  '          if m: fd_cid = m.group(1).lower(); break',
  '        except Exception: pass',
  '    except Exception: pass',
  '    if fd_cid or is_agy_argv(argv):',
  '      if agy_pid is None: agy_pid = p; agy_argv = argv',
  '      if fd_cid and not pres_cid: pres_cid = fd_cid',
  '      if not env_var:',
  '        ev = read_env(p)',
  '        prof = (ev.get("SWITCH_AGY_PROFILE") or "").strip().lower()',
  '        if prof in ("agy1", "default"): saw_def = True',
  '        elif prof and VAR_RE.match(prof): env_var = prof',
  '        elif "HOME" in ev:',
  '          hm = HOME_RE.search(ev["HOME"])',
  '          if hm: env_var = f"agy{hm.group(1)}"',
  '          else: saw_def = True',
  '    if d < 5:',
  '      try:',
  '        for tid in os.listdir(f"/proc/{p}/task"):',
  '          try:',
  '            for tok in open(f"/proc/{p}/task/{tid}/children").read().split():',
  '              cp = int(tok)',
  '              if cp > 0 and cp not in vis: q.append((cp, d + 1))',
  '          except Exception: pass',
  '      except Exception: pass',
  'cwd = cur_path',
  'cwd_pid = agy_pid or (pane_pid if pane_pid > 0 else None)',
  'if cwd_pid:',
  '  try:',
  '    lk = os.readlink(f"/proc/{cwd_pid}/cwd")',
  '    if lk: cwd = lk',
  '  except Exception: pass',
  'print(json.dumps({"panePid": pane_pid, "paneDead": pane_dead, "currentCommand": cur_cmd, "currentPath": cur_path, "agyPid": agy_pid, "argv": agy_argv, "presenceConvId": pres_cid, "envVariant": env_var, "sawDefaultHome": saw_def, "cwd": cwd, "shellPathEnv": shell_path}, ensure_ascii=False))',
].join('\n');

const REMOTE_WAIT_EXIT_PY = [
  'import json, os, subprocess, sys, time',
  'pane_id = sys.argv[1]',
  'agy_pid = int(sys.argv[2])',
  'is_direct = (sys.argv[3] == "1")',
  'timeout_s = max(0.0, float(sys.argv[4]) / 1000.0)',
  'interval_s = max(0.02, float(sys.argv[5]) / 1000.0)',
  'SHELLS = {"sh","bash","zsh","fish","dash","ash","ksh","tcsh","csh"}',
  'def pid_alive(p):',
  '  if p <= 0: return False',
  '  try:',
  '    raw = open(f"/proc/{p}/stat", "r", errors="ignore").read()',
  '    rp = raw.rfind(")")',
  '    if rp < 0: return True',
  '    st = raw[rp+1:].strip().split()[0]',
  '    return st not in ("Z", "X")',
  '  except Exception: return False',
  'def is_shell(cmd):',
  '  tok = cmd.strip().split()[0] if cmd.strip() else ""',
  '  return os.path.basename(tok).lstrip("-").lower() in SHELLS',
  'deadline = time.monotonic() + timeout_s',
  'last = {"exited": False, "agyAlive": True, "paneDead": False, "currentCommand": ""}',
  'while True:',
  '  alive = pid_alive(agy_pid)',
  '  try:',
  '    out = subprocess.check_output(["tmux", "display-message", "-p", "-t", pane_id, "#{pane_dead}\\t#{pane_current_command}"], text=True).rstrip("\\r\\n")',
  '    pts = out.split("\\t")',
  '    pdead = (len(pts) > 0 and pts[0] == "1")',
  '    ccmd = pts[1] if len(pts) > 1 else ""',
  '  except Exception:',
  '    print(json.dumps({"exited": False, "agyAlive": alive, "paneDead": True, "currentCommand": ""}))',
  '    sys.exit(0)',
  '  exited = (not alive and pdead) if is_direct else (not alive and (pdead or is_shell(ccmd)))',
  '  last = {"exited": exited, "agyAlive": alive, "paneDead": pdead, "currentCommand": ccmd}',
  '  if exited: break',
  '  rem = deadline - time.monotonic()',
  '  if rem <= 0: break',
  '  time.sleep(min(interval_s, rem))',
  'print(json.dumps(last, ensure_ascii=False))',
].join('\n');

export function createRemoteAgySwitchTransport(
  rawPaneId: string,
  execRemote: (cmd: string, timeoutMs?: number) => Promise<string>,
  timings?: AgySwitchTimings
): AgySwitchTransport {
  validateTmuxPaneId(rawPaneId);
  const qp = shellQuote(rawPaneId);
  const escapeSec = ((timings?.escapeToCtrlCMs ?? 100) / 1000).toFixed(3);
  const gapSec = ((timings?.doubleCtrlCGapMs ?? 220) / 1000).toFixed(3);
  const clearSec = ((timings?.clearLineToLaunchMs ?? 40) / 1000).toFixed(3);

  return {
    async inspectPane(): Promise<LivePaneAgyInspection> {
      const cmd = `python3 -c ${shellQuote(REMOTE_INSPECT_PANE_PY)} ${qp}`;
      const stdout = await execRemote(cmd, 8000);
      const data = JSON.parse(stdout) as {
        panePid: number;
        paneDead: boolean;
        currentCommand: string;
        currentPath: string;
        agyPid: number | null;
        argv: string[];
        presenceConvId: string | null;
        envVariant: string | null;
        sawDefaultHome: boolean;
        cwd: string;
        shellPathEnv: string | null;
      };
      const argv = Array.isArray(data.argv) ? data.argv.filter((a) => typeof a === 'string') : [];
      let currentVariant: string | null = null;
      if (data.envVariant) {
        currentVariant = normalizeAgyVariantName(data.envVariant);
      } else if (data.agyPid !== null) {
        const fromArgv = extractAgyVariantFromArgv(argv);
        currentVariant = fromArgv && fromArgv !== 'agy' ? fromArgv : 'agy';
      }
      const conversationId =
        (data.presenceConvId && data.presenceConvId.toLowerCase()) ||
        extractConversationIdFromArgv(argv);

      return {
        panePid: data.panePid,
        paneDead: Boolean(data.paneDead),
        currentCommand: data.currentCommand ?? '',
        currentPath: data.currentPath ?? '',
        agyPid: typeof data.agyPid === 'number' && data.agyPid > 0 ? data.agyPid : null,
        isDirectExec:
          typeof data.agyPid === 'number' && data.agyPid > 0 && data.agyPid === data.panePid,
        currentVariant,
        conversationId,
        cwd: data.cwd || data.currentPath || '',
        argv,
        shellPathEnv: typeof data.shellPathEnv === 'string' ? data.shellPathEnv : null,
      };
    },

    async getRemainOnExit(): Promise<string | null> {
      const out = (
        await execRemote(`tmux show-options -p -v -t ${qp} remain-on-exit 2>/dev/null || true`, 5000)
      ).trim();
      return out === 'on' || out === 'off' || out === 'failed' ? out : null;
    },

    async setRemainOnExit(value: string | null): Promise<void> {
      if (value === null) {
        await execRemote(`tmux set-option -p -u -t ${qp} remain-on-exit`, 5000);
      } else {
        await execRemote(`tmux set-option -p -t ${qp} remain-on-exit ${shellQuote(value)}`, 5000);
      }
    },

    async sendEscapeAndDoubleCtrlC(): Promise<void> {
      await execRemote(
        `tmux send-keys -t ${qp} Escape && sleep ${escapeSec} && tmux send-keys -t ${qp} C-c && sleep ${gapSec} && tmux send-keys -t ${qp} C-c`,
        6000
      );
    },

    async sendDoubleCtrlC(): Promise<void> {
      await execRemote(
        `tmux send-keys -t ${qp} C-c && sleep ${gapSec} && tmux send-keys -t ${qp} C-c`,
        6000
      );
    },

    async sendSigTerm(pid: number): Promise<void> {
      if (!Number.isInteger(pid) || pid <= 0) return;
      await execRemote(`kill -TERM ${pid} 2>/dev/null || true`, 5000);
    },

    async waitForExit(
      agyPid: number,
      isDirectExec: boolean,
      timeoutMs: number,
      pollIntervalMs: number
    ): Promise<{ exited: boolean; state: PaneExitPollState }> {
      const cmd = `python3 -c ${shellQuote(REMOTE_WAIT_EXIT_PY)} ${qp} ${agyPid} ${isDirectExec ? '1' : '0'} ${Math.max(0, Math.round(timeoutMs))} ${Math.max(20, Math.round(pollIntervalMs))}`;
      const stdout = await execRemote(cmd, Math.max(6000, timeoutMs + 4000));
      const parsed = JSON.parse(stdout) as {
        exited: boolean;
        agyAlive: boolean;
        paneDead: boolean;
        currentCommand: string;
      };
      return {
        exited: Boolean(parsed.exited),
        state: {
          agyAlive: Boolean(parsed.agyAlive),
          paneDead: Boolean(parsed.paneDead),
          currentCommand: parsed.currentCommand ?? '',
        },
      };
    },

    async launchInShell(commandLine: string): Promise<void> {
      await execRemote(
        `tmux send-keys -t ${qp} C-u && sleep ${clearSec} && tmux send-keys -t ${qp} -l -- ${shellQuote(commandLine)} && tmux send-keys -t ${qp} Enter`,
        6000
      );
    },

    async respawnPane(cwd: string, binaryPath: string, args: string[]): Promise<void> {
      const parts = ['tmux', 'respawn-pane', '-k', '-t', qp];
      if (cwd) {
        parts.push('-c', shellQuote(cwd));
      }
      parts.push('--', shellQuote(binaryPath), ...args.map(shellQuote));
      await execRemote(parts.join(' '), 8000);
    },
  };
}

/**
 * Orchestrates safe live exit and same-conversation relaunch across both local and SSH tmux panes.
 *
 * Safety invariants:
 * - Vim-safe: uses `Escape` + double `C-c` (with retry + `SIGTERM` fallback) and NEVER sends `Ctrl+D`.
 * - Direct-exec safe: preserves/restores `remain-on-exit` in `finally` and uses `respawn-pane`.
 * - Never sends a launch command into a live TUI if exit verification fails.
 */
export async function executeAgySwitch(
  transport: AgySwitchTransport,
  opts: ExecuteAgySwitchOptions
): Promise<ExecuteAgySwitchResult> {
  const timings = {
    pollIntervalMs: opts.timings?.pollIntervalMs ?? 150,
    firstWaitMs: opts.timings?.firstWaitMs ?? 2000,
    retryWaitMs: opts.timings?.retryWaitMs ?? 2000,
    sigTermWaitMs: opts.timings?.sigTermWaitMs ?? 2500,
    postExitSettleMs: opts.timings?.postExitSettleMs ?? 150,
  };

  const info = await transport.inspectPane();
  const fromVariant =
    info.currentVariant ?? normalizeAgyVariantName(opts.fallbackVariant) ?? 'agy';
  const conversationId = info.conversationId ?? opts.fallbackConversationId ?? null;

  // Clean no-op if already running the target variant
  if (fromVariant === opts.targetVariant.name) {
    return {
      noop: true,
      response: {
        ok: true,
        paneKey: opts.paneKey,
        fromVariant,
        toVariant: opts.targetVariant.name,
        conversationId,
        respawned: false,
      },
    };
  }

  if (info.agyPid === null) {
    throw new AgySwitchError('No active agy process found in pane', 400);
  }

  const isBusy =
    opts.paneStatus === 'running' ||
    opts.paneStatus === 'monitoring' ||
    Boolean(opts.hasActiveGoal);
  if (isBusy && !opts.force) {
    throw new AgySwitchError(
      'Pane is currently busy (active turn, Swarm, Goal, or timer). Confirm force switch to interrupt.',
      409,
      'PANE_BUSY',
      { status: opts.paneStatus ?? 'running' }
    );
  }

  if (conversationId === null && !opts.allowNewSession) {
    throw new AgySwitchError(
      'Unable to resolve active conversation ID for this pane. Confirm starting a fresh session on the target account.',
      409,
      'NO_CONVERSATION_ID'
    );
  }

  if (conversationId !== null && !opts.targetVariant.sharesConversations) {
    throw new AgySwitchError(
      `Target variant '${opts.targetVariant.name}' does not share conversations with the primary profile`,
      400
    );
  }

  const preservedFlags = extractPreservedAgyFlags(info.argv);
  const launchArgs = buildAgyLaunchArgs(conversationId, preservedFlags);

  let savedRemainOnExit: string | null = null;
  let remainOnExitModified = false;

  try {
    if (info.isDirectExec) {
      savedRemainOnExit = await transport.getRemainOnExit();
      await transport.setRemainOnExit('on');
      remainOnExitModified = true;
    }

    // Attempt 1: Escape -> 100ms -> C-c -> 220ms -> C-c (Vim-safe built-in exit safety valve)
    await transport.sendEscapeAndDoubleCtrlC();
    let waitRes = await transport.waitForExit(
      info.agyPid,
      info.isDirectExec,
      timings.firstWaitMs,
      timings.pollIntervalMs
    );

    // Attempt 2: If still alive, retry C-c -> 220ms -> C-c once
    if (!waitRes.exited && waitRes.state.agyAlive) {
      await transport.sendDoubleCtrlC();
      waitRes = await transport.waitForExit(
        info.agyPid,
        info.isDirectExec,
        timings.retryWaitMs,
        timings.pollIntervalMs
      );
    }

    // Attempt 3: Final fallback SIGTERM (clean shutdown, ZERO risk of Ctrl+D killing shell/pane)
    if (!waitRes.exited && waitRes.state.agyAlive) {
      await transport.sendSigTerm(info.agyPid);
      waitRes = await transport.waitForExit(
        info.agyPid,
        info.isDirectExec,
        timings.sigTermWaitMs,
        timings.pollIntervalMs
      );
    }

    if (!waitRes.exited) {
      throw new AgySwitchError(
        `Failed to exit current agy process (pid ${info.agyPid}) cleanly; aborted switch without sending launch command`,
        500,
        'EXIT_TIMEOUT'
      );
    }

    // Wait 150ms for SQLite WAL/lock & presence cleanup + shell redraw
    if (timings.postExitSettleMs > 0) {
      await delay(timings.postExitSettleMs);
    }

    const useRespawn = info.isDirectExec || waitRes.state.paneDead;
    if (useRespawn) {
      await transport.respawnPane(
        info.cwd || info.currentPath,
        opts.targetVariant.binaryPath,
        launchArgs
      );
    } else {
      const targetCmd = resolveShellLaunchCommand(
        opts.targetVariant,
        info.shellPathEnv,
        opts.isLocal
      );
      const commandLine = formatShellLaunchCommand(targetCmd, launchArgs);
      await transport.launchInShell(commandLine);
    }

    return {
      noop: false,
      response: {
        ok: true,
        paneKey: opts.paneKey,
        fromVariant,
        toVariant: opts.targetVariant.name,
        conversationId,
        respawned: useRespawn,
      },
    };
  } finally {
    if (remainOnExitModified) {
      await transport.setRemainOnExit(savedRemainOnExit).catch(() => {});
    }
  }
}

export class AgyVariantCache {
  private readonly cache = new Map<string, HostAgyVariantsResponse>();
  private readonly ttlMs: number;

  constructor(ttlMs = AGY_VARIANTS_CACHE_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  public get(hostId: string, now = Date.now()): HostAgyVariantsResponse | null {
    const entry = this.cache.get(hostId);
    if (!entry) return null;
    if (now - entry.scannedAt >= this.ttlMs) return null;
    return entry;
  }

  public set(hostId: string, variants: AgyVariantInfo[], scannedAt = Date.now()): HostAgyVariantsResponse {
    const entry: HostAgyVariantsResponse = {
      hostId,
      variants,
      scannedAt,
    };
    this.cache.set(hostId, entry);
    return entry;
  }

  public invalidate(hostId?: string): void {
    if (hostId) {
      this.cache.delete(hostId);
    } else {
      this.cache.clear();
    }
  }
}

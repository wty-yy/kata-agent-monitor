import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  AGY_VARIANT_NAME_RE,
  isAgyAgentKind,
  type AgentKind,
} from '@agent-monitor/shared';
import type { RawTmuxPane } from '../drivers/types.js';

export interface AgentDetectionResult {
  isAgent: boolean;
  agentKind: AgentKind;
  conversationId: string | null;
  /** Populated when an exact agy variant cannot be represented directly by `agentKind` (e.g. `agy4`). */
  agyVariant?: string | null;
}

export interface DetectAgentOptions {
  /** Override `/proc` root for unit tests. Defaults to `/proc`. */
  procRoot?: string;
  /** Bypass the short-lived `/proc` process-tree cache. */
  bypassCache?: boolean;
  /** Clock override for tests. */
  now?: number;
}

interface ProcTreeInfo {
  cmdlines: string[];
  agyArgvs: string[][];
  presenceConvId: string | null;
  envAgyVariant: string | null;
  sawDefaultHomeAgy: boolean;
}

interface CachedProcTreeEntry {
  key: string;
  expiresAt: number;
  info: ProcTreeInfo;
}

const PROC_TREE_CACHE_BASE_TTL_MS = 6000;
const PROC_TREE_CACHE_MAX_ENTRIES = 512;
const procTreeCache = new Map<number, CachedProcTreeEntry>();

export function invalidateAgentDetectionCache(pid?: number): void {
  if (typeof pid === 'number' && Number.isFinite(pid)) {
    procTreeCache.delete(pid);
    return;
  }
  procTreeCache.clear();
}

const UUID_CONVERSATION_REGEX =
  /--(?:conversation|resume)(?:=|\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const PRESENCE_LOCK_REGEX =
  /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const AGY_PROFILE_HOME_REGEX = /\/\.agy([2-9]|[1-9]\d+)-home\/?$/;
const AGY_PROFILE_ARG_REGEX =
  /(?:^|[\s/\\])agy-profile\s+(agy(?:[2-9]|[1-9]\d+))(?:\b|[\s.=_-])/i;
const AGY_NUMBERED_TEXT_REGEX =
  /(?:^|[\s/\\])(agy(?:[2-9]|[1-9]\d+))(?:\b|[\s.=_-])/i;
const SCRIPT_WRAPPER_BINARIES = new Set([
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

export function normalizeAgyVariantName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'agy1' || trimmed === 'default') return 'agy';
  return AGY_VARIANT_NAME_RE.test(trimmed) ? trimmed : null;
}

export function agyVariantToAgentKind(variant: string | null | undefined): AgentKind {
  const norm = normalizeAgyVariantName(variant);
  if (norm === 'agy2') return 'agy2';
  if (norm === 'agy3') return 'agy3';
  return 'agy';
}

export function resolvePaneAgyVariant(
  agentKind: AgentKind,
  explicitVariant?: string | null
): string | null {
  const normalized = normalizeAgyVariantName(explicitVariant);
  if (normalized) return normalized;
  if (isAgyAgentKind(agentKind)) return agentKind;
  return null;
}

export function detectAgyVariantFromEnv(
  env: Readonly<Record<string, string | undefined>>
): string | null {
  const fromProfile = normalizeAgyVariantName(env.SWITCH_AGY_PROFILE);
  if (fromProfile) return fromProfile;
  const home = env.HOME?.trim() ?? '';
  if (home) {
    const match = home.match(AGY_PROFILE_HOME_REGEX);
    if (match) {
      return `agy${match[1]}`;
    }
  }
  return null;
}

export function extractAgyVariantFromArgv(rawArgs: readonly string[]): string | null {
  if (rawArgs.length === 0) return null;
  let idx = 0;
  const firstBase = path.posix.basename((rawArgs[0] ?? '').replace(/\\/g, '/')).toLowerCase();
  if (firstBase === 'env') {
    idx = 1;
    while (idx < rawArgs.length) {
      const tok = rawArgs[idx] ?? '';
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
  if (idx >= rawArgs.length) return null;

  let targetIdx = idx;
  const exeBase = path.posix.basename((rawArgs[idx] ?? '').replace(/\\/g, '/')).replace(/^-+/, '').toLowerCase();
  if (SCRIPT_WRAPPER_BINARIES.has(exeBase)) {
    let i = idx + 1;
    while (i < rawArgs.length) {
      const tok = rawArgs[i] ?? '';
      if (tok === '-c' || tok === '-e' || tok === '--eval' || /^-[^-]*c/.test(tok)) {
        return null;
      }
      if (tok === '--') {
        i += 1;
        break;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= rawArgs.length) return null;
    targetIdx = i;
  }

  const base = path.posix.basename((rawArgs[targetIdx] ?? '').replace(/\\/g, '/')).replace(/^-+/, '').toLowerCase();
  if (base === 'agy-profile') {
    return normalizeAgyVariantName(rawArgs[targetIdx + 1]);
  }
  const m = base.match(/^(agy(?:[2-9]|[1-9]\d+)?)(?:\.(?:m?js|cjs|sh|py))?$/);
  if (m) {
    return normalizeAgyVariantName(m[1]);
  }
  return null;
}

export function extractAgyVariantFromText(text: string): string | null {
  if (!text) return null;
  const profileMatch = text.match(AGY_PROFILE_ARG_REGEX);
  if (profileMatch) {
    return normalizeAgyVariantName(profileMatch[1]);
  }
  const numberedMatch = text.match(AGY_NUMBERED_TEXT_REGEX);
  if (numberedMatch) {
    return normalizeAgyVariantName(numberedMatch[1]);
  }
  return null;
}

export function extractConversationId(text: string): string | null {
  if (!text) return null;
  const match = text.match(UUID_CONVERSATION_REGEX);
  return match ? match[1].toLowerCase() : null;
}

function readProcCmdlineArgs(pid: number, procRoot = '/proc'): string[] {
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

export function isAgyProcessArgv(rawArgs: readonly string[]): boolean {
  if (rawArgs.length === 0) return false;
  let idx = 0;
  const firstBase = path.posix.basename((rawArgs[0] ?? '').replace(/\\/g, '/')).toLowerCase();
  if (firstBase === 'env') {
    idx = 1;
    while (idx < rawArgs.length) {
      const tok = rawArgs[idx] ?? '';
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
  if (idx >= rawArgs.length) return false;

  const exeTok = rawArgs[idx] ?? '';
  const exeBase = path.posix.basename(exeTok.replace(/\\/g, '/')).replace(/^-+/, '').toLowerCase();
  const exeNorm = exeTok.replace(/\\/g, '/').toLowerCase();
  const matchesAgyExe = (base: string, full: string): boolean =>
    AGY_VARIANT_NAME_RE.test(base) ||
    /^agy([2-9]|[1-9]\d+)?\.(?:m?js|cjs|sh|py)$/.test(base) ||
    base === 'antigravity-cli' ||
    base === 'agy-profile' ||
    (full.includes('/antigravity-cli/') && !full.includes('antigravity-app'));

  if (matchesAgyExe(exeBase, exeNorm)) {
    return true;
  }

  if (SCRIPT_WRAPPER_BINARIES.has(exeBase)) {
    let i = idx + 1;
    while (i < rawArgs.length) {
      const tok = rawArgs[i] ?? '';
      if (tok === '-c' || tok === '-e' || tok === '--eval' || /^-[^-]*c/.test(tok)) {
        return false;
      }
      if (tok === '--') {
        i += 1;
        break;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    if (i < rawArgs.length) {
      const scriptTok = rawArgs[i] ?? '';
      const scriptBase = path.posix.basename(scriptTok.replace(/\\/g, '/')).toLowerCase();
      const scriptNorm = scriptTok.replace(/\\/g, '/').toLowerCase();
      return matchesAgyExe(scriptBase, scriptNorm);
    }
  }

  return false;
}

export function readProcAgyEnviron(
  pid: number,
  procRoot = '/proc'
): { variant: string | null; hasHomeOrProfile: boolean; pathEnv: string | null } {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'environ'), 'utf8');
    if (!raw) return { variant: null, hasHomeOrProfile: false, pathEnv: null };
    let switchProfile: string | undefined;
    let home: string | undefined;
    let pathEnv: string | null = null;
    for (const part of raw.split('\0')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const key = part.slice(0, eq);
      if (key === 'SWITCH_AGY_PROFILE') {
        switchProfile = part.slice(eq + 1);
      } else if (key === 'HOME') {
        home = part.slice(eq + 1);
      } else if (key === 'PATH') {
        pathEnv = part.slice(eq + 1);
      }
    }
    return {
      variant: detectAgyVariantFromEnv({ SWITCH_AGY_PROFILE: switchProfile, HOME: home }),
      hasHomeOrProfile: Boolean(home !== undefined || switchProfile !== undefined),
      pathEnv,
    };
  } catch {
    return { variant: null, hasHomeOrProfile: false, pathEnv: null };
  }
}

function readProcChildren(pid: number, procRoot = '/proc'): number[] {
  const children: number[] = [];
  try {
    const taskDir = path.join(procRoot, String(pid), 'task');
    const tasks = fs.readdirSync(taskDir);
    for (const tid of tasks) {
      try {
        const raw = fs.readFileSync(path.join(taskDir, tid, 'children'), 'utf8').trim();
        if (!raw) continue;
        for (const token of raw.split(/\s+/)) {
          const childPid = Number.parseInt(token, 10);
          if (Number.isFinite(childPid) && childPid > 0) {
            children.push(childPid);
          }
        }
      } catch {
        // Ignore vanished thread
      }
    }
  } catch {
    // Ignore inaccessible / vanished process
  }
  return children;
}

function collectProcessTreeInfo(
  rootPid: number,
  maxDepth = 4,
  maxProcs = 32,
  procRoot = '/proc'
): ProcTreeInfo {
  if (!Number.isFinite(rootPid) || rootPid <= 0) {
    return {
      cmdlines: [],
      agyArgvs: [],
      presenceConvId: null,
      envAgyVariant: null,
      sawDefaultHomeAgy: false,
    };
  }
  const cmdlines: string[] = [];
  const agyArgvs: string[][] = [];
  let presenceConvId: string | null = null;
  let envAgyVariant: string | null = null;
  let sawDefaultHomeAgy = false;
  const visited = new Set<number>();
  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }];

  while (queue.length > 0 && visited.size < maxProcs) {
    const current = queue.shift()!;
    if (visited.has(current.pid)) continue;
    visited.add(current.pid);

    const args = readProcCmdlineArgs(current.pid, procRoot);
    const cmd = args.join(' ').trim();
    if (cmd) cmdlines.push(cmd);

    let hasPresenceLock = false;
    try {
      const fdDir = path.join(procRoot, String(current.pid), 'fd');
      const fds = fs.readdirSync(fdDir);
      for (const fd of fds) {
        try {
          const target = fs.readlinkSync(path.join(fdDir, fd));
          const m = target.match(PRESENCE_LOCK_REGEX);
          if (m) {
            hasPresenceLock = true;
            if (!presenceConvId) {
              presenceConvId = m[1].toLowerCase();
            }
            break;
          }
        } catch {
          // Ignore closed/inaccessible fd
        }
      }
    } catch {
      // Ignore inaccessible /proc/<pid>/fd
    }

    if (hasPresenceLock || isAgyProcessArgv(args)) {
      if (args.length > 0) agyArgvs.push(args);
      if (!envAgyVariant) {
        const envInfo = readProcAgyEnviron(current.pid, procRoot);
        if (envInfo.variant && envInfo.variant !== 'agy') {
          envAgyVariant = envInfo.variant;
        } else if (envInfo.variant === 'agy' || envInfo.hasHomeOrProfile) {
          sawDefaultHomeAgy = true;
        }
      }
    }

    if (current.depth < maxDepth) {
      for (const childPid of readProcChildren(current.pid, procRoot)) {
        if (!visited.has(childPid)) {
          queue.push({ pid: childPid, depth: current.depth + 1 });
        }
      }
    }
  }

  return { cmdlines, agyArgvs, presenceConvId, envAgyVariant, sawDefaultHomeAgy };
}

async function readProcCmdlineArgsAsync(pid: number, procRoot = '/proc'): Promise<string[]> {
  try {
    const buf = await fsp.readFile(path.join(procRoot, String(pid), 'cmdline'));
    if (buf.length === 0) return [];
    return buf
      .toString('utf8')
      .split('\0')
      .filter((tok) => tok.length > 0);
  } catch {
    return [];
  }
}

async function readProcAgyEnvironAsync(
  pid: number,
  procRoot = '/proc'
): Promise<{ variant: string | null; hasHomeOrProfile: boolean; pathEnv: string | null }> {
  try {
    const raw = await fsp.readFile(path.join(procRoot, String(pid), 'environ'), 'utf8');
    if (!raw) return { variant: null, hasHomeOrProfile: false, pathEnv: null };
    let switchProfile: string | undefined;
    let home: string | undefined;
    let pathEnv: string | null = null;
    for (const part of raw.split('\0')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const key = part.slice(0, eq);
      if (key === 'SWITCH_AGY_PROFILE') {
        switchProfile = part.slice(eq + 1);
      } else if (key === 'HOME') {
        home = part.slice(eq + 1);
      } else if (key === 'PATH') {
        pathEnv = part.slice(eq + 1);
      }
    }
    return {
      variant: detectAgyVariantFromEnv({ SWITCH_AGY_PROFILE: switchProfile, HOME: home }),
      hasHomeOrProfile: Boolean(home !== undefined || switchProfile !== undefined),
      pathEnv,
    };
  } catch {
    return { variant: null, hasHomeOrProfile: false, pathEnv: null };
  }
}

async function readProcChildrenAsync(pid: number, procRoot = '/proc'): Promise<number[]> {
  const children: number[] = [];
  try {
    const taskDir = path.join(procRoot, String(pid), 'task');
    const tasks = await fsp.readdir(taskDir);
    await Promise.all(
      tasks.map(async (tid) => {
        try {
          const raw = (await fsp.readFile(path.join(taskDir, tid, 'children'), 'utf8')).trim();
          if (!raw) return;
          for (const token of raw.split(/\s+/)) {
            const childPid = Number.parseInt(token, 10);
            if (Number.isFinite(childPid) && childPid > 0) {
              children.push(childPid);
            }
          }
        } catch {
          // Ignore vanished thread
        }
      })
    );
  } catch {
    // Ignore inaccessible / vanished process
  }
  return children;
}

async function collectProcessTreeInfoAsync(
  rootPid: number,
  maxDepth = 4,
  maxProcs = 32,
  procRoot = '/proc'
): Promise<ProcTreeInfo> {
  if (!Number.isFinite(rootPid) || rootPid <= 0) {
    return {
      cmdlines: [],
      agyArgvs: [],
      presenceConvId: null,
      envAgyVariant: null,
      sawDefaultHomeAgy: false,
    };
  }
  const cmdlines: string[] = [];
  const agyArgvs: string[][] = [];
  let presenceConvId: string | null = null;
  let envAgyVariant: string | null = null;
  let sawDefaultHomeAgy = false;
  const visited = new Set<number>();
  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }];

  while (queue.length > 0 && visited.size < maxProcs) {
    const current = queue.shift()!;
    if (visited.has(current.pid)) continue;
    visited.add(current.pid);

    const args = await readProcCmdlineArgsAsync(current.pid, procRoot);
    const cmd = args.join(' ').trim();
    if (cmd) cmdlines.push(cmd);

    let hasPresenceLock = false;
    try {
      const fdDir = path.join(procRoot, String(current.pid), 'fd');
      const fds = await fsp.readdir(fdDir);
      for (const fd of fds) {
        try {
          const target = await fsp.readlink(path.join(fdDir, fd));
          const m = target.match(PRESENCE_LOCK_REGEX);
          if (m) {
            hasPresenceLock = true;
            if (!presenceConvId) {
              presenceConvId = m[1].toLowerCase();
            }
            break;
          }
        } catch {
          // Ignore closed/inaccessible fd
        }
      }
    } catch {
      // Ignore inaccessible /proc/<pid>/fd
    }

    if (hasPresenceLock || isAgyProcessArgv(args)) {
      if (args.length > 0) agyArgvs.push(args);
      if (!envAgyVariant) {
        const envInfo = await readProcAgyEnvironAsync(current.pid, procRoot);
        if (envInfo.variant && envInfo.variant !== 'agy') {
          envAgyVariant = envInfo.variant;
        } else if (envInfo.variant === 'agy' || envInfo.hasHomeOrProfile) {
          sawDefaultHomeAgy = true;
        }
      }
    }

    if (current.depth < maxDepth) {
      for (const childPid of await readProcChildrenAsync(current.pid, procRoot)) {
        if (!visited.has(childPid)) {
          queue.push({ pid: childPid, depth: current.depth + 1 });
        }
      }
    }
  }

  return { cmdlines, agyArgvs, presenceConvId, envAgyVariant, sawDefaultHomeAgy };
}

function finalizeDetectionFromProcInfo(
  pane: RawTmuxPane,
  procInfo: ProcTreeInfo | null
): AgentDetectionResult {
  const sources: string[] = [pane.currentCommand, pane.paneTitle];
  let fallbackConvId = extractConversationId(pane.paneTitle);
  let conversationId: string | null = null;
  let envAgyVariant: string | null = null;
  let sawDefaultHomeAgy = false;
  let agyArgvs: string[][] = [];
  let cmdlines: string[] = [];

  if (procInfo) {
    cmdlines = procInfo.cmdlines;
    agyArgvs = procInfo.agyArgvs;
    envAgyVariant = procInfo.envAgyVariant;
    sawDefaultHomeAgy = procInfo.sawDefaultHomeAgy;
    for (const cmd of procInfo.cmdlines) {
      sources.push(cmd);
      if (!fallbackConvId) {
        fallbackConvId = extractConversationId(cmd);
      }
    }
    // Prefer live /presence/<uuid>.lock fd over launch-time --conversation= argv/title,
    // which goes stale whenever the user runs /new or /resume inside an existing agy pane.
    if (procInfo.presenceConvId) {
      conversationId = procInfo.presenceConvId;
    }
  }
  if (!conversationId) {
    conversationId = fallbackConvId;
  }

  // Trust explicit non-agy CLI binary names in currentCommand before paneTitle
  // (e.g., opencode whose title mentions "Codex" should stay opencode; agy still checks /proc/environ, paneTitle, cmdlines for agy2/agy3/agyN)
  const cmdKind = classifyFromText(pane.currentCommand);
  const combined = sources.filter(Boolean).join('\n');
  let agentKind: AgentKind =
    cmdKind === 'agy2' ||
    cmdKind === 'agy3' ||
    cmdKind === 'claude' ||
    cmdKind === 'codex' ||
    cmdKind === 'opencode' ||
    cmdKind === 'aider'
      ? cmdKind
      : classifyFromText(combined);

  // Detect Gemini CLI running under node/bun/deno when pane title uses its ✦/◇ prefix
  if (
    agentKind === 'shell' &&
    /^(?:node|bun|deno|gemini)$/i.test(pane.currentCommand.trim()) &&
    /^\s*[✦◇]\s/.test(pane.paneTitle)
  ) {
    agentKind = 'generic_agent';
  }

  let resolvedAgyVariant: string | null = null;
  if (isAgyAgentKind(agentKind) || envAgyVariant !== null) {
    if (envAgyVariant) {
      resolvedAgyVariant = envAgyVariant;
    } else if (sawDefaultHomeAgy) {
      let argvNumbered: string | null = null;
      for (const argv of agyArgvs) {
        const v = extractAgyVariantFromArgv(argv);
        if (v && v !== 'agy') {
          argvNumbered = v;
          break;
        }
      }
      resolvedAgyVariant =
        extractAgyVariantFromText(pane.currentCommand) ?? argvNumbered ?? 'agy';
    } else {
      resolvedAgyVariant =
        extractAgyVariantFromText(pane.currentCommand) ??
        extractAgyVariantFromText(cmdlines.join('\n')) ??
        extractAgyVariantFromText(pane.paneTitle) ??
        'agy';
    }
    agentKind = agyVariantToAgentKind(resolvedAgyVariant);
  }

  const result: AgentDetectionResult = {
    isAgent: agentKind !== 'shell',
    agentKind,
    conversationId,
  };
  if (resolvedAgyVariant && resolvedAgyVariant !== agentKind) {
    result.agyVariant = resolvedAgyVariant;
  }
  return result;
}

function makeProcCacheKey(pane: RawTmuxPane): string {
  return `${pane.pid}\0${pane.currentCommand}\0${pane.paneTitle}`;
}

function getCachedProcTreeInfo(pane: RawTmuxPane, now: number): ProcTreeInfo | null {
  const entry = procTreeCache.get(pane.pid);
  if (!entry) return null;
  if (entry.key !== makeProcCacheKey(pane) || now >= entry.expiresAt) {
    return null;
  }
  return entry.info;
}

function setCachedProcTreeInfo(pane: RawTmuxPane, info: ProcTreeInfo, now: number): void {
  if (procTreeCache.size >= PROC_TREE_CACHE_MAX_ENTRIES) {
    for (const [pid, entry] of procTreeCache.entries()) {
      if (now >= entry.expiresAt) procTreeCache.delete(pid);
    }
    if (procTreeCache.size >= PROC_TREE_CACHE_MAX_ENTRIES) {
      procTreeCache.clear();
    }
  }
  // Stagger TTL across 4 buckets (6s..9s) so 70+ local panes don't expire together on one tick
  const ttlMs = PROC_TREE_CACHE_BASE_TTL_MS + (Math.abs(pane.pid) % 4) * 1000;
  procTreeCache.set(pane.pid, {
    key: makeProcCacheKey(pane),
    expiresAt: now + ttlMs,
    info,
  });
}

function classifyFromText(combined: string): AgentKind {
  // Check numbered agy variants (agy2, agy3, agy4...) before bare agy!
  const numberedVariant = extractAgyVariantFromText(combined);
  if (numberedVariant) {
    return agyVariantToAgentKind(numberedVariant);
  }
  if (/(?:^|[\s/\\])agy(?:\b|[\s.=_-])|antigravity-cli|antigravity\b/i.test(combined)) {
    return 'agy';
  }
  if (/(?:^|[\s/\\])claude(?:-code)?(?:\b|[\s.=_-])|@anthropic-ai\/claude-code/i.test(combined)) {
    return 'claude';
  }
  if (/(?:^|[\s/\\])codex(?:\b|[\s.=_-])|@openai\/codex/i.test(combined)) {
    return 'codex';
  }
  if (/(?:^|[\s/\\])opencode(?:\b|[\s.=_-])/i.test(combined)) {
    return 'opencode';
  }
  if (/(?:^|[\s/\\])aider(?:\b|[\s.=_-])/i.test(combined)) {
    return 'aider';
  }
  if (
    /(?:^|[\s/\\])(?:goose|cline|roo-code|kimi-cli|qwen-code|gemini-cli|amp-cli)(?:\b|[\s.=_-])/i.test(
      combined
    )
  ) {
    return 'generic_agent';
  }
  return 'shell';
}

const REMOTE_OR_MUX_COMMANDS = new Set([
  'ssh',
  'slogin',
  'mosh',
  'mosh-client',
  'telnet',
  'tmux',
]);

function normalizeCommandBasename(rawCommand: string): string {
  const firstToken = rawCommand.trim().split(/\s+/)[0] ?? '';
  if (!firstToken) return '';
  return path.basename(firstToken).replace(/^-+/, '').toLowerCase();
}

export function detectAgent(
  pane: RawTmuxPane,
  isLocal: boolean,
  options?: DetectAgentOptions
): AgentDetectionResult {
  const normalizedCmd = normalizeCommandBasename(pane.currentCommand);
  // Remote-transport / multiplexer clients (e.g. `ssh hongjun` attached to remote tmux whose
  // title contains `agy`) must NEVER be misclassified as a local AI agent from their remote title,
  // which otherwise causes remote tmux status-bar clock ticks to spam false "completed" alerts.
  if (REMOTE_OR_MUX_COMMANDS.has(normalizedCmd)) {
    return {
      isAgent: false,
      agentKind: 'shell',
      conversationId: null,
    };
  }

  let procInfo: ProcTreeInfo | null = null;
  if (isLocal && pane.pid > 0) {
    const useCache = !options?.procRoot && !options?.bypassCache;
    const now = options?.now ?? Date.now();
    if (useCache) {
      procInfo = getCachedProcTreeInfo(pane, now);
    }
    if (!procInfo) {
      procInfo = collectProcessTreeInfo(pane.pid, 4, 32, options?.procRoot ?? '/proc');
      if (useCache) {
        setCachedProcTreeInfo(pane, procInfo, now);
      }
    }
  }

  return finalizeDetectionFromProcInfo(pane, procInfo);
}

/**
 * Non-blocking async variant of `detectAgent` for production local polling: uses cached
 * `/proc` tree info on steady-state ticks (keyed by `pid + currentCommand + paneTitle`,
 * staggered 6–9s TTL) and `fs.promises` on cache misses so `/proc` traversal never blocks
 * the Node event loop.
 */
export async function detectAgentAsync(
  pane: RawTmuxPane,
  isLocal: boolean,
  options?: DetectAgentOptions
): Promise<AgentDetectionResult> {
  const normalizedCmd = normalizeCommandBasename(pane.currentCommand);
  if (REMOTE_OR_MUX_COMMANDS.has(normalizedCmd)) {
    return {
      isAgent: false,
      agentKind: 'shell',
      conversationId: null,
    };
  }

  let procInfo: ProcTreeInfo | null = null;
  if (isLocal && pane.pid > 0) {
    const useCache = !options?.procRoot && !options?.bypassCache;
    const now = options?.now ?? Date.now();
    if (useCache) {
      procInfo = getCachedProcTreeInfo(pane, now);
    }
    if (!procInfo) {
      procInfo = await collectProcessTreeInfoAsync(pane.pid, 4, 32, options?.procRoot ?? '/proc');
      if (useCache) {
        setCachedProcTreeInfo(pane, procInfo, now);
      }
    }
  }

  return finalizeDetectionFromProcInfo(pane, procInfo);
}

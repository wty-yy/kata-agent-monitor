import fs from 'node:fs';
import path from 'node:path';
import { isValidTmuxSocketName } from '@agent-monitor/shared';

const TMUX_FLAGS_WITH_ARG = new Set(['-L', '-S', '-f', '-c', '-T']);

const EPHEMERAL_TEST_SOCKET_PATTERNS: readonly RegExp[] = [
  /^_?am_(?:test|layout|api|stacked|paste|diag|audit|chk|click|e2e|img|smoke|verify|pty|probe)/i,
  /^robot-deploy-test-/i,
  /^trainmon_(?:dbg|live_selfcheck|pill_verify|vim_probe|site_ai_cleanbar)/i,
  /^(?:pytest|vitest|jest|tmp)[_-]/i,
];

export interface DiscoverExtraTmuxSocketsOptions {
  /** Override `/proc` root for unit tests. Defaults to `/proc`. */
  procRoot?: string;
  /** Override target UID. Defaults to `process.getuid()`. */
  uid?: number;
  /** Override tmux socket directory (e.g. `/tmp/tmux-1000`). Defaults to `${TMUX_TMPDIR || '/tmp'}/tmux-${uid}`. */
  socketDir?: string;
  /** Explicit path to `/proc/net/unix` (defaults to `${procRoot}/net/unix`). */
  procNetUnixPath?: string;
}

/**
 * Returns true for temporary test/diagnostic tmux socket names that should never
 * pollute the production monitoring sidebar.
 */
export function isEphemeralTestTmuxSocket(socketName: string): boolean {
  return EPHEMERAL_TEST_SOCKET_PATTERNS.some((re) => re.test(socketName));
}

function getDefaultTmuxSocketDir(uid: number): string {
  const baseTmp = (process.env.TMUX_TMPDIR || '/tmp').replace(/\/+$/, '') || '/tmp';
  return path.posix.join(baseTmp, `tmux-${uid}`);
}

function extractSocketNameFromSocketPath(socketPath: string, socketDir: string): string | null {
  const normalizedDir = socketDir.replace(/\/+$/, '');
  const prefix = `${normalizedDir}/`;
  if (!socketPath.startsWith(prefix)) return null;
  const base = socketPath.slice(prefix.length);
  if (!base || base.includes('/')) return null;
  if (!isValidTmuxSocketName(base)) return null;
  return base;
}

/**
 * Parses `tmux` server argv (e.g. from `/proc/<pid>/cmdline`) to extract a custom
 * named socket passed via `-L <name>` or `-S <socketDir>/<name>`.
 */
export function extractTmuxSocketNameFromArgv(
  argv: readonly string[],
  socketDir?: string
): string | null {
  if (argv.length === 0) return null;
  const exe = path.posix.basename(argv[0] ?? '').toLowerCase();
  if (exe !== 'tmux' && !exe.startsWith('tmux:')) return null;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (!arg || arg === '--' || !arg.startsWith('-') || arg === '-') {
      break;
    }

    if (arg === '-L') {
      const val = argv[i + 1] ?? '';
      return isValidTmuxSocketName(val) ? val : null;
    }
    if (arg.startsWith('-L') && arg.length > 2) {
      const val = arg.slice(2);
      return isValidTmuxSocketName(val) ? val : null;
    }

    if (arg === '-S') {
      const val = argv[i + 1] ?? '';
      if (socketDir) {
        return extractSocketNameFromSocketPath(val, socketDir);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith('-S') && arg.length > 2) {
      const val = arg.slice(2);
      if (socketDir) {
        return extractSocketNameFromSocketPath(val, socketDir);
      }
      continue;
    }

    if (TMUX_FLAGS_WITH_ARG.has(arg)) {
      i += 1;
    }
  }

  return null;
}

/**
 * Parses Linux `/proc/net/unix` content and returns listening (`Flags & 0x10000`)
 * `SOCK_STREAM` (`Type === 0001`) tmux socket names inside `socketDir`, excluding
 * `'default'` and ephemeral test sockets.
 */
export function parseListeningTmuxSocketsFromProcNetUnix(
  content: string,
  socketDir: string
): string[] {
  const found = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    // Format: Num RefCount Protocol Flags Type St Inode Path
    const cols = line.split(/\s+/);
    if (cols.length < 8) continue;

    const flagsHex = Number.parseInt(cols[3] ?? '', 16);
    const sockType = cols[4];
    const sockPath = cols.slice(7).join(' ');

    // __SO_ACCEPTCON (0x00010000) + SOCK_STREAM (0001) => active listening server socket
    if (!Number.isFinite(flagsHex) || (flagsHex & 0x10000) === 0) continue;
    if (sockType !== '0001') continue;

    const name = extractSocketNameFromSocketPath(sockPath, socketDir);
    if (!name || isEphemeralTestTmuxSocket(name)) continue;
    found.add(name);
  }

  return Array.from(found).sort();
}

function discoverExtraSocketsFromProcPids(
  procRoot: string,
  uid: number,
  socketDir: string
): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const found = new Set<string>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pidDir = path.join(procRoot, entry);

    let comm: string;
    try {
      comm = fs.readFileSync(path.join(pidDir, 'comm'), 'utf8').trim();
    } catch {
      continue;
    }
    if (comm !== 'tmux: server') continue;

    try {
      const statusRaw = fs.readFileSync(path.join(pidDir, 'status'), 'utf8');
      const uidMatch = statusRaw.match(/^Uid:\s+(\d+)/m);
      if (!uidMatch || Number.parseInt(uidMatch[1], 10) !== uid) continue;
    } catch {
      continue;
    }

    let argv: string[];
    try {
      const cmdRaw = fs.readFileSync(path.join(pidDir, 'cmdline'), 'utf8');
      argv = cmdRaw.split('\0').filter((s) => s.length > 0);
    } catch {
      continue;
    }

    const sockName = extractTmuxSocketNameFromArgv(argv, socketDir);
    if (!sockName || isEphemeralTestTmuxSocket(sockName)) continue;

    // Only include if the socket file actually exists on disk
    try {
      const st = fs.lstatSync(path.join(socketDir, sockName));
      if (!st.isSocket()) continue;
    } catch {
      continue;
    }

    found.add(sockName);
  }

  return Array.from(found).sort();
}

const EXTRA_SOCKET_DISCOVERY_CACHE_MS = 10_000;
let defaultSocketDiscoveryCache: { at: number; sockets: string[] } | null = null;

/**
 * Discovers live, listening extra local tmux named sockets (`tmux -L <socket>`)
 * owned by the current user, excluding the default socket and ephemeral test sockets.
 *
 * Primary path reads `/proc/net/unix` in a single fast file read (< 0.5ms) so hundreds
 * of dead socket files in `/tmp/tmux-<uid>/` are completely ignored. Falls back to
 * scanning `/proc/<pid>` `tmux: server` processes if `/proc/net/unix` is unavailable.
 */
export function discoverLiveExtraTmuxSockets(
  options?: DiscoverExtraTmuxSocketsOptions
): string[] {
  const useDefaultCache = options === undefined;
  const now = Date.now();
  if (
    useDefaultCache &&
    defaultSocketDiscoveryCache &&
    now - defaultSocketDiscoveryCache.at < EXTRA_SOCKET_DISCOVERY_CACHE_MS
  ) {
    return defaultSocketDiscoveryCache.sockets;
  }

  const uid =
    typeof options?.uid === 'number'
      ? options.uid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : null;
  if (uid === null) return [];

  const procRoot = options?.procRoot ?? '/proc';
  const socketDir = options?.socketDir ?? getDefaultTmuxSocketDir(uid);
  const procNetUnixPath = options?.procNetUnixPath ?? path.join(procRoot, 'net', 'unix');

  let result: string[];
  try {
    const netUnix = fs.readFileSync(procNetUnixPath, 'utf8');
    result = parseListeningTmuxSocketsFromProcNetUnix(netUnix, socketDir);
  } catch {
    result = discoverExtraSocketsFromProcPids(procRoot, uid, socketDir);
  }

  if (useDefaultCache) {
    defaultSocketDiscoveryCache = { at: now, sockets: result };
  }
  return result;
}

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  HostPathsResponse,
  PathSuggestionItem,
  PathSuggestionMatchKind,
} from '@agent-monitor/shared';
import { shellQuote } from './tmux-parser.js';

export const MAX_PATH_SUGGESTION_LIMIT = 25;
export const DEFAULT_PATH_SUGGESTION_LIMIT = 20;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.cache',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  '.next',
  'target',
]);

const VIRTUAL_ROOT_DIRS = new Set(['/proc', '/sys', '/dev', '/run']);

export function clampPathLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_PATH_SUGGESTION_LIMIT;
  }
  return Math.max(1, Math.min(MAX_PATH_SUGGESTION_LIMIT, Math.floor(limit)));
}

export function normalizePosixDir(dir: string): string {
  const normalized = path.posix.normalize(dir);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized || '/';
}

export function formatDisplayPath(absPath: string, homeDir: string): string {
  const cleanAbs = normalizePosixDir(absPath);
  const cleanHome = normalizePosixDir(homeDir);
  if (cleanAbs === cleanHome) return '~';
  if (cleanHome !== '/' && cleanAbs.startsWith(`${cleanHome}/`)) {
    return `~/${cleanAbs.slice(cleanHome.length + 1)}`;
  }
  return cleanAbs;
}

interface ParsedPathQuery {
  mode: 'home_default' | 'browse_dir' | 'prefix_and_search' | 'segment_search';
  baseDir: string;
  fragment: string;
  showHidden: boolean;
}

export function parsePathQuery(rawQuery: string, homeDir: string): ParsedPathQuery {
  const cleanHome = normalizePosixDir(homeDir);
  const q = rawQuery.trim();

  if (!q || q === '~' || q === '~/') {
    return {
      mode: 'home_default',
      baseDir: cleanHome,
      fragment: '',
      showHidden: false,
    };
  }

  // Handle explicit hidden-dot query like `.` or `~/` + `.` or `/dir/.`
  if (q === '.' || q === '~/.' || q.endsWith('/.')) {
    let targetParent = cleanHome;
    if (q === '.' || q === '~/.') {
      targetParent = cleanHome;
    } else {
      const prefix = q.slice(0, -1); // keeps trailing '/'
      const expanded = prefix.startsWith('~/')
        ? path.posix.resolve(cleanHome, prefix.slice(2).replace(/^\/+/, ''))
        : prefix.startsWith('/')
          ? path.posix.resolve(prefix)
          : path.posix.resolve(cleanHome, prefix);
      targetParent = normalizePosixDir(expanded);
    }
    return {
      mode: 'prefix_and_search',
      baseDir: targetParent,
      fragment: '.',
      showHidden: true,
    };
  }

  // Bare segment/substring search without slashes (e.g. `agent_mon`, `kata`, `g1_rl`, `.config`)
  if (!q.includes('/') && q !== '..') {
    return {
      mode: 'segment_search',
      baseDir: cleanHome,
      fragment: q,
      showHidden: q.startsWith('.'),
    };
  }

  // Path-style query (contains `/` or is `..`)
  const browseExactDir = q.endsWith('/') || q === '..' || q.endsWith('/..');
  let expanded: string;
  if (q.startsWith('~/')) {
    expanded = path.posix.resolve(cleanHome, q.slice(2).replace(/^\/+/, ''));
  } else if (q.startsWith('/')) {
    expanded = path.posix.resolve(q);
  } else {
    expanded = path.posix.resolve(cleanHome, q);
  }
  expanded = normalizePosixDir(expanded);

  if (browseExactDir) {
    if (expanded === cleanHome) {
      return {
        mode: 'home_default',
        baseDir: cleanHome,
        fragment: '',
        showHidden: false,
      };
    }
    return {
      mode: 'browse_dir',
      baseDir: expanded,
      fragment: '',
      showHidden: false,
    };
  }

  const parentDir = normalizePosixDir(path.posix.dirname(expanded));
  const fragment = path.posix.basename(expanded);
  return {
    mode: 'prefix_and_search',
    baseDir: parentDir,
    fragment,
    showHidden: fragment.startsWith('.'),
  };
}

interface CandidateItem {
  item: PathSuggestionItem;
  rank: number;
  depth: number;
}

interface DirChildEntry {
  name: string;
  fullPath: string;
  inodeKey: string | null;
}

async function statDirInodeKey(fullPath: string): Promise<string | null> {
  try {
    const st = await fs.stat(fullPath);
    if (!st.isDirectory()) return null;
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

async function listSubdirectoriesLocal(
  dirPath: string,
  opts: {
    showHidden: boolean;
    skipIgnored: boolean;
    skipVirtualRoots?: boolean;
  }
): Promise<DirChildEntry[]> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: DirChildEntry[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!opts.showHidden && name.startsWith('.')) continue;
    if (opts.skipIgnored && SKIP_DIRS.has(name)) continue;

    const fullPath = dirPath === '/' ? `/${name}` : `${dirPath}/${name}`;
    if (opts.skipVirtualRoots && VIRTUAL_ROOT_DIRS.has(fullPath)) continue;

    if (entry.isDirectory()) {
      results.push({ name, fullPath, inodeKey: null });
    } else if (entry.isSymbolicLink()) {
      const inodeKey = await statDirInodeKey(fullPath);
      if (inodeKey) {
        results.push({ name, fullPath, inodeKey });
      }
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return results;
}

function makeItem(
  absPath: string,
  homeDir: string,
  matchKind: PathSuggestionMatchKind
): PathSuggestionItem {
  const cleanAbs = normalizePosixDir(absPath);
  const displayPath = formatDisplayPath(cleanAbs, homeDir);
  const name = displayPath === '~' ? '~' : cleanAbs === '/' ? '/' : path.posix.basename(cleanAbs);
  return {
    path: cleanAbs,
    displayPath,
    name,
    matchKind,
  };
}

function rankMatch(
  name: string,
  relPath: string,
  fragLower: string,
  depth: number
): { rank: number; matchKind: PathSuggestionMatchKind } | null {
  const nameLower = name.toLowerCase();
  if (depth === 1) {
    if (nameLower === fragLower) return { rank: 0, matchKind: 'prefix' };
    if (nameLower.startsWith(fragLower)) return { rank: 1, matchKind: 'prefix' };
    if (nameLower.includes(fragLower)) return { rank: 2, matchKind: 'segment' };
    return null;
  }

  if (nameLower === fragLower) return { rank: 3, matchKind: 'segment' };
  if (nameLower.startsWith(fragLower)) return { rank: 4, matchKind: 'segment' };
  if (nameLower.includes(fragLower)) return { rank: 5, matchKind: 'segment' };
  if (relPath.toLowerCase().includes(fragLower)) return { rank: 6, matchKind: 'segment' };
  return null;
}

export interface ListLocalPathsOptions {
  limit?: number;
  homeDir?: string;
  timeoutMs?: number;
  maxVisitedDirs?: number;
}

/**
 * VSCode-style local directory path autocomplete supporting:
 * - Default home dir + immediate subdirectories (when query is empty / `~` / `~/`)
 * - Directory browsing with trailing `/` or `..`
 * - Prefix & substring matching on direct children
 * - Bounded depth-3 BFS segment/substring search with `(dev, ino)` symlink-loop protection
 */
export async function listLocalPaths(
  rawQuery: string,
  opts: ListLocalPathsOptions = {}
): Promise<HostPathsResponse> {
  const homeDir = normalizePosixDir(opts.homeDir ?? os.homedir());
  const limit = clampPathLimit(opts.limit);
  const timeoutMs = Math.max(150, opts.timeoutMs ?? 1200);
  const maxVisitedDirs = Math.max(20, opts.maxVisitedDirs ?? 500);
  const deadline = Date.now() + timeoutMs;

  const query = rawQuery.trim();
  const parsed = parsePathQuery(query, homeDir);

  if (parsed.mode === 'home_default') {
    const items: PathSuggestionItem[] = [makeItem(homeDir, homeDir, 'child')];
    const children = await listSubdirectoriesLocal(homeDir, {
      showHidden: false,
      skipIgnored: false,
    });
    for (const child of children) {
      if (items.length >= limit) break;
      items.push(makeItem(child.fullPath, homeDir, 'child'));
    }
    return { homeDir, baseDir: homeDir, query, items };
  }

  if (parsed.mode === 'browse_dir') {
    const children = await listSubdirectoriesLocal(parsed.baseDir, {
      showHidden: false,
      skipIgnored: false,
      skipVirtualRoots: parsed.baseDir === '/',
    });
    const items = children.slice(0, limit).map((child) => makeItem(child.fullPath, homeDir, 'child'));
    return { homeDir, baseDir: parsed.baseDir, query, items };
  }

  // `prefix_and_search` or `segment_search`: bounded BFS up to depth 3 under `parsed.baseDir`
  const fragLower = parsed.fragment.toLowerCase();
  const rootInode = await statDirInodeKey(parsed.baseDir);
  if (!rootInode) {
    return { homeDir, baseDir: parsed.baseDir, query, items: [] };
  }

  const visitedInodes = new Set<string>([rootInode]);
  const seenPaths = new Set<string>();
  const candidates: CandidateItem[] = [];

  const allowDeepSearch =
    parsed.baseDir !== '/' &&
    (parsed.mode === 'segment_search' || parsed.fragment.length >= 2);
  const maxDepth = allowDeepSearch ? 3 : 1;

  interface QueueNode {
    dirPath: string;
    relPrefix: string;
    depth: number;
  }

  const queue: QueueNode[] = [{ dirPath: parsed.baseDir, relPrefix: '', depth: 0 }];
  let visitedDirs = 0;

  while (queue.length > 0 && visitedDirs < maxVisitedDirs && Date.now() < deadline) {
    const node = queue.shift()!;
    visitedDirs += 1;

    const nextDepth = node.depth + 1;
    const children = await listSubdirectoriesLocal(node.dirPath, {
      showHidden: parsed.showHidden,
      skipIgnored: nextDepth >= 2 || parsed.mode === 'segment_search',
      skipVirtualRoots: node.dirPath === '/',
    });

    for (const child of children) {
      if (Date.now() >= deadline) break;

      const relPath = node.relPrefix ? `${node.relPrefix}/${child.name}` : child.name;
      const matched = rankMatch(child.name, relPath, fragLower, nextDepth);
      if (matched && !seenPaths.has(child.fullPath)) {
        seenPaths.add(child.fullPath);
        candidates.push({
          item: makeItem(child.fullPath, homeDir, matched.matchKind),
          rank: matched.rank,
          depth: nextDepth,
        });
      }

      if (nextDepth < maxDepth && !SKIP_DIRS.has(child.name)) {
        // Resolve (dev, ino) before enqueueing to guarantee immunity to symlink loops & bind cycles
        const inodeKey = child.inodeKey ?? (await statDirInodeKey(child.fullPath));
        if (inodeKey && !visitedInodes.has(inodeKey)) {
          visitedInodes.add(inodeKey);
          queue.push({
            dirPath: child.fullPath,
            relPrefix: relPath,
            depth: nextDepth,
          });
        }
      }
    }

    // Early stop once we have finished depth 1 and already collected enough high-quality hits
    if (node.depth >= 1 && candidates.length >= limit * 3) {
      break;
    }
  }

  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.item.path.length !== b.item.path.length) return a.item.path.length - b.item.path.length;
    return a.item.path.localeCompare(b.item.path, undefined, { sensitivity: 'base' });
  });

  return {
    homeDir,
    baseDir: parsed.baseDir,
    query,
    items: candidates.slice(0, limit).map((c) => c.item),
  };
}

const REMOTE_PATH_SUGGEST_PYTHON = [
  'import collections, json, os, posixpath, sys, time',
  'payload = json.loads(sys.argv[1])',
  'q = str(payload.get("q") or "").strip()',
  'limit = max(1, min(25, int(payload.get("limit") or 20)))',
  'SKIP_DIRS = {"node_modules", ".git", ".cache", "dist", "build", "__pycache__", ".venv", ".next", "target"}',
  'VIRTUAL_ROOTS = {"/proc", "/sys", "/dev", "/run"}',
  'def norm_dir(d):',
  '  n = posixpath.normpath(d or "/")',
  '  return n[:-1] if len(n) > 1 and n.endswith("/") else n',
  'home = norm_dir(os.path.expanduser("~"))',
  'def disp(p):',
  '  p = norm_dir(p)',
  '  if p == home: return "~"',
  '  if home != "/" and p.startswith(home + "/"): return "~/" + p[len(home) + 1:]',
  '  return p',
  'def mk(p, kind):',
  '  p = norm_dir(p)',
  '  dp = disp(p)',
  '  nm = "~" if dp == "~" else ("/" if p == "/" else posixpath.basename(p))',
  '  return {"path": p, "displayPath": dp, "name": nm, "matchKind": kind}',
  'def stat_dir_ino(p):',
  '  try:',
  '    st = os.stat(p)',
  '    if os.path.isdir(p): return (st.st_dev, st.st_ino)',
  '  except Exception: pass',
  '  return None',
  'def list_subdirs(d, show_hidden, skip_ignored, skip_virtual):',
  '  out = []',
  '  try:',
  '    with os.scandir(d) as it:',
  '      for e in it:',
  '        nm = e.name',
  '        if not show_hidden and nm.startswith("."): continue',
  '        if skip_ignored and nm in SKIP_DIRS: continue',
  '        fp = ("/" + nm) if d == "/" else (d + "/" + nm)',
  '        if skip_virtual and fp in VIRTUAL_ROOTS: continue',
  '        try:',
  '          if e.is_dir(follow_symlinks=False):',
  '            out.append((nm, fp, None))',
  '          elif e.is_symlink():',
  '            ik = stat_dir_ino(fp)',
  '            if ik is not None: out.append((nm, fp, ik))',
  '        except Exception: pass',
  '  except Exception: pass',
  '  out.sort(key=lambda x: x[0].lower())',
  '  return out',
  'def resolve_path(base, rel):',
  '  return norm_dir(posixpath.normpath(posixpath.join(base, rel)))',
  'if not q or q in ("~", "~/"):',
  '  items = [mk(home, "child")]',
  '  for nm, fp, _ in list_subdirs(home, False, False, False):',
  '    if len(items) >= limit: break',
  '    items.append(mk(fp, "child"))',
  '  print(json.dumps({"homeDir": home, "baseDir": home, "query": q, "items": items}, ensure_ascii=False))',
  '  sys.exit(0)',
  'if q in (".", "~/.") or q.endswith("/."):',
  '  if q in (".", "~/."): base = home',
  '  else:',
  '    pref = q[:-1]',
  '    base = resolve_path(home, pref[2:].lstrip("/")) if pref.startswith("~/") else (norm_dir(pref) if pref.startswith("/") else resolve_path(home, pref))',
  '  mode, frag, show_hidden = "prefix_and_search", ".", True',
  'elif "/" not in q and q != "..":',
  '  mode, base, frag, show_hidden = "segment_search", home, q, q.startswith(".")',
  'else:',
  '  browse_exact = q.endswith("/") or q == ".." or q.endswith("/..")',
  '  exp = resolve_path(home, q[2:].lstrip("/")) if q.startswith("~/") else (norm_dir(q) if q.startswith("/") else resolve_path(home, q))',
  '  if browse_exact:',
  '    if exp == home:',
  '      items = [mk(home, "child")]',
  '      for nm, fp, _ in list_subdirs(home, False, False, False):',
  '        if len(items) >= limit: break',
  '        items.append(mk(fp, "child"))',
  '      print(json.dumps({"homeDir": home, "baseDir": home, "query": q, "items": items}, ensure_ascii=False))',
  '      sys.exit(0)',
  '    items = [mk(fp, "child") for _, fp, _ in list_subdirs(exp, False, False, exp == "/")[:limit]]',
  '    print(json.dumps({"homeDir": home, "baseDir": exp, "query": q, "items": items}, ensure_ascii=False))',
  '    sys.exit(0)',
  '  base = norm_dir(posixpath.dirname(exp))',
  '  frag = posixpath.basename(exp)',
  '  mode, show_hidden = "prefix_and_search", frag.startswith(".")',
  'root_ino = stat_dir_ino(base)',
  'if root_ino is None:',
  '  print(json.dumps({"homeDir": home, "baseDir": base, "query": q, "items": []}, ensure_ascii=False))',
  '  sys.exit(0)',
  'frag_l = frag.lower()',
  'allow_deep = (base != "/") and (mode == "segment_search" or len(frag) >= 2)',
  'max_depth = 3 if allow_deep else 1',
  'deadline = time.monotonic() + 1.2',
  'visited_inos = {root_ino}',
  'seen = set()',
  'cands = []',
  'dq = collections.deque([(base, "", 0)])',
  'vdirs = 0',
  'while dq and vdirs < 500 and time.monotonic() < deadline:',
  '  d, rp, dep = dq.popleft()',
  '  vdirs += 1',
  '  nd = dep + 1',
  '  for nm, fp, ik in list_subdirs(d, show_hidden, nd >= 2 or mode == "segment_search", d == "/"):',
  '    if time.monotonic() >= deadline: break',
  '    rel = (rp + "/" + nm) if rp else nm',
  '    nl = nm.lower()',
  '    rk = None',
  '    if nd == 1:',
  '      if nl == frag_l: rk = (0, "prefix")',
  '      elif nl.startswith(frag_l): rk = (1, "prefix")',
  '      elif frag_l in nl: rk = (2, "segment")',
  '    else:',
  '      if nl == frag_l: rk = (3, "segment")',
  '      elif nl.startswith(frag_l): rk = (4, "segment")',
  '      elif frag_l in nl: rk = (5, "segment")',
  '      elif frag_l in rel.lower(): rk = (6, "segment")',
  '    if rk is not None and fp not in seen:',
  '      seen.add(fp)',
  '      cands.append((rk[0], nd, len(fp), fp.lower(), mk(fp, rk[1])))',
  '    if nd < max_depth and nm not in SKIP_DIRS:',
  '      if ik is None: ik = stat_dir_ino(fp)',
  '      if ik is not None and ik not in visited_inos:',
  '        visited_inos.add(ik)',
  '        dq.append((fp, rel, nd))',
  '  if dep >= 1 and len(cands) >= limit * 3: break',
  'cands.sort(key=lambda x: (x[0], x[1], x[2], x[3]))',
  'print(json.dumps({"homeDir": home, "baseDir": base, "query": q, "items": [c[4] for c in cands[:limit]]}, ensure_ascii=False))',
].join('\n');

/**
 * Builds the safely single-quoted remote python3 command for `GET /api/hosts/:hostId/paths`.
 * All user input is passed strictly as JSON in `sys.argv[1]` (never interpolated into shell or python code).
 */
export function buildRemoteListPathsCommand(query: string, limit?: number): string {
  const cleanLimit = clampPathLimit(limit);
  const payload = JSON.stringify({ q: query.trim(), limit: cleanLimit });
  return `python3 -c ${shellQuote(REMOTE_PATH_SUGGEST_PYTHON)} ${shellQuote(payload)}`;
}

export function parseRemoteListPathsOutput(stdout: string, fallbackQuery: string): HostPathsResponse {
  const parsed = JSON.parse(stdout) as Partial<HostPathsResponse>;
  const homeDir = typeof parsed.homeDir === 'string' && parsed.homeDir ? parsed.homeDir : '/';
  const baseDir = typeof parsed.baseDir === 'string' && parsed.baseDir ? parsed.baseDir : homeDir;
  const query = typeof parsed.query === 'string' ? parsed.query : fallbackQuery.trim();
  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const items: PathSuggestionItem[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const p = typeof item.path === 'string' ? item.path : '';
    const dp = typeof item.displayPath === 'string' ? item.displayPath : p;
    const nm = typeof item.name === 'string' ? item.name : path.posix.basename(p) || p;
    const mk =
      item.matchKind === 'child' || item.matchKind === 'prefix' || item.matchKind === 'segment'
        ? item.matchKind
        : 'segment';
    if (p) {
      items.push({ path: p, displayPath: dp, name: nm, matchKind: mk });
    }
  }
  return { homeDir, baseDir, query, items };
}

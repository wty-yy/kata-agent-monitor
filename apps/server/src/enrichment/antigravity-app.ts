import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type {
  AgentKind,
  ConversationTurnItem,
  GoalProgress,
  LatestReplySummary,
} from '@agent-monitor/shared';
import {
  AGY_TRANSCRIPT_READ_MAX_BYTES,
  AgyEnricher,
  parseAgyTimestamp,
  parseAgyTranscriptTurns,
  readAgyTranscriptTail,
} from './agy-enricher.js';
import { cleanSingleLineText } from './terminal-cleaner.js';

export const ANTIGRAVITY_APP_SESSION_ID = '$antigravity-app';
export const ANTIGRAVITY_APP_SESSION_NAME = 'antigravity-app';

const DEFAULT_PROC_SCAN_CACHE_MS = 5000;
const DB_REOPEN_COOLDOWN_MS = 4000;
const MAX_ANNOTATION_CACHE_ENTRIES = 512;
const DEFAULT_MAX_TURNS = 40;
const FRESH_RUNNING_SUBAGENT_WINDOW_MS = 60 * 60 * 1000; // 60 minutes

const PRESENCE_LOCK_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const LANGUAGE_SERVER_EXE_RE = /^language_server(?:[._-].*)?$/i;

export function makeAntigravityAppPaneId(conversationId: string): string {
  return `agyapp:${conversationId}`;
}

export function isAntigravityAppPaneId(paneId: string): boolean {
  return parseAntigravityAppPaneId(paneId) !== null;
}

export function parseAntigravityAppPaneId(paneId: string): { conversationId: string } | null {
  const m = paneId.match(/^agyapp:([A-Za-z0-9._-]+)$/);
  if (!m) return null;
  const conversationId = m[1];
  if (conversationId === '.' || conversationId === '..') {
    return null;
  }
  return { conversationId };
}

export interface AntigravityAppAnnotation {
  title: string | null;
  lastUserViewAt: number | null;
  pinned: boolean;
  markedAsUnread: boolean;
}

export interface AntigravityAppProcState {
  isAppRunning: boolean;
  /** True when `/proc` was actually readable with live PIDs (so `isAppRunning === false` proves App is closed). */
  procScanVerified?: boolean;
  languageServerPids: number[];
  openConversationIds: ReadonlySet<string>;
}

/**
 * Structurally compatible with `AntigravityAppPaneMeta` in `@agent-monitor/shared`.
 */
export interface AntigravityAppPaneMeta {
  conversationId: string;
  projectId: string | null;
  projectName: string | null;
  workspacePath: string;
  isAppRunning: boolean;
  isOpenInApp: boolean;
  isArchivedInApp: boolean;
  model: string | null;
  subagentCount: number;
  lastUserViewAt: number | null;
  canSendInput: false;
}

export interface AntigravityAppSession {
  paneId: string;
  conversationId: string;
  agentKind: AgentKind;
  title: string;
  preview: string | null;
  projectId: string | null;
  projectName: string | null;
  workspacePath: string;
  groupName: string;
  model: string | null;
  status: string;
  notFullyIdle: boolean;
  stepCount: number;
  isRunning: boolean;
  isMonitoring: boolean;
  waitingForUser: boolean;
  promptHint: string | null;
  latestPrompt: string | null;
  latestReply: LatestReplySummary | null;
  hasReplyForLatestPrompt: boolean;
  currentProgress: string | null;
  goalProgress: GoalProgress | null;
  lastModifiedMs: number | null;
  lastUserInputMs: number | null;
  lastPromptAtMs: number | null;
  lastUserViewAt: number | null;
  isAppRunning: boolean;
  isOpenInApp: boolean;
  isArchivedInApp: boolean;
  pinnedInApp: boolean;
  markedAsUnreadInApp: boolean;
  subagentCount: number;
  activeSubagentCount: number;
  languageServerPid: number;
  meta: AntigravityAppPaneMeta;
}

export interface AntigravityAppTranscriptOptions {
  paneKey?: string;
  maxTurns?: number;
}

/**
 * Read-only structured transcript payload for Antigravity App conversations.
 * Structurally compatible with `StandaloneTranscriptResponse` as well as dedicated App views.
 */
export interface AntigravityAppTranscriptResponse {
  paneKey: string;
  conversationId: string;
  sessionTitle: string | null;
  title: string | null;
  model: string | null;
  cwd: string;
  agentType: AgentKind;
  updatedAt: number;
  turns: ConversationTurnItem[];
  totalTurns: number;
  truncated: boolean;
  transcriptSource: 'agy' | 'none';
  canSendInput: false;
  terminalApp: 'antigravity-app';
  terminalLabel: 'Antigravity App';
  pid: number;
  tty: null;
  standaloneMeta: null;
  antigravityAppMeta: AntigravityAppPaneMeta;
}

export interface AntigravityAppMonitorOptions {
  /** Defaults to `~/.gemini/antigravity`. */
  baseDir?: string;
  /** Defaults to `/proc` (overridable for isolated unit tests). */
  procRoot?: string;
  /** Cache TTL for `/proc` presence scan in ms. Defaults to 1500 ms. */
  procScanCacheMs?: number;
  /** Bounded byte tail window for transcript reads (clamped 64 KB..4 MB, default 3 MB). */
  transcriptMaxBytes?: number;
  /** Clock provider for deterministic tests. */
  now?: () => number;
}

interface AppSummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  status: string;
  not_fully_idle: number | boolean;
  step_count: number;
  last_modified_time: string;
  last_user_input_time: string;
  workspace_uris: string;
  project_id: string;
}

interface FtsMetaRow {
  conversation_id: string;
  project: string | null;
  workspace: string | null;
  archived: number | string | null;
  title: string | null;
}

interface SubagentCountRow {
  parent_conversation_id: string;
  total_count: number;
  active_count: number;
  running_count: number;
  has_zero_ts_running: number;
  latest_running_modified_time: string | null;
}

interface SubagentStats {
  total: number;
  active: number;
  running: number;
  hasZeroTsRunning: boolean;
  latestRunningModifiedMs: number | null;
}

interface CachedAnnotationEntry {
  mtimeMs: number;
  size: number;
  value: AntigravityAppAnnotation;
}

function unescapePbtxtString(raw: string): string {
  const bytes: number[] = [];
  const pushUtf8 = (str: string) => {
    for (const b of Buffer.from(str, 'utf8')) {
      bytes.push(b);
    }
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      pushUtf8(ch);
      continue;
    }

    const next = raw[i + 1];
    // Octal escape: \NNN (used by protobuf text format for non-ASCII UTF-8 bytes)
    if (next >= '0' && next <= '7') {
      let oct = next;
      let j = i + 2;
      while (j < raw.length && oct.length < 3 && raw[j] >= '0' && raw[j] <= '7') {
        oct += raw[j];
        j += 1;
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i = j - 1;
      continue;
    }

    // Hex escape: \xHH
    if ((next === 'x' || next === 'X') && i + 3 < raw.length) {
      const hex = raw.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16) & 0xff);
        i += 3;
        continue;
      }
    }

    // Unicode escape: \uXXXX
    if (next === 'u' && i + 5 < raw.length) {
      const hex = raw.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        pushUtf8(String.fromCharCode(Number.parseInt(hex, 16)));
        i += 5;
        continue;
      }
    }

    switch (next) {
      case '"':
        bytes.push(0x22);
        break;
      case "'":
        bytes.push(0x27);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      default:
        pushUtf8(next);
        break;
    }
    i += 1;
  }

  return Buffer.from(bytes).toString('utf8');
}

/**
 * Pure parser for `~/.gemini/antigravity/annotations/<id>.pbtxt`.
 */
export function parseAntigravityAnnotationPbtxt(raw: string): AntigravityAppAnnotation {
  let title: string | null = null;
  let lastUserViewAt: number | null = null;
  let pinned = false;
  let markedAsUnread = false;

  if (!raw || typeof raw !== 'string') {
    return { title, lastUserViewAt, pinned, markedAsUnread };
  }

  const titleMatch = raw.match(/(?:^|[\s{,])title\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (titleMatch?.[1] !== undefined) {
    const decoded = unescapePbtxtString(titleMatch[1]).trim();
    if (decoded) {
      title = decoded;
    }
  }

  const viewMatch = raw.match(/last_user_view_time\s*:\s*\{([^}]*)\}/);
  if (viewMatch?.[1]) {
    const secMatch = viewMatch[1].match(/\bseconds\s*:\s*(-?\d+)/);
    const nanosMatch = viewMatch[1].match(/\bnanos\s*:\s*(\d+)/);
    if (secMatch?.[1]) {
      const seconds = Number.parseInt(secMatch[1], 10);
      const nanos = nanosMatch?.[1] ? Number.parseInt(nanosMatch[1], 10) : 0;
      if (Number.isFinite(seconds) && seconds > 0) {
        const extraMs = Number.isFinite(nanos) && nanos > 0 ? Math.floor(nanos / 1_000_000) : 0;
        lastUserViewAt = seconds * 1000 + extraMs;
      }
    }
  }

  const pinnedMatch = raw.match(/(?:^|[\s{,])pinned\s*:\s*(true|false|1|0)\b/i);
  if (pinnedMatch?.[1]) {
    const v = pinnedMatch[1].toLowerCase();
    pinned = v === 'true' || v === '1';
  }

  const unreadMatch = raw.match(/(?:^|[\s{,])marked_as_unread\s*:\s*(true|false|1|0)\b/i);
  if (unreadMatch?.[1]) {
    const v = unreadMatch[1].toLowerCase();
    markedAsUnread = v === 'true' || v === '1';
  }

  return { title, lastUserViewAt, pinned, markedAsUnread };
}

/**
 * Parses `workspace_uris` from `conversation_summaries` (e.g. `["file:///home/user/proj"]`)
 * into a clean local filesystem path, or `''` if absent.
 */
export function parseAntigravityWorkspacePath(rawWorkspaceUris: string | null | undefined): string {
  if (!rawWorkspaceUris || typeof rawWorkspaceUris !== 'string') return '';
  const trimmed = rawWorkspaceUris.trim();
  if (!trimmed) return '';

  let firstUri: string | null = null;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) {
            firstUri = item.trim();
            break;
          }
        }
      }
    } catch {
      // Fall back to treating raw string as single URI
    }
  }
  if (!firstUri) {
    firstUri = trimmed;
  }

  if (firstUri.startsWith('file://')) {
    try {
      return fileURLToPath(firstUri);
    } catch {
      try {
        return decodeURIComponent(firstUri.replace(/^file:\/\//, ''));
      } catch {
        return firstUri.replace(/^file:\/\//, '');
      }
    }
  }

  return firstUri;
}

/**
 * Returns true if the `/proc/<pid>/cmdline` argv array belongs to an Antigravity App
 * `language_server` process (`--app_data_dir antigravity`), strictly excluding
 * `antigravity-cli`, `antigravity-ide`, and shell/grep processes.
 */
export function isAntigravityAppLanguageServerArgs(args: string[]): boolean {
  if (args.length === 0) return false;
  const exeBase = path.posix.basename((args[0] ?? '').replace(/\\/g, '/'));
  if (!LANGUAGE_SERVER_EXE_RE.test(exeBase)) {
    return false;
  }

  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token === '--app_data_dir' && i + 1 < args.length) {
      return args[i + 1] === 'antigravity';
    }
    if (token.startsWith('--app_data_dir=')) {
      return token.slice('--app_data_dir='.length) === 'antigravity';
    }
  }
  return false;
}

function isSafeConversationId(conversationId: string): boolean {
  return (
    typeof conversationId === 'string' &&
    conversationId.length > 0 &&
    !conversationId.includes('/') &&
    !conversationId.includes('\\') &&
    !conversationId.includes('..')
  );
}

function normalizeExcludeSet(
  excludeConversationIds?: ReadonlySet<string>
): ReadonlySet<string> | null {
  if (!excludeConversationIds || excludeConversationIds.size === 0) return null;
  const lowered = new Set<string>();
  for (const id of excludeConversationIds) {
    if (typeof id === 'string' && id.trim()) {
      lowered.add(id.trim().toLowerCase());
    }
  }
  return lowered.size > 0 ? lowered : null;
}

/**
 * Strictly read-only discovery, metadata enrichment, presence detection, and transcript reader
 * for native desktop Antigravity App conversations under `~/.gemini/antigravity/`.
 */
export class AntigravityAppMonitor {
  private readonly baseDir: string;
  private readonly dbPath: string;
  private readonly procRoot: string;
  private readonly procScanCacheMs: number;
  private readonly transcriptMaxBytes: number;
  private readonly nowFn: () => number;
  private readonly agyEnricher: AgyEnricher;

  private readonlyDb: Database.Database | null = null;
  private readonlyDbIno: number | null = null;
  private lastOpenFailedAt: number | null = null;

  private readonly annotationCache = new Map<string, CachedAnnotationEntry>();
  private procScanCache: { at: number; state: AntigravityAppProcState } | null = null;

  constructor(options: AntigravityAppMonitorOptions = {}) {
    this.baseDir = options.baseDir ?? path.join(os.homedir(), '.gemini', 'antigravity');
    this.dbPath = path.join(this.baseDir, 'conversation_summaries.db');
    this.procRoot = options.procRoot ?? '/proc';
    this.procScanCacheMs = options.procScanCacheMs ?? DEFAULT_PROC_SCAN_CACHE_MS;
    this.transcriptMaxBytes = options.transcriptMaxBytes ?? AGY_TRANSCRIPT_READ_MAX_BYTES;
    this.nowFn = options.now ?? (() => Date.now());
    // Dedicated AgyEnricher scoped strictly to this App baseDir (never scans ~/.agy*-home CLI profiles)
    this.agyEnricher = new AgyEnricher(this.baseDir);
  }

  public getBaseDir(): string {
    return this.baseDir;
  }

  public isAvailable(): boolean {
    try {
      return fs.statSync(this.dbPath).isFile();
    } catch {
      return false;
    }
  }

  private closeDbHandle(): void {
    if (this.readonlyDb) {
      try {
        this.readonlyDb.close();
      } catch {
        // Ignore close error
      }
      this.readonlyDb = null;
      this.readonlyDbIno = null;
    }
  }

  private getReadonlyDb(): Database.Database | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.dbPath);
      if (!stat.isFile()) {
        this.closeDbHandle();
        this.lastOpenFailedAt = null;
        return null;
      }
    } catch {
      this.closeDbHandle();
      this.lastOpenFailedAt = null;
      return null;
    }

    if (this.readonlyDb && this.readonlyDbIno === stat.ino) {
      return this.readonlyDb;
    }
    if (this.readonlyDb) {
      this.closeDbHandle();
    }

    const now = this.nowFn();
    if (this.lastOpenFailedAt !== null && now - this.lastOpenFailedAt < DB_REOPEN_COOLDOWN_MS) {
      return null;
    }

    try {
      const db = new Database(this.dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 1500,
      });
      this.readonlyDb = db;
      this.readonlyDbIno = stat.ino;
      this.lastOpenFailedAt = null;
      return db;
    } catch {
      this.lastOpenFailedAt = now;
      return null;
    }
  }

  private handleDbQueryError(err: unknown): void {
    const code = String((err as { code?: unknown })?.code ?? '');
    if (!code.includes('BUSY') && !code.includes('LOCKED')) {
      this.closeDbHandle();
    }
  }

  private hasLocalConversationArtifacts(conversationId: string): boolean {
    const convDbPath = path.join(this.baseDir, 'conversations', `${conversationId}.db`);
    if (fs.existsSync(convDbPath)) return true;
    const brainDir = path.join(this.baseDir, 'brain', conversationId);
    return fs.existsSync(brainDir);
  }

  /**
   * Reads `annotations/<conversationId>.pbtxt` with mtime+size caching.
   */
  public readAnnotation(conversationId: string): AntigravityAppAnnotation | null {
    if (!isSafeConversationId(conversationId)) return null;
    const filePath = path.join(this.baseDir, 'annotations', `${conversationId}.pbtxt`);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) {
        this.annotationCache.delete(filePath);
        return null;
      }
    } catch {
      this.annotationCache.delete(filePath);
      return null;
    }

    const cached = this.annotationCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }

    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = parseAntigravityAnnotationPbtxt(raw);
      if (this.annotationCache.size >= MAX_ANNOTATION_CACHE_ENTRIES) {
        this.annotationCache.clear();
      }
      this.annotationCache.set(filePath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        value: parsed,
      });
      return parsed;
    } catch {
      return cached?.value ?? null;
    }
  }

  /**
   * Performs a 1.5s-cached read-only `/proc` scan to locate any running Antigravity App
   * `language_server` (`--app_data_dir antigravity`) and inspect its open `presence/<id>.lock` FDs.
   * Gracefully degrades to `isAppRunning = false` on non-Linux or permission errors (`EACCES`).
   */
  public scanAppPresence(): AntigravityAppProcState {
    const now = this.nowFn();
    if (this.procScanCache && now - this.procScanCache.at < this.procScanCacheMs) {
      return this.procScanCache.state;
    }

    const empty: AntigravityAppProcState = {
      isAppRunning: false,
      procScanVerified: false,
      languageServerPids: [],
      openConversationIds: new Set<string>(),
    };

    if (this.procRoot === '/proc' && process.platform !== 'linux') {
      this.procScanCache = { at: now, state: empty };
      return empty;
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(this.procRoot);
    } catch {
      this.procScanCache = { at: now, state: empty };
      return empty;
    }

    const procScanVerified = entries.some((name) => /^\d+$/.test(name));

    const presenceDirResolved = path.resolve(this.baseDir, 'presence');
    let presenceDirReal: string | null = null;
    try {
      presenceDirReal = fs.realpathSync(presenceDirResolved);
    } catch {
      presenceDirReal = null;
    }
    const allowedPresencePrefixes = new Set<string>([presenceDirResolved + path.sep]);
    if (presenceDirReal) {
      allowedPresencePrefixes.add(presenceDirReal + path.sep);
    }

    const languageServerPids: number[] = [];
    const openConversationIds = new Set<string>();

    for (const pidName of entries) {
      if (!/^\d+$/.test(pidName)) continue;
      const pid = Number.parseInt(pidName, 10);
      if (!Number.isFinite(pid) || pid <= 0) continue;

      let cmdRaw: string;
      try {
        cmdRaw = fs.readFileSync(path.join(this.procRoot, pidName, 'cmdline'), 'utf8');
      } catch {
        continue;
      }

      if (!cmdRaw.includes('language_server') || !cmdRaw.includes('antigravity')) {
        continue;
      }

      const args = cmdRaw.split('\0').filter(Boolean);
      if (!isAntigravityAppLanguageServerArgs(args)) {
        continue;
      }

      languageServerPids.push(pid);

      const fdDir = path.join(this.procRoot, pidName, 'fd');
      let fdEntries: string[];
      try {
        fdEntries = fs.readdirSync(fdDir);
      } catch {
        // EACCES or process exited; still record that language_server is running
        continue;
      }

      for (const fdName of fdEntries) {
        let target: string;
        try {
          target = fs.readlinkSync(path.join(fdDir, fdName));
        } catch {
          continue;
        }
        if (target.endsWith(' (deleted)')) continue;

        let lockFileName: string | null = null;
        for (const prefix of allowedPresencePrefixes) {
          if (target.startsWith(prefix)) {
            lockFileName = target.slice(prefix.length);
            break;
          }
        }
        if (!lockFileName) continue;
        if (lockFileName.includes('/') || lockFileName.includes('\\')) continue;

        const m = lockFileName.match(PRESENCE_LOCK_FILE_RE);
        if (m?.[1]) {
          openConversationIds.add(m[1].toLowerCase());
        }
      }
    }

    const state: AntigravityAppProcState = {
      isAppRunning: languageServerPids.length > 0,
      procScanVerified,
      languageServerPids,
      openConversationIds,
    };
    this.procScanCache = { at: now, state };
    return state;
  }

  /**
   * Non-blocking async `/proc` scan for Antigravity App `language_server` processes and open
   * `presence/<id>.lock` FDs, preventing main-thread event-loop stalls when scanning 1,000+ PIDs.
   */
  public async scanAppPresenceAsync(): Promise<AntigravityAppProcState> {
    const now = this.nowFn();
    if (this.procScanCache && now - this.procScanCache.at < this.procScanCacheMs) {
      return this.procScanCache.state;
    }

    const empty: AntigravityAppProcState = {
      isAppRunning: false,
      procScanVerified: false,
      languageServerPids: [],
      openConversationIds: new Set<string>(),
    };

    if (this.procRoot === '/proc' && process.platform !== 'linux') {
      this.procScanCache = { at: now, state: empty };
      return empty;
    }

    let entries: string[];
    try {
      entries = await fsp.readdir(this.procRoot);
    } catch {
      this.procScanCache = { at: now, state: empty };
      return empty;
    }

    const numericNames = entries.filter((name) => /^\d+$/.test(name));
    const procScanVerified = numericNames.length > 0;

    const presenceDirResolved = path.resolve(this.baseDir, 'presence');
    let presenceDirReal: string | null = null;
    try {
      presenceDirReal = await fsp.realpath(presenceDirResolved);
    } catch {
      presenceDirReal = null;
    }
    const allowedPresencePrefixes = new Set<string>([presenceDirResolved + path.sep]);
    if (presenceDirReal) {
      allowedPresencePrefixes.add(presenceDirReal + path.sep);
    }

    const languageServerPids: number[] = [];
    const openConversationIds = new Set<string>();
    const CHUNK_SIZE = 64;

    for (let offset = 0; offset < numericNames.length; offset += CHUNK_SIZE) {
      const slice = numericNames.slice(offset, offset + CHUNK_SIZE);
      const cmdRaws = await Promise.all(
        slice.map(async (pidName) => {
          try {
            return await fsp.readFile(path.join(this.procRoot, pidName, 'cmdline'), 'utf8');
          } catch {
            return '';
          }
        })
      );

      for (let i = 0; i < slice.length; i++) {
        const cmdRaw = cmdRaws[i];
        if (!cmdRaw || !cmdRaw.includes('language_server') || !cmdRaw.includes('antigravity')) {
          continue;
        }
        const args = cmdRaw.split('\0').filter(Boolean);
        if (!isAntigravityAppLanguageServerArgs(args)) continue;

        const pidName = slice[i];
        const pid = Number.parseInt(pidName, 10);
        if (!Number.isFinite(pid) || pid <= 0) continue;
        languageServerPids.push(pid);

        const fdDir = path.join(this.procRoot, pidName, 'fd');
        let fdEntries: string[];
        try {
          fdEntries = await fsp.readdir(fdDir);
        } catch {
          continue;
        }

        const targets = await Promise.all(
          fdEntries.map(async (fdName) => {
            try {
              return await fsp.readlink(path.join(fdDir, fdName));
            } catch {
              return '';
            }
          })
        );

        for (const target of targets) {
          if (!target || target.endsWith(' (deleted)')) continue;
          let lockFileName: string | null = null;
          for (const prefix of allowedPresencePrefixes) {
            if (target.startsWith(prefix)) {
              lockFileName = target.slice(prefix.length);
              break;
            }
          }
          if (!lockFileName || lockFileName.includes('/') || lockFileName.includes('\\')) continue;
          const m = lockFileName.match(PRESENCE_LOCK_FILE_RE);
          if (m?.[1]) {
            openConversationIds.add(m[1].toLowerCase());
          }
        }
      }
    }

    const state: AntigravityAppProcState = {
      isAppRunning: languageServerPids.length > 0,
      procScanVerified,
      languageServerPids,
      openConversationIds,
    };
    this.procScanCache = { at: now, state };
    return state;
  }

  private queryFtsMetadataMap(db: Database.Database): Map<string, FtsMetaRow> {
    const map = new Map<string, FtsMetaRow>();
    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, project, workspace, archived, title
           FROM conversations_fts
           WHERE chunk_index = -1`
        )
        .all() as FtsMetaRow[];
      for (const row of rows) {
        if (row.conversation_id) {
          map.set(row.conversation_id, row);
        }
      }
    } catch {
      // Gracefully degrade if DB does not include conversations_fts
    }
    return map;
  }

  private querySubagentCountsMap(db: Database.Database): Map<string, SubagentStats> {
    const map = new Map<string, SubagentStats>();
    try {
      const rows = db
        .prepare(
          `SELECT parent_conversation_id,
                  COUNT(*) AS total_count,
                  SUM(CASE WHEN killed = 0 THEN 1 ELSE 0 END) AS active_count,
                  SUM(CASE WHEN killed = 0 AND status = 'CASCADE_RUN_STATUS_RUNNING' THEN 1 ELSE 0 END) AS running_count,
                  MAX(CASE WHEN killed = 0 AND status = 'CASCADE_RUN_STATUS_RUNNING'
                                AND (last_modified_time = '' OR last_modified_time LIKE '0001-01-01%')
                           THEN 1 ELSE 0 END) AS has_zero_ts_running,
                  MAX(CASE WHEN killed = 0 AND status = 'CASCADE_RUN_STATUS_RUNNING'
                                AND last_modified_time != '' AND last_modified_time NOT LIKE '0001-01-01%'
                           THEN last_modified_time ELSE '' END) AS latest_running_modified_time
           FROM conversation_summaries
           WHERE app_data_dir = 'antigravity'
             AND nesting_depth = 1
             AND parent_conversation_id != ''
           GROUP BY parent_conversation_id`
        )
        .all() as SubagentCountRow[];
      for (const row of rows) {
        if (row.parent_conversation_id) {
          map.set(row.parent_conversation_id, {
            total: Number(row.total_count) || 0,
            active: Number(row.active_count) || 0,
            running: Number(row.running_count) || 0,
            hasZeroTsRunning: Boolean(Number(row.has_zero_ts_running)),
            latestRunningModifiedMs: parseAgyTimestamp(row.latest_running_modified_time),
          });
        }
      }
    } catch {
      // Gracefully ignore if query fails
    }
    return map;
  }

  private buildSession(
    row: AppSummaryRow,
    fts: FtsMetaRow | null,
    subagentCounts: SubagentStats,
    procState: AntigravityAppProcState,
    now: number
  ): AntigravityAppSession {
    const conversationId = row.conversation_id;
    const paneId = makeAntigravityAppPaneId(conversationId);
    const agy = this.agyEnricher.enrich(conversationId, now);
    const annotation = this.readAnnotation(conversationId);

    const workspacePath = parseAntigravityWorkspacePath(row.workspace_uris);
    const projectId = row.project_id?.trim() || null;
    const ftsProject = typeof fts?.project === 'string' ? fts.project.trim() : '';
    const ftsWorkspace = typeof fts?.workspace === 'string' ? fts.workspace.trim() : '';
    const projectName = ftsProject || ftsWorkspace || null;
    const workspaceBase = workspacePath ? path.basename(workspacePath) : '';
    const groupName = projectName || workspaceBase || 'default';

    const isArchivedInApp = Boolean(
      fts &&
        fts.archived !== null &&
        fts.archived !== undefined &&
        (Number(fts.archived) === 1 || String(fts.archived).toLowerCase() === 'true')
    );
    const isAppRunning = procState.isAppRunning;
    const isAppVerifiedClosed = procState.procScanVerified === true && !isAppRunning;
    const isOpenInApp = procState.openConversationIds.has(conversationId.toLowerCase());
    const languageServerPid = procState.languageServerPids[0] ?? 0;

    const status = agy?.status || row.status || '';
    const notFullyIdle = agy ? agy.notFullyIdle : Boolean(Number(row.not_fully_idle));
    const hasLiveRunningSubagent =
      !isAppVerifiedClosed &&
      subagentCounts.running > 0 &&
      (subagentCounts.hasZeroTsRunning ||
        (subagentCounts.latestRunningModifiedMs !== null &&
          now - subagentCounts.latestRunningModifiedMs <= FRESH_RUNNING_SUBAGENT_WINDOW_MS));

    let isRunning = isAppVerifiedClosed
      ? false
      : agy
        ? agy.isRunning
        : status === 'CASCADE_RUN_STATUS_RUNNING';
    let isMonitoring = isAppVerifiedClosed
      ? false
      : Boolean(!isRunning && ((agy ? agy.isMonitoring : false) || hasLiveRunningSubagent));
    const waitingForUser = isAppVerifiedClosed
      ? false
      : agy
        ? agy.waitingForUser
        : status.toUpperCase().includes('WAITING') || status.toUpperCase().includes('PENDING');
    const promptHint = waitingForUser
      ? (agy?.promptHint ?? (status ? `Status: ${status}` : null))
      : null;

    const summaryModifiedMs = parseAgyTimestamp(row.last_modified_time);
    const summaryUserInputMs = parseAgyTimestamp(row.last_user_input_time);
    const lastModifiedMs =
      Math.max(summaryModifiedMs ?? 0, agy?.lastModifiedMs ?? 0) || null;
    const lastUserInputMs = agy?.lastUserInputMs ?? summaryUserInputMs;
    const lastPromptAtMs = agy?.lastPromptAtMs ?? summaryUserInputMs;
    const lastUserViewAt = annotation?.lastUserViewAt ?? null;

    const latestPrompt = agy?.latestPrompt ?? null;
    const fallbackPromptTitle = latestPrompt ? cleanSingleLineText(latestPrompt, 72) : null;
    const title =
      annotation?.title ||
      row.title?.trim() ||
      agy?.title?.trim() ||
      (typeof fts?.title === 'string' ? fts.title.trim() : '') ||
      row.preview?.trim() ||
      fallbackPromptTitle ||
      conversationId.slice(0, 8);

    const model = agy?.model ?? null;
    const subagentCount = subagentCounts.total;

    let goalProgress: GoalProgress | null = agy?.goalProgress ?? null;
    if (isAppVerifiedClosed) {
      if (goalProgress?.active) {
        goalProgress =
          goalProgress.totalSteps > 0
            ? {
                ...goalProgress,
                active: false,
                scheduleInfo: null,
                phaseLabel: `已完成 ${goalProgress.doneSteps}/${goalProgress.totalSteps} 步`,
              }
            : null;
      }
    } else if (isMonitoring && hasLiveRunningSubagent && (!goalProgress || !goalProgress.active)) {
      const subagentPhase = `子代理执行中 · ${subagentCounts.running}/${subagentCount} 活跃`;
      goalProgress = goalProgress
        ? {
            ...goalProgress,
            active: true,
            phaseLabel: subagentPhase,
            updatedAt: subagentCounts.latestRunningModifiedMs ?? lastModifiedMs ?? now,
          }
        : {
            mode: 'background',
            active: true,
            goalTitle: null,
            phaseLabel: subagentPhase,
            steps: [],
            doneSteps: 0,
            totalSteps: 0,
            percent: null,
            currentStep: subagentPhase,
            scheduleInfo: null,
            swarmInfo: null,
            updatedAt: subagentCounts.latestRunningModifiedMs ?? lastModifiedMs ?? now,
          };
    }

    const meta: AntigravityAppPaneMeta = {
      conversationId,
      projectId,
      projectName,
      workspacePath,
      isAppRunning,
      isOpenInApp,
      isArchivedInApp,
      model,
      subagentCount,
      lastUserViewAt,
      canSendInput: false,
    };

    const hasReplyForLatestPrompt = isRunning
      ? false
      : latestPrompt
        ? (agy?.hasReplyForLatestPrompt ?? Boolean(agy?.latestReply))
        : true;
    const currentProgress =
      !isRunning && !isMonitoring && !waitingForUser && (hasReplyForLatestPrompt || !latestPrompt)
        ? null
        : (agy?.currentProgress ?? (isMonitoring ? (goalProgress?.phaseLabel ?? null) : null));

    return {
      paneId,
      conversationId,
      agentKind: 'agy',
      title,
      preview: row.preview?.trim() || agy?.preview || null,
      projectId,
      projectName,
      workspacePath,
      groupName,
      model,
      status,
      notFullyIdle,
      stepCount: agy?.stepCount ?? (Number(row.step_count) || 0),
      isRunning,
      isMonitoring,
      waitingForUser,
      promptHint,
      latestPrompt,
      latestReply: agy?.latestReply ?? null,
      hasReplyForLatestPrompt,
      currentProgress,
      goalProgress,
      lastModifiedMs,
      lastUserInputMs,
      lastPromptAtMs,
      lastUserViewAt,
      isAppRunning,
      isOpenInApp,
      isArchivedInApp,
      pinnedInApp: annotation?.pinned ?? false,
      markedAsUnreadInApp: annotation?.markedAsUnread ?? false,
      subagentCount,
      activeSubagentCount: subagentCounts.active,
      languageServerPid,
      meta,
    };
  }

  /**
   * Lists all native top-level Antigravity App conversations (`app_data_dir = 'antigravity'`,
   * `parent_conversation_id = ''`, `nesting_depth = 0`, `killed = 0`) that have local
   * conversation artifacts (`conversations/<id>.db` or `brain/<id>`), excluding any IDs
   * in `excludeConversationIds`.
   */
  public listSessions(excludeConversationIds?: ReadonlySet<string>): AntigravityAppSession[] {
    const db = this.getReadonlyDb();
    if (!db) return [];

    const now = this.nowFn();
    const excludeLower = normalizeExcludeSet(excludeConversationIds);

    let rows: AppSummaryRow[];
    try {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, status, not_fully_idle, step_count,
                  last_modified_time, last_user_input_time, workspace_uris, project_id
           FROM conversation_summaries
           WHERE app_data_dir = 'antigravity'
             AND parent_conversation_id = ''
             AND nesting_depth = 0
             AND killed = 0
           ORDER BY last_modified_time DESC`
        )
        .all() as AppSummaryRow[];
    } catch (err) {
      this.handleDbQueryError(err);
      return [];
    }

    if (rows.length === 0) return [];

    const ftsMap = this.queryFtsMetadataMap(db);
    const subagentMap = this.querySubagentCountsMap(db);
    const procState = this.scanAppPresence();

    const filteredRows: AppSummaryRow[] = [];
    for (const row of rows) {
      const conversationId = row.conversation_id?.trim();
      if (!conversationId || !isSafeConversationId(conversationId)) continue;
      if (excludeLower && excludeLower.has(conversationId.toLowerCase())) continue;
      if (!this.hasLocalConversationArtifacts(conversationId)) continue;
      filteredRows.push(row);
    }

    if (filteredRows.length === 0) return [];
    this.agyEnricher.prefetchSummaries(
      filteredRows.map((r) => r.conversation_id.trim()),
      now
    );

    const sessions: AntigravityAppSession[] = [];
    for (const row of filteredRows) {
      const conversationId = row.conversation_id.trim();
      const fts = ftsMap.get(conversationId) ?? null;
      const subagents = subagentMap.get(conversationId) ?? {
        total: 0,
        active: 0,
        running: 0,
        hasZeroTsRunning: false,
        latestRunningModifiedMs: null,
      };
      sessions.push(this.buildSession(row, fts, subagents, procState, now));
    }

    // Sort live/waiting/open-in-App sessions to the top, then by recency descending
    sessions.sort((a, b) => {
      const aLive = a.isRunning || a.waitingForUser ? 2 : a.isOpenInApp ? 1 : 0;
      const bLive = b.isRunning || b.waitingForUser ? 2 : b.isOpenInApp ? 1 : 0;
      if (bLive !== aLive) return bLive - aLive;
      const aMod = a.lastModifiedMs ?? 0;
      const bMod = b.lastModifiedMs ?? 0;
      if (bMod !== aMod) return bMod - aMod;
      return a.conversationId.localeCompare(b.conversationId);
    });

    return sessions;
  }

  /**
   * Non-blocking async variant of `listSessions` for production polling: runs the `/proc`
   * presence scan asynchronously, prefetches all summary rows in a single batch query, and
   * yields periodically to keep `/api/health` and WebSocket frames responsive.
   */
  public async listSessionsAsync(
    excludeConversationIds?: ReadonlySet<string>
  ): Promise<AntigravityAppSession[]> {
    const db = this.getReadonlyDb();
    if (!db) return [];

    const now = this.nowFn();
    const excludeLower = normalizeExcludeSet(excludeConversationIds);

    let rows: AppSummaryRow[];
    try {
      rows = db
        .prepare(
          `SELECT conversation_id, title, preview, status, not_fully_idle, step_count,
                  last_modified_time, last_user_input_time, workspace_uris, project_id
           FROM conversation_summaries
           WHERE app_data_dir = 'antigravity'
             AND parent_conversation_id = ''
             AND nesting_depth = 0
             AND killed = 0
           ORDER BY last_modified_time DESC`
        )
        .all() as AppSummaryRow[];
    } catch (err) {
      this.handleDbQueryError(err);
      return [];
    }

    if (rows.length === 0) return [];

    const ftsMap = this.queryFtsMetadataMap(db);
    const subagentMap = this.querySubagentCountsMap(db);
    const procState = await this.scanAppPresenceAsync();

    const filteredRows: AppSummaryRow[] = [];
    for (const row of rows) {
      const conversationId = row.conversation_id?.trim();
      if (!conversationId || !isSafeConversationId(conversationId)) continue;
      if (excludeLower && excludeLower.has(conversationId.toLowerCase())) continue;
      if (!this.hasLocalConversationArtifacts(conversationId)) continue;
      filteredRows.push(row);
    }

    if (filteredRows.length === 0) return [];
    this.agyEnricher.prefetchSummaries(
      filteredRows.map((r) => r.conversation_id.trim()),
      now
    );

    const sessions: AntigravityAppSession[] = [];
    for (let i = 0; i < filteredRows.length; i++) {
      if (i > 0 && i % 8 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const row = filteredRows[i];
      const conversationId = row.conversation_id.trim();
      const fts = ftsMap.get(conversationId) ?? null;
      const subagents = subagentMap.get(conversationId) ?? {
        total: 0,
        active: 0,
        running: 0,
        hasZeroTsRunning: false,
        latestRunningModifiedMs: null,
      };
      sessions.push(this.buildSession(row, fts, subagents, procState, now));
    }

    sessions.sort((a, b) => {
      const aLive = a.isRunning || a.waitingForUser ? 2 : a.isOpenInApp ? 1 : 0;
      const bLive = b.isRunning || b.waitingForUser ? 2 : b.isOpenInApp ? 1 : 0;
      if (bLive !== aLive) return bLive - aLive;
      const aMod = a.lastModifiedMs ?? 0;
      const bMod = b.lastModifiedMs ?? 0;
      if (bMod !== aMod) return bMod - aMod;
      return a.conversationId.localeCompare(b.conversationId);
    });

    return sessions;
  }

  /**
   * Looks up a single native top-level Antigravity App conversation by ID.
   */
  public getSession(
    conversationId: string,
    excludeConversationIds?: ReadonlySet<string>
  ): AntigravityAppSession | null {
    if (!isSafeConversationId(conversationId)) return null;
    const excludeLower = normalizeExcludeSet(excludeConversationIds);
    if (excludeLower && excludeLower.has(conversationId.toLowerCase())) return null;

    const db = this.getReadonlyDb();
    if (!db) return null;

    let row: AppSummaryRow | undefined;
    try {
      row = db
        .prepare(
          `SELECT conversation_id, title, preview, status, not_fully_idle, step_count,
                  last_modified_time, last_user_input_time, workspace_uris, project_id
           FROM conversation_summaries
           WHERE conversation_id = ?
             AND app_data_dir = 'antigravity'
             AND parent_conversation_id = ''
             AND nesting_depth = 0
             AND killed = 0`
        )
        .get(conversationId) as AppSummaryRow | undefined;
    } catch (err) {
      this.handleDbQueryError(err);
      return null;
    }

    if (!row) return null;
    if (!this.hasLocalConversationArtifacts(conversationId)) return null;

    let fts: FtsMetaRow | null = null;
    try {
      fts =
        (db
          .prepare(
            `SELECT conversation_id, project, workspace, archived, title
             FROM conversations_fts
             WHERE conversation_id = ? AND chunk_index = -1`
          )
          .get(conversationId) as FtsMetaRow | undefined) ?? null;
    } catch {
      fts = null;
    }

    let subagents: SubagentStats = {
      total: 0,
      active: 0,
      running: 0,
      hasZeroTsRunning: false,
      latestRunningModifiedMs: null,
    };
    try {
      const subRow = db
        .prepare(
          `SELECT COUNT(*) AS total_count,
                  SUM(CASE WHEN killed = 0 THEN 1 ELSE 0 END) AS active_count,
                  SUM(CASE WHEN killed = 0 AND status = 'CASCADE_RUN_STATUS_RUNNING' THEN 1 ELSE 0 END) AS running_count,
                  MAX(CASE WHEN killed = 0 AND status = 'CASCADE_RUN_STATUS_RUNNING'
                                AND (last_modified_time = '' OR last_modified_time LIKE '0001-01-01%')
                           THEN 1 ELSE 0 END) AS has_zero_ts_running,
                  MAX(CASE WHEN killed = 0 AND status = 'CASCADE_RUN_STATUS_RUNNING'
                                AND last_modified_time != '' AND last_modified_time NOT LIKE '0001-01-01%'
                           THEN last_modified_time ELSE '' END) AS latest_running_modified_time
           FROM conversation_summaries
           WHERE app_data_dir = 'antigravity'
             AND nesting_depth = 1
             AND parent_conversation_id = ?`
        )
        .get(conversationId) as
        | {
            total_count: number;
            active_count: number;
            running_count: number;
            has_zero_ts_running: number;
            latest_running_modified_time: string | null;
          }
        | undefined;
      if (subRow) {
        subagents = {
          total: Number(subRow.total_count) || 0,
          active: Number(subRow.active_count) || 0,
          running: Number(subRow.running_count) || 0,
          hasZeroTsRunning: Boolean(Number(subRow.has_zero_ts_running)),
          latestRunningModifiedMs: parseAgyTimestamp(subRow.latest_running_modified_time),
        };
      }
    } catch {
      // Ignore
    }

    const procState = this.scanAppPresence();
    return this.buildSession(row, fts, subagents, procState, this.nowFn());
  }

  /**
   * Reads a structured, read-only transcript for a native Antigravity App conversation,
   * preferring `transcript_full.jsonl` (bounded 3 MB tail window) with seamless fallback
   * to `transcript.jsonl`. Returns `null` if the conversation is not a valid native App session.
   */
  public getTranscript(
    conversationId: string,
    options: AntigravityAppTranscriptOptions = {}
  ): AntigravityAppTranscriptResponse | null {
    const session = this.getSession(conversationId);
    if (!session) return null;

    const now = this.nowFn();
    const clampedMaxTurns = Math.max(
      1,
      Math.min(200, Math.floor(options.maxTurns ?? DEFAULT_MAX_TURNS))
    );
    const paneKey = options.paneKey ?? `local::${session.paneId}`;

    const tail = readAgyTranscriptTail(this.baseDir, conversationId, this.transcriptMaxBytes);

    let turns: ConversationTurnItem[] = [];
    let totalTurns = 0;
    let truncated = false;
    let transcriptSource: 'agy' | 'none' = 'none';
    let model = session.model;

    if (tail) {
      transcriptSource = 'agy';
      const parsed = parseAgyTranscriptTurns(tail.text, {
        maxTurns: clampedMaxTurns,
        isCurrentlyRunning: session.isRunning,
      });
      turns = parsed.turns;
      totalTurns = parsed.totalTurns;
      truncated = tail.truncatedByBytes || totalTurns > turns.length;
      if (parsed.model) {
        model = parsed.model;
      }
    }

    const meta: AntigravityAppPaneMeta = {
      ...session.meta,
      model,
      canSendInput: false,
    };

    return {
      paneKey,
      conversationId,
      sessionTitle: session.title,
      title: session.title,
      model,
      cwd: session.workspacePath,
      agentType: 'agy',
      updatedAt: now,
      turns,
      totalTurns,
      truncated,
      transcriptSource,
      canSendInput: false,
      terminalApp: 'antigravity-app',
      terminalLabel: 'Antigravity App',
      pid: session.languageServerPid,
      tty: null,
      standaloneMeta: null,
      antigravityAppMeta: meta,
    };
  }

  public close(): void {
    this.closeDbHandle();
    this.agyEnricher.close();
    this.annotationCache.clear();
    this.procScanCache = null;
  }
}

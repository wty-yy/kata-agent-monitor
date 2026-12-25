import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type {
  AgentKind,
  ConversationTranscriptResponse,
  ConversationTurnItem,
  FeishuGoalItem,
  FeishuPendingApproval,
  FeishuSessionMeta,
  FeishuWorkspaceOption,
  GoalProgress,
  UpdateFeishuSessionRequest,
} from '@agent-monitor/shared';
import {
  AGY_TRANSCRIPT_READ_MAX_BYTES,
  AgyEnricher,
  discoverProfileDbPaths,
  parseAgyTimestamp,
  parseAgyTranscriptTurns,
  readTailUtf8,
  resolveAgyTranscriptFile,
} from './agy-enricher.js';
import { extractRealUserPrompt } from './terminal-cleaner.js';

export { parseAgyTranscriptTurns };

export const FEISHU_SESSION_ID = '$feishu-agent';
export const FEISHU_SESSION_NAME = 'feishu-agent';
export const FEISHU_WINDOW_ID = '@feishu-agent';
export const FEISHU_WINDOW_NAME = '飞书对话';

export const MAX_RECENT_FEISHU_SESSIONS = 24;
const TRANSCRIPT_READ_MAX_BYTES = AGY_TRANSCRIPT_READ_MAX_BYTES;
const FIRST_PROMPT_HEAD_BYTES = 128 * 1024;
const PROC_SCAN_CACHE_MS = 1200;
const FEISHU_API_TIMEOUT_MS = 4000;
const FEISHU_TRANSIENT_RETRY_MS = 10 * 60_000;
const FEISHU_NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60_000;
const FEISHU_TOPIC_TITLE_MAX_LEN = 64;

const FEISHU_BOT_SENDER_PREFIX_RE =
  /^(?:Gemini\s*助手|飞书助手|飞书机器人|AI\s*助手|Feishu\s*(?:Agent|Bot)|Antigravity(?:\s*Bot)?)\s*[:：]\s*/i;
const FEISHU_MENTION_TAG_RE = /<at\b[^>]*>[\s\S]*?<\/at>/gi;
const FEISHU_USER_PLACEHOLDER_RE = /@(?:_user_\d+|_all)\b/gi;
const FEISHU_LEADING_AT_MENTION_RE =
  /^@(?:Gemini\s*助手|飞书助手|飞书机器人|AI\s*助手|Feishu\s*(?:Agent|Bot))\s+/i;
const FEISHU_LEADING_DECORATION_RE = /^(?:📌|🔖|💬|🧵)\s*/u;
const FEISHU_LEADING_MEDIA_TAG_RE =
  /^(?:\[(?:图片|文件|语音|视频|表情|image|file|audio|video)\]\s*)+/i;
const FEISHU_RECALLED_RE = /^(?:This message was recalled\.?|该消息已撤回)$/i;
const FEISHU_UPGRADE_PLACEHOLDER_RE = /^请升级至最新版本客户端[，,]?以查看内容$/;

/**
 * Computes the effective sort timestamp for a Feishu topic so the most recently
 * completed (or currently active/awaiting-approval) conversations appear at the top.
 */
export function computeFeishuSessionSortTimestamp(opts: {
  lastCompletedAt?: number | null;
  latestReplyAt?: number | null;
  agyLastModifiedAt?: number | null;
  dbUpdatedAt?: number | null;
  isRunning?: boolean;
  isWaitingApproval?: boolean;
  now?: number;
}): number {
  const replyOrCompleted = Math.max(opts.lastCompletedAt ?? 0, opts.latestReplyAt ?? 0);
  const baseTs =
    replyOrCompleted > 0
      ? replyOrCompleted
      : Math.max(opts.agyLastModifiedAt ?? 0, opts.dbUpdatedAt ?? 0);

  if (opts.isRunning || opts.isWaitingApproval) {
    return Math.max(
      opts.now ?? Date.now(),
      baseTs,
      opts.agyLastModifiedAt ?? 0,
      opts.dbUpdatedAt ?? 0,
    );
  }
  return baseTs;
}

export function makeFeishuPaneId(chatId: string): string {
  const hash = crypto.createHash('sha1').update(chatId).digest('hex').slice(0, 12);
  return `feishu:${hash}`;
}

export function isBoilerplateFeishuTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const t = title.trim();
  if (!t) return true;
  return (
    /^You are operating as a headless/i.test(t) ||
    /^You are an? /i.test(t) ||
    /^<USER_REQUEST>/i.test(t) ||
    /^\[FEISHU GOAL(?:\s+SUPERVISOR)?/i.test(t) ||
    /^\[FEISHU SCHEDULED ALARM/i.test(t) ||
    /^<<<BEGIN_USER_REQUEST>>>/i.test(t) ||
    /^\(No text provided;/i.test(t) ||
    FEISHU_RECALLED_RE.test(t) ||
    FEISHU_UPGRADE_PLACEHOLDER_RE.test(t)
  );
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips leading Feishu sender prefixes (such as `Gemini助手: ` or explicit sender names
 * like `wty-yy: `) without corrupting legitimate colons (`https://...`, `14:30`, `go2: train`).
 */
export function stripFeishuSenderPrefix(
  raw: string,
  extraSenderNames?: readonly string[],
): string {
  let text = raw.trim();
  if (!text) return '';

  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    if (extraSenderNames && extraSenderNames.length > 0) {
      for (const sender of extraSenderNames) {
        const cleanSender = sender.trim();
        if (!cleanSender) continue;
        const re = new RegExp(`^${escapeRegExp(cleanSender)}\\s*[:：]\\s*`, 'i');
        const next = text.replace(re, '').trim();
        if (next !== text) {
          text = next;
          changed = true;
        }
      }
    }
    const nextBot = text.replace(FEISHU_BOT_SENDER_PREFIX_RE, '').trim();
    if (nextBot !== text) {
      text = nextBot;
      changed = true;
    }
    if (!changed) break;
  }

  return text;
}

/**
 * Normalizes a Feishu topic title or root-message text into a clean single-line display label:
 * picks the first meaningful line (dropping card subtitles), strips `<at>` / `@_user_N` mentions,
 * pin emojis, media placeholders, and leading sender prefixes, and rejects boilerplate/recalled text.
 */
export function normalizeFeishuTopicTitle(
  raw: string | null | undefined,
  opts?: {
    maxLength?: number;
    extraSenderNames?: readonly string[];
  },
): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const maxLength = opts?.maxLength ?? FEISHU_TOPIC_TITLE_MAX_LEN;

  const lines = raw.split(/\r?\n/);
  let picked = '';
  for (const line of lines) {
    let candidate = line
      .replace(FEISHU_MENTION_TAG_RE, ' ')
      .replace(FEISHU_USER_PLACEHOLDER_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!candidate) continue;

    for (let pass = 0; pass < 3; pass++) {
      const before = candidate;
      candidate = stripFeishuSenderPrefix(candidate, opts?.extraSenderNames);
      candidate = candidate
        .replace(FEISHU_LEADING_DECORATION_RE, '')
        .replace(FEISHU_LEADING_AT_MENTION_RE, '')
        .replace(FEISHU_LEADING_MEDIA_TAG_RE, '')
        .trim();
      if (candidate === before) break;
    }

    if (!candidate || isBoilerplateFeishuTitle(candidate)) continue;
    picked = candidate;
    break;
  }

  if (!picked) return null;
  if (picked.length <= maxLength) return picked;
  return `${picked.slice(0, maxLength - 1).trimEnd()}…`;
}

function extractPostContentTitle(postObj: Record<string, unknown>): string | null {
  const titleVal = typeof postObj.title === 'string' ? normalizeFeishuTopicTitle(postObj.title) : null;
  if (titleVal) return titleVal;

  const paragraphs = Array.isArray(postObj.content)
    ? postObj.content
    : Array.isArray(postObj.content_v2)
      ? postObj.content_v2
      : null;

  if (paragraphs) {
    for (const para of paragraphs) {
      if (!Array.isArray(para)) continue;
      const pieces: string[] = [];
      for (const el of para) {
        if (!el || typeof el !== 'object') continue;
        const item = el as Record<string, unknown>;
        const tag = typeof item.tag === 'string' ? item.tag.toLowerCase() : '';
        if (tag === 'at' || tag === 'img' || tag === 'media' || tag === 'emotion' || tag === 'hr') {
          continue;
        }
        if (typeof item.text === 'string' && item.text.trim()) {
          pieces.push(item.text);
        }
      }
      const normalized = normalizeFeishuTopicTitle(pieces.join(' '));
      if (normalized) return normalized;
    }
  }

  for (const localeKey of ['zh_cn', 'en_us', 'ja_jp']) {
    const localized = postObj[localeKey];
    if (localized && typeof localized === 'object' && !Array.isArray(localized)) {
      const nested = extractPostContentTitle(localized as Record<string, unknown>);
      if (nested) return nested;
    }
  }

  return null;
}

/**
 * Extracts a clean topic title from a Feishu IM message payload (`msg_type` + `body.content`)
 * returned by `GET /open-apis/im/v1/messages/:message_id`.
 * Never includes sender prefixes (e.g. `Gemini助手:` or `wty-yy:`).
 */
export function extractFeishuMessageTitle(
  msgType: string | null | undefined,
  bodyContent: string | null | undefined,
): string | null {
  if (!bodyContent || typeof bodyContent !== 'string') return null;
  const trimmed = bodyContent.trim();
  if (!trimmed || FEISHU_RECALLED_RE.test(trimmed)) return null;

  let parsed: Record<string, unknown> | null = null;
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  if (!parsed) {
    return normalizeFeishuTopicTitle(trimmed);
  }

  const kind = (msgType ?? '').trim().toLowerCase();

  if (kind === 'text') {
    return typeof parsed.text === 'string' ? normalizeFeishuTopicTitle(parsed.text) : null;
  }

  if (kind === 'post') {
    return extractPostContentTitle(parsed);
  }

  if (kind === 'interactive') {
    if (typeof parsed.title === 'string') {
      const t = normalizeFeishuTopicTitle(parsed.title);
      if (t) return t;
    }
    const header = parsed.header as Record<string, unknown> | undefined;
    if (header && typeof header === 'object') {
      const headerTitle = header.title;
      if (typeof headerTitle === 'string') {
        const t = normalizeFeishuTopicTitle(headerTitle);
        if (t) return t;
      } else if (headerTitle && typeof headerTitle === 'object') {
        const content = (headerTitle as Record<string, unknown>).content;
        if (typeof content === 'string') {
          const t = normalizeFeishuTopicTitle(content);
          if (t) return t;
        }
      }
    }
    if (Array.isArray(parsed.elements)) {
      for (const row of parsed.elements) {
        const items = Array.isArray(row) ? row : [row];
        for (const el of items) {
          if (!el || typeof el !== 'object') continue;
          const item = el as Record<string, unknown>;
          const candidate =
            typeof item.text === 'string'
              ? item.text
              : typeof item.content === 'string'
                ? item.content
                : null;
          const t = normalizeFeishuTopicTitle(candidate);
          if (t) return t;
        }
      }
    }
    return null;
  }

  if (typeof parsed.title === 'string') {
    const t = normalizeFeishuTopicTitle(parsed.title);
    if (t) return t;
  }
  if (typeof parsed.text === 'string') {
    const t = normalizeFeishuTopicTitle(parsed.text);
    if (t) return t;
  }
  return null;
}

export function resolveFeishuDisplayTitle(opts: {
  topicTitle?: string | null;
  firstPrompt?: string | null;
  rawTitle?: string | null;
  latestPrompt?: string | null;
  goalTitle?: string | null;
  workspaceName: string;
  hasThread: boolean;
  extraSenderNames?: readonly string[];
}): string {
  const cleanTopic = normalizeFeishuTopicTitle(opts.topicTitle, {
    maxLength: FEISHU_TOPIC_TITLE_MAX_LEN,
    extraSenderNames: opts.extraSenderNames,
  });
  if (cleanTopic) {
    return cleanTopic;
  }

  const cleanFirstPrompt = normalizeFeishuTopicTitle(opts.firstPrompt, {
    maxLength: FEISHU_TOPIC_TITLE_MAX_LEN,
    extraSenderNames: opts.extraSenderNames,
  });
  if (cleanFirstPrompt) {
    return cleanFirstPrompt;
  }

  const cleanRawTitle = normalizeFeishuTopicTitle(opts.rawTitle, {
    maxLength: 72,
    extraSenderNames: opts.extraSenderNames,
  });
  if (cleanRawTitle) {
    return cleanRawTitle;
  }

  const cleanLatestPrompt = normalizeFeishuTopicTitle(opts.latestPrompt, {
    maxLength: 48,
    extraSenderNames: opts.extraSenderNames,
  });
  if (cleanLatestPrompt) {
    return cleanLatestPrompt;
  }

  const cleanGoalTitle = normalizeFeishuTopicTitle(opts.goalTitle, {
    maxLength: 48,
    extraSenderNames: opts.extraSenderNames,
  });
  if (cleanGoalTitle) {
    return cleanGoalTitle;
  }

  return opts.hasThread ? `飞书话题 · ${opts.workspaceName}` : `飞书会话 · ${opts.workspaceName}`;
}

export function isFeishuPaneId(paneId: string): boolean {
  return paneId.startsWith('feishu:');
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  const commentIdx = trimmed.indexOf(' #');
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

export interface ParsedFeishuConfig {
  dbPath: string;
  feishuDomain: 'feishu' | 'lark';
  defaultWorkspace: string;
  workspaces: FeishuWorkspaceOption[];
  agyBinary: string;
  accountBinaries: Record<string, string>;
}

/**
 * Lightweight zero-dependency parser for the workspaces/db_path/feishu/agy sections of `feishu_agent/config.yaml`.
 */
export function parseFeishuConfigYaml(yamlText: string, baseDir: string): ParsedFeishuConfig {
  let dbPath = path.join(baseDir, 'data', 'feishu_agent.db');
  let feishuDomain: 'feishu' | 'lark' = 'feishu';
  let defaultWorkspace = 'notes';
  let agyBinary = 'agy';
  const workspacesMap = new Map<string, { path: string; description?: string }>();
  const accountBinaries: Record<string, string> = {};

  const lines = yamlText.split(/\r?\n/);
  let topSection = '';
  let subSection = '';
  let currentWorkspace: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      const m = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (m) {
        topSection = m[1];
        subSection = '';
        currentWorkspace = null;
      }
      continue;
    }

    if (topSection === 'app' && indent === 2) {
      const m = trimmed.match(/^db_path:\s*(.+)$/);
      if (m) {
        const rel = expandHome(unquoteYamlScalar(m[1]));
        dbPath = path.isAbsolute(rel) ? rel : path.resolve(baseDir, rel);
      }
      continue;
    }

    if (topSection === 'feishu' && indent === 2) {
      const m = trimmed.match(/^domain:\s*(.+)$/);
      if (m) {
        const val = unquoteYamlScalar(m[1]).toLowerCase();
        feishuDomain = val === 'lark' ? 'lark' : 'feishu';
      }
      continue;
    }

    if (topSection === 'workspaces') {
      if (indent === 2) {
        currentWorkspace = null;
        const m = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (m) {
          if (m[1] === 'default' && m[2]) {
            defaultWorkspace = unquoteYamlScalar(m[2]);
            subSection = '';
          } else {
            subSection = m[1];
          }
        }
      } else if (subSection === 'items' && indent === 4) {
        const m = trimmed.match(/^([A-Za-z0-9_.-]+):\s*$/);
        if (m) {
          currentWorkspace = m[1];
          if (!workspacesMap.has(currentWorkspace)) {
            workspacesMap.set(currentWorkspace, { path: os.homedir() });
          }
        }
      } else if (subSection === 'items' && currentWorkspace && indent >= 6) {
        const entry = workspacesMap.get(currentWorkspace);
        if (!entry) continue;
        const pm = trimmed.match(/^path:\s*(.+)$/);
        if (pm) {
          entry.path = expandHome(unquoteYamlScalar(pm[1]));
        }
        const dm = trimmed.match(/^description:\s*(.+)$/);
        if (dm) {
          entry.description = unquoteYamlScalar(dm[1]);
        }
      }
      continue;
    }

    if (topSection === 'agy') {
      if (indent === 2) {
        const m = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (m) {
          if (m[1] === 'binary' && m[2]) {
            agyBinary = unquoteYamlScalar(m[2]) || 'agy';
            subSection = '';
          } else if (m[1] === 'accounts') {
            subSection = 'accounts';
          } else {
            subSection = '';
          }
        }
      } else if (subSection === 'accounts' && indent === 4) {
        const m = trimmed.match(/^([A-Za-z0-9_.-]+):\s*(.+)$/);
        if (m) {
          accountBinaries[m[1]] = unquoteYamlScalar(m[2]);
        }
      }
    }
  }

  // Auto-discover agy2..agyN wrappers in ~/.local/bin (matching feishu-agent's own account discovery)
  const localBin = path.join(os.homedir(), '.local', 'bin');
  try {
    if (fs.existsSync(localBin)) {
      for (const name of fs.readdirSync(localBin)) {
        if (/^agy\d+$/.test(name) && !(name in accountBinaries)) {
          accountBinaries[name] = path.join(localBin, name);
        }
      }
    }
  } catch {
    // Ignore scan errors
  }

  const workspaces: FeishuWorkspaceOption[] = Array.from(workspacesMap.entries()).map(
    ([name, info]) => ({
      name,
      path: info.path,
      description: info.description,
    })
  );

  if (workspaces.length === 0) {
    workspaces.push({
      name: defaultWorkspace,
      path: path.join(os.homedir(), 'workspace', defaultWorkspace),
    });
  }

  return {
    dbPath,
    feishuDomain,
    defaultWorkspace,
    workspaces,
    agyBinary,
    accountBinaries,
  };
}

interface ChatSessionRow {
  chat_id: string;
  workspace_name: string;
  doc_alias: string;
  agy_conversation_id: string | null;
  model_override: string | null;
  account_override: string | null;
  auto_approve_mode: string | null;
  topic_title?: string | null;
  topic_root_message_id?: string | null;
  updated_at: string;
}

interface ActiveTurnRow {
  turn_token: string;
  chat_id: string;
  created_at: string;
  expires_at: string;
}

interface PendingApprovalRow {
  approval_id: string;
  chat_id: string;
  action_type: string;
  doc_label: string;
  summary: string;
  created_at: string;
  expires_at: string;
}

interface GoalTaskRow {
  goal_id: string;
  session_key: string;
  feishu_chat_id: string;
  task_kind: string;
  status: string;
  goal_prompt: string;
  interval_seconds: number;
  max_iterations: number;
  iteration_count: number;
  next_run_at: string;
  last_run_at: string | null;
  last_summary: string;
  updated_at: string;
}

export interface FeishuSessionSnapshot {
  paneId: string;
  chatId: string;
  conversationId: string | null;
  topicTitle: string | null;
  firstPrompt: string | null;
  agentKind: AgentKind;
  workspaceName: string;
  workspacePath: string;
  updatedAtMs: number;
  runningPid: number;
  isRunning: boolean;
  isWaitingApproval: boolean;
  approvalSummary: string | null;
  feishuGoalProgress: GoalProgress | null;
  meta: FeishuSessionMeta;
}

interface RootMessageTitleCacheEntry {
  title: string | null;
  fetchedAt: number;
  permanent: boolean;
}

interface FirstPromptCacheEntry {
  filePath: string;
  mtimeMs: number;
  size: number;
  prompt: string | null;
}

interface FeishuApiCredentials {
  appId: string;
  appSecret: string;
}

function parseDotEnvCredentials(envText: string): FeishuApiCredentials | null {
  let appId = '';
  let appSecret = '';
  for (const rawLine of envText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    const val = unquoteYamlScalar(withoutExport.slice(eqIdx + 1));
    if (key === 'FEISHU_APP_ID') appId = val;
    else if (key === 'FEISHU_APP_SECRET') appSecret = val;
  }
  if (!appId || !appSecret) return null;
  if (appId.startsWith('cli_xxxx') || appSecret.startsWith('xxxx')) return null;
  return { appId, appSecret };
}

function readHeadUtf8(filePath: string, maxBytes = FIRST_PROMPT_HEAD_BYTES): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) return '';
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

interface RunningWebTurn {
  paneId: string;
  chatId: string;
  child: ChildProcess;
  startedAt: number;
}

export interface FeishuAgentMonitorOptions {
  feishuDir?: string;
  agyBaseDir?: string;
  onActivity?: () => void;
  /** Optional JSON file path for persisting fetched Feishu root-message titles across restarts (`null` disables disk cache). */
  topicTitleCachePath?: string | null;
  /** Enable background Feishu Open API `GET /im/v1/messages/:id` lookup for topics missing `chat_sessions.topic_title`. */
  enableFeishuApiLookup?: boolean;
  /** Optional custom `fetch` implementation for deterministic unit testing. */
  fetchImpl?: typeof fetch;
}

export class FeishuAgentMonitor {
  private readonly feishuDir: string;
  private readonly configPath: string;
  private readonly envPath: string;
  private readonly agyBaseDir: string;
  private readonly onActivity?: () => void;
  private readonly topicTitleCachePath: string | null;
  private readonly enableFeishuApiLookup: boolean;
  private readonly fetchImpl: typeof fetch | null;

  private configCache: { mtimeMs: number; parsed: ParsedFeishuConfig } | null = null;
  private envCredsCache: { mtimeMs: number; creds: FeishuApiCredentials | null } | null = null;
  private readonlyDb: Database.Database | null = null;
  private readonlyDbPath: string | null = null;
  private readonlyDbHasTopicTitle = false;
  private readonlyDbHasTopicRootMsg = false;
  private lastOpenAttemptAt = 0;

  private procScanCache: { at: number; convToPid: Map<string, number> } | null = null;
  private readonly runningWebTurns = new Map<string, RunningWebTurn>();
  private readonly paneIdToChatId = new Map<string, string>();

  private readonly rootTitleCache = new Map<string, RootMessageTitleCacheEntry>();
  private rootTitleCacheLoaded = false;
  private readonly inFlightRootFetches = new Set<string>();
  private activeRootFetchPromise: Promise<number> | null = null;
  private tenantTokenCache: { token: string; expiresAt: number } | null = null;
  private tenantTokenRetryAfter = 0;
  private readonly firstPromptCache = new Map<string, FirstPromptCacheEntry>();
  private closed = false;

  constructor(options: FeishuAgentMonitorOptions = {}) {
    const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(currentFileDir, '../../../..');
    const isCustomFeishuDir = options.feishuDir !== undefined;
    this.feishuDir =
      options.feishuDir ??
      process.env.FEISHU_AGENT_DIR ??
      path.resolve(repoRoot, '..', 'kata-feishu-agent');
    this.configPath = path.join(this.feishuDir, 'config.yaml');
    this.envPath = path.join(this.feishuDir, '.env');
    this.agyBaseDir =
      options.agyBaseDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
    this.onActivity = options.onActivity;
    this.topicTitleCachePath =
      options.topicTitleCachePath !== undefined
        ? options.topicTitleCachePath
        : isCustomFeishuDir
          ? null
          : path.join(repoRoot, 'data', 'feishu-topic-titles.json');
    this.enableFeishuApiLookup =
      options.enableFeishuApiLookup !== undefined
        ? options.enableFeishuApiLookup
        : options.fetchImpl !== undefined || !isCustomFeishuDir;
    this.fetchImpl =
      options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  }

  public isAvailable(): boolean {
    const cfg = this.getConfig();
    return Boolean(cfg && fs.existsSync(cfg.dbPath));
  }

  public getConfig(): ParsedFeishuConfig | null {
    if (!fs.existsSync(this.configPath)) {
      const fallbackDb = path.join(this.feishuDir, 'data', 'feishu_agent.db');
      if (!fs.existsSync(fallbackDb)) return null;
      return parseFeishuConfigYaml('', this.feishuDir);
    }
    try {
      const stat = fs.statSync(this.configPath);
      if (this.configCache && this.configCache.mtimeMs === stat.mtimeMs) {
        return this.configCache.parsed;
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = parseFeishuConfigYaml(raw, this.feishuDir);
      this.configCache = { mtimeMs: stat.mtimeMs, parsed };
      return parsed;
    } catch {
      return this.configCache?.parsed ?? null;
    }
  }

  private getReadonlyDb(): Database.Database | null {
    const cfg = this.getConfig();
    if (!cfg) return null;

    if (this.readonlyDb && this.readonlyDbPath === cfg.dbPath) {
      return this.readonlyDb;
    }
    if (this.readonlyDb) {
      try {
        this.readonlyDb.close();
      } catch {
        // Ignore
      }
      this.readonlyDb = null;
    }

    const now = Date.now();
    if (now - this.lastOpenAttemptAt < 4000) return null;
    this.lastOpenAttemptAt = now;

    if (!fs.existsSync(cfg.dbPath)) return null;
    try {
      this.readonlyDb = new Database(cfg.dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 1500,
      });
      this.readonlyDbPath = cfg.dbPath;
      this.readonlyDbHasTopicTitle = false;
      this.readonlyDbHasTopicRootMsg = false;
      try {
        const cols = this.readonlyDb.prepare(`PRAGMA table_info(chat_sessions)`).all() as Array<{
          name?: string;
        }>;
        const colSet = new Set(cols.map((c) => c.name));
        this.readonlyDbHasTopicTitle = colSet.has('topic_title');
        this.readonlyDbHasTopicRootMsg = colSet.has('topic_root_message_id');
      } catch {
        // Older or unexpected schema
      }
      return this.readonlyDb;
    } catch {
      return null;
    }
  }

  private ensureRootTitleCacheLoaded(): void {
    if (this.rootTitleCacheLoaded) return;
    this.rootTitleCacheLoaded = true;
    if (!this.topicTitleCachePath) return;
    try {
      if (!fs.existsSync(this.topicTitleCachePath)) return;
      const raw = fs.readFileSync(this.topicTitleCachePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<
        string,
        { title?: unknown; fetchedAt?: unknown; permanent?: unknown }
      >;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [msgId, entry] of Object.entries(parsed)) {
        if (!msgId || !entry || typeof entry !== 'object') continue;
        const title =
          typeof entry.title === 'string' ? normalizeFeishuTopicTitle(entry.title) : null;
        const fetchedAt = typeof entry.fetchedAt === 'number' ? entry.fetchedAt : Date.now();
        const permanent = entry.permanent !== false;
        this.rootTitleCache.set(msgId, { title, fetchedAt, permanent });
      }
    } catch {
      // Corrupt or unreadable disk cache: ignore and rebuild lazily
    }
  }

  private persistRootTitleCache(): void {
    if (!this.topicTitleCachePath || this.closed) return;
    const out: Record<string, RootMessageTitleCacheEntry> = {};
    for (const [msgId, entry] of this.rootTitleCache.entries()) {
      if (entry.permanent) {
        out[msgId] = entry;
      }
    }
    try {
      fs.mkdirSync(path.dirname(this.topicTitleCachePath), { recursive: true });
      const tmpPath = `${this.topicTitleCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(out, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.topicTitleCachePath);
    } catch {
      // Best-effort disk cache persistence
    }
  }

  private loadFeishuApiCredentials(): FeishuApiCredentials | null {
    const envAppId = process.env.FEISHU_APP_ID?.trim();
    const envAppSecret = process.env.FEISHU_APP_SECRET?.trim();
    if (
      envAppId &&
      envAppSecret &&
      !envAppId.startsWith('cli_xxxx') &&
      !envAppSecret.startsWith('xxxx')
    ) {
      return { appId: envAppId, appSecret: envAppSecret };
    }
    try {
      if (!fs.existsSync(this.envPath)) return null;
      const stat = fs.statSync(this.envPath);
      if (this.envCredsCache && this.envCredsCache.mtimeMs === stat.mtimeMs) {
        return this.envCredsCache.creds;
      }
      const raw = fs.readFileSync(this.envPath, 'utf8');
      const creds = parseDotEnvCredentials(raw);
      this.envCredsCache = { mtimeMs: stat.mtimeMs, creds };
      return creds;
    } catch {
      return null;
    }
  }

  private async fetchJsonWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = FEISHU_API_TIMEOUT_MS,
  ): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> {
    if (!this.fetchImpl || this.closed) {
      return { ok: false, status: 0, body: null };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const resp = await this.fetchImpl(url, { ...init, signal: controller.signal });
      let body: Record<string, unknown> | null = null;
      try {
        const parsed = await resp.json();
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = null;
      }
      return { ok: resp.ok, status: resp.status, body };
    } catch {
      return { ok: false, status: 0, body: null };
    } finally {
      clearTimeout(timer);
    }
  }

  private async getTenantAccessToken(apiOrigin: string): Promise<string | null> {
    const now = Date.now();
    if (this.tenantTokenCache && this.tenantTokenCache.expiresAt > now) {
      return this.tenantTokenCache.token;
    }
    if (now < this.tenantTokenRetryAfter) {
      return null;
    }
    const creds = this.loadFeishuApiCredentials();
    if (!creds) return null;

    const res = await this.fetchJsonWithTimeout(
      `${apiOrigin}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
      },
    );

    const code = res.body?.code;
    const token = typeof res.body?.tenant_access_token === 'string' ? res.body.tenant_access_token : null;
    const expireSec = typeof res.body?.expire === 'number' ? res.body.expire : 7200;

    if (res.ok && code === 0 && token) {
      this.tenantTokenCache = {
        token,
        expiresAt: now + Math.max(60, expireSec - 120) * 1000,
      };
      return token;
    }

    this.tenantTokenRetryAfter = now + FEISHU_TRANSIENT_RETRY_MS;
    return null;
  }

  private scheduleRootTitleFetch(messageIds: string[]): void {
    if (!this.enableFeishuApiLookup || !this.fetchImpl || this.closed) return;
    const toFetch = messageIds.filter((id) => !this.inFlightRootFetches.has(id));
    if (toFetch.length === 0) return;

    for (const id of toFetch) {
      this.inFlightRootFetches.add(id);
    }

    const prev = this.activeRootFetchPromise ?? Promise.resolve(0);
    const run = prev
      .catch(() => 0)
      .then(() => this.fetchMissingRootTitles(toFetch))
      .finally(() => {
        for (const id of toFetch) {
          this.inFlightRootFetches.delete(id);
        }
        if (this.activeRootFetchPromise === run) {
          this.activeRootFetchPromise = null;
        }
      });
    this.activeRootFetchPromise = run;
  }

  private async fetchMissingRootTitles(messageIds: string[]): Promise<number> {
    if (this.closed || messageIds.length === 0) return 0;
    const cfg = this.getConfig();
    const apiOrigin =
      cfg?.feishuDomain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    const token = await this.getTenantAccessToken(apiOrigin);
    const now = Date.now();
    if (!token) {
      for (const msgId of messageIds) {
        if (!this.rootTitleCache.get(msgId)?.permanent) {
          this.rootTitleCache.set(msgId, { title: null, fetchedAt: now, permanent: false });
        }
      }
      return 0;
    }

    let resolvedCount = 0;
    let dirtyCache = false;
    const CONCURRENCY = 3;

    for (let i = 0; i < messageIds.length; i += CONCURRENCY) {
      if (this.closed) break;
      const batch = messageIds.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (msgId) => {
          if (this.closed) return;
          const res = await this.fetchJsonWithTimeout(
            `${apiOrigin}/open-apis/im/v1/messages/${encodeURIComponent(msgId)}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${token}` },
            },
          );
          const ts = Date.now();
          const code = typeof res.body?.code === 'number' ? res.body.code : null;

          if (res.ok && code === 0) {
            const data = res.body?.data as Record<string, unknown> | undefined;
            const items = Array.isArray(data?.items) ? data.items : [];
            const item =
              items[0] && typeof items[0] === 'object'
                ? (items[0] as Record<string, unknown>)
                : null;
            let title: string | null = null;
            if (item && item.deleted !== true) {
              const msgType = typeof item.msg_type === 'string' ? item.msg_type : null;
              const bodyObj =
                item.body && typeof item.body === 'object'
                  ? (item.body as Record<string, unknown>)
                  : null;
              const bodyContent = typeof bodyObj?.content === 'string' ? bodyObj.content : null;
              title = extractFeishuMessageTitle(msgType, bodyContent);
            }
            this.rootTitleCache.set(msgId, { title, fetchedAt: ts, permanent: true });
            dirtyCache = true;
            if (title) resolvedCount += 1;
            return;
          }

          // Invalid/expired token -> clear token cache and retry later
          if (code === 99991663 || code === 99991661 || res.status === 401) {
            this.tenantTokenCache = null;
            this.rootTitleCache.set(msgId, { title: null, fetchedAt: ts, permanent: false });
            return;
          }

          // Permanent not-found / deleted / forbidden errors -> cache negative result for 24h
          if (res.status === 404 || code === 230011 || code === 230001 || code === 230002) {
            this.rootTitleCache.set(msgId, { title: null, fetchedAt: ts, permanent: true });
            dirtyCache = true;
            return;
          }

          // Transient failure (offline / timeout / 5xx / 429) -> short backoff
          this.rootTitleCache.set(msgId, { title: null, fetchedAt: ts, permanent: false });
        }),
      );
    }

    if (dirtyCache) {
      this.persistRootTitleCache();
    }
    if (resolvedCount > 0 && !this.closed) {
      this.onActivity?.();
    }
    return resolvedCount;
  }

  /**
   * Awaits any in-flight background Feishu root-message title fetches triggered by `listSessions()`.
   */
  public async waitForPendingTopicTitleFetches(): Promise<number> {
    if (!this.activeRootFetchPromise) return 0;
    return await this.activeRootFetchPromise;
  }

  private resolveCompactTranscriptFile(conversationId: string): string | null {
    const dbPaths = discoverProfileDbPaths(this.agyBaseDir);
    let bestPath: string | null = null;
    let bestMtime = -1;

    for (const dbPath of dbPaths) {
      const profileDir = path.dirname(dbPath);
      const logsDir = path.join(profileDir, 'brain', conversationId, '.system_generated', 'logs');
      const compactPath = path.join(logsDir, 'transcript.jsonl');
      const fullPath = path.join(logsDir, 'transcript_full.jsonl');
      const candidate = fs.existsSync(compactPath)
        ? compactPath
        : fs.existsSync(fullPath)
          ? fullPath
          : null;
      if (!candidate) continue;
      try {
        const stat = fs.statSync(candidate);
        if (stat.size > 0 && stat.mtimeMs > bestMtime) {
          bestMtime = stat.mtimeMs;
          bestPath = candidate;
        }
      } catch {
        // Ignore stat error
      }
    }

    return bestPath;
  }

  private readFirstUserPrompt(conversationId: string): string | null {
    const filePath = this.resolveCompactTranscriptFile(conversationId);
    if (!filePath) return null;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return null;
    }

    const cached = this.firstPromptCache.get(conversationId);
    if (
      cached &&
      cached.filePath === filePath &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached.prompt;
    }

    let prompt: string | null = null;
    try {
      const head = readHeadUtf8(filePath, FIRST_PROMPT_HEAD_BYTES);
      for (const rawLine of head.split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        try {
          const obj = JSON.parse(trimmed) as { type?: unknown; source?: unknown; content?: unknown };
          const isUserEntry =
            obj.type === 'USER_INPUT' || obj.source === 'USER' || obj.source === 'USER_EXPLICIT';
          if (!isUserEntry || !obj.content) continue;
          const extracted = extractRealUserPrompt(obj.content, 180);
          const normalized = normalizeFeishuTopicTitle(extracted);
          if (normalized) {
            prompt = normalized;
            break;
          }
        } catch {
          // Partial last line or malformed JSON line
        }
      }
    } catch {
      prompt = null;
    }

    this.firstPromptCache.set(conversationId, {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      prompt,
    });
    return prompt;
  }

  private scanActiveHeadlessAgyPids(): Map<string, number> {
    const now = Date.now();
    if (this.procScanCache && now - this.procScanCache.at < PROC_SCAN_CACHE_MS) {
      return this.procScanCache.convToPid;
    }

    const map = new Map<string, number>();
    try {
      const entries = fs.readdirSync('/proc');
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number.parseInt(name, 10);
        try {
          const cmdRaw = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8');
          if (!cmdRaw.includes('--output-format') && !cmdRaw.includes('--conversation')) continue;
          if (!cmdRaw.includes('agy')) continue;
          const args = cmdRaw.split('\0').filter(Boolean);
          const exe = path.basename(args[0] ?? '');
          if (!/^agy\d*$/.test(exe)) continue;
          if (!args.includes('-p') && !args.includes('--print') && !args.includes('--output-format')) {
            continue;
          }
          for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (a === '--conversation' && i + 1 < args.length) {
              map.set(args[i + 1], pid);
              break;
            }
            if (a.startsWith('--conversation=')) {
              map.set(a.slice('--conversation='.length), pid);
              break;
            }
          }
        } catch {
          // Process exited or unreadable
        }
      }
    } catch {
      // Non-Linux or /proc unreadable
    }

    this.procScanCache = { at: now, convToPid: map };
    return map;
  }

  private formatIntervalText(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '定时巡检';
    if (seconds < 60) return `每 ${seconds}s`;
    if (seconds < 3600) return `每 ${Math.round(seconds / 60)}m`;
    const hours = seconds / 3600;
    return Number.isInteger(hours) ? `每 ${hours}h` : `每 ${hours.toFixed(1)}h`;
  }

  private buildFeishuGoalProgress(goals: FeishuGoalItem[], now: number): GoalProgress | null {
    if (goals.length === 0) return null;
    const primary = goals[0];
    const isAlarm = primary.taskKind.includes('alarm');
    const intervalText = this.formatIntervalText(primary.intervalSeconds);
    const hasMax = primary.maxIterations > 0;
    const pct = hasMax
      ? Math.min(100, Math.round((primary.iterationCount / primary.maxIterations) * 100))
      : null;

    const firstPromptLine = primary.goalPrompt
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean)
      ?.slice(0, 80);

    return {
      mode: isAlarm ? 'schedule' : 'goal',
      active: true,
      goalTitle: firstPromptLine ?? (isAlarm ? '飞书定时任务' : '飞书 Goal 监督'),
      phaseLabel: primary.lastSummary
        ? primary.lastSummary.slice(0, 110)
        : isAlarm
          ? `飞书定时巡检 · ${intervalText}（已执行 ${primary.iterationCount} 次）`
          : `飞书 Goal 监督中 · 第 ${primary.iterationCount} 轮 · ${intervalText}`,
      steps: [],
      doneSteps: !isAlarm && hasMax ? primary.iterationCount : 0,
      totalSteps: !isAlarm && hasMax ? primary.maxIterations : 0,
      percent: !isAlarm ? pct : null,
      currentStep: primary.lastSummary ? primary.lastSummary.slice(0, 100) : firstPromptLine ?? null,
      scheduleInfo: {
        kind: isAlarm ? 'cron' : 'timer',
        intervalText,
        prompt: firstPromptLine ?? null,
        nextWakeAt: primary.nextRunAt,
      },
      swarmInfo: null,
      updatedAt: primary.lastRunAt ?? now,
    };
  }

  public listSessions(options?: {
    includeAll?: boolean;
    agyEnricher?: AgyEnricher;
  }): FeishuSessionSnapshot[] {
    const db = this.getReadonlyDb();
    const cfg = this.getConfig();
    if (!db || !cfg) return [];

    const now = Date.now();
    const procMap = this.scanActiveHeadlessAgyPids();
    const wsPathMap = new Map(cfg.workspaces.map((w) => [w.name, w.path]));
    const availableAccounts = Array.from(
      new Set(['agy', ...Object.keys(cfg.accountBinaries)])
    );

    this.ensureRootTitleCacheLoaded();

    try {
      const topicSelectCols = [
        this.readonlyDbHasTopicTitle ? 'topic_title' : 'NULL AS topic_title',
        this.readonlyDbHasTopicRootMsg ? 'topic_root_message_id' : 'NULL AS topic_root_message_id',
      ].join(', ');
      const sessionRows = db
        .prepare(
          `SELECT chat_id, workspace_name, doc_alias, agy_conversation_id,
                  model_override, account_override, auto_approve_mode,
                  ${topicSelectCols}, updated_at
           FROM chat_sessions
           ORDER BY updated_at DESC`
        )
        .all() as ChatSessionRow[];

      const activeTurnRows = db
        .prepare(`SELECT turn_token, chat_id, created_at, expires_at FROM active_turns`)
        .all() as ActiveTurnRow[];

      const activeTurnChats = new Set<string>();
      for (const row of activeTurnRows) {
        const expMs = parseAgyTimestamp(row.expires_at);
        if (expMs === null || expMs > now) {
          activeTurnChats.add(row.chat_id);
        }
      }

      const approvalRows = db
        .prepare(
          `SELECT approval_id, chat_id, action_type, doc_label, summary, created_at, expires_at
           FROM pending_approvals
           WHERE status = 'pending'
           ORDER BY created_at DESC`
        )
        .all() as PendingApprovalRow[];

      const approvalsByChat = new Map<string, FeishuPendingApproval[]>();
      for (const row of approvalRows) {
        const expMs = parseAgyTimestamp(row.expires_at) ?? now + 60_000;
        if (expMs <= now) continue;
        const list = approvalsByChat.get(row.chat_id) ?? [];
        list.push({
          approvalId: row.approval_id,
          actionType: row.action_type,
          docLabel: row.doc_label,
          summary: row.summary,
          createdAt: parseAgyTimestamp(row.created_at) ?? now,
          expiresAt: expMs,
        });
        approvalsByChat.set(row.chat_id, list);
      }

      let goalRows: GoalTaskRow[] = [];
      try {
        goalRows = db
          .prepare(
            `SELECT goal_id, session_key, feishu_chat_id, task_kind, status, goal_prompt,
                    interval_seconds, max_iterations, iteration_count, next_run_at,
                    last_run_at, last_summary, updated_at
             FROM goal_tasks
             WHERE status IN ('active', 'running', 'pending')
             ORDER BY updated_at DESC`
          )
          .all() as GoalTaskRow[];
      } catch {
        // Older DB without goal_tasks
      }

      const goalsByChat = new Map<string, FeishuGoalItem[]>();
      for (const row of goalRows) {
        const key = row.session_key || row.feishu_chat_id;
        const list = goalsByChat.get(key) ?? [];
        list.push({
          goalId: row.goal_id,
          taskKind: row.task_kind || 'goal',
          status: row.status,
          goalPrompt: row.goal_prompt,
          iterationCount: row.iteration_count ?? 0,
          maxIterations: row.max_iterations ?? 0,
          intervalSeconds: row.interval_seconds ?? 900,
          lastRunAt: parseAgyTimestamp(row.last_run_at),
          nextRunAt: parseAgyTimestamp(row.next_run_at),
          lastSummary: row.last_summary || '',
        });
        goalsByChat.set(key, list);
      }

      const snapshots: FeishuSessionSnapshot[] = [];
      const pendingRootFetchIds: string[] = [];
      for (const row of sessionRows) {
        const paneId = makeFeishuPaneId(row.chat_id);
        this.paneIdToChatId.set(paneId, row.chat_id);

        const convId = row.agy_conversation_id?.trim() || null;
        const isFeishuActiveTurn = activeTurnChats.has(row.chat_id);
        const webTurn = this.runningWebTurns.get(paneId) ?? null;
        const isWebRunningTurn = Boolean(webTurn && webTurn.child.exitCode === null);
        const procPid = convId ? procMap.get(convId) ?? 0 : 0;
        const pendingApprovals = approvalsByChat.get(row.chat_id) ?? [];
        const activeGoals = goalsByChat.get(row.chat_id) ?? [];

        const updatedAtMs = parseAgyTimestamp(row.updated_at) ?? now;
        const recentlyTouched = now - updatedAtMs < 30 * 60_000;

        // Filter out old empty sessions with neither conversation_id nor recent/active activity
        const hasActivity =
          Boolean(convId) ||
          isFeishuActiveTurn ||
          isWebRunningTurn ||
          pendingApprovals.length > 0 ||
          activeGoals.length > 0 ||
          recentlyTouched;
        if (!hasActivity) continue;

        const isRunning = isFeishuActiveTurn || isWebRunningTurn || procPid > 0;
        const threadMarker = '::thread::';
        const threadIdx = row.chat_id.indexOf(threadMarker);
        const threadId = threadIdx >= 0 ? row.chat_id.slice(threadIdx + threadMarker.length) : null;

        // Resolve real Feishu topic title:
        // 1) `chat_sessions.topic_title` (bot `/topic` / `/rename` — authoritative, live-updated)
        // 2) Cached Feishu Open API root message title for user-created threads (`om_...`)
        // 3) First real user prompt in the agy transcript (offline / P2P fallback)
        const dbTopicTitle = normalizeFeishuTopicTitle(row.topic_title);
        const rootMsgId =
          row.topic_root_message_id?.trim() ||
          (threadId && threadId.startsWith('om_') ? threadId : null);

        let topicTitle = dbTopicTitle;
        if (!topicTitle && rootMsgId) {
          const cached = this.rootTitleCache.get(rootMsgId);
          if (cached) {
            if (cached.title) {
              topicTitle = cached.title;
            } else {
              const ttl = cached.permanent ? FEISHU_NEGATIVE_CACHE_TTL_MS : FEISHU_TRANSIENT_RETRY_MS;
              if (now - cached.fetchedAt >= ttl) {
                pendingRootFetchIds.push(rootMsgId);
              }
            }
          } else {
            pendingRootFetchIds.push(rootMsgId);
          }
        }

        const firstPrompt = !topicTitle && convId ? this.readFirstUserPrompt(convId) : null;

        const workspaceName = row.workspace_name || cfg.defaultWorkspace;
        const workspacePath =
          wsPathMap.get(workspaceName) ??
          wsPathMap.get(cfg.defaultWorkspace) ??
          path.join(os.homedir(), 'workspace', workspaceName);

        const acct = row.account_override?.trim() || null;
        const agentKind: AgentKind = acct === 'agy2' ? 'agy2' : 'agy';
        const feishuGoalProgress = this.buildFeishuGoalProgress(activeGoals, now);

        const meta: FeishuSessionMeta = {
          chatId: row.chat_id,
          threadId,
          workspaceName,
          workspacePath,
          docAlias: row.doc_alias || '',
          modelOverride: row.model_override?.trim() || null,
          accountOverride: acct,
          autoApproveMode: row.auto_approve_mode?.trim() || null,
          isFeishuActiveTurn,
          isWebRunningTurn,
          pendingApprovals,
          activeGoals,
          availableWorkspaces: cfg.workspaces,
          availableAccounts,
        };

        snapshots.push({
          paneId,
          chatId: row.chat_id,
          conversationId: convId,
          topicTitle,
          firstPrompt,
          agentKind,
          workspaceName,
          workspacePath,
          updatedAtMs,
          runningPid: webTurn?.child.pid ?? procPid,
          isRunning,
          isWaitingApproval: pendingApprovals.length > 0,
          approvalSummary: pendingApprovals[0]
            ? `飞书高危操作待确认：${pendingApprovals[0].summary}`
            : null,
          feishuGoalProgress,
          meta,
        });
      }

      if (pendingRootFetchIds.length > 0) {
        this.scheduleRootTitleFetch(Array.from(new Set(pendingRootFetchIds)));
      }

      // Sort strictly by latest completion/reply timestamp DESC (with currently running or
      // approval-waiting turns floated to the top), falling back to transcript mtime or DB updated_at.
      const sortScores = new Map<string, number>();
      for (const s of snapshots) {
        let latestReplyAt: number | null = null;
        let agyLastModifiedAt: number | null = null;
        if (s.conversationId) {
          if (options?.agyEnricher) {
            const agy = options.agyEnricher.enrich(s.conversationId, now);
            latestReplyAt = agy?.latestReply?.capturedAt ?? null;
            agyLastModifiedAt = agy?.lastModifiedMs ?? null;
          } else {
            const transcriptPath = this.resolveTranscriptFile(s.conversationId);
            if (transcriptPath) {
              try {
                agyLastModifiedAt = Math.round(fs.statSync(transcriptPath).mtimeMs);
              } catch {
                // Ignore stat race
              }
            }
          }
        }
        sortScores.set(
          s.paneId,
          computeFeishuSessionSortTimestamp({
            latestReplyAt,
            agyLastModifiedAt,
            dbUpdatedAt: s.updatedAtMs,
            isRunning: s.isRunning,
            isWaitingApproval: s.isWaitingApproval,
            now,
          }),
        );
      }

      snapshots.sort((a, b) => {
        const scoreDiff = (sortScores.get(b.paneId) ?? 0) - (sortScores.get(a.paneId) ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
        return a.chatId.localeCompare(b.chatId);
      });

      if (options?.includeAll) {
        return snapshots;
      }

      const kept: FeishuSessionSnapshot[] = [];
      let idleCount = 0;
      for (const s of snapshots) {
        const alwaysKeep = s.isRunning || s.isWaitingApproval || s.meta.activeGoals.length > 0;
        if (alwaysKeep) {
          kept.push(s);
        } else if (idleCount < MAX_RECENT_FEISHU_SESSIONS) {
          kept.push(s);
          idleCount += 1;
        }
      }
      return kept;
    } catch {
      return [];
    }
  }

  public findSessionByPaneId(paneId: string): FeishuSessionSnapshot | null {
    const list = this.listSessions({ includeAll: true });
    return list.find((s) => s.paneId === paneId) ?? null;
  }

  private resolveTranscriptFile(conversationId: string): string | null {
    const dbPaths = discoverProfileDbPaths(this.agyBaseDir);
    let bestPath: string | null = null;
    let bestMtime = -1;

    for (const dbPath of dbPaths) {
      const profileDir = path.dirname(dbPath);
      const logsDir = path.join(profileDir, 'brain', conversationId, '.system_generated', 'logs');
      const candidate = resolveAgyTranscriptFile(logsDir);
      if (!candidate) continue;
      try {
        const stat = fs.statSync(candidate);
        if (stat.mtimeMs > bestMtime) {
          bestMtime = stat.mtimeMs;
          bestPath = candidate;
        }
      } catch {
        // Not in this profile
      }
    }

    return bestPath;
  }

  public readTranscript(
    paneKey: string,
    paneId: string,
    agyEnricher: AgyEnricher,
    maxTurns = 40
  ): ConversationTranscriptResponse {
    const session = this.findSessionByPaneId(paneId);
    if (!session) {
      throw new Error(`Feishu session not found: ${paneId}`);
    }

    const convId = session.conversationId;
    const enriched = convId ? agyEnricher.enrich(convId) : null;
    const transcriptFile = convId ? this.resolveTranscriptFile(convId) : null;

    let totalTurns = 0;
    let turns: ConversationTurnItem[] = [];
    if (transcriptFile) {
      const tail = readTailUtf8(transcriptFile, TRANSCRIPT_READ_MAX_BYTES);
      const parsed = parseAgyTranscriptTurns(tail, {
        maxTurns,
        isCurrentlyRunning: session.isRunning,
      });
      totalTurns = parsed.totalTurns;
      turns = parsed.turns;
    }

    const fallbackTitle = resolveFeishuDisplayTitle({
      topicTitle: session.topicTitle,
      firstPrompt:
        session.firstPrompt ??
        (turns.length > 0 ? turns[0].userPrompt : null),
      rawTitle: enriched?.title,
      latestPrompt:
        enriched?.latestPrompt ??
        (turns.length > 0 ? turns[turns.length - 1].userPrompt : null),
      goalTitle: session.feishuGoalProgress?.goalTitle,
      workspaceName: session.workspaceName,
      hasThread: Boolean(session.meta.threadId),
    });

    return {
      paneKey,
      conversationId: convId,
      title: fallbackTitle,
      totalTurns,
      turns,
      updatedAt: Date.now(),
      feishuMeta: session.meta,
    };
  }

  public updateSession(paneId: string, patch: UpdateFeishuSessionRequest): FeishuSessionSnapshot {
    const cfg = this.getConfig();
    if (!cfg || !fs.existsSync(cfg.dbPath)) {
      throw new Error('feishu_agent.db unavailable');
    }

    const existing = this.findSessionByPaneId(paneId);
    const chatId = existing?.chatId ?? this.paneIdToChatId.get(paneId);
    if (!chatId) {
      throw new Error(`Feishu session not found: ${paneId}`);
    }

    const writeDb = new Database(cfg.dbPath, { timeout: 5000 });
    try {
      writeDb.pragma('busy_timeout = 5000');
      const cur = writeDb
        .prepare(`SELECT * FROM chat_sessions WHERE chat_id = ?`)
        .get(chatId) as ChatSessionRow | undefined;
      if (!cur) {
        throw new Error(`Feishu chat session row not found: ${chatId}`);
      }

      const nextWorkspace =
        patch.workspaceName !== undefined && patch.workspaceName.trim()
          ? patch.workspaceName.trim()
          : cur.workspace_name;
      const nextDocAlias =
        patch.docAlias !== undefined ? patch.docAlias.trim() : cur.doc_alias;
      const nextModel =
        patch.modelOverride !== undefined
          ? patch.modelOverride?.trim() || null
          : cur.model_override;
      const nextAccount =
        patch.accountOverride !== undefined
          ? patch.accountOverride?.trim() && patch.accountOverride.trim() !== 'agy'
            ? patch.accountOverride.trim()
            : null
          : cur.account_override;
      const nextAutoApprove =
        patch.autoApproveMode !== undefined
          ? patch.autoApproveMode?.trim() || null
          : cur.auto_approve_mode;
      const nextConvId = patch.resetConversation ? null : cur.agy_conversation_id;
      const nowIso = new Date().toISOString();

      writeDb
        .prepare(
          `UPDATE chat_sessions
           SET workspace_name = ?,
               doc_alias = ?,
               agy_conversation_id = ?,
               model_override = ?,
               account_override = ?,
               auto_approve_mode = ?,
               updated_at = ?
           WHERE chat_id = ?`
        )
        .run(
          nextWorkspace,
          nextDocAlias,
          nextConvId,
          nextModel,
          nextAccount,
          nextAutoApprove,
          nowIso,
          chatId
        );
    } finally {
      writeDb.close();
    }

    this.onActivity?.();
    const updated = this.findSessionByPaneId(paneId);
    if (!updated) {
      throw new Error('Updated session could not be reloaded');
    }
    return updated;
  }

  public resolveAgyBinaryForSession(session: FeishuSessionSnapshot): string {
    const cfg = this.getConfig();
    const acct = session.meta.accountOverride?.trim();
    if (acct && acct !== 'agy') {
      const mapped = cfg?.accountBinaries[acct];
      if (mapped) return mapped;
      const candidate = path.join(os.homedir(), '.local', 'bin', acct);
      if (fs.existsSync(candidate)) return candidate;
      return acct;
    }
    const configured = cfg?.agyBinary || 'agy';
    if (!path.isAbsolute(configured)) {
      const localBin = path.join(os.homedir(), '.local', 'bin', configured);
      if (fs.existsSync(localBin)) return localBin;
    }
    return configured;
  }

  public sendFollowUpMessage(paneId: string, text: string): { pid: number } {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('消息内容不能为空');
    }

    const session = this.findSessionByPaneId(paneId);
    if (!session) {
      throw new Error(`未找到飞书会话: ${paneId}`);
    }
    if (session.meta.isFeishuActiveTurn) {
      throw new Error('飞书端正在执行本轮对话，请等待完成后再发消息以免冲突');
    }
    if (session.meta.isWebRunningTurn || session.isRunning) {
      throw new Error('该会话当前有任务正在运行中，请等待本轮完成或先停止');
    }

    const bin = this.resolveAgyBinaryForSession(session);
    const cwd = fs.existsSync(session.workspacePath) ? session.workspacePath : os.homedir();
    const args: string[] = [
      '--mode',
      'accept-edits',
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--print-timeout',
      '0s',
      '--disable-slash-commands',
    ];
    if (session.conversationId) {
      args.push('--conversation', session.conversationId);
    }
    if (session.meta.modelOverride) {
      args.push('--model', session.meta.modelOverride);
    }
    args.push('-p', trimmed);

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('FEISHU_') || key.startsWith('LARK_')) {
        delete env[key];
      }
    }

    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const turn: RunningWebTurn = {
      paneId,
      chatId: session.chatId,
      child,
      startedAt: Date.now(),
    };
    this.runningWebTurns.set(paneId, turn);
    this.procScanCache = null;

    // Parse init line in case session was reset and got a brand-new conversation_id
    let stdoutBuf = '';
    let capturedConvId = Boolean(session.conversationId);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (capturedConvId) return;
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const s = line.trim();
        if (!s.startsWith('{')) continue;
        try {
          const obj = JSON.parse(s) as { conversation_id?: unknown; session_id?: unknown };
          const cid =
            typeof obj.conversation_id === 'string' && obj.conversation_id
              ? obj.conversation_id
              : typeof obj.session_id === 'string' && obj.session_id
                ? obj.session_id
                : null;
          if (cid) {
            capturedConvId = true;
            this.persistConversationId(session.chatId, cid);
            this.onActivity?.();
            break;
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    // Drain stderr so pipe never blocks
    child.stderr?.resume();

    const finish = () => {
      if (this.runningWebTurns.get(paneId) === turn) {
        this.runningWebTurns.delete(paneId);
      }
      this.procScanCache = null;
      this.touchSessionUpdatedAt(session.chatId);
      this.onActivity?.();
    };
    child.on('exit', finish);
    child.on('error', finish);

    this.onActivity?.();
    return { pid: child.pid ?? 0 };
  }

  public cancelWebTurn(paneId: string): boolean {
    const turn = this.runningWebTurns.get(paneId);
    if (!turn) return false;
    try {
      turn.child.kill('SIGTERM');
    } catch {
      // Ignore
    }
    this.runningWebTurns.delete(paneId);
    this.procScanCache = null;
    this.onActivity?.();
    return true;
  }

  private persistConversationId(chatId: string, conversationId: string): void {
    const cfg = this.getConfig();
    if (!cfg || !fs.existsSync(cfg.dbPath)) return;
    const writeDb = new Database(cfg.dbPath, { timeout: 5000 });
    try {
      writeDb.pragma('busy_timeout = 5000');
      writeDb
        .prepare(
          `UPDATE chat_sessions SET agy_conversation_id = ?, updated_at = ? WHERE chat_id = ?`
        )
        .run(conversationId, new Date().toISOString(), chatId);
    } catch {
      // Ignore write race
    } finally {
      writeDb.close();
    }
  }

  private touchSessionUpdatedAt(chatId: string): void {
    const cfg = this.getConfig();
    if (!cfg || !fs.existsSync(cfg.dbPath)) return;
    const writeDb = new Database(cfg.dbPath, { timeout: 5000 });
    try {
      writeDb.pragma('busy_timeout = 5000');
      writeDb
        .prepare(`UPDATE chat_sessions SET updated_at = ? WHERE chat_id = ?`)
        .run(new Date().toISOString(), chatId);
    } catch {
      // Ignore
    } finally {
      writeDb.close();
    }
  }

  public close(): void {
    this.closed = true;
    for (const turn of this.runningWebTurns.values()) {
      try {
        turn.child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
    this.runningWebTurns.clear();
    if (this.readonlyDb) {
      try {
        this.readonlyDb.close();
      } catch {
        // Ignore
      }
      this.readonlyDb = null;
    }
  }
}

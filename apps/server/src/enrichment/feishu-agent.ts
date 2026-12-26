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
  FeishuCardActionRequest,
  FeishuCardActionResponse,
  FeishuGoalItem,
  FeishuPendingApproval,
  FeishuQueuedMessageItem,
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
import { agyVariantToAgentKind, normalizeAgyVariantName } from './agent-detector.js';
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
const DEFAULT_QUEUE_WATCH_INTERVAL_MS = 1500;
const STEER_INIT_WAIT_FALLBACK_MS = 2000;
const PYTHON_APPROVAL_TIMEOUT_MS = 25_000;
const PYTHON_CARD_PATCH_TIMEOUT_MS = 8_000;
const DEFAULT_LOCAL_BRIDGE_HOST = '127.0.0.1';
const DEFAULT_LOCAL_BRIDGE_PORT = 8766;
const LOCAL_BRIDGE_SEND_TIMEOUT_MS = 15_000;
const LOCAL_BRIDGE_QUEUE_TIMEOUT_MS = 10_000;
const LOCAL_BRIDGE_CANCEL_TIMEOUT_MS = 5_000;
const LOCAL_BRIDGE_STATE_TIMEOUT_MS = 1_500;
const DEFAULT_LOCAL_BRIDGE_STATE_TTL_MS = 1_000;

export class FeishuLocalBridgeError extends Error {
  public readonly statusCode: number;
  public readonly upstreamStatus?: number;

  constructor(message: string, statusCode = 503, upstreamStatus?: number) {
    super(message);
    this.name = 'FeishuLocalBridgeError';
    this.statusCode = statusCode;
    this.upstreamStatus = upstreamStatus;
  }
}

export function computeFeishuLocalBridgeToken(appSecret: string): string {
  return crypto
    .createHash('sha256')
    .update(`feishu-local-bridge:${appSecret}`, 'utf8')
    .digest('hex');
}

export function normalizeLocalBridgeBaseUrl(host: string, port: number): string {
  const trimmed = host.trim();
  const normalizedHost =
    !trimmed ||
    trimmed === '0.0.0.0' ||
    trimmed === '::' ||
    trimmed === '[::]' ||
    trimmed === '::0' ||
    trimmed === '*'
      ? DEFAULT_LOCAL_BRIDGE_HOST
      : trimmed;
  const formattedHost =
    normalizedHost.includes(':') && !normalizedHost.startsWith('[')
      ? `[${normalizedHost}]`
      : normalizedHost;
  const validPort =
    Number.isFinite(port) && port >= 1 && port <= 65535
      ? Math.trunc(port)
      : DEFAULT_LOCAL_BRIDGE_PORT;
  return `http://${formattedHost}:${validPort}`;
}

export function normalizeFeishuAutoApproveMode(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'off') return 'off';
  if (lower === 'move') return 'move';
  if (lower === 'all' || lower === 'on') return 'all';
  return trimmed;
}

export function formatMergedQueuedMessages(texts: readonly string[]): string {
  const cleaned = texts.map((t) => t.trim()).filter(Boolean);
  if (cleaned.length === 0) return '';
  if (cleaned.length === 1) return cleaned[0];
  const parts = cleaned.map((t, idx) => `[${idx + 1}] ${t}`);
  return `（以下为连续发送的 ${cleaned.length} 条补充消息，请一并处理）\n\n${parts.join('\n\n')}`;
}

function isSlashCommandText(text: string): boolean {
  return text.trimStart().startsWith('/');
}

const FEISHU_CARD_ACTION_HELPER_PY = `
import json
import logging
import sys

logging.basicConfig(stream=sys.stderr, level=logging.WARNING)

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    sys.stdout.flush()

def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception as exc:
        emit({"ok": False, "toastType": "error", "message": f"无效请求参数：{exc}"})
        return

    op = str(payload.get("op") or "")
    config_path = payload.get("configPath")
    chat_id = str(payload.get("chatId") or "")
    approval_ids = [str(x) for x in (payload.get("approvalIds") or []) if str(x).strip()]
    goal_id = str(payload.get("goalId") or "").strip()

    try:
        from feishu_agent.config import load_settings
        from feishu_agent.storage.store import StateStore
        from feishu_agent.feishu.oauth import FeishuUserAuthManager
        from feishu_agent.feishu.client import LarkFeishuClient
        from feishu_agent.feishu.docs_service import FeishuDocService
        from feishu_agent.feishu.cards import (
            build_approval_resolved_card,
            build_batch_approval_resolved_card,
            build_goal_checkin_card,
        )
        from feishu_agent.bridge.orchestrator import _format_execution_result
    except Exception as exc:
        emit({"ok": False, "toastType": "error", "message": f"无法加载 kata-feishu-agent 运行环境：{exc}"})
        return

    try:
        settings = load_settings(config_path)
    except Exception as exc:
        emit({"ok": False, "toastType": "error", "message": f"加载飞书配置失败：{exc}"})
        return

    store = StateStore(settings.resolved_db_path)
    try:
        user_auth = FeishuUserAuthManager(settings, store)
        client = LarkFeishuClient(settings, user_auth=user_auth)
        docs_service = FeishuDocService(client, settings)

        def patch_approval_cards(resolved_list):
            if not resolved_list:
                return
            by_card = {}
            for apr in resolved_list:
                cid = (apr.card_message_id or "").strip()
                if cid:
                    by_card.setdefault(cid, []).append(apr)
            for cid, group in by_card.items():
                try:
                    if len(group) >= 2:
                        card = build_batch_approval_resolved_card(group)
                    else:
                        card = build_approval_resolved_card(group[0])
                    client.update_card_message(cid, card)
                except Exception:
                    pass

        if op == "patch_goal_card":
            if goal_id:
                goal = store.get_goal_task(goal_id)
                if goal is not None and goal.card_message_id:
                    try:
                        summary_text = goal.last_summary or goal.last_note or "目标状态已更新。"
                        card = build_goal_checkin_card(goal, summary_text)
                        client.update_card_message(goal.card_message_id, card)
                    except Exception:
                        pass
            emit({"ok": True, "toastType": "info", "message": "patched"})
            return

        if op == "patch_approval_cards":
            items = []
            for aid in approval_ids:
                apr = store.get_pending_approval(aid)
                if apr is not None and (not chat_id or apr.chat_id == chat_id):
                    items.append(apr)
            patch_approval_cards(items)
            emit({"ok": True, "toastType": "info", "message": "patched"})
            return

        if op == "execute_approved":
            results = []
            resolved_objs = []
            for aid in approval_ids:
                apr = store.get_pending_approval(aid)
                if apr is None:
                    results.append({"approvalId": aid, "ok": False, "status": "missing", "message": f"未找到审批单 {aid}"})
                    continue
                if chat_id and apr.chat_id != chat_id:
                    results.append({"approvalId": aid, "ok": False, "status": "forbidden", "message": "审批单不属于当前会话"})
                    continue
                if apr.status != "approved":
                    results.append({"approvalId": aid, "ok": False, "status": apr.status, "message": f"审批单状态为 {apr.status}"})
                    resolved_objs.append(apr)
                    continue
                try:
                    exec_res = docs_service.execute_approved_action(apr)
                    result_msg = _format_execution_result(exec_res)
                    store.transition_approval(
                        aid,
                        expected_status="approved",
                        new_status="executed",
                        result_message=result_msg,
                    )
                    audit_status = "executed"
                    audit_detail = {
                        "approval_id": aid,
                        "action_type": apr.action_type,
                        "result": exec_res,
                        "source": "agent_monitor",
                    }
                    item_ok = True
                except Exception as exc:
                    result_msg = f"执行失败：{exc}"
                    store.transition_approval(
                        aid,
                        expected_status="approved",
                        new_status="failed",
                        result_message=result_msg,
                    )
                    audit_status = "failed"
                    audit_detail = {
                        "approval_id": aid,
                        "action_type": apr.action_type,
                        "error": str(exc),
                        "source": "agent_monitor",
                    }
                    item_ok = False

                resolved = store.get_pending_approval(aid) or apr
                resolved_objs.append(resolved)
                try:
                    store.append_audit_log(
                        actor_open_id=resolved.requester_open_id,
                        chat_id=resolved.chat_id,
                        action=f"execute_{resolved.action_type}",
                        target=resolved.document_id,
                        status=audit_status,
                        detail=audit_detail,
                    )
                except Exception:
                    pass
                results.append({
                    "approvalId": aid,
                    "ok": item_ok,
                    "status": audit_status,
                    "message": result_msg,
                })

            patch_approval_cards(resolved_objs)
            all_ok = bool(results) and all(r.get("ok") for r in results)
            any_ok = any(r.get("ok") for r in results)
            emit({
                "ok": all_ok or any_ok,
                "toastType": "success" if all_ok else ("warning" if any_ok else "error"),
                "message": results[0]["message"] if len(results) == 1 else "",
                "items": results,
            })
            return

        emit({"ok": False, "toastType": "error", "message": f"未知操作类型：{op}"})
    except Exception as exc:
        emit({"ok": False, "toastType": "error", "message": f"执行失败：{exc}"})
    finally:
        try:
            store.close()
        except Exception:
            pass

if __name__ == "__main__":
    main()
`.trim();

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
  queueMergeMessages: boolean;
  defaultWorkspace: string;
  workspaces: FeishuWorkspaceOption[];
  agyBinary: string;
  accountBinaries: Record<string, string>;
  mcpHost: string;
  mcpPort: number;
  mcpEmbedInRun: boolean;
  localBridgeBaseUrl: string | null;
}

/**
 * Lightweight zero-dependency parser for the workspaces/db_path/feishu/agy/mcp sections of `feishu_agent/config.yaml`.
 */
export function parseFeishuConfigYaml(yamlText: string, baseDir: string): ParsedFeishuConfig {
  let dbPath = path.join(baseDir, 'data', 'feishu_agent.db');
  let feishuDomain: 'feishu' | 'lark' = 'feishu';
  let queueMergeMessages = true;
  let defaultWorkspace = 'notes';
  let agyBinary = 'agy';
  let mcpHost = DEFAULT_LOCAL_BRIDGE_HOST;
  let mcpPort = DEFAULT_LOCAL_BRIDGE_PORT;
  let mcpEmbedInRun = true;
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
      const dm = trimmed.match(/^domain:\s*(.+)$/);
      if (dm) {
        const val = unquoteYamlScalar(dm[1]).toLowerCase();
        feishuDomain = val === 'lark' ? 'lark' : 'feishu';
        continue;
      }
      const qm = trimmed.match(/^queue_merge_messages:\s*(.+)$/);
      if (qm) {
        const val = unquoteYamlScalar(qm[1]).toLowerCase();
        if (val === 'false' || val === '0' || val === 'no' || val === 'off') {
          queueMergeMessages = false;
        } else if (val === 'true' || val === '1' || val === 'yes' || val === 'on') {
          queueMergeMessages = true;
        }
      }
      continue;
    }

    if (topSection === 'mcp' && indent === 2) {
      const hm = trimmed.match(/^host:\s*(.+)$/);
      if (hm) {
        const val = unquoteYamlScalar(hm[1]);
        if (val) mcpHost = val;
        continue;
      }
      const pm = trimmed.match(/^port:\s*(.+)$/);
      if (pm) {
        const parsedPort = Number.parseInt(unquoteYamlScalar(pm[1]), 10);
        if (Number.isFinite(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
          mcpPort = parsedPort;
        }
        continue;
      }
      const em = trimmed.match(/^embed_in_run:\s*(.+)$/);
      if (em) {
        const val = unquoteYamlScalar(em[1]).toLowerCase();
        if (val === 'false' || val === '0' || val === 'no' || val === 'off') {
          mcpEmbedInRun = false;
        } else if (val === 'true' || val === '1' || val === 'yes' || val === 'on') {
          mcpEmbedInRun = true;
        }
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

  const localBridgeBaseUrl = mcpEmbedInRun
    ? normalizeLocalBridgeBaseUrl(mcpHost, mcpPort)
    : null;

  return {
    dbPath,
    feishuDomain,
    queueMergeMessages,
    defaultWorkspace,
    workspaces,
    agyBinary,
    accountBinaries,
    mcpHost,
    mcpPort,
    mcpEmbedInRun,
    localBridgeBaseUrl,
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
  document_id?: string | null;
  preview_before?: string | null;
  preview_after?: string | null;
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
  last_note?: string | null;
  history_json?: string | null;
  updated_at: string;
}

export interface FeishuSessionSnapshot {
  paneId: string;
  chatId: string;
  conversationId: string | null;
  topicTitle: string | null;
  firstPrompt: string | null;
  agentKind: AgentKind;
  agyVariant: string;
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
  conversationId: string | null;
  cancelledByUser: boolean;
  steeredByUser: boolean;
  steerPending: boolean;
  steerTimer: NodeJS.Timeout | null;
}

export interface SendFollowUpMessageOptions {
  mode?: 'queue' | 'steer';
}

export interface SendFollowUpMessageResult {
  pid: number;
  delivery: 'feishu_bridge' | 'headless';
  queued: boolean;
  queueLength: number;
  steered: boolean;
  itemId?: string | null;
}

interface LocalBridgeStateSnapshot {
  fetchedAt: number;
  runningChatIds: Set<string>;
  swarmChatIds: Set<string>;
  queuesByChatId: Map<string, FeishuQueuedMessageItem[]>;
}

interface LocalBridgeHttpResponse {
  ok: boolean;
  status: number;
  body: Record<string, unknown> | null;
  rawText: string;
  networkError: string | null;
}

export interface FeishuCardActionHelperPayload {
  op: 'execute_approved' | 'patch_approval_cards' | 'patch_goal_card';
  configPath: string;
  chatId: string;
  approvalIds?: string[];
  goalId?: string;
}

export interface FeishuCardActionHelperItemResult {
  approvalId: string;
  ok: boolean;
  status: string;
  message: string;
}

export interface FeishuCardActionHelperResult {
  ok: boolean;
  toastType: 'success' | 'info' | 'warning' | 'error';
  message: string;
  items?: FeishuCardActionHelperItemResult[];
}

export interface FeishuAgentMonitorOptions {
  feishuDir?: string;
  agyBaseDir?: string;
  onActivity?: () => void;
  /** Optional JSON file path for persisting fetched Feishu root-message titles across restarts (`null` disables disk cache). */
  topicTitleCachePath?: string | null;
  /** Enable background Feishu Open API `GET /im/v1/messages/:id` lookup for topics missing `chat_sessions.topic_title`. */
  enableFeishuApiLookup?: boolean;
  /** Explicit loopback bridge base URL override (`null` disables local bridge routing). */
  localBridgeUrl?: string | null;
  /** Enable routing send/cancel/queue/state through `kata-feishu-agent`'s loopback bridge (defaults to `true` in production and `false` when custom `feishuDir`/`spawnImpl` is passed without `localBridgeUrl`). */
  enableLocalBridge?: boolean;
  /** Cache TTL (ms) for `GET /api/local/sessions/state` polling (default 1000). */
  bridgeStateTtlMs?: number;
  /** Optional custom `fetch` implementation for deterministic unit testing. */
  fetchImpl?: typeof fetch;
  /** Optional custom `spawn` implementation for deterministic unit testing of queued/steered web turns. */
  spawnImpl?: typeof spawn;
  /** Polling interval (ms) for draining queued messages while a Feishu-side turn finishes (default 1500). */
  queueWatchIntervalMs?: number;
  /** Optional custom helper runner for approval execution & Feishu card patching (deterministic unit tests). */
  cardActionHelperRunner?: (
    payload: FeishuCardActionHelperPayload
  ) => Promise<FeishuCardActionHelperResult>;
}

export class FeishuAgentMonitor {
  private readonly feishuDir: string;
  private readonly configPath: string;
  private readonly envPath: string;
  private readonly agyBaseDir: string;
  private readonly onActivity?: () => void;
  private readonly topicTitleCachePath: string | null;
  private readonly enableFeishuApiLookup: boolean;
  private readonly localBridgeUrlOverride?: string | null;
  private readonly enableLocalBridge: boolean;
  private readonly bridgeStateTtlMs: number;
  private readonly fetchImpl: typeof fetch | null;
  private readonly spawnImpl: typeof spawn;
  private readonly queueWatchIntervalMs: number;
  private readonly cardActionHelperRunner?: (
    payload: FeishuCardActionHelperPayload
  ) => Promise<FeishuCardActionHelperResult>;

  private configCache: { mtimeMs: number; parsed: ParsedFeishuConfig } | null = null;
  private envCredsCache: { mtimeMs: number; size: number; creds: FeishuApiCredentials | null } | null = null;
  private readonlyDb: Database.Database | null = null;
  private readonlyDbPath: string | null = null;
  private readonlyDbHasTopicTitle = false;
  private readonlyDbHasTopicRootMsg = false;
  private readonlyDbHasApprovalDocumentId = false;
  private readonlyDbHasApprovalPreviewBefore = false;
  private readonlyDbHasApprovalPreviewAfter = false;
  private readonlyDbHasGoalLastNote = false;
  private readonlyDbHasGoalHistoryJson = false;
  private lastOpenAttemptAt = 0;

  private procScanCache: { at: number; convToPid: Map<string, number> } | null = null;
  private readonly runningWebTurns = new Map<string, RunningWebTurn>();
  private readonly pendingWebQueue = new Map<string, FeishuQueuedMessageItem[]>();
  private readonly queueDrainTimers = new Map<string, NodeJS.Timeout>();
  private readonly paneIdToChatId = new Map<string, string>();

  private bridgeAvailable = false;
  private bridgeStateCache: LocalBridgeStateSnapshot | null = null;
  private bridgeStateInFlight: Promise<boolean> | null = null;
  private bridgeStateLastAttemptAt = 0;
  private bridgeStateFetchSeq = 0;
  private bridgeStateAppliedSeq = 0;
  private bridgeStateSignature = '';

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
    const hasCustomSpawn = options.spawnImpl !== undefined;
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
    this.localBridgeUrlOverride = options.localBridgeUrl;
    if (options.enableLocalBridge !== undefined) {
      this.enableLocalBridge = Boolean(options.enableLocalBridge);
    } else if (options.localBridgeUrl === null) {
      this.enableLocalBridge = false;
    } else if (
      typeof options.localBridgeUrl === 'string' &&
      options.localBridgeUrl.trim().length > 0
    ) {
      this.enableLocalBridge = true;
    } else {
      this.enableLocalBridge = !isCustomFeishuDir && !hasCustomSpawn;
    }
    this.bridgeStateTtlMs = Math.max(
      50,
      options.bridgeStateTtlMs ?? DEFAULT_LOCAL_BRIDGE_STATE_TTL_MS
    );
    this.fetchImpl =
      options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.queueWatchIntervalMs = Math.max(
      20,
      options.queueWatchIntervalMs ?? DEFAULT_QUEUE_WATCH_INTERVAL_MS
    );
    this.cardActionHelperRunner = options.cardActionHelperRunner;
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
      this.readonlyDbHasApprovalDocumentId = false;
      this.readonlyDbHasApprovalPreviewBefore = false;
      this.readonlyDbHasApprovalPreviewAfter = false;
      this.readonlyDbHasGoalLastNote = false;
      this.readonlyDbHasGoalHistoryJson = false;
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
      try {
        const cols = this.readonlyDb
          .prepare(`PRAGMA table_info(pending_approvals)`)
          .all() as Array<{ name?: string }>;
        const colSet = new Set(cols.map((c) => c.name));
        this.readonlyDbHasApprovalDocumentId = colSet.has('document_id');
        this.readonlyDbHasApprovalPreviewBefore = colSet.has('preview_before');
        this.readonlyDbHasApprovalPreviewAfter = colSet.has('preview_after');
      } catch {
        // Older or unexpected schema
      }
      try {
        const cols = this.readonlyDb.prepare(`PRAGMA table_info(goal_tasks)`).all() as Array<{
          name?: string;
        }>;
        const colSet = new Set(cols.map((c) => c.name));
        this.readonlyDbHasGoalLastNote = colSet.has('last_note');
        this.readonlyDbHasGoalHistoryJson = colSet.has('history_json');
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
      if (
        this.envCredsCache &&
        this.envCredsCache.mtimeMs === stat.mtimeMs &&
        this.envCredsCache.size === stat.size
      ) {
        return this.envCredsCache.creds;
      }
      const raw = fs.readFileSync(this.envPath, 'utf8');
      const creds = parseDotEnvCredentials(raw);
      this.envCredsCache = { mtimeMs: stat.mtimeMs, size: stat.size, creds };
      return creds;
    } catch {
      return null;
    }
  }

  private loadFeishuBridgeSecret(): string | null {
    const creds = this.loadFeishuApiCredentials();
    if (creds?.appSecret) return creds.appSecret;
    const envAppSecret = process.env.FEISHU_APP_SECRET?.trim();
    if (envAppSecret && !envAppSecret.startsWith('xxxx')) {
      return envAppSecret;
    }
    try {
      if (!fs.existsSync(this.envPath)) return null;
      const raw = fs.readFileSync(this.envPath, 'utf8');
      for (const rawLine of raw.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
        const eqIdx = withoutExport.indexOf('=');
        if (eqIdx <= 0) continue;
        if (withoutExport.slice(0, eqIdx).trim() === 'FEISHU_APP_SECRET') {
          const val = unquoteYamlScalar(withoutExport.slice(eqIdx + 1));
          if (val && !val.startsWith('xxxx')) return val;
        }
      }
    } catch {
      // Ignore read errors
    }
    return null;
  }

  public getLocalBridgeBaseUrl(): string | null {
    if (!this.enableLocalBridge) return null;
    if (this.localBridgeUrlOverride === null) return null;
    if (typeof this.localBridgeUrlOverride === 'string') {
      const cleaned = this.localBridgeUrlOverride.trim().replace(/\/+$/, '');
      return cleaned || null;
    }
    const cfg = this.getConfig();
    if (cfg) return cfg.localBridgeBaseUrl;
    return normalizeLocalBridgeBaseUrl(DEFAULT_LOCAL_BRIDGE_HOST, DEFAULT_LOCAL_BRIDGE_PORT);
  }

  public isLocalBridgeEnabled(): boolean {
    return this.getLocalBridgeBaseUrl() !== null;
  }

  public isLocalBridgeAvailable(): boolean {
    return this.isLocalBridgeEnabled() && this.bridgeAvailable;
  }

  public getLocalBridgeToken(): string | null {
    const secret = this.loadFeishuBridgeSecret();
    if (!secret) return null;
    return computeFeishuLocalBridgeToken(secret);
  }

  private async callLocalBridge(
    endpointPath: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<LocalBridgeHttpResponse> {
    const baseUrl = this.getLocalBridgeBaseUrl();
    if (!baseUrl) {
      return { ok: false, status: 0, body: null, rawText: '', networkError: 'bridge_disabled' };
    }
    const token = this.getLocalBridgeToken();
    if (!token) {
      return { ok: false, status: 0, body: null, rawText: '', networkError: 'missing_secret' };
    }
    if (!this.fetchImpl || this.closed) {
      return { ok: false, status: 0, body: null, rawText: '', networkError: 'fetch_unavailable' };
    }

    const headers = new Headers(init.headers);
    headers.set('X-Feishu-Agent-Token', token);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json; charset=utf-8');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const resp = await this.fetchImpl(`${baseUrl}${endpointPath}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      const rawText = await resp.text().catch(() => '');
      let body: Record<string, unknown> | null = null;
      if (rawText.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(rawText);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          body = null;
        }
      }
      return {
        ok: resp.ok,
        status: resp.status,
        body,
        rawText,
        networkError: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 0,
        body: null,
        rawText: '',
        networkError: msg || 'network_error',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private buildLocalBridgeError(res: LocalBridgeHttpResponse): FeishuLocalBridgeError {
    if (res.networkError === 'missing_secret') {
      return new FeishuLocalBridgeError(
        '未读取到 FEISHU_APP_SECRET，无法鉴权连接飞书本地桥接，请检查 kata-feishu-agent/.env',
        503
      );
    }
    if (res.status === 0 || res.networkError) {
      return new FeishuLocalBridgeError(
        '飞书机器人服务未运行或本地桥接不可达，请检查 feishu-agent.service',
        503
      );
    }

    const detail =
      (typeof res.body?.error === 'string' && res.body.error.trim()) ||
      (typeof res.body?.message === 'string' && res.body.message.trim()) ||
      (res.rawText.trim() && res.rawText.trim().length <= 240 ? res.rawText.trim() : '');

    if (res.status === 401 || res.status === 403) {
      // Never propagate upstream 401 directly to Agent Monitor browser clients (which treat 401 as session logout)
      return new FeishuLocalBridgeError(
        `飞书本地桥接鉴权失败（HTTP ${res.status}），请检查 FEISHU_APP_SECRET 配置或重启 feishu-agent.service`,
        502,
        res.status
      );
    }
    if (res.status === 503) {
      return new FeishuLocalBridgeError(
        detail
          ? `飞书机器人服务暂不可用（HTTP 503）：${detail}`
          : '飞书机器人服务暂不可用（HTTP 503），请检查 feishu-agent.service',
        503,
        503
      );
    }
    if (res.status >= 500) {
      return new FeishuLocalBridgeError(
        detail
          ? `飞书本地桥接服务错误（HTTP ${res.status}）：${detail}`
          : `飞书本地桥接服务错误（HTTP ${res.status}），请检查 feishu-agent.service`,
        502,
        res.status
      );
    }
    if (res.status >= 400) {
      return new FeishuLocalBridgeError(
        detail || `飞书本地桥接拒绝请求（HTTP ${res.status}）`,
        res.status,
        res.status
      );
    }
    return new FeishuLocalBridgeError(
      detail || '飞书本地桥接返回了无效响应，请检查 feishu-agent.service',
      502,
      res.status
    );
  }

  private parseBridgeStateSnapshot(
    body: Record<string, unknown>,
    now: number
  ): LocalBridgeStateSnapshot {
    const runningChatIds = new Set<string>();
    if (Array.isArray(body.running_chat_ids)) {
      for (const item of body.running_chat_ids) {
        if (typeof item === 'string' && item.trim()) {
          runningChatIds.add(item.trim());
        }
      }
    }

    const swarmChatIds = new Set<string>();
    if (Array.isArray(body.swarm_chat_ids)) {
      for (const item of body.swarm_chat_ids) {
        if (typeof item === 'string' && item.trim()) {
          swarmChatIds.add(item.trim());
        }
      }
    }

    const queuesByChatId = new Map<string, FeishuQueuedMessageItem[]>();
    const rawQueues = body.queues;
    if (rawQueues && typeof rawQueues === 'object' && !Array.isArray(rawQueues)) {
      for (const [chatId, rawList] of Object.entries(rawQueues as Record<string, unknown>)) {
        if (!chatId || !Array.isArray(rawList)) continue;
        const mapped: FeishuQueuedMessageItem[] = [];
        for (let idx = 0; idx < rawList.length; idx++) {
          const entry = rawList[idx];
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const rec = entry as Record<string, unknown>;
          const text = typeof rec.text === 'string' ? rec.text : '';
          if (!text.trim()) continue;
          const id =
            typeof rec.id === 'string' && rec.id.trim()
              ? rec.id.trim()
              : `bridge_q_${idx}`;
          const queuedAt =
            typeof rec.queued_at === 'string'
              ? (parseAgyTimestamp(rec.queued_at) ?? now)
              : typeof rec.queuedAt === 'number' && Number.isFinite(rec.queuedAt)
                ? rec.queuedAt
                : now;
          const source: 'feishu' | 'web' = rec.source === 'web' ? 'web' : 'feishu';
          const removable = rec.removable !== false;
          mapped.push({ id, text, queuedAt, source, removable });
        }
        if (mapped.length > 0) {
          queuesByChatId.set(chatId, mapped);
        }
      }
    }

    return {
      fetchedAt: now,
      runningChatIds,
      swarmChatIds,
      queuesByChatId,
    };
  }

  private computeBridgeStateSignature(
    available: boolean,
    snapshot: LocalBridgeStateSnapshot | null
  ): string {
    if (!available || !snapshot) return 'unavailable';
    const running = Array.from(snapshot.runningChatIds).sort();
    const swarm = Array.from(snapshot.swarmChatIds).sort();
    const queues = Array.from(snapshot.queuesByChatId.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([chatId, items]) => [
        chatId,
        items.map((it) => `${it.id}:${it.source}:${it.removable ? 1 : 0}:${it.text}`),
      ]);
    return JSON.stringify({ running, swarm, queues });
  }

  public async refreshLocalBridgeState(force = false): Promise<boolean> {
    if (!this.isLocalBridgeEnabled() || this.closed) {
      this.bridgeAvailable = false;
      this.bridgeStateCache = null;
      return false;
    }

    const now = Date.now();
    if (!force) {
      if (this.bridgeStateInFlight) {
        return await this.bridgeStateInFlight;
      }
      if (
        this.bridgeStateLastAttemptAt > 0 &&
        now - this.bridgeStateLastAttemptAt < this.bridgeStateTtlMs
      ) {
        return this.bridgeAvailable;
      }
    }

    this.bridgeStateLastAttemptAt = now;
    const seq = ++this.bridgeStateFetchSeq;

    const run = (async (): Promise<boolean> => {
      const res = await this.callLocalBridge(
        '/api/local/sessions/state',
        { method: 'GET' },
        LOCAL_BRIDGE_STATE_TIMEOUT_MS
      );
      if (this.closed || seq < this.bridgeStateAppliedSeq) {
        return this.bridgeAvailable;
      }
      this.bridgeStateAppliedSeq = seq;
      const doneAt = Date.now();
      this.bridgeStateLastAttemptAt = doneAt;

      if (res.ok && res.body?.ok === true) {
        const snapshot = this.parseBridgeStateSnapshot(res.body, doneAt);
        const nextSig = this.computeBridgeStateSignature(true, snapshot);
        const changed = nextSig !== this.bridgeStateSignature;
        this.bridgeAvailable = true;
        this.bridgeStateCache = snapshot;
        this.bridgeStateSignature = nextSig;
        if (changed && !force && !this.closed) {
          this.onActivity?.();
        }
        return true;
      }

      const changed = this.bridgeAvailable || this.bridgeStateCache !== null;
      this.bridgeAvailable = false;
      this.bridgeStateCache = null;
      this.bridgeStateSignature = 'unavailable';
      if (changed && !force && !this.closed) {
        this.onActivity?.();
      }
      return false;
    })();

    this.bridgeStateInFlight = run;
    try {
      return await run;
    } finally {
      if (this.bridgeStateInFlight === run) {
        this.bridgeStateInFlight = null;
      }
    }
  }

  public async waitForPendingBridgeStateRefresh(): Promise<boolean> {
    if (!this.bridgeStateInFlight) return this.bridgeAvailable;
    return await this.bridgeStateInFlight;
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
    const activeOnly = goals.filter((g) => g.status === 'active');
    if (activeOnly.length === 0) return null;
    const primary = activeOnly[0];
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
    skipBackgroundBridgeRefresh?: boolean;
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

    const bridgeEnabled = this.isLocalBridgeEnabled();
    if (
      bridgeEnabled &&
      !options?.skipBackgroundBridgeRefresh &&
      !this.closed &&
      !this.bridgeStateInFlight &&
      (this.bridgeStateLastAttemptAt === 0 ||
        now - this.bridgeStateLastAttemptAt >= this.bridgeStateTtlMs)
    ) {
      void this.refreshLocalBridgeState(false);
    }
    const bridgeState =
      bridgeEnabled && this.bridgeAvailable ? this.bridgeStateCache : null;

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

      const approvalExtraCols = [
        this.readonlyDbHasApprovalDocumentId ? 'document_id' : 'NULL AS document_id',
        this.readonlyDbHasApprovalPreviewBefore ? 'preview_before' : 'NULL AS preview_before',
        this.readonlyDbHasApprovalPreviewAfter ? 'preview_after' : 'NULL AS preview_after',
      ].join(', ');
      const approvalRows = db
        .prepare(
          `SELECT approval_id, chat_id, action_type, doc_label, summary, created_at, expires_at,
                  ${approvalExtraCols}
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
        const docId = row.document_id?.trim() || undefined;
        const previewBefore =
          typeof row.preview_before === 'string' && row.preview_before.length > 0
            ? row.preview_before
            : undefined;
        const previewAfter =
          typeof row.preview_after === 'string' && row.preview_after.length > 0
            ? row.preview_after
            : undefined;
        list.push({
          approvalId: row.approval_id,
          actionType: row.action_type,
          docLabel: row.doc_label,
          summary: row.summary,
          createdAt: parseAgyTimestamp(row.created_at) ?? now,
          expiresAt: expMs,
          ...(docId ? { documentId: docId } : {}),
          ...(previewBefore !== undefined ? { previewBefore } : {}),
          ...(previewAfter !== undefined ? { previewAfter } : {}),
        });
        approvalsByChat.set(row.chat_id, list);
      }

      let goalRows: GoalTaskRow[] = [];
      try {
        const goalExtraCols = [
          this.readonlyDbHasGoalLastNote ? 'last_note' : "'' AS last_note",
          this.readonlyDbHasGoalHistoryJson ? 'history_json' : "NULL AS history_json",
        ].join(', ');
        goalRows = db
          .prepare(
            `SELECT goal_id, session_key, feishu_chat_id, task_kind, status, goal_prompt,
                    interval_seconds, max_iterations, iteration_count, next_run_at,
                    last_run_at, last_summary, ${goalExtraCols}, updated_at
             FROM goal_tasks
             WHERE status IN ('active', 'paused', 'running', 'pending')
             ORDER BY CASE WHEN status = 'paused' THEN 1 ELSE 0 END ASC, updated_at DESC`
          )
          .all() as GoalTaskRow[];
      } catch {
        // Older DB without goal_tasks
      }

      const goalsByChat = new Map<string, FeishuGoalItem[]>();
      for (const row of goalRows) {
        const key = row.session_key || row.feishu_chat_id;
        const list = goalsByChat.get(key) ?? [];
        const lastNote = row.last_note?.trim() || undefined;
        let phaseHistoryCount: number | undefined;
        if (typeof row.history_json === 'string' && row.history_json.trim()) {
          try {
            const parsedHist = JSON.parse(row.history_json);
            if (Array.isArray(parsedHist)) {
              phaseHistoryCount = parsedHist.length;
            }
          } catch {
            // Ignore invalid JSON
          }
        }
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
          ...(lastNote ? { lastNote } : {}),
          ...(phaseHistoryCount !== undefined ? { phaseHistoryCount } : {}),
        });
        goalsByChat.set(key, list);
      }

      const snapshots: FeishuSessionSnapshot[] = [];
      const pendingRootFetchIds: string[] = [];
      for (const row of sessionRows) {
        const paneId = makeFeishuPaneId(row.chat_id);
        this.paneIdToChatId.set(paneId, row.chat_id);

        const convId = row.agy_conversation_id?.trim() || null;
        const isBridgeRunning = Boolean(bridgeState?.runningChatIds.has(row.chat_id));
        const isBridgeSwarm = Boolean(bridgeState?.swarmChatIds.has(row.chat_id));
        const isFeishuActiveTurn =
          activeTurnChats.has(row.chat_id) || isBridgeRunning || isBridgeSwarm;
        const webTurn = this.runningWebTurns.get(paneId) ?? null;
        const isWebRunningTurn = Boolean(webTurn && webTurn.child.exitCode === null);
        const procPid = convId ? procMap.get(convId) ?? 0 : 0;
        const pendingApprovals = approvalsByChat.get(row.chat_id) ?? [];
        const activeGoals = goalsByChat.get(row.chat_id) ?? [];
        const queuedMessages = bridgeEnabled
          ? (bridgeState?.queuesByChatId.get(row.chat_id) ?? []).map((item) => ({ ...item }))
          : this.getQueuedMessages(paneId);

        const updatedAtMs = parseAgyTimestamp(row.updated_at) ?? now;
        const recentlyTouched = now - updatedAtMs < 30 * 60_000;

        // Filter out old empty sessions with neither conversation_id nor recent/active activity
        const hasActivity =
          Boolean(convId) ||
          isFeishuActiveTurn ||
          isWebRunningTurn ||
          pendingApprovals.length > 0 ||
          activeGoals.length > 0 ||
          queuedMessages.length > 0 ||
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
        const agyVariant = normalizeAgyVariantName(acct) ?? 'agy';
        const agentKind: AgentKind = agyVariantToAgentKind(agyVariant);
        const feishuGoalProgress = this.buildFeishuGoalProgress(activeGoals, now);

        const meta: FeishuSessionMeta = {
          chatId: row.chat_id,
          threadId,
          workspaceName,
          workspacePath,
          docAlias: row.doc_alias || '',
          modelOverride: row.model_override?.trim() || null,
          accountOverride: acct,
          autoApproveMode: normalizeFeishuAutoApproveMode(row.auto_approve_mode),
          isFeishuActiveTurn,
          isWebRunningTurn,
          pendingApprovals,
          activeGoals,
          availableWorkspaces: cfg.workspaces,
          availableAccounts,
          queuedMessages,
          queueMergeEnabled: cfg.queueMergeMessages,
          canCancelTurn: Boolean(
            isWebRunningTurn || (bridgeEnabled && this.bridgeAvailable && isFeishuActiveTurn)
          ),
          canSteerQueue:
            queuedMessages.length > 0 &&
            (bridgeEnabled ? this.bridgeAvailable : !isFeishuActiveTurn),
        };

        snapshots.push({
          paneId,
          chatId: row.chat_id,
          conversationId: convId,
          topicTitle,
          firstPrompt,
          agentKind,
          agyVariant,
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
        const alwaysKeep =
          s.isRunning ||
          s.isWaitingApproval ||
          s.meta.activeGoals.length > 0 ||
          s.meta.queuedMessages.length > 0;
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
    const list = this.listSessions({ includeAll: true, skipBackgroundBridgeRefresh: true });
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
          ? normalizeFeishuAutoApproveMode(patch.autoApproveMode)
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

  public getQueuedMessages(paneId: string): FeishuQueuedMessageItem[] {
    if (this.isLocalBridgeEnabled()) {
      if (!this.bridgeAvailable || !this.bridgeStateCache) return [];
      const chatId = this.paneIdToChatId.get(paneId) ?? this.findSessionByPaneId(paneId)?.chatId;
      if (!chatId) return [];
      const list = this.bridgeStateCache.queuesByChatId.get(chatId);
      if (!list || list.length === 0) return [];
      return list.map((item) => ({ ...item }));
    }
    const list = this.pendingWebQueue.get(paneId);
    if (!list || list.length === 0) return [];
    return list.map((item) => ({ ...item }));
  }

  private clearQueueDrainTimer(paneId: string): void {
    const timer = this.queueDrainTimers.get(paneId);
    if (timer) {
      clearInterval(timer);
      this.queueDrainTimers.delete(paneId);
    }
  }

  private ensureQueueDrainWatcher(paneId: string): void {
    if (this.closed) return;
    if (this.queueDrainTimers.has(paneId)) return;
    const queue = this.pendingWebQueue.get(paneId);
    if (!queue || queue.length === 0) return;

    const timer = setInterval(() => {
      if (this.closed) {
        this.clearQueueDrainTimer(paneId);
        return;
      }
      const q = this.pendingWebQueue.get(paneId);
      if (!q || q.length === 0) {
        this.clearQueueDrainTimer(paneId);
        return;
      }
      if (this.runningWebTurns.has(paneId)) {
        this.clearQueueDrainTimer(paneId);
        return;
      }
      this.procScanCache = null;
      const session = this.findSessionByPaneId(paneId);
      if (!session) {
        this.clearQueueDrainTimer(paneId);
        return;
      }
      if (!session.meta.isFeishuActiveTurn && !session.isRunning) {
        this.clearQueueDrainTimer(paneId);
        this.drainNextQueuedBatch(paneId, session.conversationId);
      }
    }, this.queueWatchIntervalMs);
    timer.unref?.();
    this.queueDrainTimers.set(paneId, timer);
  }

  private popNextQueuedBatch(paneId: string): {
    items: FeishuQueuedMessageItem[];
    promptText: string;
  } | null {
    const queue = this.pendingWebQueue.get(paneId);
    if (!queue || queue.length === 0) return null;

    const mergeEnabled = this.getConfig()?.queueMergeMessages ?? true;
    const first = queue.shift()!;
    const batch: FeishuQueuedMessageItem[] = [first];

    if (mergeEnabled && !isSlashCommandText(first.text)) {
      while (queue.length > 0 && !isSlashCommandText(queue[0].text)) {
        batch.push(queue.shift()!);
      }
    }

    if (queue.length === 0) {
      this.pendingWebQueue.delete(paneId);
      this.clearQueueDrainTimer(paneId);
    }

    const promptText = formatMergedQueuedMessages(batch.map((item) => item.text));
    return { items: batch, promptText };
  }

  private killTurnForSteer(turn: RunningWebTurn): void {
    turn.steerPending = false;
    if (turn.steerTimer) {
      clearTimeout(turn.steerTimer);
      turn.steerTimer = null;
    }
    try {
      turn.child.kill('SIGTERM');
    } catch {
      // Ignore kill race
    }
  }

  private spawnWebTurn(
    session: FeishuSessionSnapshot,
    promptText: string,
    overrideConversationId?: string | null
  ): { pid: number } {
    const paneId = session.paneId;
    const effectiveConvId = overrideConversationId ?? session.conversationId;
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
    if (effectiveConvId) {
      args.push('--conversation', effectiveConvId);
    }
    if (session.meta.modelOverride) {
      args.push('--model', session.meta.modelOverride);
    }
    args.push('-p', promptText);

    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('FEISHU_') || key.startsWith('LARK_')) {
        delete env[key];
      }
    }

    const child = this.spawnImpl(bin, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const turn: RunningWebTurn = {
      paneId,
      chatId: session.chatId,
      child,
      startedAt: Date.now(),
      conversationId: effectiveConvId ?? null,
      cancelledByUser: false,
      steeredByUser: false,
      steerPending: false,
      steerTimer: null,
    };
    this.runningWebTurns.set(paneId, turn);
    this.clearQueueDrainTimer(paneId);
    this.procScanCache = null;

    // Parse init line in case session was reset and got a brand-new conversation_id
    let stdoutBuf = '';
    let capturedConvId = Boolean(effectiveConvId);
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
            turn.conversationId = cid;
            this.persistConversationId(session.chatId, cid);
            this.onActivity?.();
            if (turn.steerPending) {
              this.killTurnForSteer(turn);
            }
            break;
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    // Drain stderr so pipe never blocks
    child.stderr?.resume();

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (turn.steerTimer) {
        clearTimeout(turn.steerTimer);
        turn.steerTimer = null;
      }
      if (this.runningWebTurns.get(paneId) === turn) {
        this.runningWebTurns.delete(paneId);
      }
      this.procScanCache = null;
      this.touchSessionUpdatedAt(session.chatId);

      const shouldAutoDrain =
        !this.closed &&
        (!turn.cancelledByUser || turn.steeredByUser) &&
        this.getQueuedMessages(paneId).length > 0;

      if (shouldAutoDrain) {
        this.drainNextQueuedBatch(paneId, turn.conversationId);
      } else {
        this.onActivity?.();
      }
    };
    child.once('exit', finish);
    child.once('error', finish);

    this.onActivity?.();
    return { pid: child.pid ?? 0 };
  }

  private drainNextQueuedBatch(
    paneId: string,
    preferredConversationId?: string | null
  ): { started: boolean; pid: number } {
    this.clearQueueDrainTimer(paneId);
    if (this.closed) return { started: false, pid: 0 };

    const activeWebTurn = this.runningWebTurns.get(paneId);
    if (activeWebTurn && activeWebTurn.child.exitCode === null) {
      return { started: false, pid: 0 };
    }

    const session = this.findSessionByPaneId(paneId);
    if (!session) return { started: false, pid: 0 };

    if (session.meta.isFeishuActiveTurn || session.isRunning) {
      this.ensureQueueDrainWatcher(paneId);
      return { started: false, pid: 0 };
    }

    const batch = this.popNextQueuedBatch(paneId);
    if (!batch || !batch.promptText) return { started: false, pid: 0 };

    const spawned = this.spawnWebTurn(
      session,
      batch.promptText,
      preferredConversationId ?? session.conversationId
    );
    return { started: true, pid: spawned.pid };
  }

  public async sendFollowUpMessage(
    paneId: string,
    text: string,
    options?: SendFollowUpMessageOptions
  ): Promise<SendFollowUpMessageResult> {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('消息内容不能为空');
    }

    const session = this.findSessionByPaneId(paneId);
    if (!session) {
      throw new Error(`未找到飞书会话: ${paneId}`);
    }

    const mode = options?.mode ?? 'queue';

    if (this.isLocalBridgeEnabled()) {
      const res = await this.callLocalBridge(
        '/api/local/sessions/send',
        {
          method: 'POST',
          body: JSON.stringify({
            chat_id: session.chatId,
            text: trimmed,
            mode,
          }),
        },
        LOCAL_BRIDGE_SEND_TIMEOUT_MS
      );
      if (!res.ok || res.body?.ok !== true) {
        if (
          res.status === 0 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 503
        ) {
          this.bridgeAvailable = false;
          this.bridgeStateCache = null;
        }
        throw this.buildLocalBridgeError(res);
      }

      await this.refreshLocalBridgeState(true).catch(() => false);
      this.onActivity?.();
      return {
        pid: 0,
        delivery: 'feishu_bridge',
        queued: Boolean(res.body.queued),
        queueLength:
          typeof res.body.queue_length === 'number' && Number.isFinite(res.body.queue_length)
            ? res.body.queue_length
            : 0,
        steered: Boolean(res.body.steered),
        itemId: typeof res.body.item_id === 'string' ? res.body.item_id : null,
      };
    }

    const webTurn = this.runningWebTurns.get(paneId) ?? null;
    const isWebRunningTurn = Boolean(webTurn && webTurn.child.exitCode === null);
    const isBusy = isWebRunningTurn || session.meta.isFeishuActiveTurn || session.isRunning;
    const existingQueue = this.pendingWebQueue.get(paneId) ?? [];

    if (isBusy) {
      const item: FeishuQueuedMessageItem = {
        id: `q_${crypto.randomBytes(6).toString('hex')}`,
        text: trimmed,
        queuedAt: Date.now(),
        source: 'web',
        removable: true,
      };
      const queue = this.pendingWebQueue.get(paneId) ?? [];
      queue.push(item);
      this.pendingWebQueue.set(paneId, queue);

      if (mode === 'steer' && isWebRunningTurn) {
        await this.steerQueuedMessages(paneId);
        return {
          pid: webTurn?.child.pid ?? 0,
          delivery: 'headless',
          queued: true,
          queueLength: this.getQueuedMessages(paneId).length,
          steered: true,
        };
      }

      if (!isWebRunningTurn) {
        this.ensureQueueDrainWatcher(paneId);
      }
      this.onActivity?.();
      return {
        pid: 0,
        delivery: 'headless',
        queued: true,
        queueLength: queue.length,
        steered: false,
      };
    }

    if (existingQueue.length > 0) {
      const item: FeishuQueuedMessageItem = {
        id: `q_${crypto.randomBytes(6).toString('hex')}`,
        text: trimmed,
        queuedAt: Date.now(),
        source: 'web',
        removable: true,
      };
      existingQueue.push(item);
      this.pendingWebQueue.set(paneId, existingQueue);
      const drained = this.drainNextQueuedBatch(paneId, session.conversationId);
      return {
        pid: drained.pid,
        delivery: 'headless',
        queued: false,
        queueLength: this.getQueuedMessages(paneId).length,
        steered: mode === 'steer',
      };
    }

    const spawned = this.spawnWebTurn(session, trimmed, session.conversationId);
    return {
      pid: spawned.pid,
      delivery: 'headless',
      queued: false,
      queueLength: 0,
      steered: false,
    };
  }

  public async steerQueuedMessages(paneId: string): Promise<FeishuCardActionResponse> {
    if (this.isLocalBridgeEnabled()) {
      const chatId = this.findSessionByPaneId(paneId)?.chatId ?? this.paneIdToChatId.get(paneId);
      if (!chatId) {
        return {
          ok: false,
          toastType: 'error',
          message: '未找到对应的飞书会话。',
        };
      }
      const res = await this.callLocalBridge(
        '/api/local/sessions/queue',
        {
          method: 'POST',
          body: JSON.stringify({ chat_id: chatId, action: 'steer' }),
        },
        LOCAL_BRIDGE_QUEUE_TIMEOUT_MS
      );
      if (!res.ok || res.body?.ok !== true) {
        if (
          res.status === 0 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 503
        ) {
          this.bridgeAvailable = false;
          this.bridgeStateCache = null;
        }
        const err = this.buildLocalBridgeError(res);
        return {
          ok: false,
          toastType: 'error',
          message: err.message,
        };
      }
      await this.refreshLocalBridgeState(true).catch(() => false);
      this.onActivity?.();
      if (res.body.steered === true) {
        return {
          ok: true,
          toastType: 'success',
          message: '已触发立刻插话，正在切入排队消息执行。',
          updatedStatus: 'steering',
        };
      }
      return {
        ok: false,
        toastType: 'info',
        message: '待执行队列为空。',
      };
    }

    const queue = this.pendingWebQueue.get(paneId);
    if (!queue || queue.length === 0) {
      return {
        ok: false,
        toastType: 'info',
        message: '待执行队列为空。',
      };
    }

    const session = this.findSessionByPaneId(paneId);
    if (!session) {
      return {
        ok: false,
        toastType: 'error',
        message: '未找到对应的飞书会话。',
      };
    }

    const turn = this.runningWebTurns.get(paneId) ?? null;
    const isWebRunningTurn = Boolean(turn && turn.child.exitCode === null);

    if (isWebRunningTurn && turn) {
      turn.steeredByUser = true;
      turn.cancelledByUser = false;
      this.clearQueueDrainTimer(paneId);

      if (turn.conversationId) {
        this.killTurnForSteer(turn);
      } else {
        turn.steerPending = true;
        if (!turn.steerTimer) {
          turn.steerTimer = setTimeout(() => {
            if (turn.steerPending) {
              this.killTurnForSteer(turn);
            }
          }, STEER_INIT_WAIT_FALLBACK_MS);
          turn.steerTimer.unref?.();
        }
      }
      this.onActivity?.();
      return {
        ok: true,
        toastType: 'success',
        message: '已触发立刻插话，正在切入排队消息执行。',
        updatedStatus: 'steering',
      };
    }

    if (session.meta.isFeishuActiveTurn) {
      this.ensureQueueDrainWatcher(paneId);
      return {
        ok: true,
        toastType: 'info',
        message: '飞书端正在执行本轮对话，排队消息将在当前回合完成后自动执行。',
        updatedStatus: 'queued',
      };
    }

    if (session.isRunning) {
      this.ensureQueueDrainWatcher(paneId);
      return {
        ok: true,
        toastType: 'info',
        message: '当前有外部任务正在执行，排队消息将在完成后自动执行。',
        updatedStatus: 'queued',
      };
    }

    const drained = this.drainNextQueuedBatch(paneId, session.conversationId);
    return drained.started
      ? {
          ok: true,
          toastType: 'success',
          message: '已开始执行队列中的消息。',
          updatedStatus: 'running',
        }
      : {
          ok: false,
          toastType: 'info',
          message: '待执行队列为空。',
        };
  }

  public async clearQueuedMessages(paneId: string): Promise<FeishuCardActionResponse> {
    if (this.isLocalBridgeEnabled()) {
      const chatId = this.findSessionByPaneId(paneId)?.chatId ?? this.paneIdToChatId.get(paneId);
      if (!chatId) {
        return {
          ok: false,
          toastType: 'error',
          message: '未找到对应的飞书会话。',
        };
      }
      const res = await this.callLocalBridge(
        '/api/local/sessions/queue',
        {
          method: 'POST',
          body: JSON.stringify({ chat_id: chatId, action: 'clear' }),
        },
        LOCAL_BRIDGE_QUEUE_TIMEOUT_MS
      );
      if (!res.ok || res.body?.ok !== true) {
        if (
          res.status === 0 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 503
        ) {
          this.bridgeAvailable = false;
          this.bridgeStateCache = null;
        }
        const err = this.buildLocalBridgeError(res);
        return {
          ok: false,
          toastType: 'error',
          message: err.message,
        };
      }
      await this.refreshLocalBridgeState(true).catch(() => false);
      this.onActivity?.();
      const cleared =
        typeof res.body.cleared === 'number' && Number.isFinite(res.body.cleared)
          ? res.body.cleared
          : 0;
      if (cleared === 0) {
        return {
          ok: true,
          toastType: 'info',
          message: '待执行队列已为空。',
          updatedStatus: 'empty',
        };
      }
      return {
        ok: true,
        toastType: 'success',
        message: `已清空 ${cleared} 条待执行消息。`,
        updatedStatus: 'cleared',
      };
    }

    const queue = this.pendingWebQueue.get(paneId);
    const count = queue?.length ?? 0;
    this.pendingWebQueue.delete(paneId);
    this.clearQueueDrainTimer(paneId);
    this.onActivity?.();
    if (count === 0) {
      return {
        ok: true,
        toastType: 'info',
        message: '待执行队列已为空。',
        updatedStatus: 'empty',
      };
    }
    return {
      ok: true,
      toastType: 'success',
      message: `已清空 ${count} 条待执行消息。`,
      updatedStatus: 'cleared',
    };
  }

  public async removeQueuedMessage(
    paneId: string,
    itemId?: string
  ): Promise<FeishuCardActionResponse> {
    const cleanId = itemId?.trim();
    if (!cleanId) {
      return {
        ok: false,
        toastType: 'warning',
        message: '缺少要移除的排队消息 ID。',
      };
    }

    if (this.isLocalBridgeEnabled()) {
      const chatId = this.findSessionByPaneId(paneId)?.chatId ?? this.paneIdToChatId.get(paneId);
      if (!chatId) {
        return {
          ok: false,
          toastType: 'error',
          message: '未找到对应的飞书会话。',
        };
      }
      const res = await this.callLocalBridge(
        '/api/local/sessions/queue',
        {
          method: 'POST',
          body: JSON.stringify({ chat_id: chatId, action: 'remove', item_id: cleanId }),
        },
        LOCAL_BRIDGE_QUEUE_TIMEOUT_MS
      );
      if (res.status === 404) {
        await this.refreshLocalBridgeState(true).catch(() => false);
        this.onActivity?.();
        return {
          ok: false,
          toastType: 'info',
          message: '该排队消息不存在或已开始执行。',
        };
      }
      if (!res.ok || res.body?.ok !== true) {
        if (
          res.status === 0 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 503
        ) {
          this.bridgeAvailable = false;
          this.bridgeStateCache = null;
        }
        const err = this.buildLocalBridgeError(res);
        return {
          ok: false,
          toastType: 'error',
          message: err.message,
        };
      }
      await this.refreshLocalBridgeState(true).catch(() => false);
      this.onActivity?.();
      if (res.body.removed === false) {
        return {
          ok: false,
          toastType: 'info',
          message: '该排队消息不存在或已开始执行。',
        };
      }
      return {
        ok: true,
        toastType: 'success',
        message: '已移除该条排队消息。',
        updatedStatus: 'removed',
      };
    }

    const queue = this.pendingWebQueue.get(paneId);
    if (!queue || queue.length === 0) {
      return {
        ok: false,
        toastType: 'info',
        message: '待执行队列已为空。',
      };
    }
    const idx = queue.findIndex((item) => item.id === cleanId);
    if (idx < 0) {
      return {
        ok: false,
        toastType: 'info',
        message: '该排队消息不存在或已开始执行。',
      };
    }
    queue.splice(idx, 1);
    if (queue.length === 0) {
      this.pendingWebQueue.delete(paneId);
      this.clearQueueDrainTimer(paneId);
    }
    this.onActivity?.();
    return {
      ok: true,
      toastType: 'success',
      message: '已移除该条排队消息。',
      updatedStatus: 'removed',
    };
  }

  public async cancelWebTurn(paneId: string): Promise<boolean> {
    if (this.isLocalBridgeEnabled()) {
      const chatId = this.findSessionByPaneId(paneId)?.chatId ?? this.paneIdToChatId.get(paneId);
      if (!chatId) return false;
      const res = await this.callLocalBridge(
        '/api/local/sessions/cancel',
        {
          method: 'POST',
          body: JSON.stringify({ chat_id: chatId }),
        },
        LOCAL_BRIDGE_CANCEL_TIMEOUT_MS
      );
      if (!res.ok || res.body?.ok !== true) {
        if (
          res.status === 0 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 503
        ) {
          this.bridgeAvailable = false;
          this.bridgeStateCache = null;
        }
        throw this.buildLocalBridgeError(res);
      }
      await this.refreshLocalBridgeState(true).catch(() => false);
      this.onActivity?.();
      return Boolean(res.body.cancelled);
    }

    const turn = this.runningWebTurns.get(paneId);
    if (!turn) return false;
    turn.cancelledByUser = true;
    turn.steeredByUser = false;
    turn.steerPending = false;
    if (turn.steerTimer) {
      clearTimeout(turn.steerTimer);
      turn.steerTimer = null;
    }
    this.clearQueueDrainTimer(paneId);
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

  public async cancelRunningTurn(paneId: string): Promise<boolean> {
    return await this.cancelWebTurn(paneId);
  }

  private resolveFeishuVenvPython(): string {
    return path.join(this.feishuDir, '.venv', 'bin', 'python');
  }

  private isCardActionHelperAvailable(): boolean {
    if (this.cardActionHelperRunner) return true;
    return fs.existsSync(this.resolveFeishuVenvPython()) && fs.existsSync(this.configPath);
  }

  private async runCardActionHelper(
    payload: FeishuCardActionHelperPayload,
    timeoutMs: number
  ): Promise<FeishuCardActionHelperResult> {
    if (this.cardActionHelperRunner) {
      return await this.cardActionHelperRunner(payload);
    }

    const pythonBin = this.resolveFeishuVenvPython();
    if (!fs.existsSync(pythonBin)) {
      return {
        ok: false,
        toastType: 'error',
        message: '未找到 kata-feishu-agent Python 环境，请在飞书客户端处理该审批。',
      };
    }

    return await new Promise<FeishuCardActionHelperResult>((resolve) => {
      const child = spawn(pythonBin, ['-c', FEISHU_CARD_ACTION_HELPER_PY], {
        cwd: this.feishuDir,
        env: { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = (res: FeishuCardActionHelperResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
        done({
          ok: false,
          toastType: 'error',
          message: '执行飞书审批超时，请稍后刷新查看状态或前往飞书客户端确认。',
        });
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', (err) => {
        done({
          ok: false,
          toastType: 'error',
          message: `启动审批执行进程失败：${err.message}`,
        });
      });
      child.once('close', (code) => {
        const lines = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].startsWith('{')) continue;
          try {
            const parsed = JSON.parse(lines[i]) as Partial<FeishuCardActionHelperResult>;
            if (typeof parsed.ok === 'boolean') {
              done({
                ok: parsed.ok,
                toastType:
                  parsed.toastType === 'success' ||
                  parsed.toastType === 'info' ||
                  parsed.toastType === 'warning' ||
                  parsed.toastType === 'error'
                    ? parsed.toastType
                    : parsed.ok
                      ? 'success'
                      : 'error',
                message: typeof parsed.message === 'string' ? parsed.message : '',
                items: Array.isArray(parsed.items) ? parsed.items : undefined,
              });
              return;
            }
          } catch {
            // Try earlier line
          }
        }
        const errHint = stderr.trim().split(/\r?\n/).slice(-1)[0] || `exit code ${code ?? 'unknown'}`;
        done({
          ok: false,
          toastType: 'error',
          message: `执行飞书审批失败：${errHint}`,
        });
      });

      try {
        child.stdin?.end(JSON.stringify(payload));
      } catch {
        // Handled by error/close events
      }
    });
  }

  private getTableColumns(db: Database.Database, tableName: string): Set<string> {
    try {
      const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
      return new Set(cols.map((c) => c.name).filter((n): n is string => Boolean(n)));
    } catch {
      return new Set();
    }
  }

  private hasTable(db: Database.Database, tableName: string): boolean {
    try {
      const row = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(tableName) as { name?: string } | undefined;
      return Boolean(row?.name);
    } catch {
      return false;
    }
  }

  private appendAuditLogBestEffort(
    writeDb: Database.Database,
    entry: {
      actorOpenId: string;
      chatId: string;
      action: string;
      target: string;
      status: string;
      detail: Record<string, unknown>;
    }
  ): void {
    if (!this.hasTable(writeDb, 'audit_logs')) return;
    try {
      writeDb
        .prepare(
          `INSERT INTO audit_logs (timestamp, actor_open_id, chat_id, action, target, status, detail_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          new Date().toISOString(),
          entry.actorOpenId || 'agent_monitor',
          entry.chatId,
          entry.action,
          entry.target || '',
          entry.status,
          JSON.stringify(entry.detail)
        );
    } catch {
      // Best-effort audit logging
    }
  }

  public async handleCardAction(
    paneId: string,
    req: FeishuCardActionRequest
  ): Promise<FeishuCardActionResponse> {
    if (req.kind === 'queue') {
      if (req.action === 'queue_steer') return await this.steerQueuedMessages(paneId);
      if (req.action === 'queue_clear') return await this.clearQueuedMessages(paneId);
      if (req.action === 'queue_remove') return await this.removeQueuedMessage(paneId, req.itemId);
      return { ok: false, toastType: 'warning', message: '不支持的队列操作。' };
    }

    if (req.kind === 'goal') {
      return await this.handleGoalCardAction(paneId, req.action, req.goalId);
    }

    if (req.kind === 'approval') {
      return await this.handleApprovalCardAction(paneId, req.action, [req.approvalId], false);
    }

    if (req.kind === 'approval_batch') {
      const normalizedAction = req.action === 'approve_batch' ? 'approve' : 'cancel';
      return await this.handleApprovalCardAction(paneId, normalizedAction, req.approvalIds, true);
    }

    return { ok: false, toastType: 'warning', message: '不支持的卡片操作类型。' };
  }

  private async handleGoalCardAction(
    paneId: string,
    action: 'goal_now' | 'goal_pause' | 'goal_resume' | 'goal_stop',
    rawGoalId: string
  ): Promise<FeishuCardActionResponse> {
    const goalId = rawGoalId.trim();
    if (!goalId) {
      return { ok: false, toastType: 'warning', message: '无效的目标任务编号。' };
    }

    const cfg = this.getConfig();
    if (!cfg || !fs.existsSync(cfg.dbPath)) {
      return { ok: false, toastType: 'error', message: 'feishu_agent.db 不可用。' };
    }

    const session = this.findSessionByPaneId(paneId);
    if (!session) {
      return { ok: false, toastType: 'error', message: `未找到对应的飞书会话：${paneId}` };
    }

    let cardMessageId: string | null = null;
    let response: FeishuCardActionResponse;
    let shouldCancelWebTurn = false;

    const writeDb = new Database(cfg.dbPath, { timeout: 5000 });
    try {
      writeDb.pragma('busy_timeout = 5000');
      const cols = this.getTableColumns(writeDb, 'goal_tasks');
      if (cols.size === 0) {
        return { ok: false, toastType: 'error', message: '当前数据库不支持目标任务表。' };
      }

      const row = writeDb
        .prepare(`SELECT * FROM goal_tasks WHERE goal_id = ?`)
        .get(goalId) as Record<string, unknown> | undefined;
      if (!row) {
        return { ok: false, toastType: 'error', message: `未找到目标任务 ${goalId}。` };
      }

      const rowSessionKey = String(row.session_key || row.feishu_chat_id || '');
      if (rowSessionKey !== session.chatId) {
        return { ok: false, toastType: 'error', message: '该目标任务不属于当前飞书会话。' };
      }

      const currentStatus = String(row.status || '');
      cardMessageId =
        typeof row.card_message_id === 'string' && row.card_message_id.trim()
          ? row.card_message_id.trim()
          : null;

      const nowIso = new Date().toISOString();
      const setClauses: string[] = [];
      const params: unknown[] = [];
      const addField = (col: string, val: unknown) => {
        if (cols.has(col)) {
          setClauses.push(`${col} = ?`);
          params.push(val);
        }
      };

      if (action === 'goal_now') {
        if (!['active', 'paused', 'running', 'pending'].includes(currentStatus)) {
          return {
            ok: false,
            toastType: 'warning',
            message: `目标已处于终态（${currentStatus}），无法触发立即巡检。`,
            updatedStatus: currentStatus,
          };
        }
        addField('status', 'active');
        addField('next_run_at', nowIso);
        addField('consecutive_failures', 0);
        addField('last_note', '已在 Agent Monitor 触发立即巡检');
        addField('updated_at', nowIso);
        response = {
          ok: true,
          toastType: 'info',
          message: `已触发目标 ${goalId} 立即巡检。`,
          updatedStatus: 'active',
        };
      } else if (action === 'goal_pause') {
        if (!['active', 'running', 'pending'].includes(currentStatus)) {
          return {
            ok: false,
            toastType: 'warning',
            message: `目标当前状态为 ${currentStatus}，无法暂停。`,
            updatedStatus: currentStatus,
          };
        }
        addField('status', 'paused');
        addField('last_note', '已在 Agent Monitor 暂停监督');
        addField('updated_at', nowIso);
        response = {
          ok: true,
          toastType: 'info',
          message: `已暂停目标 ${goalId}。`,
          updatedStatus: 'paused',
        };
      } else if (action === 'goal_resume') {
        if (currentStatus !== 'paused') {
          return {
            ok: false,
            toastType: 'warning',
            message: `目标当前状态为 ${currentStatus}，无需恢复。`,
            updatedStatus: currentStatus,
          };
        }
        addField('status', 'active');
        addField('next_run_at', nowIso);
        addField('consecutive_failures', 0);
        addField('last_note', '已在 Agent Monitor 恢复监督');
        addField('updated_at', nowIso);
        response = {
          ok: true,
          toastType: 'success',
          message: `已恢复目标 ${goalId}，即将立即巡检。`,
          updatedStatus: 'active',
        };
      } else {
        // goal_stop — write 'cancelled' to match kata-feishu-agent GoalStatus Literal['active','paused','completed','failed','cancelled']
        if (['cancelled', 'completed', 'failed', 'stopped'].includes(currentStatus)) {
          return {
            ok: false,
            toastType: 'warning',
            message: `目标已处于终态（${currentStatus}）。`,
            updatedStatus: currentStatus,
          };
        }
        addField('status', 'cancelled');
        addField('last_note', '已在 Agent Monitor 停止目标');
        addField('updated_at', nowIso);
        shouldCancelWebTurn = true;
        response = {
          ok: true,
          toastType: 'info',
          message: `已停止目标 ${goalId}。`,
          updatedStatus: 'cancelled',
        };
      }

      params.push(goalId, rowSessionKey);
      const ownerWhere = cols.has('session_key') ? 'session_key = ?' : 'feishu_chat_id = ?';
      writeDb
        .prepare(`UPDATE goal_tasks SET ${setClauses.join(', ')} WHERE goal_id = ? AND ${ownerWhere}`)
        .run(...params);
    } finally {
      writeDb.close();
    }

    if (shouldCancelWebTurn) {
      await this.cancelWebTurn(paneId).catch(() => false);
    }

    if (cardMessageId && action !== 'goal_now' && this.isCardActionHelperAvailable()) {
      try {
        await this.runCardActionHelper(
          {
            op: 'patch_goal_card',
            configPath: this.configPath,
            chatId: session.chatId,
            goalId,
          },
          PYTHON_CARD_PATCH_TIMEOUT_MS
        );
      } catch {
        // Best-effort card patch; never fail the goal action
      }
    }

    this.onActivity?.();
    return response;
  }

  private async handleApprovalCardAction(
    paneId: string,
    action: 'approve' | 'cancel',
    rawApprovalIds: readonly string[],
    isBatch: boolean
  ): Promise<FeishuCardActionResponse> {
    const approvalIds = Array.from(
      new Set(rawApprovalIds.map((id) => id.trim()).filter(Boolean))
    );
    if (approvalIds.length === 0) {
      return { ok: false, toastType: 'warning', message: '缺少有效的审批单编号。' };
    }

    const cfg = this.getConfig();
    if (!cfg || !fs.existsSync(cfg.dbPath)) {
      return { ok: false, toastType: 'error', message: 'feishu_agent.db 不可用。' };
    }

    const session = this.findSessionByPaneId(paneId);
    if (!session) {
      return { ok: false, toastType: 'error', message: `未找到对应的飞书会话：${paneId}` };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    type ApprovalDbRow = Record<string, unknown>;
    const loadApprovalRow = (db: Database.Database, aid: string): ApprovalDbRow | undefined =>
      db.prepare(`SELECT * FROM pending_approvals WHERE approval_id = ?`).get(aid) as
        | ApprovalDbRow
        | undefined;

    const updateApprovalStatus = (
      db: Database.Database,
      cols: Set<string>,
      aid: string,
      expectedStatus: string,
      newStatus: string,
      resultMessage?: string
    ): number => {
      const sets: string[] = ['status = ?'];
      const vals: unknown[] = [newStatus];
      if (resultMessage !== undefined && cols.has('result_message')) {
        sets.push('result_message = ?');
        vals.push(resultMessage);
      }
      if (cols.has('updated_at')) {
        sets.push('updated_at = ?');
        vals.push(new Date().toISOString());
      }
      vals.push(aid, session.chatId, expectedStatus);
      const res = db
        .prepare(
          `UPDATE pending_approvals SET ${sets.join(', ')}
           WHERE approval_id = ? AND chat_id = ? AND status = ?`
        )
        .run(...vals);
      return res.changes;
    };

    if (action === 'cancel') {
      let cancelledIds: string[] = [];
      let expiredIds: string[] = [];
      let skippedCount = 0;
      let hasCardToPatch = false;
      let singleLatestStatus: string | undefined;

      const writeDb = new Database(cfg.dbPath, { timeout: 5000 });
      try {
        writeDb.pragma('busy_timeout = 5000');
        const cols = this.getTableColumns(writeDb, 'pending_approvals');
        if (cols.size === 0) {
          return { ok: false, toastType: 'error', message: '当前数据库不支持审批单表。' };
        }

        const existingRows: Array<{ id: string; row: ApprovalDbRow }> = [];
        for (const aid of approvalIds) {
          const row = loadApprovalRow(writeDb, aid);
          if (!row) continue;
          if (String(row.chat_id || '') !== session.chatId) {
            return {
              ok: false,
              toastType: 'error',
              message: isBatch ? '包含不属于当前飞书会话的审批单。' : '该审批单不属于当前飞书会话。',
            };
          }
          existingRows.push({ id: aid, row });
        }

        if (existingRows.length === 0) {
          return {
            ok: false,
            toastType: 'error',
            message: isBatch ? '未找到对应的审批单。' : `未找到审批单 ${approvalIds[0]}。`,
          };
        }

        for (const { id, row } of existingRows) {
          const curStatus = String(row.status || '');
          const expMs = parseAgyTimestamp(typeof row.expires_at === 'string' ? row.expires_at : null);
          if (curStatus === 'pending' && expMs !== null && expMs <= nowMs) {
            updateApprovalStatus(writeDb, cols, id, 'pending', 'expired', '审批单已超时过期。');
            expiredIds.push(id);
            singleLatestStatus = 'expired';
            if (typeof row.card_message_id === 'string' && row.card_message_id.trim()) {
              hasCardToPatch = true;
            }
            continue;
          }
          if (curStatus !== 'pending') {
            skippedCount += 1;
            singleLatestStatus = curStatus;
            continue;
          }

          const changes = updateApprovalStatus(
            writeDb,
            cols,
            id,
            'pending',
            'cancelled',
            '已在 Agent Monitor 取消本次修改。'
          );
          if (changes === 1) {
            cancelledIds.push(id);
            singleLatestStatus = 'cancelled';
            if (typeof row.card_message_id === 'string' && row.card_message_id.trim()) {
              hasCardToPatch = true;
            }
            this.appendAuditLogBestEffort(writeDb, {
              actorOpenId: String(row.requester_open_id || 'agent_monitor'),
              chatId: session.chatId,
              action: 'approval_cancel',
              target: String(row.document_id || row.doc_label || ''),
              status: 'cancelled',
              detail: {
                approval_id: id,
                action_type: String(row.action_type || ''),
                source: 'agent_monitor',
              },
            });
          } else {
            skippedCount += 1;
            const latest = loadApprovalRow(writeDb, id);
            singleLatestStatus = latest ? String(latest.status || 'unknown') : 'unknown';
          }
        }
      } finally {
        writeDb.close();
      }

      if (hasCardToPatch && (cancelledIds.length > 0 || expiredIds.length > 0) && this.isCardActionHelperAvailable()) {
        try {
          await this.runCardActionHelper(
            {
              op: 'patch_approval_cards',
              configPath: this.configPath,
              chatId: session.chatId,
              approvalIds: [...cancelledIds, ...expiredIds],
            },
            PYTHON_CARD_PATCH_TIMEOUT_MS
          );
        } catch {
          // Best-effort card patch
        }
      }

      this.onActivity?.();

      if (!isBatch) {
        const aid = approvalIds[0];
        if (cancelledIds.length === 1) {
          return {
            ok: true,
            toastType: 'info',
            message: `已取消审批单 ${aid}。`,
            updatedStatus: 'cancelled',
          };
        }
        if (expiredIds.length === 1) {
          return {
            ok: false,
            toastType: 'warning',
            message: `审批单 ${aid} 已过期，无法取消。`,
            updatedStatus: 'expired',
          };
        }
        return {
          ok: false,
          toastType: 'warning',
          message: `审批单 ${aid} 当前状态为 ${singleLatestStatus ?? 'unknown'}，无法重复操作。`,
          updatedStatus: singleLatestStatus,
        };
      }

      const ignored = skippedCount + expiredIds.length;
      if (cancelledIds.length > 0) {
        return {
          ok: true,
          toastType: 'info',
          message:
            ignored > 0
              ? `已批量取消 ${cancelledIds.length} 项审批（另有 ${ignored} 项已处理或已过期）。`
              : `已批量取消 ${cancelledIds.length} 项审批。`,
          updatedStatus: 'cancelled',
        };
      }
      return {
        ok: false,
        toastType: 'warning',
        message: '没有可取消的待审批项（均已处理或已过期）。',
        updatedStatus: expiredIds.length > 0 ? 'expired' : singleLatestStatus,
      };
    }

    // ---- Approve / Approve Batch ----
    const claimedRows: Array<{ id: string; row: ApprovalDbRow }> = [];
    const expiredIds: string[] = [];
    let skippedCount = 0;
    let singleLatestStatus: string | undefined;

    const writeDb = new Database(cfg.dbPath, { timeout: 5000 });
    try {
      writeDb.pragma('busy_timeout = 5000');
      const cols = this.getTableColumns(writeDb, 'pending_approvals');
      if (cols.size === 0) {
        return { ok: false, toastType: 'error', message: '当前数据库不支持审批单表。' };
      }

      const existingRows: Array<{ id: string; row: ApprovalDbRow }> = [];
      for (const aid of approvalIds) {
        const row = loadApprovalRow(writeDb, aid);
        if (!row) continue;
        if (String(row.chat_id || '') !== session.chatId) {
          return {
            ok: false,
            toastType: 'error',
            message: isBatch ? '包含不属于当前飞书会话的审批单。' : '该审批单不属于当前飞书会话。',
          };
        }
        existingRows.push({ id: aid, row });
      }

      if (existingRows.length === 0) {
        return {
          ok: false,
          toastType: 'error',
          message: isBatch ? '未找到对应的审批单。' : `未找到审批单 ${approvalIds[0]}。`,
        };
      }

      // Check expiration & status BEFORE checking Python availability so resolved/expired states are always reported cleanly
      const pendingCandidates: Array<{ id: string; row: ApprovalDbRow }> = [];
      for (const entry of existingRows) {
        const curStatus = String(entry.row.status || '');
        const expMs = parseAgyTimestamp(
          typeof entry.row.expires_at === 'string' ? entry.row.expires_at : null
        );
        if (curStatus === 'pending' && expMs !== null && expMs <= nowMs) {
          updateApprovalStatus(writeDb, cols, entry.id, 'pending', 'expired', '审批单已超时过期。');
          expiredIds.push(entry.id);
          singleLatestStatus = 'expired';
          continue;
        }
        if (curStatus !== 'pending') {
          skippedCount += 1;
          singleLatestStatus = curStatus;
          continue;
        }
        pendingCandidates.push(entry);
      }

      if (pendingCandidates.length === 0) {
        this.onActivity?.();
        if (!isBatch) {
          const aid = approvalIds[0];
          if (expiredIds.length === 1) {
            return {
              ok: false,
              toastType: 'warning',
              message: `审批单 ${aid} 已过期，请重新发起修改请求。`,
              updatedStatus: 'expired',
            };
          }
          return {
            ok: false,
            toastType: 'warning',
            message: `审批单 ${aid} 当前状态为 ${singleLatestStatus ?? 'unknown'}，无法重复执行。`,
            updatedStatus: singleLatestStatus,
          };
        }
        return {
          ok: false,
          toastType: 'warning',
          message: '没有可执行的待审批项（均已处理或已过期）。',
          updatedStatus: expiredIds.length > 0 ? 'expired' : singleLatestStatus,
        };
      }

      if (!this.isCardActionHelperAvailable()) {
        return {
          ok: false,
          toastType: 'error',
          message: '未找到 kata-feishu-agent Python 运行环境，请在飞书客户端确认执行该审批。',
        };
      }

      // Atomic CAS `pending -> approved` prevents double execution under concurrent clicks
      for (const entry of pendingCandidates) {
        const changes = updateApprovalStatus(
          writeDb,
          cols,
          entry.id,
          'pending',
          'approved',
          '已在 Agent Monitor 确认，正在执行文档修改...'
        );
        if (changes === 1) {
          claimedRows.push(entry);
        } else {
          skippedCount += 1;
          const latest = loadApprovalRow(writeDb, entry.id);
          singleLatestStatus = latest ? String(latest.status || 'unknown') : 'unknown';
        }
      }
    } finally {
      writeDb.close();
    }

    if (claimedRows.length === 0) {
      this.onActivity?.();
      if (!isBatch) {
        return {
          ok: false,
          toastType: 'warning',
          message: `审批单 ${approvalIds[0]} 已被处理（当前状态：${singleLatestStatus ?? 'unknown'}），不会重复执行。`,
          updatedStatus: singleLatestStatus,
        };
      }
      return {
        ok: false,
        toastType: 'warning',
        message: '没有可执行的待审批项（均已处理或已过期）。',
      };
    }

    const claimedIds = claimedRows.map((c) => c.id);
    let helperRes: FeishuCardActionHelperResult;
    try {
      helperRes = await this.runCardActionHelper(
        {
          op: 'execute_approved',
          configPath: this.configPath,
          chatId: session.chatId,
          approvalIds: claimedIds,
        },
        PYTHON_APPROVAL_TIMEOUT_MS
      );
    } catch (err) {
      helperRes = {
        ok: false,
        toastType: 'error',
        message: `执行失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Reconcile any row still left in 'approved' (e.g. mock test executor or crashed subprocess)
    const itemById = new Map((helperRes.items ?? []).map((item) => [item.approvalId, item]));
    let executedCount = 0;
    let failedCount = 0;
    let firstMessage = helperRes.message;
    let firstError = '';

    const reconcileDb = new Database(cfg.dbPath, { timeout: 5000 });
    try {
      reconcileDb.pragma('busy_timeout = 5000');
      const cols = this.getTableColumns(reconcileDb, 'pending_approvals');

      for (const { id, row } of claimedRows) {
        const latest = loadApprovalRow(reconcileDb, id);
        let finalStatus = latest ? String(latest.status || 'failed') : 'failed';
        let finalMsg =
          latest && typeof latest.result_message === 'string' && latest.result_message.trim()
            ? latest.result_message.trim()
            : '';

        const itemResult = itemById.get(id);
        if (finalStatus === 'approved') {
          const itemOk = itemResult ? itemResult.ok : helperRes.ok;
          const nextStatus = itemOk ? 'executed' : 'failed';
          const nextMsg =
            itemResult?.message ||
            helperRes.message ||
            (itemOk ? `已执行审批单 ${id}。` : '执行审批失败。');
          updateApprovalStatus(reconcileDb, cols, id, 'approved', nextStatus, nextMsg);
          finalStatus = nextStatus;
          finalMsg = nextMsg;
          this.appendAuditLogBestEffort(reconcileDb, {
            actorOpenId: String(row.requester_open_id || 'agent_monitor'),
            chatId: session.chatId,
            action: `execute_${String(row.action_type || 'approval')}`,
            target: String(row.document_id || row.doc_label || ''),
            status: nextStatus,
            detail: {
              approval_id: id,
              action_type: String(row.action_type || ''),
              message: nextMsg,
              source: 'agent_monitor',
              at: nowIso,
            },
          });
        }

        if (finalStatus === 'executed') {
          executedCount += 1;
          if (!firstMessage && finalMsg) firstMessage = finalMsg;
        } else {
          failedCount += 1;
          if (!firstError) firstError = finalMsg || itemResult?.message || helperRes.message || '执行失败';
        }
      }
    } finally {
      reconcileDb.close();
    }

    this.onActivity?.();

    if (!isBatch) {
      const aid = claimedIds[0];
      if (executedCount === 1) {
        return {
          ok: true,
          toastType: 'success',
          message: firstMessage || `已执行审批单 ${aid}。`,
          updatedStatus: 'executed',
        };
      }
      return {
        ok: false,
        toastType: 'error',
        message: firstError || `审批单 ${aid} 执行失败。`,
        updatedStatus: 'failed',
      };
    }

    const ignored = skippedCount + expiredIds.length;
    if (executedCount > 0 && failedCount === 0) {
      return {
        ok: true,
        toastType: 'success',
        message:
          ignored > 0
            ? `已批量执行 ${executedCount} 项审批（另有 ${ignored} 项已处理或已过期）。`
            : `已批量执行 ${executedCount} 项审批。`,
        updatedStatus: 'executed',
      };
    }
    if (executedCount > 0 && failedCount > 0) {
      return {
        ok: true,
        toastType: 'warning',
        message: `批量执行部分完成：成功 ${executedCount} 项，失败 ${failedCount} 项。`,
        updatedStatus: 'partial',
      };
    }
    return {
      ok: false,
      toastType: 'error',
      message: firstError
        ? `批量执行失败（${failedCount} 项）：${firstError}`
        : `批量执行失败（${failedCount} 项）。`,
      updatedStatus: 'failed',
    };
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
    this.bridgeAvailable = false;
    this.bridgeStateCache = null;
    for (const timer of this.queueDrainTimers.values()) {
      clearInterval(timer);
    }
    this.queueDrainTimers.clear();
    this.pendingWebQueue.clear();
    for (const turn of this.runningWebTurns.values()) {
      turn.cancelledByUser = true;
      turn.steeredByUser = false;
      turn.steerPending = false;
      if (turn.steerTimer) {
        clearTimeout(turn.steerTimer);
        turn.steerTimer = null;
      }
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

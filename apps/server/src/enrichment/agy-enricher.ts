import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  ConversationToolStep,
  ConversationTurnItem,
  GoalProgress,
  GoalStepItem,
  GoalStepStatus,
  GoalWorkMode,
  LatestReplySummary,
} from '@agent-monitor/shared';
import {
  buildCompactPreview,
  cleanSingleLineText,
  extractRawUserPromptText,
  extractRealUserPrompt,
  formatToolCallProgress,
} from './terminal-cleaner.js';

export interface AgyEnrichment {
  conversationId: string;
  title: string | null;
  preview: string | null;
  model: string | null;
  status: string;
  notFullyIdle: boolean;
  stepCount: number;
  lastModifiedMs: number | null;
  lastUserInputMs: number | null;
  lastPromptAtMs: number | null;
  isRunning: boolean;
  isMonitoring: boolean;
  waitingForUser: boolean;
  promptHint: string | null;
  latestReply: LatestReplySummary | null;
  latestPrompt: string | null;
  hasReplyForLatestPrompt: boolean;
  dispatchedWorkInCurrentTurn?: boolean;
  swarmConcluded?: boolean;
  currentProgress: string | null;
  goalProgress: GoalProgress | null;
}

interface SummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  status: string;
  not_fully_idle: number | boolean;
  step_count: number;
  last_modified_time: string;
  last_user_input_time: string;
}

interface TranscriptToolCall {
  name?: string;
  arguments?: unknown;
  args?: unknown;
}

interface TranscriptEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  exit_code?: number;
  created_at?: string;
  model?: string;
  content?: unknown;
  thinking?: unknown;
  thought?: unknown;
  tool_calls?: TranscriptToolCall[];
}

interface ParsedTranscriptInfo {
  latestReply: LatestReplySummary | null;
  latestPrompt: string | null;
  latestPromptAtMs: number | null;
  hasReplyForLatestPrompt: boolean;
  model: string | null;
  currentProgress: string | null;
  waitingForUser: boolean;
  promptHint: string | null;
  isGoalTurn: boolean;
  goalTitle: string | null;
  steps: GoalStepItem[];
  schedule: {
    kind: 'timer' | 'cron';
    cronExpr: string | null;
    intervalText: string;
    prompt: string | null;
    createdAtMs: number;
    lastFiredAtMs: number | null;
    durationSec: number | null;
    isDaemon: boolean;
    activeByTranscript: boolean;
  } | null;
  hasRunningBackgroundTool: boolean;
  hasSwarmActivityInCurrentTurn: boolean;
  dispatchedWorkInCurrentTurn: boolean;
  hasCleanFinalReply: boolean;
  lastEntryAtMs: number | null;
}

interface CachedTranscript {
  mtimeMs: number;
  size: number;
  info: ParsedTranscriptInfo;
}

const TAIL_BYTES = 512 * 1024;
/** Bounded fast tail window for incremental refreshes of actively growing transcripts without active schedules. */
const INCREMENTAL_TAIL_BYTES = 160 * 1024;
/** Default bounded tail window (3 MB) when reading structured conversation transcripts. */
export const AGY_TRANSCRIPT_READ_MAX_BYTES = 3 * 1024 * 1024;
const FRESH_BACKGROUND_WINDOW_MS = 60 * 60 * 1000; // 60 minutes

const WAITING_TOOL_NAMES = new Set([
  'ask_question',
  'ask_user',
  'ask_user_question',
  'request_user_input',
  'notify_user',
]);

const SWARM_TOOL_NAMES = new Set([
  'swarm',
  'swarm_wait',
  'post_message',
  'read_board',
]);

const SWARM_NON_DISPATCH_ACTIONS = new Set(['status', 'models', 'kill', 'title']);

const WORK_DISPATCH_TOOL_NAMES = new Set([
  'invoke_subagent',
  'run_workflow',
  'schedule',
  'start_feishu_goal',
  'send_message',
]);

const COORDINATOR_DONE_POST_RE = /^(?:@all\s+)?\[done\](?:\s|$)/i;

const VALID_STEP_STATUSES = new Set<GoalStepStatus>([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
]);

export function parseAgyTimestamp(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  if (raw.startsWith('0001-01-01')) return null;
  const normalized = raw
    .trim()
    .replace(' ', 'T')
    .replace(/\.(\d{3})\d+/, '.$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function readTailUtf8(filePath: string, maxBytes: number = TAIL_BYTES): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    if (size === 0) return '';
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolves the best transcript file inside a `.system_generated/logs` directory,
 * preferring full untruncated `transcript_full.jsonl` with seamless fallback to `transcript.jsonl`.
 */
export function resolveAgyTranscriptFile(logsDir: string): string | null {
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const compactPath = path.join(logsDir, 'transcript.jsonl');

  let fullStat: fs.Stats | null = null;
  try {
    fullStat = fs.statSync(fullPath);
  } catch {
    fullStat = null;
  }
  if (fullStat && fullStat.isFile() && fullStat.size > 0) {
    return fullPath;
  }

  let compactStat: fs.Stats | null = null;
  try {
    compactStat = fs.statSync(compactPath);
  } catch {
    compactStat = null;
  }
  if (compactStat && compactStat.isFile() && compactStat.size > 0) {
    return compactPath;
  }

  if (fullStat && fullStat.isFile()) return fullPath;
  if (compactStat && compactStat.isFile()) return compactPath;
  return null;
}

export interface AgyTranscriptTailResult {
  filePath: string;
  text: string;
  fileSize: number;
  truncatedByBytes: boolean;
  mtimeMs: number;
}

/**
 * Reads a bounded tail window (default 3 MB) of a conversation's transcript,
 * preferring `transcript_full.jsonl` with seamless fallback to `transcript.jsonl`.
 */
export function readAgyTranscriptTail(
  baseDir: string,
  conversationId: string,
  maxBytes: number = AGY_TRANSCRIPT_READ_MAX_BYTES
): AgyTranscriptTailResult | null {
  if (!conversationId || conversationId.includes('/') || conversationId.includes('\\') || conversationId.includes('..')) {
    return null;
  }
  const boundedMaxBytes = Math.max(256, Math.min(4 * 1024 * 1024, Math.floor(maxBytes)));
  const logsDir = path.join(baseDir, 'brain', conversationId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const compactPath = path.join(logsDir, 'transcript.jsonl');

  const preferred = resolveAgyTranscriptFile(logsDir);
  if (!preferred) return null;

  const candidates =
    preferred === fullPath ? [fullPath, compactPath] : [compactPath, fullPath];

  for (const filePath of candidates) {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      if (stat.size === 0 && filePath === fullPath && fs.existsSync(compactPath)) {
        const compactStat = fs.statSync(compactPath);
        if (compactStat.isFile() && compactStat.size > 0) {
          continue;
        }
      }
      const text = readTailUtf8(filePath, boundedMaxBytes);
      return {
        filePath,
        text,
        fileSize: stat.size,
        truncatedByBytes: stat.size > boundedMaxBytes,
        mtimeMs: Math.round(stat.mtimeMs),
      };
    } catch {
      // Seamlessly fall back to next candidate
    }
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

function cleanToolOutputPreview(rawContent: unknown, maxChars = 600): string | null {
  if (typeof rawContent !== 'string') return null;
  const cleaned = rawContent
    .replace(/^Created At:.*\n?/gm, '')
    .replace(/^Completed At:.*\n?/gm, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

/**
 * Parses an Antigravity (`agy` CLI or Antigravity App) `transcript_full.jsonl` / `transcript.jsonl`
 * chunk into structured conversation turns.
 *
 * Handles duplicate consecutive `USER_INPUT` entries sharing the same `step_index` by updating
 * the pending turn in place instead of emitting a blank duplicate turn.
 */
export function parseAgyTranscriptTurns(
  jsonlText: string,
  opts?: { maxTurns?: number; isCurrentlyRunning?: boolean }
): { totalTurns: number; turns: ConversationTurnItem[]; model: string | null } {
  const maxTurns = opts?.maxTurns ?? 40;
  const lines = jsonlText.split('\n');
  const turns: ConversationTurnItem[] = [];
  let current: ConversationTurnItem | null = null;
  let currentHasExplicitStepIndex = false;
  let currentIsSynthetic = false;
  let pendingToolCursor = 0;
  let latestModel: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(trimmed) as TranscriptEntry;
    } catch {
      continue;
    }

    const type = entry.type ?? '';
    const hasExplicitStepIndex = typeof entry.step_index === 'number';
    const stepIndex = hasExplicitStepIndex ? entry.step_index! : 0;
    const createdAt = parseAgyTimestamp(entry.created_at);

    if (type === 'USER_INPUT') {
      const prompt = extractRawUserPromptText(entry.content);
      if (!prompt) continue;

      if (
        current &&
        !currentIsSynthetic &&
        hasExplicitStepIndex &&
        currentHasExplicitStepIndex &&
        current.stepIndex === stepIndex &&
        current.toolSteps.length === 0 &&
        !current.assistantReply
      ) {
        // Antigravity App can emit duplicate consecutive USER_INPUT rows with the same step_index;
        // update the pending turn in place rather than emitting a blank duplicate turn.
        current.userPrompt = prompt;
        if (createdAt !== null) {
          current.createdAt = createdAt;
        }
        continue;
      }

      if (current) {
        current.isRunning = false;
      }

      current = {
        turnIndex: turns.length,
        stepIndex,
        userPrompt: prompt,
        createdAt,
        completedAt: null,
        model: null,
        thinkingBlocks: [],
        toolSteps: [],
        assistantReply: null,
        isRunning: false,
      };
      turns.push(current);
      currentHasExplicitStepIndex = hasExplicitStepIndex;
      currentIsSynthetic = false;
      pendingToolCursor = 0;
      continue;
    }

    if (type !== 'PLANNER_RESPONSE' && type !== 'GENERIC') {
      continue;
    }

    if (!current) {
      // Mid-file tail truncation before first USER_INPUT in buffer -> synthesize continuation turn
      current = {
        turnIndex: turns.length,
        stepIndex,
        userPrompt: '（更早轮次的后续进展）',
        createdAt,
        completedAt: null,
        model: null,
        thinkingBlocks: [],
        toolSteps: [],
        assistantReply: null,
        isRunning: false,
      };
      turns.push(current);
      currentHasExplicitStepIndex = false;
      currentIsSynthetic = true;
      pendingToolCursor = 0;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (typeof entry.model === 'string' && entry.model.trim()) {
        const modelName = entry.model.trim();
        current.model = modelName;
        latestModel = modelName;
      }
      const thinking =
        typeof entry.thinking === 'string'
          ? entry.thinking.trim()
          : typeof entry.thought === 'string'
            ? entry.thought.trim()
            : '';
      if (thinking) {
        const clipped = thinking.length > 1600 ? `${thinking.slice(0, 1599)}…` : thinking;
        current.thinkingBlocks.push(clipped);
      }

      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (calls.length > 0) {
        for (let idx = 0; idx < calls.length; idx++) {
          const tc = calls[idx];
          const name = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'tool';
          const args = parseToolArgs(tc);
          const summary = formatToolCallProgress(name, args) ?? `执行 ${name}`;
          const step: ConversationToolStep = {
            id: `${stepIndex}-${idx}`,
            name,
            summary,
            argsPreview: summarizeArgsPreview(args),
            outputPreview: null,
            status: entry.status === 'RUNNING' ? 'running' : 'done',
            exitCode: null,
            createdAt,
          };
          current.toolSteps.push(step);
        }
      }

      const content = extractVisibleAssistantReply(entry);
      if (content) {
        current.assistantReply = content;
        current.completedAt = createdAt ?? current.completedAt;
      }
      continue;
    }

    if (type === 'GENERIC') {
      const outputPreview = cleanToolOutputPreview(entry.content);
      const exitCode = typeof entry.exit_code === 'number' ? entry.exit_code : null;
      const status: 'running' | 'done' | 'error' =
        entry.status === 'RUNNING'
          ? 'running'
          : entry.status === 'ERROR' || (exitCode !== null && exitCode !== 0)
            ? 'error'
            : 'done';

      if (pendingToolCursor < current.toolSteps.length) {
        const targetStep = current.toolSteps[pendingToolCursor];
        pendingToolCursor += 1;
        targetStep.status = status;
        targetStep.exitCode = exitCode;
        if (outputPreview) {
          targetStep.outputPreview = outputPreview;
        }
      } else if (outputPreview) {
        current.toolSteps.push({
          id: `${stepIndex}-out`,
          name: 'output',
          summary: status === 'error' ? '命令执行出错' : '工具执行结果',
          outputPreview,
          status,
          exitCode,
          createdAt,
        });
      }
    }
  }

  if (turns.length > 0 && opts?.isCurrentlyRunning) {
    const last = turns[turns.length - 1];
    last.isRunning = true;
    if (last.toolSteps.length > 0 && !last.assistantReply) {
      const lastStep = last.toolSteps[last.toolSteps.length - 1];
      if (!lastStep.outputPreview && lastStep.status === 'done') {
        lastStep.status = 'running';
      }
    }
  }

  const totalTurns = turns.length;
  const sliced = totalTurns > maxTurns ? turns.slice(totalTurns - maxTurns) : turns;
  return { totalTurns, turns: sliced, model: latestModel };
}

function parseToolArgs(toolCall: TranscriptToolCall): Record<string, unknown> | null {
  const raw = toolCall.arguments ?? toolCall.args;
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    return raw as Record<string, unknown>;
  }
  return null;
}

function unquoteJsonString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // fall through
    }
  }
  return trimmed;
}

function parseStepsArg(rawSteps: unknown): GoalStepItem[] {
  let arr: unknown = rawSteps;
  if (typeof rawSteps === 'string') {
    try {
      arr = JSON.parse(rawSteps);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];

  const result: GoalStepItem[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const statusRaw = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : 'pending';
    const status: GoalStepStatus = VALID_STEP_STATUSES.has(statusRaw as GoalStepStatus)
      ? (statusRaw as GoalStepStatus)
      : 'pending';
    if (title) {
      result.push({ title, status });
    }
  }
  return result;
}

function isAssistantEntry(entry: TranscriptEntry): boolean {
  const type = String(entry.type ?? '').toUpperCase();
  const source = String(entry.source ?? '').toUpperCase();
  return (
    type === 'PLANNER_RESPONSE' ||
    type === 'ASSISTANT' ||
    type === 'ASSISTANT_RESPONSE' ||
    (type === '' && source === 'ASSISTANT')
  );
}

function isCoordinatorDonePostCall(tc: TranscriptToolCall): boolean {
  const name = typeof tc.name === 'string' ? tc.name.trim().toLowerCase() : '';
  if (name !== 'post_message') return false;
  const args = parseToolArgs(tc);
  const text = unquoteJsonString(args?.text ?? args?.Text) ?? '';
  return COORDINATOR_DONE_POST_RE.test(text);
}

function isWorkDispatchingToolCall(tc: TranscriptToolCall): boolean {
  const name = typeof tc.name === 'string' ? tc.name.trim().toLowerCase() : '';
  if (!name) return false;
  if (name === 'post_message') {
    return !isCoordinatorDonePostCall(tc);
  }
  if (WORK_DISPATCH_TOOL_NAMES.has(name)) {
    return true;
  }
  if (name === 'swarm') {
    const args = parseToolArgs(tc);
    const action = unquoteJsonString(args?.action ?? args?.Action)?.toLowerCase() ?? '';
    return !SWARM_NON_DISPATCH_ACTIONS.has(action);
  }
  if (name === 'update_steps') {
    const args = parseToolArgs(tc);
    if (args && 'steps' in args) {
      const parsed = parseStepsArg(args.steps);
      return parsed.some((s) => s.status === 'in_progress' || s.status === 'pending');
    }
    return false;
  }
  return false;
}

function formatDurationLabel(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = (sec / 3600).toFixed(1).replace(/\.0$/, '');
  return `${hours} 小时`;
}

function extractGoalTitleFromPrompt(content: string): string | null {
  const reqMatch = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const body = (reqMatch ? reqMatch[1] : content).trim();
  const stripped = body.replace(/^\/goal\b\s*/i, '').trim();
  if (!stripped) return null;
  const firstLine = stripped.split(/\r?\n/)[0].trim();
  return firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
}

function extractQuestionHint(toolCall: TranscriptToolCall): string {
  const rec = parseToolArgs(toolCall);
  if (rec) {
    const q =
      unquoteJsonString(rec.question) ??
      unquoteJsonString(rec.prompt) ??
      unquoteJsonString(rec.message) ??
      unquoteJsonString(rec.title);
    if (q) return q.slice(0, 140);
    if (Array.isArray(rec.questions) && rec.questions.length > 0) {
      const first = rec.questions[0] as Record<string, unknown>;
      const fq = unquoteJsonString(first?.question);
      if (fq) return fq.slice(0, 140);
    }
  }
  return `Waiting for input (${toolCall.name ?? 'question'})`;
}

function isRealUserCandidate(entry: TranscriptEntry): boolean {
  const type = String(entry.type ?? '').toUpperCase();
  const source = String(entry.source ?? '').toUpperCase();
  if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') {
    return false;
  }
  return (
    type === 'USER_INPUT' ||
    type === 'USER' ||
    source === 'USER' ||
    source === 'USER_EXPLICIT'
  );
}

function extractVisibleAssistantReply(entry: TranscriptEntry): string | null {
  const type = String(entry.type ?? '').toUpperCase();
  const source = String(entry.source ?? '').toUpperCase();
  const isAssistant =
    type === 'PLANNER_RESPONSE' ||
    type === 'ASSISTANT' ||
    type === 'ASSISTANT_RESPONSE' ||
    (type === '' && source === 'ASSISTANT');
  if (!isAssistant) return null;

  let raw = '';
  if (typeof entry.content === 'string') {
    raw = entry.content;
  } else if (Array.isArray(entry.content)) {
    raw = entry.content
      .filter((blk): blk is { type?: string; text?: string } => Boolean(blk && typeof blk === 'object'))
      .filter((blk) => blk.type !== 'thinking' && blk.type !== 'thought' && blk.type !== 'tool_use' && typeof blk.text === 'string')
      .map((blk) => blk.text!.trim())
      .filter(Boolean)
      .join('\n\n');
  }

  const cleaned = raw.replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function extractThoughtSnippet(entry: TranscriptEntry): string | null {
  const rawThought =
    typeof entry.thinking === 'string'
      ? entry.thinking
      : typeof entry.thought === 'string'
        ? entry.thought
        : null;
  if (rawThought) {
    const cleaned = cleanSingleLineText(rawThought, 110);
    if (cleaned) return cleaned;
  }
  if (typeof entry.content === 'string') {
    const m = entry.content.match(/<thought>([\s\S]*?)<\/thought>/i);
    if (m?.[1]) {
      const cleaned = cleanSingleLineText(m[1], 110);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

function extractTranscriptProgress(entries: TranscriptEntry[], fromIdx: number): string | null {
  if (fromIdx < 0 || fromIdx >= entries.length) return null;

  let latestToolAction: string | null = null;
  let latestThought: string | null = null;

  for (let i = entries.length - 1; i >= fromIdx; i--) {
    const entry = entries[i];

    if (!latestToolAction && Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
      for (let j = entry.tool_calls.length - 1; j >= 0; j--) {
        const tc = entry.tool_calls[j];
        if (tc && typeof tc.name === 'string' && tc.name.trim()) {
          latestToolAction = formatToolCallProgress(tc.name, parseToolArgs(tc));
          break;
        }
      }
    }

    if (!latestThought) {
      latestThought = extractThoughtSnippet(entry);
    }

    if (latestToolAction) break;
  }

  if (latestToolAction) return latestToolAction;
  if (latestThought) return `思考中：${latestThought}`;
  return null;
}

interface ParsedScheduleEntry {
  kind: 'timer' | 'cron';
  cronExpr: string | null;
  intervalText: string;
  prompt: string | null;
  createdAtMs: number;
  lastFiredAtMs: number | null;
  durationSec: number | null;
  isDaemon: boolean;
  maxIterations: number | null;
  fireCount: number;
  taskId: string | null;
  timerCondition: string | null;
  entryIdx: number;
  activeByTranscript: boolean;
}

const BG_TASK_ID_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i;
const BG_TASK_SCHEDULE_DESC_RE = /Task Description:\s*(?:Timer|Cron)\b/i;
const SCHEDULE_CANCELLED_RE =
  /\b(?:Wait|Timer|Cron|Schedule)\s+cancel(?:led|ed)\b|\bhas already finished\b/i;
const SYS_MSG_SENDER_RE = /\bsender=([^\s\]]+)/i;
const SYS_MSG_TASK_FINISHED_RE = /\bcontent=Task id\s+"[^"]+"\s+finished with result:/i;
const TASK_FINISHED_ID_RE = /\bcontent=Task id\s+"([^"]+)"\s+finished with result:/i;
const WAIT_CANCELLED_TASK_ID_RE =
  /\bWait cancel(?:led|ed)\s*\(\s*task\s+([^\s)]+)\s+has already finished/i;

function parseCronFieldMaxGap(field: string, minVal: number, maxVal: number): number | null {
  const trimmed = field.trim();
  if (!trimmed) return null;
  const span = maxVal - minVal + 1;
  if (trimmed === '*' || trimmed === '?') return 1;

  const starStep = trimmed.match(/^\*\/(\d+)$/);
  if (starStep) {
    const step = Number.parseInt(starStep[1], 10);
    return Number.isFinite(step) && step > 0 ? Math.min(span, step) : null;
  }

  const values = new Set<number>();
  const normalizeVal = (v: number): number | null => {
    if (!Number.isFinite(v)) return null;
    if (minVal === 0 && maxVal === 6 && v === 7) return 0; // Sunday = 0 or 7
    if (v < minVal || v > maxVal) return null;
    return v;
  };

  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const [rangePart, stepPart] = token.split('/');
    const step = stepPart !== undefined ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isFinite(step) || step <= 0) return null;

    if (rangePart === '*') {
      for (let v = minVal; v <= maxVal; v += step) values.add(v);
      continue;
    }

    const dashIdx = rangePart.indexOf('-');
    if (dashIdx > 0) {
      const a = Number.parseInt(rangePart.slice(0, dashIdx), 10);
      const b = Number.parseInt(rangePart.slice(dashIdx + 1), 10);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) return null;
      for (let v = a; v <= b; v += step) {
        const norm = normalizeVal(v);
        if (norm !== null) values.add(norm);
      }
    } else {
      const single = Number.parseInt(rangePart, 10);
      const norm = normalizeVal(single);
      if (norm === null) return null;
      if (stepPart !== undefined) {
        for (let v = norm; v <= maxVal; v += step) values.add(v);
      } else {
        values.add(norm);
      }
    }
  }

  if (values.size === 0) return null;
  if (values.size === 1) return span;

  const sorted = Array.from(values).sort((a, b) => a - b);
  let maxGap = 0;
  for (let i = 1; i < sorted.length; i++) {
    maxGap = Math.max(maxGap, sorted[i] - sorted[i - 1]);
  }
  maxGap = Math.max(maxGap, sorted[0] + span - sorted[sorted.length - 1]);
  return Math.max(1, maxGap);
}

/**
 * Estimates the maximum expected interval between consecutive firings of a 5-field cron expression
 * (or standard `@hourly`/`@daily`/`@weekly`/`@monthly` macro) in milliseconds.
 * Falls back conservatively to 24 hours for unrecognized syntax.
 */
export function estimateCronMaxIntervalMs(cronExpr: string): number {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  const MIN_MS = 60 * 1000;

  const trimmed = (cronExpr ?? '').trim().toLowerCase();
  if (!trimmed) return DAY_MS;

  if (trimmed === '@hourly') return HOUR_MS;
  if (trimmed === '@daily' || trimmed === '@midnight') return DAY_MS;
  if (trimmed === '@weekly') return 7 * DAY_MS;
  if (trimmed === '@monthly') return 31 * DAY_MS;
  if (trimmed === '@yearly' || trimmed === '@annually') return 366 * DAY_MS;

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return DAY_MS;
  const [minField, hourField, domField, monthField, dowField] = fields;

  if (monthField !== '*') return 366 * DAY_MS;
  if (domField !== '*' && domField !== '?') return 31 * DAY_MS;
  if (dowField !== '*' && dowField !== '?') {
    const gapDays = parseCronFieldMaxGap(dowField, 0, 6) ?? 7;
    return gapDays * DAY_MS;
  }
  if (hourField !== '*') {
    const gapHours = parseCronFieldMaxGap(hourField, 0, 23) ?? 24;
    return gapHours * HOUR_MS;
  }
  const gapMins = parseCronFieldMaxGap(minField, 0, 59) ?? 60;
  return gapMins * MIN_MS;
}

function scanEntriesForSchedule(
  entries: TranscriptEntry[],
  fallbackTimeMs: number
): ParsedScheduleEntry | null {
  const tracked: ParsedScheduleEntry[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const entryTime = parseAgyTimestamp(entry.created_at) ?? fallbackTimeMs;

    if (entry.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
      const hasOnlySchedule =
        entry.tool_calls.length === 1 && entry.tool_calls[0]?.name === 'schedule';
      for (const tc of entry.tool_calls) {
        if (!tc?.name) continue;
        if (tc.name === 'schedule') {
          const args = parseToolArgs(tc);
          if (!args) continue;
          const cron = unquoteJsonString(args.CronExpression);
          const durRaw = args.DurationSeconds;
          const durNum =
            typeof durRaw === 'number'
              ? durRaw
              : typeof durRaw === 'string'
                ? Number.parseFloat(unquoteJsonString(durRaw) ?? durRaw)
                : NaN;
          const maxIterRaw = args.MaxIterations;
          const maxIterNum =
            typeof maxIterRaw === 'number'
              ? maxIterRaw
              : typeof maxIterRaw === 'string'
                ? Number.parseInt(unquoteJsonString(maxIterRaw) ?? maxIterRaw, 10)
                : NaN;
          const maxIterations =
            Number.isFinite(maxIterNum) && maxIterNum > 0 ? maxIterNum : null;
          const prompt = unquoteJsonString(args.Prompt);
          const isDaemon = args.IsDaemon === true || String(args.IsDaemon) === 'true';
          const timerCondition = unquoteJsonString(args.TimerCondition);

          // Look ahead at immediately following GENERIC tool outputs to capture the exact schedule
          // taskId or detect immediate synchronous cancellation (e.g. `Wait cancelled (task ... has already finished)`) / error.
          let taskId: string | null = null;
          let startedActive = true;
          for (let j = i + 1; j < Math.min(entries.length, i + 9); j++) {
            const next = entries[j];
            if (
              next.type === 'PLANNER_RESPONSE' ||
              next.type === 'USER_INPUT' ||
              next.type === 'SYSTEM_MESSAGE'
            ) {
              break;
            }
            if (next.type === 'GENERIC') {
              const nextContent = typeof next.content === 'string' ? next.content : '';
              const idMatch = nextContent.match(BG_TASK_ID_RE);
              if (idMatch && (hasOnlySchedule || BG_TASK_SCHEDULE_DESC_RE.test(nextContent))) {
                taskId = idMatch[1].trim();
                break;
              }
              if (nextContent && SCHEDULE_CANCELLED_RE.test(nextContent) && !idMatch) {
                startedActive = false;
                break;
              }
              if (
                hasOnlySchedule &&
                (String(next.status ?? '').toUpperCase() === 'ERROR' ||
                  (typeof next.exit_code === 'number' && next.exit_code !== 0))
              ) {
                startedActive = false;
                break;
              }
            }
          }

          if (cron) {
            tracked.push({
              kind: 'cron',
              cronExpr: cron,
              intervalText: `Cron ${cron}`,
              prompt,
              createdAtMs: entryTime,
              lastFiredAtMs: null,
              durationSec: null,
              isDaemon,
              maxIterations,
              fireCount: 0,
              taskId,
              timerCondition: null,
              entryIdx: i,
              activeByTranscript: startedActive,
            });
          } else if (Number.isFinite(durNum) && durNum > 0) {
            tracked.push({
              kind: 'timer',
              cronExpr: null,
              intervalText: `每 ${formatDurationLabel(durNum)}`,
              prompt,
              createdAtMs: entryTime,
              lastFiredAtMs: null,
              durationSec: durNum,
              isDaemon,
              maxIterations: null,
              fireCount: 0,
              taskId,
              timerCondition,
              entryIdx: i,
              activeByTranscript: startedActive,
            });
          }
        } else if (tc.name === 'manage_task') {
          const args = parseToolArgs(tc);
          const action = unquoteJsonString(args?.Action)?.toLowerCase();
          if (action === 'kill') {
            const killedTaskId = unquoteJsonString(args?.TaskId);
            for (const sched of tracked) {
              if (!sched.activeByTranscript || i <= sched.entryIdx) continue;
              if (sched.taskId && killedTaskId) {
                if (sched.taskId === killedTaskId) {
                  sched.activeByTranscript = false;
                }
              } else {
                sched.activeByTranscript = false;
              }
            }
          }
        }
      }
    } else if (entry.type === 'SYSTEM_MESSAGE') {
      const content = typeof entry.content === 'string' ? entry.content : '';
      // Ignore Swarm board notifications
      if (content.includes('[board]')) {
        continue;
      }
      const isTaskFinished = SYS_MSG_TASK_FINISHED_RE.test(content);
      const senderId = content.match(SYS_MSG_SENDER_RE)?.[1]?.trim() ?? null;
      for (const sched of tracked) {
        if (!sched.activeByTranscript || i <= sched.entryIdx) continue;
        const cond = sched.timerCondition?.trim() ?? '';
        const condLower = cond.toLowerCase();
        const cancelledByCondition =
          sched.kind === 'timer' &&
          cond.length > 0 &&
          condLower !== 'never' &&
          (condLower === 'any' || (senderId !== null && cond === senderId));

        if (isTaskFinished) {
          // Unrelated run_command task completions must NOT cancel independent timers/crons,
          // UNLESS the timer explicitly registered TimerCondition matching this task (or 'any').
          if (cancelledByCondition) {
            sched.activeByTranscript = false;
          }
          continue;
        }
        if (cancelledByCondition) {
          sched.activeByTranscript = false;
          continue;
        }
        if (sched.taskId && senderId && sched.taskId !== senderId) {
          continue;
        }
        if (sched.kind === 'timer') {
          sched.activeByTranscript = false;
        } else if (sched.kind === 'cron') {
          sched.fireCount += 1;
          sched.lastFiredAtMs = entryTime;
          if (sched.maxIterations !== null && sched.fireCount >= sched.maxIterations) {
            sched.activeByTranscript = false;
          }
        }
      }
    }
  }

  for (let i = tracked.length - 1; i >= 0; i--) {
    if (tracked[i].activeByTranscript) {
      return tracked[i];
    }
  }
  return null;
}

interface SwarmSnapshotInfo {
  title: string;
  liveWorkers: number;
  liveNonMonitorWorkers: number;
  killedNonMonitorWorkers: number;
  totalWorkers: number;
  workingWorkers: number;
  workingNonMonitorWorkers: number;
  workingByWakeModeNonMonitorWorkers: number;
  latestNonMonitorWorkerModifiedMs: number | null;
  dbCheckedNonMonitorWorkers: number;
  postCount: number;
  boardMtimeMs: number | null;
  concludedByCoordinator: boolean;
}

interface BoardPostEntry {
  agent?: string;
  kind?: string;
  text?: string;
}

interface BoardSummaryResult {
  postCount: number;
  boardMtimeMs: number | null;
  concludedByCoordinator: boolean;
}

interface CachedBoardSummary {
  mtimeMs: number;
  size: number;
  value: BoardSummaryResult;
}

interface CachedSwarmMeta {
  membersMtimeMs: number;
  membersSize: number;
  planMtimeMs: number;
  planSize: number;
  title: string;
  totalWorkers: number;
  liveWorkers: number;
  liveNonMonitorWorkers: number;
  killedNonMonitorWorkers: number;
  workingByWakeModeNonMonitorWorkers: number;
  liveWorkerRefs: Array<{ isMonitor: boolean; workerCid: string }>;
}

const BOARD_TAIL_BYTES = 128 * 1024;
const BATCH_SUMMARY_TTL_MS = 2500;
const BATCH_SUMMARY_CHUNK_SIZE = 200;

function countNonEmptyLinesInFile(filePath: string): number {
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let count = 0;
    let lineHasNonWhitespace = false;
    let offset = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (n <= 0) break;
      offset += n;
      for (let i = 0; i < n; i++) {
        const b = chunk[i];
        if (b === 0x0a) {
          if (lineHasNonWhitespace) count++;
          lineHasNonWhitespace = false;
        } else if (b !== 0x20 && b !== 0x09 && b !== 0x0d) {
          lineHasNonWhitespace = true;
        }
      }
    }
    if (lineHasNonWhitespace) count++;
    return count;
  } finally {
    fs.closeSync(fd);
  }
}

function parseBoardSummary(
  boardPath: string,
  cache?: Map<string, CachedBoardSummary>
): BoardSummaryResult {
  let bStat: fs.Stats;
  try {
    bStat = fs.statSync(boardPath);
  } catch {
    cache?.delete(boardPath);
    return { postCount: 0, boardMtimeMs: null, concludedByCoordinator: false };
  }

  const cached = cache?.get(boardPath);
  if (cached && cached.mtimeMs === bStat.mtimeMs && cached.size === bStat.size) {
    return cached.value;
  }

  try {
    const boardMtimeMs = Math.round(bStat.mtimeMs);
    let postCount: number;
    let recentLines: string[];

    if (bStat.size <= BOARD_TAIL_BYTES) {
      const content = fs.readFileSync(boardPath, 'utf8');
      const nonEmptyLines = content.split('\n').filter((l) => l.trim().length > 0);
      postCount = nonEmptyLines.length;
      recentLines = nonEmptyLines.slice(-32);
    } else {
      postCount = countNonEmptyLinesInFile(boardPath);
      const tailContent = readTailUtf8(boardPath, BOARD_TAIL_BYTES);
      const tailNonEmpty = tailContent.split('\n').filter((l) => l.trim().length > 0);
      recentLines = tailNonEmpty.slice(-32);
    }

    const recentPosts: BoardPostEntry[] = [];
    for (const line of recentLines) {
      try {
        const parsed = JSON.parse(line) as BoardPostEntry;
        if (parsed && typeof parsed === 'object') {
          recentPosts.push(parsed);
        }
      } catch {
        // Ignore malformed board entry
      }
    }

    let concludedByCoordinator = false;
    let lastCoordIdx = -1;
    for (let i = recentPosts.length - 1; i >= 0; i--) {
      if (recentPosts[i].agent === 'coordinator') {
        lastCoordIdx = i;
        const text = typeof recentPosts[i].text === 'string' ? recentPosts[i].text!.trim() : '';
        if (recentPosts[i].kind !== 'brief' && COORDINATOR_DONE_POST_RE.test(text)) {
          concludedByCoordinator = true;
        }
        break;
      }
    }

    if (concludedByCoordinator && lastCoordIdx >= 0) {
      for (let i = lastCoordIdx + 1; i < recentPosts.length; i++) {
        if (recentPosts[i].kind === 'brief') {
          concludedByCoordinator = false;
          break;
        }
      }
    }

    const value: BoardSummaryResult = { postCount, boardMtimeMs, concludedByCoordinator };
    if (cache) {
      if (cache.size > 256) cache.clear();
      cache.set(boardPath, { mtimeMs: bStat.mtimeMs, size: bStat.size, value });
    }
    return value;
  } catch {
    return { postCount: 0, boardMtimeMs: null, concludedByCoordinator: false };
  }
}

function readSwarmInfo(
  brainConvDir: string,
  lookupSummary: (conversationId: string) => SummaryRow | null,
  swarmMetaCache?: Map<string, CachedSwarmMeta>,
  boardSummaryCache?: Map<string, CachedBoardSummary>
): SwarmSnapshotInfo | null {
  const swarmDir = path.join(brainConvDir, '.system_generated', 'swarm');
  const membersPath = path.join(swarmDir, 'members.json');
  let membersStat: fs.Stats;
  try {
    membersStat = fs.statSync(membersPath);
  } catch {
    swarmMetaCache?.delete(swarmDir);
    return null;
  }

  const planPath = path.join(swarmDir, 'plan.json');
  let planMtimeMs = -1;
  let planSize = -1;
  try {
    const planStat = fs.statSync(planPath);
    planMtimeMs = planStat.mtimeMs;
    planSize = planStat.size;
  } catch {
    // No plan.json
  }

  try {
    let meta = swarmMetaCache?.get(swarmDir);
    if (
      !meta ||
      meta.membersMtimeMs !== membersStat.mtimeMs ||
      meta.membersSize !== membersStat.size ||
      meta.planMtimeMs !== planMtimeMs ||
      meta.planSize !== planSize
    ) {
      const membersRaw = JSON.parse(fs.readFileSync(membersPath, 'utf8')) as {
        title?: string;
        members?: Record<
          string,
          {
            conversation_id?: string;
            role?: string;
            killed?: boolean;
            phase?: string;
            desired_state?: string;
            wake_mode?: string;
          }
        >;
      };

      let title = typeof membersRaw.title === 'string' ? membersRaw.title.trim() : '';
      if (planMtimeMs >= 0) {
        try {
          const plan = JSON.parse(fs.readFileSync(planPath, 'utf8')) as {
            goal?: { title?: string };
          };
          if (plan.goal?.title?.trim()) {
            title = plan.goal.title.trim();
          }
        } catch {
          // Ignore malformed plan.json
        }
      }

      let totalWorkers = 0;
      let liveWorkers = 0;
      let liveNonMonitorWorkers = 0;
      let killedNonMonitorWorkers = 0;
      let workingByWakeModeNonMonitorWorkers = 0;
      const liveWorkerRefs: Array<{ isMonitor: boolean; workerCid: string }> = [];

      for (const [memberName, m] of Object.entries(membersRaw.members ?? {})) {
        if (m.role === 'coordinator' || memberName === 'coordinator') continue;
        totalWorkers++;
        const isMonitor = memberName === 'monitor';
        const isLive = !m.killed && String(m.phase ?? '').toUpperCase() !== 'KILLED';
        if (!isLive) {
          if (!isMonitor) killedNonMonitorWorkers++;
          continue;
        }

        liveWorkers++;
        if (!isMonitor) {
          liveNonMonitorWorkers++;
          if (String(m.wake_mode ?? '').trim().toLowerCase() === 'working') {
            workingByWakeModeNonMonitorWorkers++;
          }
        }

        const workerCid = typeof m.conversation_id === 'string' ? m.conversation_id.trim() : '';
        if (workerCid) {
          liveWorkerRefs.push({ isMonitor, workerCid });
        }
      }

      meta = {
        membersMtimeMs: membersStat.mtimeMs,
        membersSize: membersStat.size,
        planMtimeMs,
        planSize,
        title: title || 'Swarm',
        totalWorkers,
        liveWorkers,
        liveNonMonitorWorkers,
        killedNonMonitorWorkers,
        workingByWakeModeNonMonitorWorkers,
        liveWorkerRefs,
      };
      if (swarmMetaCache) {
        if (swarmMetaCache.size > 256) swarmMetaCache.clear();
        swarmMetaCache.set(swarmDir, meta);
      }
    }

    let workingWorkers = 0;
    let workingNonMonitorWorkers = 0;
    let latestNonMonitorWorkerModifiedMs: number | null = null;
    let dbCheckedNonMonitorWorkers = 0;

    for (const { isMonitor, workerCid } of meta.liveWorkerRefs) {
      const workerSummary = lookupSummary(workerCid);
      if (!workerSummary) continue;
      if (!isMonitor) {
        dbCheckedNonMonitorWorkers++;
        const workerModMs = parseAgyTimestamp(workerSummary.last_modified_time);
        if (
          workerModMs !== null &&
          (latestNonMonitorWorkerModifiedMs === null ||
            workerModMs > latestNonMonitorWorkerModifiedMs)
        ) {
          latestNonMonitorWorkerModifiedMs = workerModMs;
        }
      }
      const isWorking =
        workerSummary.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        Boolean(workerSummary.not_fully_idle);
      if (isWorking) {
        workingWorkers++;
        if (!isMonitor) {
          workingNonMonitorWorkers++;
        }
      }
    }

    const boardPath = path.join(swarmDir, 'board.jsonl');
    const board = parseBoardSummary(boardPath, boardSummaryCache);

    return {
      title: meta.title,
      liveWorkers: meta.liveWorkers,
      liveNonMonitorWorkers: meta.liveNonMonitorWorkers,
      killedNonMonitorWorkers: meta.killedNonMonitorWorkers,
      totalWorkers: meta.totalWorkers,
      workingWorkers,
      workingNonMonitorWorkers,
      workingByWakeModeNonMonitorWorkers: meta.workingByWakeModeNonMonitorWorkers,
      latestNonMonitorWorkerModifiedMs,
      dbCheckedNonMonitorWorkers,
      postCount: board.postCount,
      boardMtimeMs: board.boardMtimeMs,
      concludedByCoordinator: board.concludedByCoordinator,
    };
  } catch {
    return null;
  }
}

export function discoverProfileDbPaths(primaryBaseDir: string): string[] {
  const paths: string[] = [];
  const primaryDb = path.join(primaryBaseDir, 'conversation_summaries.db');
  paths.push(primaryDb);

  // Auto-discover ~/.agy2-home, ~/.agy3-home, etc. CLI profiles when running against default user home.
  // NOTE: Intentionally exclude ~/.gemini/antigravity/conversation_summaries.db (the desktop/sync DB),
  // which bumps step_count with status=CASCADE_RUN_STATUS_IDLE mid-turn while CLI agy/agy2 is still running.
  const defaultBase = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  if (path.resolve(primaryBaseDir) === path.resolve(defaultBase)) {
    try {
      const home = os.homedir();
      for (const entry of fs.readdirSync(home)) {
        if (!/^\.agy\d+-home$/.test(entry)) continue;
        const candidate = path.join(home, entry, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
        if (fs.existsSync(candidate)) {
          paths.push(candidate);
        }
      }
    } catch {
      // Ignore home scan errors
    }
  }

  return paths;
}

function scoreSummaryCandidate(
  bestRow: SummaryRow | null,
  bestModifiedMs: number,
  bestScore: number,
  row: SummaryRow
): { row: SummaryRow; modifiedMs: number; score: number } {
  const modMs = parseAgyTimestamp(row.last_modified_time) ?? 0;
  const activeBoost =
    row.status === 'CASCADE_RUN_STATUS_RUNNING'
      ? 3
      : row.not_fully_idle
        ? 2
        : row.status
          ? 1
          : 0;

  // Freshly spawned running workers in primary DB can have last_modified_time='0001-01-01' (modMs=0)
  // while another profile DB holds an older stale IDLE row (modMs>0). Never let a stale IDLE row
  // overwrite a live RUNNING zero-timestamp row!
  const rowIsLiveZeroTs = row.status === 'CASCADE_RUN_STATUS_RUNNING' && modMs === 0;
  const bestIsLiveZeroTs =
    bestRow !== null &&
    bestRow.status === 'CASCADE_RUN_STATUS_RUNNING' &&
    bestModifiedMs === 0;

  const sameStepPreferRicher =
    bestRow !== null &&
    row.step_count === bestRow.step_count &&
    activeBoost > bestScore &&
    Math.abs(modMs - bestModifiedMs) <= 5000;

  const shouldTakeRow =
    !bestRow ||
    (rowIsLiveZeroTs &&
      !bestIsLiveZeroTs &&
      (bestRow.status !== 'CASCADE_RUN_STATUS_RUNNING' || row.step_count >= bestRow.step_count)) ||
    (!bestIsLiveZeroTs &&
      (modMs > bestModifiedMs + 2000 ||
        (Math.abs(modMs - bestModifiedMs) <= 2000 && activeBoost > bestScore) ||
        sameStepPreferRicher)) ||
    (bestIsLiveZeroTs &&
      row.status === 'CASCADE_RUN_STATUS_RUNNING' &&
      (modMs > 0 || row.step_count > bestRow.step_count));

  if (shouldTakeRow) {
    return { row, modifiedMs: modMs, score: activeBoost };
  }
  return { row: bestRow!, modifiedMs: bestModifiedMs, score: bestScore };
}

export class AgyEnricher {
  private readonly baseDir: string;
  private readonly dbs = new Map<string, Database.Database>();
  private readonly summaryStmtCache = new WeakMap<Database.Database, Database.Statement>();
  private readonly lastOpenAttemptAt = new Map<string, number>();
  private profileDbPaths: string[] = [];
  private lastProfileScanAt = 0;
  private readonly transcriptCache = new Map<string, CachedTranscript>();
  private readonly summaryCache = new Map<string, SummaryRow>();
  private readonly swarmMetaCache = new Map<string, CachedSwarmMeta>();
  private readonly boardSummaryCache = new Map<string, CachedBoardSummary>();
  private batchSummaryCache: { at: number; map: Map<string, SummaryRow | null> } | null = null;

  constructor(baseDir: string = path.join(os.homedir(), '.gemini', 'antigravity-cli')) {
    this.baseDir = baseDir;
    this.profileDbPaths = discoverProfileDbPaths(baseDir);
    this.lastProfileScanAt = Date.now();
  }

  private getDbPaths(): string[] {
    const now = Date.now();
    if (now - this.lastProfileScanAt > 30_000) {
      this.profileDbPaths = discoverProfileDbPaths(this.baseDir);
      this.lastProfileScanAt = now;
    }
    return this.profileDbPaths;
  }

  private getReadonlyDb(dbPath: string): Database.Database | null {
    const existing = this.dbs.get(dbPath);
    if (existing) return existing;

    const now = Date.now();
    const lastAttempt = this.lastOpenAttemptAt.get(dbPath) ?? 0;
    if (now - lastAttempt < 5000) return null;
    this.lastOpenAttemptAt.set(dbPath, now);

    if (!fs.existsSync(dbPath)) return null;
    try {
      const db = new Database(dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 1500,
      });
      this.dbs.set(dbPath, db);
      return db;
    } catch {
      return null;
    }
  }

  private getSingleSummaryStmt(db: Database.Database): Database.Statement {
    let stmt = this.summaryStmtCache.get(db);
    if (!stmt) {
      stmt = db.prepare(
        `SELECT conversation_id, title, preview, status, not_fully_idle, step_count, last_modified_time, last_user_input_time
         FROM conversation_summaries
         WHERE conversation_id = ?`
      );
      this.summaryStmtCache.set(db, stmt);
    }
    return stmt;
  }

  /**
   * Prefetches `conversation_summaries` for a batch of conversation IDs across all discovered
   * profile DBs using one `WHERE conversation_id IN (...)` query per DB instead of N × DB
   * individual statements, cutting synchronous SQLite time from ~30ms to <1ms per poll.
   */
  public prefetchSummaries(conversationIds: Iterable<string>, now: number = Date.now()): void {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of conversationIds) {
      if (!raw) continue;
      if (seen.has(raw)) continue;
      seen.add(raw);
      uniqueIds.push(raw);
    }
    // Include any known live Swarm worker conversation IDs so `readSwarmInfo` also hits O(1) batch cache
    for (const meta of this.swarmMetaCache.values()) {
      for (const ref of meta.liveWorkerRefs) {
        if (ref.workerCid && !seen.has(ref.workerCid)) {
          seen.add(ref.workerCid);
          uniqueIds.push(ref.workerCid);
        }
      }
    }

    if (uniqueIds.length === 0) {
      this.batchSummaryCache = { at: now, map: new Map() };
      return;
    }

    const bestById = new Map<string, { row: SummaryRow; modifiedMs: number; score: number }>();
    let hadReadError = false;

    for (const dbPath of this.getDbPaths()) {
      const db = this.getReadonlyDb(dbPath);
      if (!db) {
        if (fs.existsSync(dbPath)) hadReadError = true;
        continue;
      }
      try {
        for (let offset = 0; offset < uniqueIds.length; offset += BATCH_SUMMARY_CHUNK_SIZE) {
          const chunk = uniqueIds.slice(offset, offset + BATCH_SUMMARY_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(',');
          const rows = db
            .prepare(
              `SELECT conversation_id, title, preview, status, not_fully_idle, step_count, last_modified_time, last_user_input_time
               FROM conversation_summaries
               WHERE conversation_id IN (${placeholders})`
            )
            .all(...chunk) as SummaryRow[];

          for (const row of rows) {
            if (!row?.conversation_id) continue;
            const prev = bestById.get(row.conversation_id);
            const next = scoreSummaryCandidate(
              prev?.row ?? null,
              prev?.modifiedMs ?? -1,
              prev?.score ?? -1,
              row
            );
            bestById.set(row.conversation_id, next);
          }
        }
      } catch (err) {
        hadReadError = true;
        const code = String((err as { code?: unknown })?.code ?? '');
        if (!code.includes('BUSY') && !code.includes('LOCKED')) {
          try {
            db.close();
          } catch {
            // Ignore
          }
          this.dbs.delete(dbPath);
        }
      }
    }

    const resolvedMap = new Map<string, SummaryRow | null>();
    for (const cid of uniqueIds) {
      const best = bestById.get(cid);
      let finalRow: SummaryRow | null = best?.row ?? null;
      const bestModifiedMs = best?.modifiedMs ?? -1;

      const cached = this.summaryCache.get(cid) ?? null;
      if (hadReadError && cached) {
        if (!finalRow) {
          finalRow = cached;
        } else {
          const cachedMod = parseAgyTimestamp(cached.last_modified_time) ?? 0;
          if (cached.step_count > finalRow.step_count || cachedMod > bestModifiedMs + 1000) {
            finalRow = cached;
          }
        }
      }

      if (finalRow) {
        if (this.summaryCache.size > 512) {
          this.summaryCache.clear();
        }
        this.summaryCache.set(cid, finalRow);
      }
      resolvedMap.set(cid, finalRow);
    }

    this.batchSummaryCache = { at: now, map: resolvedMap };
  }

  public clearPrefetchCache(): void {
    this.batchSummaryCache = null;
  }

  private querySummary(conversationId: string, now: number = Date.now()): SummaryRow | null {
    if (
      this.batchSummaryCache &&
      now - this.batchSummaryCache.at <= BATCH_SUMMARY_TTL_MS &&
      this.batchSummaryCache.map.has(conversationId)
    ) {
      return this.batchSummaryCache.map.get(conversationId) ?? null;
    }

    let bestRow: SummaryRow | null = null;
    let bestModifiedMs = -1;
    let bestScore = -1;
    let hadReadError = false;

    for (const dbPath of this.getDbPaths()) {
      const db = this.getReadonlyDb(dbPath);
      if (!db) {
        if (fs.existsSync(dbPath)) hadReadError = true;
        continue;
      }
      try {
        const row = this.getSingleSummaryStmt(db).get(conversationId) as SummaryRow | undefined;
        if (!row) continue;

        const next = scoreSummaryCandidate(bestRow, bestModifiedMs, bestScore, row);
        bestRow = next.row;
        bestModifiedMs = next.modifiedMs;
        bestScore = next.score;
      } catch (err) {
        hadReadError = true;
        const code = String((err as { code?: unknown })?.code ?? '');
        if (!code.includes('BUSY') && !code.includes('LOCKED')) {
          try {
            db.close();
          } catch {
            // Ignore
          }
          this.dbs.delete(dbPath);
        }
      }
    }

    const cached = this.summaryCache.get(conversationId) ?? null;
    if (hadReadError && cached) {
      if (!bestRow) return cached;
      const cachedMod = parseAgyTimestamp(cached.last_modified_time) ?? 0;
      if (cached.step_count > bestRow.step_count || cachedMod > bestModifiedMs + 1000) {
        return cached;
      }
    }

    if (bestRow) {
      if (this.summaryCache.size > 512) {
        this.summaryCache.clear();
      }
      this.summaryCache.set(conversationId, bestRow);
    }

    return bestRow;
  }

  private readTranscript(conversationId: string): ParsedTranscriptInfo {
    const empty: ParsedTranscriptInfo = {
      latestReply: null,
      latestPrompt: null,
      latestPromptAtMs: null,
      hasReplyForLatestPrompt: false,
      model: null,
      currentProgress: null,
      waitingForUser: false,
      promptHint: null,
      isGoalTurn: false,
      goalTitle: null,
      steps: [],
      schedule: null,
      hasRunningBackgroundTool: false,
      hasSwarmActivityInCurrentTurn: false,
      dispatchedWorkInCurrentTurn: false,
      hasCleanFinalReply: false,
      lastEntryAtMs: null,
    };

    const logsDir = path.join(this.baseDir, 'brain', conversationId, '.system_generated', 'logs');
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    const compactPath = path.join(logsDir, 'transcript.jsonl');

    const targetPath = resolveAgyTranscriptFile(logsDir);

    if (!targetPath) return empty;

    try {
      const stat = fs.statSync(targetPath);
      const cached = this.transcriptCache.get(targetPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.info;
      }

      const canUseIncrementalTail =
        cached !== undefined &&
        stat.size > cached.size &&
        cached.info.schedule === null &&
        cached.info.steps.length === 0;
      const tailBytesToRead = canUseIncrementalTail ? INCREMENTAL_TAIL_BYTES : TAIL_BYTES;
      const tailText = readTailUtf8(targetPath, tailBytesToRead);
      const lines = tailText.split('\n');
      const entries: TranscriptEntry[] = [];

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        try {
          entries.push(JSON.parse(trimmed) as TranscriptEntry);
        } catch {
          // Ignore malformed line
        }
      }

      let latestReply: LatestReplySummary | null = null;
      let waitingForUser = false;
      let promptHint: string | null = null;
      let lastEntryAtMs: number | null = Math.round(stat.mtimeMs);

      const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
      if (lastEntry) {
        lastEntryAtMs = parseAgyTimestamp(lastEntry.created_at) ?? lastEntryAtMs;
        const lastStatus = String(lastEntry.status ?? '').toUpperCase();
        if (
          lastStatus.includes('WAITING') ||
          lastStatus.includes('PENDING') ||
          lastStatus.includes('APPROVAL')
        ) {
          waitingForUser = true;
          promptHint =
            typeof lastEntry.content === 'string' && lastEntry.content.trim()
              ? buildCompactPreview(lastEntry.content, 1, 140)
              : `Waiting (${lastEntry.status})`;
        }

        if (!waitingForUser && lastEntry.type === 'PLANNER_RESPONSE' && Array.isArray(lastEntry.tool_calls)) {
          const askCall = lastEntry.tool_calls.find(
            (tc) => tc && typeof tc.name === 'string' && WAITING_TOOL_NAMES.has(tc.name)
          );
          if (askCall) {
            waitingForUser = true;
            promptHint = extractQuestionHint(askCall);
          }
        }
      }

      // Walk backwards to find latest real user message (ignoring system-only wrappers without <USER_REQUEST>)
      let lastRealUserIdx = -1;
      let latestPrompt: string | null = null;
      let latestPromptAtMs: number | null = null;
      let isGoalTurn = false;
      let goalTitle: string | null = null;
      let hasSwarmActivityInCurrentTurn = false;

      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (!isRealUserCandidate(entry)) continue;
        const prompt = extractRealUserPrompt(entry.content, 180);
        if (!prompt) continue;

        lastRealUserIdx = i;
        latestPrompt = prompt;
        latestPromptAtMs = parseAgyTimestamp(entry.created_at);
        if (typeof entry.content === 'string') {
          if (/(?:^|\s)\/goal\b|<GOAL_MODE>|<GOAL>/i.test(entry.content)) {
            isGoalTurn = true;
            goalTitle = extractGoalTitleFromPrompt(entry.content);
          }
          if (/(?:^|\s)\/swarm\b/i.test(entry.content)) {
            hasSwarmActivityInCurrentTurn = true;
          }
        }
        break;
      }

      // If `transcript_full.jsonl` had >160-512KB of tool outputs after the last USER_INPUT:
      // - On append-only incremental refresh of the same file, reuse cached prompt/turn metadata
      //   instead of synchronously re-reading another 512KB of `transcript.jsonl` on every tool call.
      // - Otherwise (cold read), scan compact `transcript.jsonl` to recover the latest user prompt.
      if (lastRealUserIdx === -1 && canUseIncrementalTail && cached?.info.latestPrompt) {
        latestPrompt = cached.info.latestPrompt;
        latestPromptAtMs = cached.info.latestPromptAtMs;
        isGoalTurn = cached.info.isGoalTurn;
        goalTitle = cached.info.goalTitle;
        hasSwarmActivityInCurrentTurn = cached.info.hasSwarmActivityInCurrentTurn;
      } else if (lastRealUserIdx === -1 && targetPath === fullPath && fs.existsSync(compactPath)) {
        try {
          const compactTail = readTailUtf8(compactPath, TAIL_BYTES);
          const compactLines = compactTail.split('\n');
          for (let i = compactLines.length - 1; i >= 0; i--) {
            const trimmed = compactLines[i].trim();
            if (!trimmed || !trimmed.startsWith('{')) continue;
            let entry: TranscriptEntry;
            try {
              entry = JSON.parse(trimmed) as TranscriptEntry;
            } catch {
              continue;
            }
            if (!isRealUserCandidate(entry)) continue;
            const prompt = extractRealUserPrompt(entry.content, 180);
            if (!prompt) continue;
            latestPrompt = prompt;
            latestPromptAtMs = parseAgyTimestamp(entry.created_at);
            if (typeof entry.content === 'string') {
              if (/(?:^|\s)\/goal\b|<GOAL_MODE>|<GOAL>/i.test(entry.content)) {
                isGoalTurn = true;
                goalTitle = extractGoalTitleFromPrompt(entry.content);
              }
              if (/(?:^|\s)\/swarm\b/i.test(entry.content)) {
                hasSwarmActivityInCurrentTurn = true;
              }
            }
            break;
          }
        } catch {
          // Ignore compact fallback errors
        }
      }

      // Walk backwards to find latest model & latest assistant entry with visible reply content
      let latestReplyIdx = -1;
      let latestModel: string | null = null;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (!latestModel && typeof entry.model === 'string' && entry.model.trim()) {
          latestModel = entry.model.trim();
        }
        if (latestReplyIdx === -1) {
          const text = extractVisibleAssistantReply(entry);
          if (text) {
            latestReplyIdx = i;
            const capturedAt = parseAgyTimestamp(entry.created_at) ?? Math.round(stat.mtimeMs);
            latestReply = {
              format: 'markdown',
              preview: buildCompactPreview(text, 3, 240),
              fullText: text.slice(0, 24_000),
              capturedAt,
              promptHint: waitingForUser ? promptHint : null,
            };
          }
        }
        if (latestReplyIdx >= 0 && latestModel) {
          break;
        }
      }

      const hasReplyForLatestPrompt =
        lastRealUserIdx >= 0 ? latestReplyIdx > lastRealUserIdx : latestReply !== null;

      const progressScanStart = hasReplyForLatestPrompt
        ? latestReplyIdx >= 0
          ? latestReplyIdx + 1
          : entries.length
        : lastRealUserIdx >= 0
          ? lastRealUserIdx + 1
          : Math.max(0, entries.length - 20);
      const currentProgress = extractTranscriptProgress(entries, progressScanStart);

      const latestUserIdx = lastRealUserIdx;

      // Also check slightly earlier USER_INPUT if the last USER_INPUT was a short follow-up during an ongoing /goal
      if (!isGoalTurn && latestUserIdx > 0) {
        for (let i = latestUserIdx - 1; i >= Math.max(0, latestUserIdx - 18); i--) {
          const entry = entries[i];
          if (isRealUserCandidate(entry) && typeof entry.content === 'string') {
            if (/(?:^|\s)\/goal\b|<GOAL_MODE>|<GOAL>/i.test(entry.content)) {
              // Only carry over if there are subsequent steps/schedule still active later
              goalTitle = extractGoalTitleFromPrompt(entry.content);
              break;
            }
          }
        }
      }

      const scanStart = Math.max(0, latestUserIdx >= 0 ? latestUserIdx : entries.length - 80);
      let steps: GoalStepItem[] = [];
      let hasRunningBackgroundTool = false;
      let dispatchedWorkInCurrentTurn = false;

      // Scan the ENTIRE tail buffer for active schedule timers/crons (persists across follow-up
      // USER_INPUT turns and long runs of cron wakeups), while keeping dispatchedWorkInCurrentTurn
      // strictly scoped to after `lastRealUserIdx`.
      let scannedSchedule = scanEntriesForSchedule(entries, Math.round(stat.mtimeMs));

      // If `transcript_full.jsonl` tail had huge tool outputs pushing earlier schedule calls out of
      // the 512KB window, scan compact `transcript.jsonl` to recover any still-active schedule.
      if (
        (!scannedSchedule || !scannedSchedule.activeByTranscript) &&
        targetPath === fullPath &&
        fs.existsSync(compactPath)
      ) {
        try {
          const compactTail = readTailUtf8(compactPath, TAIL_BYTES);
          const compactEntries: TranscriptEntry[] = [];
          for (const line of compactTail.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('{')) continue;
            try {
              compactEntries.push(JSON.parse(trimmed) as TranscriptEntry);
            } catch {
              // Ignore malformed compact line
            }
          }
          const compactSchedule = scanEntriesForSchedule(compactEntries, Math.round(stat.mtimeMs));
          if (compactSchedule?.activeByTranscript) {
            scannedSchedule = compactSchedule;
          } else if (!scannedSchedule && compactSchedule) {
            scannedSchedule = compactSchedule;
          }
        } catch {
          // Ignore compact schedule fallback errors
        }
      }

      const schedule: ParsedTranscriptInfo['schedule'] = scannedSchedule
        ? {
            kind: scannedSchedule.kind,
            cronExpr: scannedSchedule.cronExpr,
            intervalText: scannedSchedule.intervalText,
            prompt: scannedSchedule.prompt,
            createdAtMs: scannedSchedule.createdAtMs,
            lastFiredAtMs: scannedSchedule.lastFiredAtMs,
            durationSec: scannedSchedule.durationSec,
            isDaemon: scannedSchedule.isDaemon,
            activeByTranscript: scannedSchedule.activeByTranscript,
          }
        : null;

      for (let i = scanStart; i < entries.length; i++) {
        const entry = entries[i];

        if (isAssistantEntry(entry) && Array.isArray(entry.tool_calls)) {
          for (const tc of entry.tool_calls) {
            if (!tc?.name) continue;
            if (i > lastRealUserIdx) {
              if (isCoordinatorDonePostCall(tc)) {
                dispatchedWorkInCurrentTurn = false;
              } else if (isWorkDispatchingToolCall(tc)) {
                dispatchedWorkInCurrentTurn = true;
              }
            }
            if (entry.type !== 'PLANNER_RESPONSE') continue;
            if (SWARM_TOOL_NAMES.has(tc.name)) {
              hasSwarmActivityInCurrentTurn = true;
            }
            if (tc.name === 'update_steps') {
              const args = parseToolArgs(tc);
              if (args && 'steps' in args) {
                const parsed = parseStepsArg(args.steps);
                if (parsed.length > 0) {
                  steps = parsed;
                }
              }
            }
          }
        }

        if (entry.type === 'SYSTEM_MESSAGE') {
          if (typeof entry.content === 'string' && entry.content.includes('[board]')) {
            hasSwarmActivityInCurrentTurn = true;
          }
        }
      }

      // Track genuinely uncompleted non-schedule background tools near the tail of the append-only
      // JSONL transcript. Note: a `GENERIC status=RUNNING` line is never mutated in place when its
      // task completes — completion arrives later as a `SYSTEM_MESSAGE` / `Wait cancelled` / `manage_task(kill)`.
      // Never resurrect a previously fired/cancelled schedule from an unrelated `GENERIC status=RUNNING` entry!
      const bgScanStart = Math.max(scanStart, entries.length - 12);
      const anonBgWindowStart = Math.max(scanStart, entries.length - 5);
      const activeBgTaskIds = new Set<string>();
      let hasAnonymousBgRunning = false;

      for (let i = bgScanStart; i < entries.length; i++) {
        const entry = entries[i];
        const content = typeof entry.content === 'string' ? entry.content : '';
        if (entry.type === 'GENERIC') {
          const upperStatus = String(entry.status ?? '').toUpperCase();
          if (upperStatus === 'RUNNING') {
            if (BG_TASK_SCHEDULE_DESC_RE.test(content)) {
              // Timer/Cron background tasks are governed strictly by scanEntriesForSchedule + scheduleActive
              continue;
            }
            const idMatch = content.match(BG_TASK_ID_RE);
            if (idMatch?.[1]) {
              activeBgTaskIds.add(idMatch[1].trim());
            } else if (i >= anonBgWindowStart) {
              hasAnonymousBgRunning = true;
            }
          } else if (content) {
            const cancelledMatch = content.match(WAIT_CANCELLED_TASK_ID_RE);
            if (cancelledMatch?.[1]) {
              activeBgTaskIds.delete(cancelledMatch[1].trim());
            }
          }
        } else if (entry.type === 'SYSTEM_MESSAGE') {
          if (content.includes('[board]')) continue;
          const finId = content.match(TASK_FINISHED_ID_RE)?.[1]?.trim();
          if (finId) {
            activeBgTaskIds.delete(finId);
          }
          const senderId = content.match(SYS_MSG_SENDER_RE)?.[1]?.trim();
          if (senderId) {
            activeBgTaskIds.delete(senderId);
          }
          if (hasAnonymousBgRunning) {
            hasAnonymousBgRunning = false;
          }
        } else if (isAssistantEntry(entry) && Array.isArray(entry.tool_calls)) {
          for (const tc of entry.tool_calls) {
            if (tc?.name !== 'manage_task') continue;
            const args = parseToolArgs(tc);
            const action = unquoteJsonString(args?.Action ?? args?.action)?.toLowerCase();
            if (action !== 'kill') continue;
            const killedTaskId = unquoteJsonString(args?.TaskId ?? args?.taskId);
            if (killedTaskId) {
              activeBgTaskIds.delete(killedTaskId);
            } else {
              activeBgTaskIds.clear();
              hasAnonymousBgRunning = false;
            }
          }
        }
      }
      hasRunningBackgroundTool = activeBgTaskIds.size > 0 || hasAnonymousBgRunning;

      // Determine whether the transcript already ended on a clean final assistant reply
      // with no trailing tool calls or running background tasks (prevents post-turn not_fully_idle
      // lag or concluded-Swarm monitor wakeups from falsely triggering isMonitoring).
      let hasCleanFinalReply = false;
      if (hasReplyForLatestPrompt && latestReplyIdx >= 0 && !hasRunningBackgroundTool) {
        const replyEntry = entries[latestReplyIdx];
        const replyHasToolCalls =
          Array.isArray(replyEntry.tool_calls) && replyEntry.tool_calls.length > 0;
        let hasPostReplyToolOrRunning = false;
        for (let i = latestReplyIdx + 1; i < entries.length; i++) {
          const tail = entries[i];
          if (Array.isArray(tail.tool_calls) && tail.tool_calls.length > 0) {
            hasPostReplyToolOrRunning = true;
            break;
          }
          if (tail.type === 'GENERIC' && String(tail.status ?? '').toUpperCase() === 'RUNNING') {
            hasPostReplyToolOrRunning = true;
            break;
          }
        }
        hasCleanFinalReply = !replyHasToolCalls && !hasPostReplyToolOrRunning;
      }

      const info: ParsedTranscriptInfo = {
        latestReply,
        latestPrompt,
        latestPromptAtMs,
        hasReplyForLatestPrompt,
        model: latestModel,
        currentProgress,
        waitingForUser,
        promptHint,
        isGoalTurn,
        goalTitle,
        steps,
        schedule,
        hasRunningBackgroundTool,
        hasSwarmActivityInCurrentTurn,
        dispatchedWorkInCurrentTurn,
        hasCleanFinalReply,
        lastEntryAtMs,
      };

      if (this.transcriptCache.size > 128) {
        this.transcriptCache.clear();
      }
      this.transcriptCache.set(targetPath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        info,
      });

      return info;
    } catch {
      return empty;
    }
  }

  public enrich(conversationId: string, now: number = Date.now()): AgyEnrichment | null {
    if (!conversationId) return null;
    try {
      const summary = this.querySummary(conversationId, now);
      const transcript = this.readTranscript(conversationId);
      const brainConvDir = path.join(this.baseDir, 'brain', conversationId);
      const swarm = readSwarmInfo(
        brainConvDir,
        (cid) => this.querySummary(cid, now),
        this.swarmMetaCache,
        this.boardSummaryCache
      );

      if (
        !summary &&
        !transcript.latestReply &&
        !transcript.latestPrompt &&
        !transcript.currentProgress &&
        !transcript.waitingForUser &&
        transcript.steps.length === 0 &&
        !swarm
      ) {
        return null;
      }

      const status = summary?.status ?? '';
      const notFullyIdle = Boolean(summary?.not_fully_idle);
      const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';
      const statusWaiting =
        status.toUpperCase().includes('WAITING') || status.toUpperCase().includes('PENDING');

      const waitingForUser = transcript.waitingForUser || statusWaiting;
      const promptHint = transcript.promptHint ?? (statusWaiting ? `Status: ${status}` : null);

      const title = summary?.title?.trim() || summary?.preview?.trim() || null;
      const summaryModifiedMs = parseAgyTimestamp(summary?.last_modified_time);
      const lastModifiedMs =
        Math.max(
          summaryModifiedMs ?? 0,
          transcript.lastEntryAtMs ?? 0,
          transcript.latestReply?.capturedAt ?? 0,
        ) || null;
      const lastUserInputMs = parseAgyTimestamp(summary?.last_user_input_time);
      const lastPromptAtMs =
        transcript.latestPromptAtMs !== null && lastUserInputMs !== null
          ? Math.abs(lastUserInputMs - transcript.latestPromptAtMs) <= 2000
            ? lastUserInputMs
            : transcript.latestPromptAtMs
          : transcript.latestPromptAtMs ?? lastUserInputMs;

      const steps = transcript.steps;
      const totalSteps = steps.length;
      const doneSteps = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
      const hasUnfinishedSteps = steps.some((s) => s.status === 'in_progress' || s.status === 'pending');
      const currentStep =
        steps.find((s) => s.status === 'in_progress')?.title ??
        steps.find((s) => s.status === 'pending')?.title ??
        null;
      const percent = totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : null;

      // Determine whether a schedule timer/cron is actively waiting
      const hasSummaryStatus = Boolean(status);
      let scheduleActive = false;
      let scheduleInfo: GoalProgress['scheduleInfo'] = null;
      if (transcript.schedule) {
        const sched = transcript.schedule;
        if (sched.kind === 'timer') {
          const timerNotExpired =
            sched.durationSec !== null &&
            sched.createdAtMs + sched.durationSec * 1000 + 45_000 > now;
          const timerHardExpired =
            sched.durationSec !== null &&
            now > sched.createdAtMs + sched.durationSec * 1000 + 120_000;
          const recentlyCreatedTimer = now - sched.createdAtMs <= 30_000;
          scheduleActive =
            sched.activeByTranscript &&
            !timerHardExpired &&
            (notFullyIdle ||
              (timerNotExpired && (!hasSummaryStatus || recentlyCreatedTimer)));
        } else {
          const expectedIntervalMs = estimateCronMaxIntervalMs(sched.cronExpr ?? '');
          const lastCronActivityMs = Math.max(sched.lastFiredAtMs ?? 0, sched.createdAtMs);
          const cronElapsedMs =
            lastCronActivityMs > 0 ? Math.max(0, now - lastCronActivityMs) : 0;
          const cronHardStale =
            lastCronActivityMs > 0 &&
            cronElapsedMs > Math.max(expectedIntervalMs * 3 + 60 * 60_000, 6 * 60 * 60_000);
          const daemonWindowAlive =
            lastCronActivityMs > 0 &&
            cronElapsedMs <= Math.max(expectedIntervalMs * 1.5 + 15 * 60_000, 30 * 60_000);
          const noSummaryWindowAlive =
            !hasSummaryStatus &&
            lastCronActivityMs > 0 &&
            cronElapsedMs <= Math.max(expectedIntervalMs + 15 * 60_000, 30 * 60_000);
          scheduleActive =
            sched.activeByTranscript &&
            !cronHardStale &&
            (notFullyIdle ||
              (sched.isDaemon && daemonWindowAlive) ||
              noSummaryWindowAlive);
        }

        if (scheduleActive) {
          scheduleInfo = {
            kind: sched.kind,
            intervalText: sched.intervalText,
            prompt: sched.prompt ? sched.prompt.slice(0, 140) : null,
            nextWakeAt:
              sched.kind === 'timer' && sched.durationSec !== null
                ? sched.createdAtMs + sched.durationSec * 1000
                : null,
          };
        }
      }

      const freshTimestamp = Math.max(lastModifiedMs ?? 0, transcript.lastEntryAtMs ?? 0);
      const isRecentlyUpdated = freshTimestamp > 0 && now - freshTimestamp <= FRESH_BACKGROUND_WINDOW_MS;

      // Determine whether a Swarm is genuinely active right now:
      // NEVER treat parked/unkilled historical workers, members.json mtime alone, or
      // post-[done] stale wake_mode / 10m board grace as active!
      let swarmActive = false;
      if (swarm && swarm.liveNonMonitorWorkers > 0 && !swarm.concludedByCoordinator) {
        const boardRecentForHandoff =
          swarm.boardMtimeMs !== null && now - swarm.boardMtimeMs <= 10 * 60 * 1000;
        const workerRecentForHandoff =
          swarm.latestNonMonitorWorkerModifiedMs !== null &&
          now - swarm.latestNonMonitorWorkerModifiedMs <= 3 * 60 * 1000;
        const boardFreshFallback =
          swarm.boardMtimeMs !== null && now - swarm.boardMtimeMs <= 15 * 60 * 1000;
        const coordinatorEngagedInSwarm =
          notFullyIdle || (isRunning && transcript.hasSwarmActivityInCurrentTurn);
        const workingByWakeMode =
          swarm.workingByWakeModeNonMonitorWorkers > 0 && coordinatorEngagedInSwarm;

        if (swarm.dbCheckedNonMonitorWorkers > 0) {
          // Ground-truth check via worker rows in conversation_summaries.db + live wake_mode + handoff grace
          swarmActive =
            swarm.workingNonMonitorWorkers > 0 ||
            workingByWakeMode ||
            (coordinatorEngagedInSwarm && (boardRecentForHandoff || workerRecentForHandoff));
        } else {
          // Fallback when worker rows are absent: require unconcluded fresh board.jsonl (or wake_mode) AND active coordinator
          swarmActive =
            workingByWakeMode || (boardFreshFallback && coordinatorEngagedInSwarm);
        }
      }

      const effectiveWorkingWorkers = swarm
        ? Math.max(swarm.workingWorkers, swarm.workingByWakeModeNonMonitorWorkers)
        : 0;
      const displaySwarmActiveWorkers = swarm
        ? effectiveWorkingWorkers > 0
          ? effectiveWorkingWorkers
          : swarm.liveNonMonitorWorkers
        : 0;
      const displaySwarmTotalWorkers = swarm
        ? swarm.liveWorkers > 0
          ? swarm.liveWorkers
          : swarm.totalWorkers
        : 0;

      // A concluded Swarm's unkilled `monitor` worker briefly wakes up 5-90s after `[done]` (or
      // after all non-monitor workers are killed) to cancel its stall timer, temporarily setting
      // `not_fully_idle = 1` on the parent conversation. Likewise, `agy` may lag slightly clearing
      // `not_fully_idle` after a clean final reply. Do NOT let those post-completion `not_fully_idle`
      // artifacts flip the pane back into `isMonitoring = true` and wipe its unread completion alert!
      const allNonMonitorWorkersKilled = Boolean(
        swarm && swarm.killedNonMonitorWorkers > 0 && swarm.liveNonMonitorWorkers === 0
      );
      const swarmConcluded = Boolean(
        swarm && (swarm.concludedByCoordinator || allNonMonitorWorkersKilled) && !swarmActive
      );
      const allowNotFullyIdleFallback = !swarmConcluded && !transcript.hasCleanFinalReply;

      const backgroundActive =
        notFullyIdle &&
        (scheduleActive ||
          swarmActive ||
          (transcript.hasRunningBackgroundTool && isRecentlyUpdated) ||
          (allowNotFullyIdleFallback && isRecentlyUpdated));
      const goalStepsActive =
        (transcript.isGoalTurn || Boolean(transcript.goalTitle)) &&
        hasUnfinishedSteps &&
        (isRunning ||
          backgroundActive ||
          scheduleActive ||
          swarmActive ||
          (!hasSummaryStatus && isRecentlyUpdated && !transcript.hasCleanFinalReply));

      const isMonitoring = !isRunning && (scheduleActive || swarmActive || goalStepsActive || backgroundActive);

      let goalProgress: GoalProgress | null = null;
      const shouldAttachProgress =
        isMonitoring ||
        (isRunning && (transcript.isGoalTurn || totalSteps > 0 || swarmActive)) ||
        (totalSteps > 0 && (transcript.isGoalTurn || isRecentlyUpdated));

      if (shouldAttachProgress) {
        let mode: GoalWorkMode = 'background';
        if (transcript.isGoalTurn || (transcript.goalTitle && hasUnfinishedSteps)) {
          mode = 'goal';
        } else if (swarmActive) {
          mode = 'swarm';
        } else if (totalSteps > 0) {
          mode = 'goal';
        } else if (scheduleActive) {
          mode = 'schedule';
        }

        const active = isRunning || isMonitoring;
        let phaseLabel: string;
        if (active) {
          if (mode === 'swarm' && swarm && swarmActive) {
            phaseLabel = `Swarm 协作中 · ${displaySwarmActiveWorkers}/${displaySwarmTotalWorkers} 成员`;
          } else if (scheduleInfo && totalSteps > 0) {
            phaseLabel = `Goal 巡检 · ${doneSteps}/${totalSteps} 步 · ${scheduleInfo.intervalText}`;
          } else if (scheduleInfo) {
            phaseLabel = `定时监督中 · ${scheduleInfo.intervalText}`;
          } else if (totalSteps > 0 && currentStep) {
            phaseLabel = `${mode === 'goal' ? 'Goal' : '任务'} ${doneSteps}/${totalSteps} 步 · ${currentStep}`;
          } else if (totalSteps > 0) {
            phaseLabel = `${mode === 'goal' ? 'Goal' : '任务'} 进行中 · ${doneSteps}/${totalSteps} 步`;
          } else if (isRunning) {
            phaseLabel = mode === 'goal' ? 'Goal 持续执行中' : '执行中';
          } else {
            phaseLabel = mode === 'goal' ? 'Goal 持续监督中' : '后台任务持续监控中';
          }
        } else {
          phaseLabel = totalSteps > 0 ? `已完成 ${doneSteps}/${totalSteps} 步` : '已完成';
        }

        goalProgress = {
          mode,
          active,
          goalTitle: transcript.goalTitle ?? (swarmActive ? swarm?.title : null) ?? null,
          phaseLabel: phaseLabel.slice(0, 120),
          steps,
          doneSteps,
          totalSteps,
          percent,
          currentStep,
          scheduleInfo,
          swarmInfo:
            swarmActive && swarm
              ? {
                  title: swarm.title,
                  activeWorkers: displaySwarmActiveWorkers,
                  totalWorkers: displaySwarmTotalWorkers,
                  postCount: swarm.postCount,
                }
              : null,
          updatedAt: freshTimestamp || now,
        };
      }

      const goalOrSwarmProgress =
        swarmActive && swarm
          ? `Swarm 协作中 · ${displaySwarmActiveWorkers}/${displaySwarmTotalWorkers} 成员`
          : goalProgress?.currentStep ?? (goalProgress?.active ? goalProgress.phaseLabel : null);

      let currentProgress: string | null = null;
      if (!transcript.hasReplyForLatestPrompt) {
        const parts: string[] = [];
        if (transcript.currentProgress) {
          parts.push(transcript.currentProgress);
        }
        if (
          goalOrSwarmProgress &&
          !parts.some((p) => p.includes(goalOrSwarmProgress) || goalOrSwarmProgress.includes(p))
        ) {
          parts.push(goalOrSwarmProgress);
        }
        if (parts.length > 0) {
          currentProgress = parts.slice(0, 2).join('\n');
        } else if (waitingForUser && promptHint) {
          currentProgress = `等待确认：${promptHint}`;
        } else if (transcript.hasRunningBackgroundTool && notFullyIdle && isRecentlyUpdated) {
          currentProgress = '后台任务执行中...';
        } else if (isRunning) {
          currentProgress = '正在思考并处理中...';
        } else if (isMonitoring) {
          currentProgress = goalProgress?.phaseLabel ?? '持续监督中...';
        }
      } else if (isRunning || isMonitoring) {
        const parts: string[] = [];
        if (transcript.currentProgress) {
          parts.push(transcript.currentProgress);
        }
        if (
          goalOrSwarmProgress &&
          !parts.some((p) => p.includes(goalOrSwarmProgress) || goalOrSwarmProgress.includes(p))
        ) {
          parts.push(goalOrSwarmProgress);
        }
        if (parts.length > 0) {
          currentProgress = parts.slice(0, 2).join('\n');
        } else if (isRunning) {
          currentProgress = '正在思考并处理中...';
        } else if (isMonitoring) {
          currentProgress = goalProgress?.phaseLabel ?? '持续监督中...';
        }
      }

      return {
        conversationId,
        title,
        preview: summary?.preview?.trim() || null,
        model: transcript.model,
        status,
        notFullyIdle,
        stepCount: summary?.step_count ?? 0,
        lastModifiedMs,
        lastUserInputMs,
        lastPromptAtMs,
        isRunning,
        isMonitoring,
        waitingForUser,
        promptHint,
        latestReply: transcript.latestReply,
        latestPrompt: transcript.latestPrompt,
        hasReplyForLatestPrompt: transcript.hasReplyForLatestPrompt,
        dispatchedWorkInCurrentTurn: transcript.dispatchedWorkInCurrentTurn,
        swarmConcluded,
        currentProgress,
        goalProgress,
      };
    } catch {
      return null;
    }
  }

  public close(): void {
    for (const db of this.dbs.values()) {
      try {
        db.close();
      } catch {
        // Ignore
      }
    }
    this.dbs.clear();
    this.swarmMetaCache.clear();
    this.boardSummaryCache.clear();
    this.batchSummaryCache = null;
  }
}

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type {
  AgentKind,
  ConversationToolStep,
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
  AgyEnricher,
  discoverProfileDbPaths,
  parseAgyTimestamp,
  readTailUtf8,
} from './agy-enricher.js';
import {
  extractRawUserPromptText,
  formatToolCallProgress,
} from './terminal-cleaner.js';

export const FEISHU_SESSION_ID = '$feishu-agent';
export const FEISHU_SESSION_NAME = 'feishu-agent';
export const FEISHU_WINDOW_ID = '@feishu-agent';
export const FEISHU_WINDOW_NAME = '飞书对话';

export const MAX_RECENT_FEISHU_SESSIONS = 24;
const TRANSCRIPT_READ_MAX_BYTES = 2 * 1024 * 1024;
const PROC_SCAN_CACHE_MS = 1200;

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
    /^\[FEISHU GOAL SUPERVISOR/i.test(t) ||
    /^<<<BEGIN_USER_REQUEST>>>/i.test(t)
  );
}

export function resolveFeishuDisplayTitle(opts: {
  rawTitle?: string | null;
  latestPrompt?: string | null;
  goalTitle?: string | null;
  workspaceName: string;
  hasThread: boolean;
}): string {
  if (opts.rawTitle && !isBoilerplateFeishuTitle(opts.rawTitle)) {
    return opts.rawTitle.trim().slice(0, 72);
  }
  const cleanPrompt = (opts.latestPrompt ?? '')
    .replace(/^\[(?:图片|文件|语音|视频|表情)\]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanPrompt && !isBoilerplateFeishuTitle(cleanPrompt)) {
    return cleanPrompt.length > 48 ? `${cleanPrompt.slice(0, 47)}…` : cleanPrompt;
  }
  if (opts.goalTitle && opts.goalTitle.trim()) {
    const g = opts.goalTitle.trim();
    return g.length > 48 ? `${g.slice(0, 47)}…` : g;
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
  defaultWorkspace: string;
  workspaces: FeishuWorkspaceOption[];
  agyBinary: string;
  accountBinaries: Record<string, string>;
}

/**
 * Lightweight zero-dependency parser for the workspaces/db_path/agy sections of `feishu_agent/config.yaml`.
 */
export function parseFeishuConfigYaml(yamlText: string, baseDir: string): ParsedFeishuConfig {
  let dbPath = path.join(baseDir, 'data', 'feishu_agent.db');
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
    defaultWorkspace,
    workspaces,
    agyBinary,
    accountBinaries,
  };
}

interface TranscriptToolCall {
  name?: string;
  arguments?: unknown;
  args?: unknown;
}

interface RawTranscriptLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  exit_code?: number;
  created_at?: string;
  model?: string;
  thinking?: unknown;
  thought?: unknown;
  content?: unknown;
  tool_calls?: TranscriptToolCall[];
}

function parseToolCallArgs(tc: TranscriptToolCall): Record<string, unknown> | null {
  const raw = tc.arguments ?? tc.args;
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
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
 * Parses an `agy` `transcript.jsonl` chunk into structured Antigravity-App-style conversation turns.
 */
export function parseAgyTranscriptTurns(
  jsonlText: string,
  opts?: { maxTurns?: number; isCurrentlyRunning?: boolean }
): { totalTurns: number; turns: ConversationTurnItem[] } {
  const maxTurns = opts?.maxTurns ?? 40;
  const lines = jsonlText.split('\n');
  const turns: ConversationTurnItem[] = [];
  let current: ConversationTurnItem | null = null;
  let pendingToolCursor = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: RawTranscriptLine;
    try {
      entry = JSON.parse(trimmed) as RawTranscriptLine;
    } catch {
      continue;
    }

    const type = entry.type ?? '';
    const stepIndex = typeof entry.step_index === 'number' ? entry.step_index : 0;
    const createdAt = parseAgyTimestamp(entry.created_at);

    if (type === 'USER_INPUT') {
      const prompt = extractRawUserPromptText(entry.content);
      if (!prompt) continue;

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
      pendingToolCursor = 0;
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
      pendingToolCursor = 0;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (typeof entry.model === 'string' && entry.model.trim()) {
        current.model = entry.model.trim();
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
          const args = parseToolCallArgs(tc);
          const summary = formatToolCallProgress(name, args) ?? `执行 ${name}`;
          current.toolSteps.push({
            id: `${stepIndex}-${idx}`,
            name,
            summary,
            argsPreview: summarizeArgsPreview(args),
            outputPreview: null,
            status: entry.status === 'RUNNING' ? 'running' : 'done',
            exitCode: null,
            createdAt,
          });
        }
      }

      const content = typeof entry.content === 'string' ? entry.content.trim() : '';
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
  return { totalTurns, turns: sliced };
}

interface ChatSessionRow {
  chat_id: string;
  workspace_name: string;
  doc_alias: string;
  agy_conversation_id: string | null;
  model_override: string | null;
  account_override: string | null;
  auto_approve_mode: string | null;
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
}

export class FeishuAgentMonitor {
  private readonly feishuDir: string;
  private readonly configPath: string;
  private readonly agyBaseDir: string;
  private readonly onActivity?: () => void;

  private configCache: { mtimeMs: number; parsed: ParsedFeishuConfig } | null = null;
  private readonlyDb: Database.Database | null = null;
  private readonlyDbPath: string | null = null;
  private lastOpenAttemptAt = 0;

  private procScanCache: { at: number; convToPid: Map<string, number> } | null = null;
  private readonly runningWebTurns = new Map<string, RunningWebTurn>();
  private readonly paneIdToChatId = new Map<string, string>();

  constructor(options: FeishuAgentMonitorOptions = {}) {
    const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(currentFileDir, '../../../..');
    this.feishuDir =
      options.feishuDir ??
      process.env.FEISHU_AGENT_DIR ??
      path.resolve(repoRoot, '..', 'kata-feishu-agent');
    this.configPath = path.join(this.feishuDir, 'config.yaml');
    this.agyBaseDir =
      options.agyBaseDir ?? path.join(os.homedir(), '.gemini', 'antigravity-cli');
    this.onActivity = options.onActivity;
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
      return this.readonlyDb;
    } catch {
      return null;
    }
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

    try {
      const sessionRows = db
        .prepare(
          `SELECT chat_id, workspace_name, doc_alias, agy_conversation_id,
                  model_override, account_override, auto_approve_mode, updated_at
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
      const candidate = path.join(
        profileDir,
        'brain',
        conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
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

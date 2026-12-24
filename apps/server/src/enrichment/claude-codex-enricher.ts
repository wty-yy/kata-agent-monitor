import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LatestReplySummary } from '@agent-monitor/shared';
import { readTailUtf8 } from './agy-enricher.js';
import {
  buildCompactPreview,
  cleanSingleLineText,
  extractRealUserPrompt,
  formatToolCallProgress,
} from './terminal-cleaner.js';

export interface ExternalAgentEnrichment {
  latestReply: LatestReplySummary | null;
  latestPrompt: string | null;
  lastPromptAtMs: number | null;
  hasReplyForLatestPrompt: boolean;
  currentProgress: string | null;
  lastModifiedMs: number | null;
}

interface FileReplyCacheEntry {
  mtimeMs: number;
  size: number;
  reply: LatestReplySummary | null;
  latestPrompt: string | null;
  lastPromptAtMs: number | null;
  hasReplyForLatestPrompt: boolean;
  currentProgress: string | null;
}

interface CodexMetaCacheEntry {
  mtimeMs: number;
  cwd: string | null;
}

interface ClaudeContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: Record<string, unknown> | string;
}

interface ClaudeLogEntry {
  type?: string;
  timestamp?: string;
  lastPrompt?: string;
  message?: {
    role?: string;
    content?: string | ClaudeContentBlock[];
  };
}

interface CodexLogEntry {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    role?: string;
    name?: string;
    arguments?: unknown;
    input?: unknown;
    message?: string;
    text?: string;
    summary?: string | Array<{ text?: string }>;
    content?: string | Array<{ type?: string; text?: string }>;
  };
}

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

export class ClaudeCodexEnricher {
  private readonly claudeProjectsDir: string;
  private readonly codexSessionsDir: string;
  private readonly replyCache = new Map<string, FileReplyCacheEntry>();
  private readonly codexMetaCache = new Map<string, CodexMetaCacheEntry>();

  constructor(opts?: { claudeProjectsDir?: string; codexSessionsDir?: string }) {
    this.claudeProjectsDir =
      opts?.claudeProjectsDir ?? path.join(os.homedir(), '.claude', 'projects');
    this.codexSessionsDir =
      opts?.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');
  }

  public enrichClaude(currentPath: string): ExternalAgentEnrichment | null {
    if (!currentPath) return null;
    try {
      if (!fs.existsSync(this.claudeProjectsDir)) return null;

      const candidateDirNames = Array.from(
        new Set([
          currentPath.replace(/[^a-zA-Z0-9-]/g, '-'),
          currentPath.replace(/\//g, '-'),
          currentPath.replace(/[/_.\s]/g, '-'),
        ])
      );

      let projectDir: string | null = null;
      for (const name of candidateDirNames) {
        const full = path.join(this.claudeProjectsDir, name);
        if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
          projectDir = full;
          break;
        }
      }
      if (!projectDir) return null;

      const files = fs
        .readdirSync(projectDir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => {
          const fp = path.join(projectDir!, f);
          try {
            const st = fs.statSync(fp);
            return { fp, mtimeMs: st.mtimeMs, size: st.size };
          } catch {
            return null;
          }
        })
        .filter((item): item is { fp: string; mtimeMs: number; size: number } => item !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      if (files.length === 0) return null;
      const latest = files[0];

      const cached = this.replyCache.get(latest.fp);
      if (cached && cached.mtimeMs === latest.mtimeMs && cached.size === latest.size) {
        return {
          latestReply: cached.reply,
          latestPrompt: cached.latestPrompt,
          lastPromptAtMs: cached.lastPromptAtMs,
          hasReplyForLatestPrompt: cached.hasReplyForLatestPrompt,
          currentProgress: cached.currentProgress,
          lastModifiedMs: Math.round(latest.mtimeMs),
        };
      }

      const tail = readTailUtf8(latest.fp);
      const lines = tail.split('\n');
      const entries: ClaudeLogEntry[] = [];
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('{')) continue;
        try {
          entries.push(JSON.parse(line) as ClaudeLogEntry);
        } catch {
          // Ignore malformed line
        }
      }

      let lastUserIdx = -1;
      let latestPrompt: string | null = null;
      let lastPromptAtMs: number | null = null;
      let fallbackLastPrompt: string | null = null;

      for (let i = entries.length - 1; i >= 0; i--) {
        const obj = entries[i];
        if (!fallbackLastPrompt && obj.type === 'last-prompt' && typeof obj.lastPrompt === 'string') {
          fallbackLastPrompt = extractRealUserPrompt(obj.lastPrompt, 180);
        }
        const isUser = obj.type === 'user' || obj.message?.role === 'user';
        if (!isUser || !obj.message?.content) continue;
        const prompt = extractRealUserPrompt(obj.message.content, 180);
        if (prompt) {
          lastUserIdx = i;
          latestPrompt = prompt;
          const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
          lastPromptAtMs = Number.isFinite(parsedTs) ? parsedTs : null;
          break;
        }
      }
      if (!latestPrompt && fallbackLastPrompt) {
        latestPrompt = fallbackLastPrompt;
      }

      let latestReplyIdx = -1;
      let reply: LatestReplySummary | null = null;

      for (let i = entries.length - 1; i >= 0; i--) {
        const obj = entries[i];
        const isAssistant = obj.type === 'assistant' || obj.message?.role === 'assistant';
        if (!isAssistant || !obj.message?.content) continue;

        let text = '';
        if (typeof obj.message.content === 'string') {
          text = obj.message.content.trim();
        } else if (Array.isArray(obj.message.content)) {
          text = obj.message.content
            .filter((blk) => blk && blk.type === 'text' && typeof blk.text === 'string')
            .map((blk) => blk.text!.trim())
            .filter(Boolean)
            .join('\n\n')
            .trim();
        }

        if (text) {
          latestReplyIdx = i;
          const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
          reply = {
            format: 'markdown',
            preview: buildCompactPreview(text, 3, 240),
            fullText: text.slice(0, 24_000),
            capturedAt: Number.isFinite(parsedTs) ? parsedTs : Math.round(latest.mtimeMs),
          };
          break;
        }
      }

      const hasReplyForLatestPrompt =
        lastUserIdx >= 0 ? latestReplyIdx > lastUserIdx : reply !== null;

      let currentProgress: string | null = null;
      const progressStart = hasReplyForLatestPrompt
        ? latestReplyIdx >= 0
          ? latestReplyIdx + 1
          : entries.length
        : lastUserIdx >= 0
          ? lastUserIdx + 1
          : Math.max(0, entries.length - 20);

      let latestToolProgress: string | null = null;
      let latestThinkingProgress: string | null = null;
      for (let i = entries.length - 1; i >= progressStart; i--) {
        const obj = entries[i];
        const isAssistant = obj.type === 'assistant' || obj.message?.role === 'assistant';
        if (!isAssistant || !Array.isArray(obj.message?.content)) continue;

        for (let j = obj.message.content.length - 1; j >= 0; j--) {
          const blk = obj.message.content[j];
          if (!blk) continue;
          if (!latestToolProgress && blk.type === 'tool_use' && typeof blk.name === 'string' && blk.name.trim()) {
            latestToolProgress = formatToolCallProgress(blk.name, parseMaybeJsonObject(blk.input));
            break;
          }
          if (!latestThinkingProgress && blk.type === 'thinking') {
            const rawThought = typeof blk.thinking === 'string' ? blk.thinking : typeof blk.text === 'string' ? blk.text : '';
            const cleaned = cleanSingleLineText(rawThought, 110);
            if (cleaned) latestThinkingProgress = `思考中：${cleaned}`;
          }
        }
        if (latestToolProgress) break;
      }

      currentProgress = latestToolProgress ?? latestThinkingProgress;

      this.cacheReply(latest.fp, {
        mtimeMs: latest.mtimeMs,
        size: latest.size,
        reply,
        latestPrompt,
        lastPromptAtMs,
        hasReplyForLatestPrompt,
        currentProgress,
      });
      return {
        latestReply: reply,
        latestPrompt,
        lastPromptAtMs,
        hasReplyForLatestPrompt,
        currentProgress,
        lastModifiedMs: Math.round(latest.mtimeMs),
      };
    } catch {
      return null;
    }
  }

  public enrichCodex(currentPath: string): ExternalAgentEnrichment | null {
    if (!currentPath) return null;
    try {
      if (!fs.existsSync(this.codexSessionsDir)) return null;

      const recentFiles = this.collectRecentCodexFiles(25);
      if (recentFiles.length === 0) return null;

      const normalizedTarget = path.resolve(currentPath);

      for (const file of recentFiles) {
        const cwd = this.readCodexSessionCwd(file.fp, file.mtimeMs);
        if (!cwd) continue;
        if (path.resolve(cwd) !== normalizedTarget) continue;

        const cached = this.replyCache.get(file.fp);
        if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
          return {
            latestReply: cached.reply,
            latestPrompt: cached.latestPrompt,
            lastPromptAtMs: cached.lastPromptAtMs,
            hasReplyForLatestPrompt: cached.hasReplyForLatestPrompt,
            currentProgress: cached.currentProgress,
            lastModifiedMs: Math.round(file.mtimeMs),
          };
        }

        const tail = readTailUtf8(file.fp);
        const lines = tail.split('\n');
        const entries: CodexLogEntry[] = [];
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('{')) continue;
          try {
            entries.push(JSON.parse(line) as CodexLogEntry);
          } catch {
            // Ignore malformed line
          }
        }

        let lastUserIdx = -1;
        let latestPrompt: string | null = null;
        let lastPromptAtMs: number | null = null;
        for (let i = entries.length - 1; i >= 0; i--) {
          const obj = entries[i];
          let rawPrompt: unknown = null;
          if (obj.type === 'event_msg' && obj.payload?.type === 'user_message') {
            rawPrompt = obj.payload.message ?? obj.payload.text ?? null;
          } else if (
            obj.type === 'response_item' &&
            obj.payload?.type === 'message' &&
            obj.payload?.role === 'user'
          ) {
            rawPrompt = obj.payload.content ?? null;
          }
          if (rawPrompt !== null) {
            const prompt = extractRealUserPrompt(rawPrompt, 180);
            if (prompt) {
              lastUserIdx = i;
              latestPrompt = prompt;
              const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
              lastPromptAtMs = Number.isFinite(parsedTs) ? parsedTs : null;
              break;
            }
          }
        }

        let latestReplyIdx = -1;
        let reply: LatestReplySummary | null = null;

        for (let i = entries.length - 1; i >= 0; i--) {
          const obj = entries[i];
          let text = '';
          if (
            obj.type === 'response_item' &&
            obj.payload?.type === 'message' &&
            obj.payload?.role === 'assistant'
          ) {
            const content = obj.payload.content;
            if (typeof content === 'string') {
              text = content.trim();
            } else if (Array.isArray(content)) {
              text = content
                .filter(
                  (blk) =>
                    blk &&
                    (blk.type === 'output_text' || blk.type === 'text') &&
                    typeof blk.text === 'string'
                )
                .map((blk) => blk.text!.trim())
                .filter(Boolean)
                .join('\n\n')
                .trim();
            }
          } else if (
            obj.type === 'event_msg' &&
            obj.payload?.type === 'agent_message' &&
            typeof (obj.payload.message ?? obj.payload.text) === 'string'
          ) {
            text = String(obj.payload.message ?? obj.payload.text).trim();
          }

          if (text) {
            latestReplyIdx = i;
            const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
            reply = {
              format: 'markdown',
              preview: buildCompactPreview(text, 3, 240),
              fullText: text.slice(0, 24_000),
              capturedAt: Number.isFinite(parsedTs) ? parsedTs : Math.round(file.mtimeMs),
            };
            break;
          }
        }

        const hasReplyForLatestPrompt =
          lastUserIdx >= 0 ? latestReplyIdx > lastUserIdx : reply !== null;

        const progressStart = hasReplyForLatestPrompt
          ? latestReplyIdx >= 0
            ? latestReplyIdx + 1
            : entries.length
          : lastUserIdx >= 0
            ? lastUserIdx + 1
            : Math.max(0, entries.length - 20);

        let latestToolProgress: string | null = null;
        let latestReasoningProgress: string | null = null;
        for (let i = entries.length - 1; i >= progressStart; i--) {
          const obj = entries[i];
          if (
            !latestToolProgress &&
            obj.type === 'response_item' &&
            (obj.payload?.type === 'function_call' || obj.payload?.type === 'custom_tool_call') &&
            typeof obj.payload?.name === 'string' &&
            obj.payload.name.trim()
          ) {
            const args = parseMaybeJsonObject(obj.payload.arguments ?? obj.payload.input);
            latestToolProgress = formatToolCallProgress(obj.payload.name, args);
            break;
          }
          if (!latestReasoningProgress) {
            if (obj.type === 'event_msg' && obj.payload?.type === 'agent_reasoning') {
              const cleaned = cleanSingleLineText(String(obj.payload.text ?? obj.payload.message ?? ''), 110);
              if (cleaned) latestReasoningProgress = `思考中：${cleaned}`;
            } else if (obj.type === 'response_item' && obj.payload?.type === 'reasoning') {
              const sum = obj.payload.summary;
              const sumText =
                typeof sum === 'string'
                  ? sum
                  : Array.isArray(sum)
                    ? sum.map((s) => s?.text ?? '').join(' ')
                    : '';
              const cleaned = cleanSingleLineText(sumText, 110);
              latestReasoningProgress = cleaned ? `思考中：${cleaned}` : '正在思考并分析中...';
            }
          }
        }

        const currentProgress = latestToolProgress ?? latestReasoningProgress;

        this.cacheReply(file.fp, {
          mtimeMs: file.mtimeMs,
          size: file.size,
          reply,
          latestPrompt,
          lastPromptAtMs,
          hasReplyForLatestPrompt,
          currentProgress,
        });
        return {
          latestReply: reply,
          latestPrompt,
          lastPromptAtMs,
          hasReplyForLatestPrompt,
          currentProgress,
          lastModifiedMs: Math.round(file.mtimeMs),
        };
      }

      return null;
    } catch {
      return null;
    }
  }

  private collectRecentCodexFiles(limit: number): Array<{ fp: string; mtimeMs: number; size: number }> {
    const collected: Array<{ fp: string; mtimeMs: number; size: number }> = [];
    const safeDescDirs = (dir: string): string[] => {
      try {
        return fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
          .reverse();
      } catch {
        return [];
      }
    };

    const years = safeDescDirs(this.codexSessionsDir).slice(0, 2);
    for (const year of years) {
      const yearDir = path.join(this.codexSessionsDir, year);
      const months = safeDescDirs(yearDir).slice(0, 3);
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        const days = safeDescDirs(monthDir).slice(0, 7);
        for (const day of days) {
          const dayDir = path.join(monthDir, day);
          try {
            const entries = fs.readdirSync(dayDir);
            for (const name of entries) {
              if (!name.endsWith('.jsonl')) continue;
              const fp = path.join(dayDir, name);
              try {
                const st = fs.statSync(fp);
                collected.push({ fp, mtimeMs: st.mtimeMs, size: st.size });
              } catch {
                // Ignore
              }
            }
          } catch {
            // Ignore
          }
          if (collected.length >= limit * 2) break;
        }
        if (collected.length >= limit * 2) break;
      }
      if (collected.length >= limit * 2) break;
    }

    return collected.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
  }

  private readCodexSessionCwd(filePath: string, mtimeMs: number): string | null {
    const cached = this.codexMetaCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.cwd;
    }

    try {
      const fd = fs.openSync(filePath, 'r');
      let cwd: string | null = null;
      try {
        const buf = Buffer.allocUnsafe(8192);
        const read = fs.readSync(fd, buf, 0, buf.length, 0);
        const chunk = buf.subarray(0, read).toString('utf8');
        const firstLine = chunk.split('\n')[0]?.trim();
        if (firstLine && firstLine.startsWith('{')) {
          const parsed = JSON.parse(firstLine) as {
            type?: string;
            payload?: { cwd?: string };
          };
          if (parsed.type === 'session_meta' && typeof parsed.payload?.cwd === 'string') {
            cwd = parsed.payload.cwd;
          }
        }
      } finally {
        fs.closeSync(fd);
      }

      if (this.codexMetaCache.size > 256) {
        this.codexMetaCache.clear();
      }
      this.codexMetaCache.set(filePath, { mtimeMs, cwd });
      return cwd;
    } catch {
      return null;
    }
  }

  private cacheReply(filePath: string, entry: FileReplyCacheEntry): void {
    if (this.replyCache.size > 128) {
      this.replyCache.clear();
    }
    this.replyCache.set(filePath, entry);
  }
}

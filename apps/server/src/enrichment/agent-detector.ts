import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind } from '@agent-monitor/shared';
import type { RawTmuxPane } from '../drivers/types.js';

export interface AgentDetectionResult {
  isAgent: boolean;
  agentKind: AgentKind;
  conversationId: string | null;
}

const UUID_CONVERSATION_REGEX =
  /--(?:conversation|resume)(?:=|\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const PRESENCE_LOCK_REGEX =
  /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;

export function extractConversationId(text: string): string | null {
  if (!text) return null;
  const match = text.match(UUID_CONVERSATION_REGEX);
  return match ? match[1].toLowerCase() : null;
}

function readProcCmdline(pid: number): string {
  try {
    const buf = fs.readFileSync(`/proc/${pid}/cmdline`);
    if (buf.length === 0) return '';
    return buf
      .toString('utf8')
      .replace(/\0+/g, ' ')
      .trim();
  } catch {
    return '';
  }
}

function readProcChildren(pid: number): number[] {
  const children: number[] = [];
  try {
    const taskDir = `/proc/${pid}/task`;
    const tasks = fs.readdirSync(taskDir);
    for (const tid of tasks) {
      try {
        const raw = fs.readFileSync(`${taskDir}/${tid}/children`, 'utf8').trim();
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
  maxProcs = 32
): { cmdlines: string[]; presenceConvId: string | null } {
  if (!Number.isFinite(rootPid) || rootPid <= 0) return { cmdlines: [], presenceConvId: null };
  const cmdlines: string[] = [];
  let presenceConvId: string | null = null;
  const visited = new Set<number>();
  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }];

  while (queue.length > 0 && visited.size < maxProcs) {
    const current = queue.shift()!;
    if (visited.has(current.pid)) continue;
    visited.add(current.pid);

    const cmd = readProcCmdline(current.pid);
    if (cmd) cmdlines.push(cmd);

    if (!presenceConvId) {
      try {
        const fds = fs.readdirSync(`/proc/${current.pid}/fd`);
        for (const fd of fds) {
          try {
            const target = fs.readlinkSync(`/proc/${current.pid}/fd/${fd}`);
            const m = target.match(PRESENCE_LOCK_REGEX);
            if (m) {
              presenceConvId = m[1].toLowerCase();
              break;
            }
          } catch {
            // Ignore closed/inaccessible fd
          }
        }
      } catch {
        // Ignore inaccessible /proc/<pid>/fd
      }
    }

    if (current.depth < maxDepth) {
      for (const childPid of readProcChildren(current.pid)) {
        if (!visited.has(childPid)) {
          queue.push({ pid: childPid, depth: current.depth + 1 });
        }
      }
    }
  }

  return { cmdlines, presenceConvId };
}

function classifyFromText(combined: string): AgentKind {
  // Check agy2 before agy!
  if (/(?:^|[\s/\\])agy2(?:\b|[\s.=_-])/i.test(combined)) {
    return 'agy2';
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

export function detectAgent(pane: RawTmuxPane, isLocal: boolean): AgentDetectionResult {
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

  const sources: string[] = [pane.currentCommand, pane.paneTitle];
  let fallbackConvId = extractConversationId(pane.paneTitle);
  let conversationId: string | null = null;

  if (isLocal && pane.pid > 0) {
    const { cmdlines, presenceConvId } = collectProcessTreeInfo(pane.pid);
    for (const cmd of cmdlines) {
      sources.push(cmd);
      if (!fallbackConvId) {
        fallbackConvId = extractConversationId(cmd);
      }
    }
    // Prefer live /presence/<uuid>.lock fd over launch-time --conversation= argv/title,
    // which goes stale whenever the user runs /new or /resume inside an existing agy pane.
    if (presenceConvId) {
      conversationId = presenceConvId;
    }
  }
  if (!conversationId) {
    conversationId = fallbackConvId;
  }

  // Trust explicit non-agy CLI binary names in currentCommand before paneTitle
  // (e.g., opencode whose title mentions "Codex" should stay opencode; agy still checks paneTitle/cmdlines for agy2)
  const cmdKind = classifyFromText(pane.currentCommand);
  const combined = sources.filter(Boolean).join('\n');
  let agentKind: AgentKind =
    cmdKind === 'agy2' ||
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

  return {
    isAgent: agentKind !== 'shell',
    agentKind,
    conversationId,
  };
}

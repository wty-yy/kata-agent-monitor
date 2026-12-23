import fs from 'node:fs';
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

export function detectAgent(pane: RawTmuxPane, isLocal: boolean): AgentDetectionResult {
  const sources: string[] = [pane.currentCommand, pane.paneTitle];
  let conversationId = extractConversationId(pane.paneTitle);

  if (isLocal && pane.pid > 0) {
    const { cmdlines, presenceConvId } = collectProcessTreeInfo(pane.pid);
    for (const cmd of cmdlines) {
      sources.push(cmd);
      if (!conversationId) {
        conversationId = extractConversationId(cmd);
      }
    }
    if (!conversationId && presenceConvId) {
      conversationId = presenceConvId;
    }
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

import { isAgyAgentKind, type AgentKind } from '@agent-monitor/shared';
import type { Locale } from '../i18n';

export interface SlashCommandItem {
  /** Canonical command starting with `/`, e.g. `'/usage'` or `'/swarm board'`. */
  command: string;
  /** Optional parameter hint displayed dimly next to the command. */
  argHint?: string;
  /** Alternative command names without leading `/`. */
  aliases?: readonly string[];
  /** Append a trailing space on selection when the user typically supplies arguments next. */
  appendSpace?: boolean;
  /** Concise Chinese description. */
  zh: string;
  /** Concise English description. */
  en: string;
  /** Lower number ranks higher when match scores tie. */
  priority: number;
}

export interface SlashCommandMatch {
  item: SlashCommandItem;
  score: number;
  /** Character indices in `item.command` (0-based, including leading `/`) to highlight. */
  matchedIndices: number[];
  /** Matched alias (including leading `/`) when ranked primarily via alias. */
  matchedAlias?: string;
}

export interface SlashDraftQuery {
  leadingSpace: string;
  /** Text after `/` (may be empty `''` when the user just typed `/`). */
  query: string;
}

/**
 * Authoritative Antigravity CLI (`agy` / `agy2` / `agy3`) interactive slash commands,
 * ordered with everyday commands first.
 */
export const AGY_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { command: '/usage', aliases: ['quota'], zh: '查看模型配额用量', en: 'Display model quota usage', priority: 1 },
  { command: '/compact', argHint: '[message]', appendSpace: true, zh: '压缩上下文释放窗口', en: 'Compact conversation context', priority: 2 },
  { command: '/swarm', argHint: '<task>', appendSpace: true, zh: '启动多 Agent Swarm 协作', en: 'Run multi-agent swarm', priority: 3 },
  { command: '/swarm board', zh: '全屏打开 Swarm 协作看板', en: 'Open live swarm board', priority: 4 },
  { command: '/goal', argHint: '<objective>', appendSpace: true, zh: '自主推进直到目标验证完成', en: 'Run autonomously until goal complete', priority: 5 },
  { command: '/plan', argHint: '[task]', appendSpace: true, zh: '探索代码并起草实现方案', en: 'Draft an implementation plan', priority: 6 },
  { command: '/model', argHint: '[model]', appendSpace: true, zh: '切换默认推理模型', en: 'Choose reasoning model', priority: 7 },
  { command: '/effort', argHint: '[level]', appendSpace: true, zh: '设置推理思考强度', en: 'Set reasoning effort level', priority: 8 },
  { command: '/clear', aliases: ['new'], zh: '清空终端并开始新对话', en: 'Clear terminal and start new session', priority: 9 },
  { command: '/resume', aliases: ['switch', 'conversation'], zh: '打开历史会话选择器', en: 'Resume a previous conversation', priority: 10 },
  { command: '/context', zh: '查看当前上下文占用可视化', en: 'Inspect context usage', priority: 11 },
  { command: '/diff', zh: '交互式查看代码改动与提交', en: 'Open interactive diff viewer', priority: 12 },
  { command: '/rewind', aliases: ['undo'], zh: '回退对话到上一条消息', en: 'Roll back to a previous message', priority: 13 },
  { command: '/fork', aliases: ['branch'], argHint: '[project]', zh: '从当前对话分叉并行会话', en: 'Branch active conversation', priority: 14 },
  { command: '/btw', argHint: '<query>', appendSpace: true, zh: '后台旁路提问不打断主线', en: 'Ask a background side question', priority: 15 },
  { command: '/schedule', argHint: '<when> <task>', appendSpace: true, zh: '设置定时提醒或循环任务', en: 'Schedule timer or cron task', priority: 16 },
  { command: '/grill-me', argHint: '[task]', appendSpace: true, zh: '逐题访谈对齐设计决策', en: 'Interactive design interview', priority: 17 },
  { command: '/boost', argHint: '<task>', appendSpace: true, zh: '多视角深度思考与严格验证', en: 'Deep multi-agent reasoning loop', priority: 18 },
  { command: '/teamwork', argHint: '<task>', appendSpace: true, zh: '启动多 Agent 团队长任务协同', en: 'Launch collaborative agent team', priority: 19 },
  { command: '/browser', argHint: '<task>', appendSpace: true, zh: '委派浏览器子 Agent 浏览调试', en: 'Delegate browser verification task', priority: 20 },
  { command: '/learn', argHint: '[instruction]', appendSpace: true, zh: '将纠错沉淀为持久化规则/技能', en: 'Persist corrections as rules/skills', priority: 21 },
  { command: '/help', zh: '查看全部命令与快捷键帮助', en: 'Show commands and shortcuts', priority: 22 },
  { command: '/mcp', zh: '管理 MCP 服务器与工具', en: 'Manage MCP servers', priority: 23 },
  { command: '/skills', zh: '浏览或重载 Agent Skills', en: 'Browse or reload Agent Skills', priority: 24 },
  { command: '/agents', zh: '打开 Agent 管理器与子 Agent 监控', en: 'Open Agent Manager panel', priority: 25 },
  { command: '/tasks', zh: '打开后台命令任务日志面板', en: 'Open background Task Manager', priority: 26 },
  { command: '/artifact', zh: '打开 Artifact 审阅面板', en: 'Open Artifact Review panel', priority: 27 },
  { command: '/config', aliases: ['settings'], zh: '打开交互式设置编辑器', en: 'Open Settings Editor', priority: 28 },
  { command: '/permissions', zh: '管理交互式工具权限', en: 'Open tool permissions manager', priority: 29 },
  { command: '/thinking', argHint: '[on|off]', appendSpace: true, zh: '开关实时思考过程展开', en: 'Toggle live thinking display', priority: 30 },
  { command: '/rename', argHint: '<name>', appendSpace: true, zh: '重命名当前会话标题', en: 'Rename active session thread', priority: 31 },
  { command: '/copy', argHint: '[n|btw]', zh: '复制最近一条回复内容', en: 'Copy last agent response', priority: 32 },
  { command: '/add-dir', argHint: '<path>', appendSpace: true, zh: '向工作区添加目录', en: 'Add directory to workspace', priority: 33 },
  { command: '/plugin', aliases: ['plugins'], zh: '打开插件管理器', en: 'Open Plugins Manager', priority: 34 },
  { command: '/hooks', zh: '查看已启用的脚本钩子', en: 'Browse active script hooks', priority: 35 },
  { command: '/projects', zh: '管理本地或远程项目', en: 'Manage local or cloud projects', priority: 36 },
  { command: '/theme', argHint: '[scheme]', zh: '切换终端配色方案', en: 'Switch color scheme', priority: 37 },
  { command: '/statusline', zh: '自定义底部状态栏显示', en: 'Customize status bar', priority: 38 },
  { command: '/keybindings', zh: '打开快捷键编辑器', en: 'Open Keyboard Shortcut Editor', priority: 39 },
  { command: '/credits', zh: '查看 AI 积分余额', en: 'View AI credits balance', priority: 40 },
  { command: '/remote-control', argHint: '[on|off]', zh: '开关终端远程控制', en: 'Toggle Remote Control', priority: 41 },
  { command: '/detach', zh: '分离共享服务并保持后台运行', en: 'Detach from shared CLI server', priority: 42 },
  { command: '/changelog', zh: '查看 CLI 版本更新日志', en: 'View CLI release notes', priority: 43 },
  { command: '/exit', aliases: ['quit'], zh: '退出当前 TUI 会话', en: 'Exit TUI session', priority: 44 },
];

export const CLAUDE_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { command: '/compact', argHint: '[instructions]', appendSpace: true, zh: '压缩对话上下文', en: 'Compact conversation history', priority: 1 },
  { command: '/clear', zh: '清空会话并重新开始', en: 'Clear conversation history', priority: 2 },
  { command: '/model', argHint: '[model]', appendSpace: true, zh: '切换当前 Claude 模型', en: 'Select Claude model', priority: 3 },
  { command: '/usage', zh: '查看套餐与速率限制用量', en: 'Show plan usage limits', priority: 4 },
  { command: '/context', zh: '可视化当前上下文窗口占用', en: 'Visualize current context usage', priority: 5 },
  { command: '/cost', zh: '查看本次会话 Token 费用', en: 'Show token usage and cost', priority: 6 },
  { command: '/resume', zh: '恢复之前的历史会话', en: 'Resume a previous session', priority: 7 },
  { command: '/rewind', zh: '回退代码与对话到检查点', en: 'Rewind code and conversation', priority: 8 },
  { command: '/plan', argHint: '[task]', appendSpace: true, zh: '进入只读规划模式', en: 'Enter plan mode', priority: 9 },
  { command: '/permissions', zh: '查看或修改工具权限规则', en: 'Manage tool permissions', priority: 10 },
  { command: '/mcp', zh: '查看或管理 MCP 服务器', en: 'Manage MCP server connections', priority: 11 },
  { command: '/memory', zh: '编辑 CLAUDE.md 记忆文件', en: 'Edit CLAUDE.md memory files', priority: 12 },
  { command: '/review', zh: '请求代码变更评审', en: 'Request a code review', priority: 13 },
  { command: '/diff', zh: '查看当前 Git 变更差异', en: 'Inspect git changes', priority: 14 },
  { command: '/init', zh: '初始化项目 CLAUDE.md 指南', en: 'Initialize project CLAUDE.md', priority: 15 },
  { command: '/status', zh: '查看版本、模型与连接状态', en: 'Show version and session status', priority: 16 },
  { command: '/tasks', zh: '列出和管理后台任务', en: 'List and manage background tasks', priority: 17 },
  { command: '/agents', zh: '管理自定义子 Agent', en: 'Manage custom subagents', priority: 18 },
  { command: '/config', zh: '打开配置面板', en: 'Open configuration panel', priority: 19 },
  { command: '/hooks', zh: '查看与管理 Hook 钩子', en: 'Manage tool hooks', priority: 20 },
  { command: '/add-dir', argHint: '<path>', appendSpace: true, zh: '添加额外工作目录', en: 'Add additional working directory', priority: 21 },
  { command: '/export', zh: '导出当前会话内容', en: 'Export current conversation', priority: 22 },
  { command: '/doctor', zh: '检查 Claude Code 安装健康度', en: 'Check installation health', priority: 23 },
  { command: '/vim', zh: '切换 Vim 编辑模式', en: 'Toggle Vim keybindings', priority: 24 },
  { command: '/help', zh: '查看全部命令帮助', en: 'Show command help', priority: 25 },
  { command: '/exit', aliases: ['quit'], zh: '退出 Claude Code', en: 'Exit Claude Code', priority: 26 },
];

export const CODEX_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { command: '/model', argHint: '[model]', appendSpace: true, zh: '切换推理模型与思考等级', en: 'Choose model and reasoning effort', priority: 1 },
  { command: '/compact', zh: '总结压缩上下文节省 Token', en: 'Summarize conversation context', priority: 2 },
  { command: '/new', aliases: ['clear'], zh: '开启新对话', en: 'Start a new conversation', priority: 3 },
  { command: '/diff', zh: '查看 Git 变更差异', en: 'Show git diff', priority: 4 },
  { command: '/review', zh: '评审当前工作区改动', en: 'Review working tree changes', priority: 5 },
  { command: '/plan', argHint: '[task]', appendSpace: true, zh: '先规划再执行修改', en: 'Plan before editing', priority: 6 },
  { command: '/approvals', aliases: ['permissions'], zh: '切换命令审批与沙箱模式', en: 'Configure approval & sandbox mode', priority: 7 },
  { command: '/status', zh: '查看当前会话与配置状态', en: 'Show session status', priority: 8 },
  { command: '/usage', zh: '查看当前账号配额用量', en: 'Show quota usage', priority: 9 },
  { command: '/mcp', zh: '查看已连接的 MCP 工具', en: 'List MCP tools', priority: 10 },
  { command: '/resume', zh: '恢复历史会话', en: 'Resume a previous session', priority: 11 },
  { command: '/init', zh: '创建项目 AGENTS.md 指南', en: 'Create AGENTS.md scaffold', priority: 12 },
  { command: '/mention', argHint: '<file>', appendSpace: true, zh: '引用工作区文件', en: 'Attach a file reference', priority: 13 },
  { command: '/help', zh: '查看命令帮助', en: 'Show command help', priority: 14 },
  { command: '/exit', aliases: ['quit'], zh: '退出 Codex CLI', en: 'Exit Codex CLI', priority: 15 },
];

export const GENERIC_AGENT_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { command: '/help', zh: '查看命令帮助', en: 'Show command help', priority: 1 },
  { command: '/compact', zh: '压缩上下文', en: 'Compact context', priority: 2 },
  { command: '/clear', aliases: ['new'], zh: '清空并开启新对话', en: 'Clear and start new chat', priority: 3 },
  { command: '/model', argHint: '[model]', appendSpace: true, zh: '切换模型', en: 'Switch model', priority: 4 },
  { command: '/diff', zh: '查看改动差异', en: 'Show diff', priority: 5 },
  { command: '/undo', aliases: ['rewind'], zh: '撤销上一步修改', en: 'Undo last change', priority: 6 },
  { command: '/usage', zh: '查看配额与用量', en: 'Show usage', priority: 7 },
  { command: '/exit', aliases: ['quit'], zh: '退出当前会话', en: 'Exit session', priority: 8 },
];

export function getSlashCommandsForAgent(
  agentKind?: AgentKind | null,
): readonly SlashCommandItem[] {
  if (agentKind === 'shell') {
    return [];
  }
  if (!agentKind || isAgyAgentKind(agentKind)) {
    return AGY_SLASH_COMMANDS;
  }
  if (agentKind === 'claude') {
    return CLAUDE_SLASH_COMMANDS;
  }
  if (agentKind === 'codex') {
    return CODEX_SLASH_COMMANDS;
  }
  return GENERIC_AGENT_SLASH_COMMANDS;
}

export function getSlashAgentBadgeLabel(
  agentKind?: AgentKind | null,
  agyVariant?: string | null,
): string {
  if (!agentKind || isAgyAgentKind(agentKind)) {
    const cleaned = agyVariant?.trim();
    if (cleaned && /^agy([2-9]|[1-9]\d+)?$/.test(cleaned)) return cleaned;
    return agentKind || 'agy';
  }
  if (agentKind === 'claude') return 'Claude';
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'opencode') return 'OpenCode';
  if (agentKind === 'aider') return 'Aider';
  return 'Agent';
}

/**
 * Extracts an active slash-command query from the mobile composer draft.
 * Returns `null` for normal prose, multi-line text, file paths (`/home/yy`),
 * or after the user finishes a command and starts typing freeform arguments (`/swarm fix bug`).
 */
export function extractSlashDraftQuery(
  draft: string,
  commands: readonly SlashCommandItem[],
): SlashDraftQuery | null {
  if (!draft || commands.length === 0 || draft.includes('\n') || draft.includes('\r')) {
    return null;
  }
  const match = /^(\s*)\/(.*)$/.exec(draft);
  if (!match) return null;
  const leadingSpace = match[1];
  const rest = match[2];

  // A second slash indicates a filesystem path (e.g. `/home/yy/...`), never a slash command.
  if (rest.includes('/')) {
    return null;
  }

  // Single-token prefix (`/`, `/u`, `/sw`, `/grill-m`, `/压缩`)
  if (!/\s/.test(rest)) {
    return { leadingSpace, query: rest };
  }

  // Multi-word command prefix (e.g. `/swarm b` matching `/swarm board`):
  // ONLY stay active when a known multi-word command literally starts with `/${rest}`.
  const normalizedFull = `/${rest.toLowerCase()}`;
  const matchesMultiWord = commands.some(
    (cmd) => cmd.command.includes(' ') && cmd.command.toLowerCase().startsWith(normalizedFull),
  );
  if (matchesMultiWord) {
    return { leadingSpace, query: rest };
  }
  return null;
}

function matchSubsequenceIndices(target: string, query: string): { indices: number[]; score: number } | null {
  let qi = 0;
  const indices: number[] = [];
  let consecutive = 0;
  let boundaryHits = 0;

  for (let ti = 0; ti < target.length && qi < query.length; ti++) {
    if (target[ti] === query[qi]) {
      indices.push(ti);
      if (indices.length > 1 && indices[indices.length - 1] === indices[indices.length - 2] + 1) {
        consecutive += 1;
      }
      if (ti === 0 || target[ti - 1] === '-' || target[ti - 1] === ' ') {
        boundaryHits += 1;
      }
      qi += 1;
    }
  }
  if (qi < query.length) return null;

  const span = indices[indices.length - 1] - indices[0] + 1;
  const gapPenalty = Math.max(0, span - query.length) * 4;
  const lengthPenalty = Math.max(0, target.length - query.length) * 1.5;
  const score = Math.round(
    360 + consecutive * 18 + boundaryHits * 22 - gapPenalty - lengthPenalty,
  );
  return { indices, score: Math.max(300, Math.min(470, score)) };
}

function scoreCommandMatch(
  item: SlashCommandItem,
  rawQuery: string,
  locale: Locale,
): SlashCommandMatch | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return { item, score: 500 - item.priority, matchedIndices: [0] };
  }

  const body = item.command.slice(1).toLowerCase();
  const aliases = item.aliases ?? [];

  // 1. Exact command name match
  if (body === q) {
    const indices = Array.from({ length: item.command.length }, (_, i) => i);
    return { item, score: 1000, matchedIndices: indices };
  }

  // 2. Exact alias match
  for (const alias of aliases) {
    if (alias.toLowerCase() === q) {
      return { item, score: 950, matchedIndices: [0], matchedAlias: `/${alias}` };
    }
  }

  // 3. Direct prefix match on command name
  if (body.startsWith(q)) {
    const indices = [0, ...Array.from({ length: q.length }, (_, i) => i + 1)];
    const score = 860 - Math.min(50, (body.length - q.length) * 2);
    return { item, score, matchedIndices: indices };
  }

  // 4. Prefix match on an alias
  for (const alias of aliases) {
    const low = alias.toLowerCase();
    if (low.startsWith(q)) {
      const score = 770 - Math.min(40, (low.length - q.length) * 2);
      return { item, score, matchedIndices: [0], matchedAlias: `/${alias}` };
    }
  }

  // 5. Word / hyphen segment prefix match (e.g. `me` -> `/grill-me`, `board` -> `/swarm board`)
  const segmentRegex = /[- ]+/g;
  let segMatch: RegExpExecArray | null;
  while ((segMatch = segmentRegex.exec(body)) !== null) {
    const segStart = segMatch.index + segMatch[0].length;
    if (segStart > 0 && segStart < body.length && body.slice(segStart).startsWith(q)) {
      const indices = [0, ...Array.from({ length: q.length }, (_, i) => segStart + i + 1)];
      return { item, score: 680 - Math.min(30, segStart), matchedIndices: indices };
    }
  }

  // 6. Contiguous substring match inside command name
  const subIdx = body.indexOf(q);
  if (subIdx > 0) {
    const indices = [0, ...Array.from({ length: q.length }, (_, i) => subIdx + i + 1)];
    return { item, score: 560 - Math.min(40, subIdx * 3), matchedIndices: indices };
  }

  // 7. Contiguous substring match inside an alias
  for (const alias of aliases) {
    const low = alias.toLowerCase();
    const aIdx = low.indexOf(q);
    if (aIdx > 0) {
      return { item, score: 500 - Math.min(30, aIdx * 3), matchedIndices: [0], matchedAlias: `/${alias}` };
    }
  }

  // 8. Ordered fuzzy subsequence match (e.g. `cmp` -> `/compact`, `usg` -> `/usage`)
  const fuzzy = matchSubsequenceIndices(body, q);
  if (fuzzy) {
    return {
      item,
      score: fuzzy.score,
      matchedIndices: [0, ...fuzzy.indices.map((idx) => idx + 1)],
    };
  }

  // 9. Description keyword match (Chinese or English)
  const isZh = locale === 'zh-CN';
  const primaryDesc = (isZh ? item.zh : item.en).toLowerCase();
  const secondaryDesc = (isZh ? item.en : item.zh).toLowerCase();
  if (primaryDesc.includes(q)) {
    return { item, score: 240, matchedIndices: [0] };
  }
  if (secondaryDesc.includes(q)) {
    return { item, score: 210, matchedIndices: [0] };
  }

  return null;
}

export function matchSlashCommands(
  query: string,
  commands: readonly SlashCommandItem[],
  locale: Locale = 'zh-CN',
): SlashCommandMatch[] {
  const results: SlashCommandMatch[] = [];
  for (const item of commands) {
    const scored = scoreCommandMatch(item, query, locale);
    if (scored) {
      results.push(scored);
    }
  }
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.item.priority - b.item.priority;
  });
  return results;
}

export function applySlashCommandSelection(
  leadingSpace: string,
  item: SlashCommandItem,
): string {
  return `${leadingSpace}${item.command}${item.appendSpace ? ' ' : ''}`;
}

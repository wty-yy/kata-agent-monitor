import path from 'node:path';
import type { GoalProgress, GoalStepItem, GoalWorkMode, LatestReplySummary } from '@agent-monitor/shared';

// Matches CSI, OSC, DCS/APC/PM/SOS, charset selection, and 2-byte ESC sequences
const ANSI_OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_DCS_REGEX = /\x1b[P^_X][\s\S]*?(?:\x1b\\|\x07)/g;
const ANSI_CSI_REGEX = /\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g;
const ANSI_CHARSET_REGEX = /\x1b[()*+\-./][A-Za-z0-9]/g;
const ANSI_SINGLE_REGEX = /\x1b[@-Z\\-_]/g;
// Control chars other than \n (0x0A) and \t (0x09)
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function stripAnsi(input: string): string {
  if (!input) return '';

  const noEsc = input
    .replace(ANSI_OSC_REGEX, '')
    .replace(ANSI_DCS_REGEX, '')
    .replace(ANSI_CSI_REGEX, '')
    .replace(ANSI_CHARSET_REGEX, '')
    .replace(ANSI_SINGLE_REGEX, '')
    .replace(/\r\n/g, '\n');

  // Resolve bare carriage returns (progress bars / spinners rewriting the same line)
  const lines = noEsc.split('\n').map((line) => {
    if (!line.includes('\r')) return line;
    const segments = line.split('\r');
    for (let i = segments.length - 1; i >= 0; i--) {
      if (segments[i].length > 0) return segments[i];
    }
    return '';
  });

  return lines.join('\n').replace(CONTROL_CHARS_REGEX, '');
}

const PURE_BOX_LINE_REGEX = /^[\s─━═┄┅┈┉│┃┌┐└┘├┤┬┴┼╭╮╰╯▀▄█░▒▓\-_=~*·•.+|]+$/;
const PURE_SPINNER_REGEX = /^[\s⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷◐◓◑◒|/\\·•.…]+$/;
const EMPTY_PROMPT_REGEX = /^(?:[❯›>$#%➜λ]+\s*|(?:user|you)@[^\s]+[:\s~/$%#]*)$/i;
const CHROME_FOOTER_PATTERNS: RegExp[] = [
  /^\s*(?:esc(?:ape)?\s+to\s+interrupt|ctrl\+c\s+(?:to\s+)?(?:exit|interrupt|cancel)|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts)/i,
  /^\s*(?:\^C|\^D|\^X)\s+(?:exit|quit|cancel|help)/i,
  /^\s*(?:bypass\s+permissions|auto-accept\s+edits|plan\s+mode|accept\s+edits\s+on)\s*(?:\([^)]*\))?\s*$/i,
  /^\s*\d+(?:\.\d+)?[kKmM]?\s*tokens?\b.*(?:\$|%|\bcontext\b)/i,
  /^\s*context\s+(?:left|remaining|used)\s*[:：]?\s*\d+%/i,
  /^\s*(?:thinking|working|generating|streaming|running|searching|reading)\.{0,3}\s*(?:\(\d+s.*\))?\s*$/i,
  // Codex / Claude / Agy TUI prompt placeholders & bottom chrome bars
  /^\s*[❯›>]\s*(?:ask|type|send|enter)\s+.*\b(?:anything|message|prompt|follow-?up)\b/i,
  /^\s*(?:gpt-|o[134]-|claude-|gemini-|deepseek-|qwen-)\S+\s+.*[·•]\s+(?:~\/|\/)/i,
  /^\s*←\s*for\s+agents\b/i,
  /^\s*browsing\s+transcript\b/i,
  /^\s*(?:esc(?:ape)?\s+to\s+dismiss|press\s+esc\s+to\s+close)\s*$/i,
  /^\s*--\s*(?:INSERT|NORMAL|VISUAL|REPLACE)\s*--(?:\s+.*)?$/i,
  /^\s*worked\s+for\s+\d+[hms](?:\s+\d+[hms])*\s*[•·]/i,
  /^\s*(?:introducing\s+gemini\b|the\s+next\s+evolution\s+of\s+gemini\b)/i,
];

export function isTerminalTranscriptBrowsing(plain: string): boolean {
  if (!plain) return false;
  const normalized = stripAnsi(plain);
  const bottom = normalized
    .split('\n')
    .map((l) => stripSideBoxBorders(l).trim())
    .filter((l) => l.length > 0)
    .slice(-6);
  return bottom.some((l) => /^\s*browsing\s+transcript\b/i.test(l));
}

function stripSideBoxBorders(line: string): string {
  let s = line.trimEnd();
  // Strip outer box-drawing vertical borders if present
  s = s.replace(/^\s*[│┃|]\s?/, '');
  s = s.replace(/\s?[│┃|]\s*$/, '');
  return s.trimEnd();
}

export function cleanTerminalLines(plain: string): string[] {
  const normalized = stripAnsi(plain);
  const rawLines = normalized.split('\n');
  const cleaned: string[] = [];

  for (const raw of rawLines) {
    const line = stripSideBoxBorders(raw).trim();
    if (!line) {
      // Collapse consecutive empty lines
      if (cleaned.length > 0 && cleaned[cleaned.length - 1] !== '') {
        cleaned.push('');
      }
      continue;
    }

    if (PURE_BOX_LINE_REGEX.test(line)) continue;
    if (PURE_SPINNER_REGEX.test(line)) continue;
    if (EMPTY_PROMPT_REGEX.test(line)) continue;
    if (CHROME_FOOTER_PATTERNS.some((re) => re.test(line))) continue;

    cleaned.push(line);
  }

  // Trim leading/trailing empty lines
  while (cleaned.length > 0 && cleaned[0] === '') cleaned.shift();
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') cleaned.pop();

  return cleaned;
}

export function buildCompactPreview(text: string, maxLines = 3, maxChars = 240): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s*>\s+/, '')
        .replace(/^\s*#{1,6}\s+/, '')
        .replace(/^\s*[-*•]\s+/, '• ')
        // Convert Markdown images ![alt](url) -> alt
        .replace(/!\[([^\]]*)\]\((?:[^()\s]+|\([^)]*\))+\)/g, '$1')
        // Convert Markdown links [label](url) -> label (supporting balanced parens in URLs)
        .replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^)]*\))+\)/g, '$1')
        // Convert reference-style links [label][ref] -> label
        .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
        // Strip inline code backticks, bold, italic, and strikethrough markers
        .replace(/`+([^`]+)`+/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/~~([^~]+)~~/g, '$1')
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?;:])/g, '$1$2')
        .replace(/\s{2,}/g, ' ')
        .trim()
    )
    .filter((line) => line.length > 0 && !/^```/.test(line));

  if (lines.length === 0) return '';

  const picked = lines.slice(0, maxLines).join('\n');
  if (picked.length <= maxChars) return picked;
  return picked.slice(0, maxChars - 1).trimEnd() + '…';
}

export function extractTerminalReply(
  plain: string,
  previousPlain?: string | null,
  capturedAt: number = Date.now()
): LatestReplySummary | null {
  const currentLines = cleanTerminalLines(plain);
  if (currentLines.length === 0) return null;

  let focusedLines = currentLines;

  if (previousPlain) {
    const prevLines = cleanTerminalLines(previousPlain);
    if (prevLines.length > 0) {
      // Find the longest matching anchor near the end of previousLines inside currentLines
      const anchorTail = prevLines.slice(-Math.min(5, prevLines.length));
      const anchorKey = anchorTail[anchorTail.length - 1];
      let matchIdx = -1;
      for (let i = currentLines.length - 1; i >= 0; i--) {
        if (currentLines[i] === anchorKey) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx >= 0 && matchIdx < currentLines.length - 1) {
        const diffLines = currentLines.slice(matchIdx + 1).filter((l) => l.length > 0);
        if (diffLines.length > 0) {
          focusedLines = diffLines;
        }
      }
    }
  }

  const tailLines = focusedLines.slice(-60);
  const fullText = tailLines.join('\n').slice(0, 6000);
  const nonEmptyTail = tailLines.filter((l) => l.length > 0);
  if (nonEmptyTail.length === 0) return null;

  // For terminal replies, take up to last 6 non-empty lines and pick the first 3 concise lines
  // (or last 3 if the block is long, since conclusions appear at the bottom of terminal output)
  const previewSource =
    nonEmptyTail.length <= 4 ? nonEmptyTail.join('\n') : nonEmptyTail.slice(-3).join('\n');
  const preview = buildCompactPreview(previewSource, 3, 240);

  return {
    format: 'terminal',
    preview,
    fullText,
    capturedAt,
  };
}

export interface AttentionDetectionResult {
  waiting: boolean;
  hint: string | null;
}

const STREAMING_EXCLUDE_PATTERNS: RegExp[] = [
  /\besc(?:ape)?\s+to\s+interrupt\b/i,
  /\bctrl\+c\s+to\s+interrupt\b/i,
  /\b(?:thinking|generating|streaming|running)\b.*\besc(?:ape)?\s+to\s+(?:cancel|interrupt)\b/i,
  /\bthinking\b.*\besc\b/i,
];

const ATTENTION_PATTERNS: RegExp[] = [
  /do you want to (?:proceed|continue|run|allow|apply|create|edit|execute|overwrite|delete)/i,
  /would you like to (?:proceed|continue|run|allow|apply|create|edit|execute)/i,
  /waiting for (?:your )?(?:approval|confirmation|input|response|permission)/i,
  /\bneeds?\s+(?:your\s+)?(?:approval|confirmation|input)\b/i,
  /\ballow\s+(?:once|always|this|command|tool|edit|all|for this session)\b/i,
  /\bapprove\s+(?:command|action|tool|changes|this|all|execution)\b/i,
  /\baccept\s+edits?\b(?!\s+on\s*\()/i,
  /\[Y\/n\]|\[y\/N\]|\(y\/n\)|\(Y\/n\)|\(y\/N\)|\[yes\/no\]|\(yes\/no\)/i,
  /\bpress\s+enter\s+to\s+(?:confirm|continue|proceed|approve|accept)\b/i,
  /\benter\s+to\s+(?:confirm|select|approve|submit)\b/i,
  /\b(?:select|choose)\s+an?\s+option\b/i,
  /\bconfirmation\s+required\b/i,
  /\b(?:run|execute)\s+this\s+command\?/i,
  /\bgrant\s+permission\b/i,
  /\bpermission\s+(?:required|requested)\b/i,
];

const SHORT_UI_ESC_CANCEL_PATTERN = /^\s*(?:[·•|]\s*)?(?:↑\/↓|enter|tab|space|y\/n).*esc(?:ape)?\s+to\s+cancel\b/i;

export function detectNeedsAttention(plain: string): AttentionDetectionResult {
  const normalized = stripAnsi(plain);
  const nonEmptyLines = normalized
    .split('\n')
    .map((line) => stripSideBoxBorders(line).trim())
    .filter((line) => line.length > 0 && !PURE_BOX_LINE_REGEX.test(line));

  if (nonEmptyLines.length === 0) {
    return { waiting: false, hint: null };
  }

  const bottomLines = nonEmptyLines.slice(-18);

  // Check explicit approval/question patterns (scanning bottom-up for freshest prompt)
  for (let i = bottomLines.length - 1; i >= 0; i--) {
    const line = bottomLines[i];
    if (STREAMING_EXCLUDE_PATTERNS.some((re) => re.test(line))) {
      continue;
    }
    if (line.length <= 120 && SHORT_UI_ESC_CANCEL_PATTERN.test(line)) {
      return { waiting: true, hint: line };
    }
    // Skip long narrative prose paragraphs (> 160 chars) unless they end with a prompt marker
    const isLikelyProse = line.length > 160 && !/[?:]\s*$|\[[Yy]\/[Nn]\]|\([Yy]\/[Nn]\)\s*$/.test(line);
    if (isLikelyProse) continue;

    for (const pattern of ATTENTION_PATTERNS) {
      if (pattern.test(line)) {
        return {
          waiting: true,
          hint: line.slice(0, 140),
        };
      }
    }
  }

  // Check multi-line numbered choice prompt (e.g. "1. Yes" + "2. No" / "2. Yes, always")
  const bottomJoined = bottomLines.join('\n');
  if (
    /(?:^|\n)\s*[❯›>*]?\s*1\.\s*(?:yes|allow|approve|accept)\b/i.test(bottomJoined) &&
    /(?:^|\n)\s*[❯›>*]?\s*2\.\s*(?:yes|no|allow|deny|reject|always|cancel)\b/i.test(bottomJoined)
  ) {
    const questionLine =
      [...bottomLines].reverse().find((l) => /\?$/.test(l) || /1\.\s*(?:yes|allow|approve)/i.test(l)) ??
      'Waiting for selection';
    return {
      waiting: true,
      hint: questionLine.slice(0, 140),
    };
  }

  // Check paired Allow/Deny or Approve/Reject action bar (only on compact UI lines <= 90 chars)
  const shortBottomLines = bottomLines.slice(-10).filter((l) => l.length <= 90);
  const hasAllow = shortBottomLines.some((l) => /\b(?:allow|approve|accept)\b/i.test(l));
  const hasDeny = shortBottomLines.some((l) => /\b(?:deny|reject|decline)\b/i.test(l));
  if (hasAllow && hasDeny) {
    const hintLine =
      [...shortBottomLines].reverse().find((l) => /\b(?:allow|approve|deny|reject)\b/i.test(l)) ??
      'Approval requested';
    return {
      waiting: true,
      hint: hintLine.slice(0, 140),
    };
  }

  return { waiting: false, hint: null };
}

interface ParsedLiveFooter {
  swarmBanner: {
    title: string;
    postCount: number;
    isDone: boolean;
  } | null;
  scheduleInfo: GoalProgress['scheduleInfo'];
  bgTaskHint: string | null;
  agentLineCount: number;
  monitorAgentLineCount: number;
  hasSwarmWorkerAgent: boolean;
  firstAgentHint: string | null;
  footerTaskCount: number;
  footerSubagentCount: number;
}

const FOOTER_STATUS_BAR_LINE_REGEX =
  /^(?:--\s*(?:INSERT|NORMAL|VISUAL|REPLACE)\s*--|\?\s+for\s+shortcuts|esc(?:ape)?\s+to\s+(?:cancel|interrupt|dismiss)|press\s+esc\s+again\b|(?:gemini|claude|gpt-|o[134]-)\b)/i;

const FOOTER_WIDGET_LINE_REGEX =
  /^(?:●\s*(?:Swarm\(|Agent\(|\[\d{2}:\d{2}:\d{2}\])|↓\s*\d+\s+more\b)/i;

function extractLiveFooterLines(plain: string): string[] {
  if (!plain) return [];
  const normalized = stripAnsi(plain);
  const nonEmptyLines = normalized
    .split('\n')
    .map((l) => stripSideBoxBorders(l).trim())
    .filter((l) => l.length > 0);

  if (nonEmptyLines.length === 0) return [];

  const tail = nonEmptyLines.slice(-18);

  // Prefer the bottom input prompt line (`>` / `❯` / `›`) framed by horizontal box dividers.
  let promptIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    if (!/^[>❯›](?:\s|$)/.test(tail[i])) continue;
    const prevIsBox = i > 0 && PURE_BOX_LINE_REGEX.test(tail[i - 1]);
    const nextIsBox = i + 1 < tail.length && PURE_BOX_LINE_REGEX.test(tail[i + 1]);
    if (prevIsBox || nextIsBox) {
      promptIdx = i;
      break;
    }
    if (promptIdx === -1 && /^[>❯›]\s*$/.test(tail[i]) && i >= tail.length - 10) {
      promptIdx = i;
    }
  }

  if (promptIdx >= 0) {
    let startIdx = promptIdx + 1;
    // Skip any multiline user draft lines inside the input box up to its closing horizontal rule
    for (let i = promptIdx + 1; i < tail.length; i++) {
      if (PURE_BOX_LINE_REGEX.test(tail[i])) {
        startIdx = i + 1;
        break;
      }
      if (FOOTER_WIDGET_LINE_REGEX.test(tail[i]) || FOOTER_STATUS_BAR_LINE_REGEX.test(tail[i])) {
        startIdx = i;
        break;
      }
    }
    return tail.slice(startIdx);
  }

  // Fallback when prompt line isn't in capture: walk strictly backward from the very bottom
  // over contiguous TUI chrome/widget lines so conversation prose above can never match.
  const footer: string[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (
      PURE_BOX_LINE_REGEX.test(line) ||
      FOOTER_WIDGET_LINE_REGEX.test(line) ||
      FOOTER_STATUS_BAR_LINE_REGEX.test(line) ||
      /\b[1-9]\d*\s+(?:task\(s\)\s*·\s*\/tasks|subagents?\s*·\s*\/agents)\b/i.test(line)
    ) {
      footer.unshift(line);
    } else {
      break;
    }
  }
  return footer;
}

function parseLiveFooter(plain: string): ParsedLiveFooter {
  const footerLines = extractLiveFooterLines(plain);
  let swarmBanner: ParsedLiveFooter['swarmBanner'] = null;
  let scheduleInfo: GoalProgress['scheduleInfo'] = null;
  let bgTaskHint: string | null = null;
  let agentLineCount = 0;
  let monitorAgentLineCount = 0;
  let hiddenMoreCount = 0;
  let hasSwarmWorkerAgent = false;
  let firstAgentHint: string | null = null;
  let footerTaskCount = 0;
  let footerSubagentCount = 0;

  for (const line of footerLines) {
    if (PURE_BOX_LINE_REGEX.test(line)) continue;

    // 1. Swarm banner: `● Swarm(Title)  Done · 60 posts · ...` or `● Swarm(Title)  worker: ... · 163 posts · ...`
    const swarmMatch =
      line.match(/^●\s*Swarm\((.+?)\)\s{2,}(.+)$/) ??
      line.match(/^●\s*Swarm\(([^)]+)\)\s+(.+)$/);
    if (swarmMatch) {
      const title = swarmMatch[1].trim();
      const rest = swarmMatch[2];
      const isDone = /\bDone\s*·|\[done\]/i.test(rest);
      const postsMatch = rest.match(/(\d+)\s+posts?/i);
      const postCount = postsMatch ? Number.parseInt(postsMatch[1], 10) : 0;
      swarmBanner = { title, postCount, isDone };
      continue;
    }

    // 2. Active timer / cron / background task:
    //    `● [15:06:54] 3h timer running`
    //    `● [17:52:29] cron (every hour) running`
    //    `● [16:02:19] cron (every 2 hours) running`
    const taskMatch = line.match(/^●\s*\[\d{2}:\d{2}:\d{2}\]\s+(.+?)\s+running(?:\s*[….]*)?$/i);
    if (taskMatch) {
      const desc = taskMatch[1].trim();
      const cronMatch = desc.match(/^cron\b(?:\s*\(([^)]+)\))?/i);
      const timerMatch = desc.match(/^((?:\d+\s*[dhms])+)\s+timer\b/i);
      if (cronMatch) {
        const inner = cronMatch[1]?.trim();
        scheduleInfo = {
          kind: 'cron',
          intervalText: inner ? `Cron (${inner})` : 'Cron 定时',
          prompt: desc.slice(0, 120),
          nextWakeAt: null,
        };
      } else if (timerMatch) {
        const dur = timerMatch[1].replace(/\s+/g, '');
        scheduleInfo = {
          kind: 'timer',
          intervalText: `${dur} 定时`,
          prompt: desc.slice(0, 120),
          nextWakeAt: null,
        };
      } else {
        bgTaskHint = line.replace(/^●\s*/, '').slice(0, 90);
      }
      continue;
    }

    // 3. Active subagent / Swarm worker line:
    //    `● Agent(worker: Swarm Worker (monitoring-state-fixer))  Inspect ... · 12s`
    //    Ignore the Swarm stall-monitor (`Swarm Worker (monitor)`), which briefly wakes up
    //    after coordinator posts `[done]` to cancel its stall timer and is NOT active user work.
    const agentMatch = line.match(/^●\s*Agent\((.+)/);
    if (agentMatch) {
      const agentDesc = agentMatch[1];
      if (/\bswarm\s+worker\s*\(\s*monitor\s*\)|^worker:\s*monitor\b/i.test(agentDesc)) {
        monitorAgentLineCount += 1;
        continue;
      }
      agentLineCount += 1;
      if (/swarm\s+worker|worker:/i.test(agentDesc)) {
        hasSwarmWorkerAgent = true;
      }
      if (!firstAgentHint) {
        firstAgentHint = line.replace(/^●\s*/, '').slice(0, 90);
      }
      continue;
    }

    // Overflow counter below `● Agent(...)` lines (`↓ 1 more`)
    const moreMatch = line.match(/^↓\s*(\d+)\s+more\b/i);
    if (moreMatch && agentLineCount > 0) {
      hiddenMoreCount += Number.parseInt(moreMatch[1], 10) || 0;
      continue;
    }

    // 4. Bottom status bar task / subagent counters (`1 task(s) · /tasks`, `3 subagents · /agents`)
    const tasksCountMatch = line.match(/\b([1-9]\d*)\s+task\(s\)\s*·\s*\/tasks\b/i);
    if (tasksCountMatch) {
      footerTaskCount = Math.max(footerTaskCount, Number.parseInt(tasksCountMatch[1], 10) || 0);
    }
    const subagentsCountMatch = line.match(/\b([1-9]\d*)\s+subagents?\s*·\s*\/agents\b/i);
    if (subagentsCountMatch) {
      footerSubagentCount = Math.max(
        footerSubagentCount,
        Number.parseInt(subagentsCountMatch[1], 10) || 0
      );
    }
  }

  if (agentLineCount > 0 && hiddenMoreCount > 0) {
    agentLineCount += hiddenMoreCount;
  }

  let effectiveFooterSubagentCount = Math.max(0, footerSubagentCount - monitorAgentLineCount);
  if (swarmBanner?.isDone && agentLineCount === 0 && effectiveFooterSubagentCount === 1) {
    // Compact terminals may hide the `● Agent(worker: Swarm Worker (monitor))` row while
    // `Swarm(...) Done` is displayed and the unkilled `monitor` briefly cancels its stall timer.
    effectiveFooterSubagentCount = 0;
  }

  return {
    swarmBanner,
    scheduleInfo,
    bgTaskHint,
    agentLineCount,
    monitorAgentLineCount,
    hasSwarmWorkerAgent,
    firstAgentHint,
    footerTaskCount,
    footerSubagentCount: effectiveFooterSubagentCount,
  };
}

/**
 * Returns true when the live TUI footer below the bottom prompt bar explicitly displays
 * a concluded Swarm banner (`● Swarm(...) Done · ...` or `[done]`).
 */
export function isTerminalSwarmBannerDone(plain: string): boolean {
  if (!plain) return false;
  return Boolean(parseLiveFooter(plain).swarmBanner?.isDone);
}

/**
 * Extracts strictly LIVE TUI footer activity (active timer/cron/background task rows,
 * live `N task(s) · /tasks`, active `● Agent(...)` subagent rows, and `N subagents · /agents`)
 * rendered below the bottom input prompt bar.
 *
 * Safe to merge alongside native enrichers: never matches stale scrollback prose above the
 * prompt bar and never triggers on an idle Swarm banner alone (even without `Done ·`).
 */
export function extractTerminalLiveFooterActivity(
  plain: string,
  now: number = Date.now()
): GoalProgress | null {
  const parsed = parseLiveFooter(plain);
  const hasActiveSubagent = parsed.agentLineCount > 0 || parsed.footerSubagentCount > 0;
  const hasActiveTask =
    parsed.scheduleInfo !== null || parsed.bgTaskHint !== null || parsed.footerTaskCount > 0;

  if (!hasActiveSubagent && !hasActiveTask) {
    return null;
  }

  if (hasActiveSubagent) {
    const activeWorkers = Math.max(parsed.agentLineCount, parsed.footerSubagentCount, 1);
    const isSwarm =
      Boolean(parsed.swarmBanner && !parsed.swarmBanner.isDone) || parsed.hasSwarmWorkerAgent;
    const title = parsed.swarmBanner && !parsed.swarmBanner.isDone ? parsed.swarmBanner.title : null;
    const phaseLabel = isSwarm
      ? `Swarm 协作中 · ${activeWorkers} 个活跃成员`
      : `子代理运行中 · ${activeWorkers} 个`;

    return {
      mode: isSwarm ? 'swarm' : 'background',
      active: true,
      goalTitle: title,
      phaseLabel: phaseLabel.slice(0, 120),
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: parsed.firstAgentHint,
      scheduleInfo: parsed.scheduleInfo,
      swarmInfo: isSwarm
        ? {
            title: title || 'Swarm',
            activeWorkers,
            totalWorkers: activeWorkers,
            postCount: parsed.swarmBanner?.postCount ?? 0,
          }
        : null,
      updatedAt: now,
    };
  }

  if (parsed.scheduleInfo) {
    return {
      mode: 'schedule',
      active: true,
      goalTitle: null,
      phaseLabel: `定时监督中 · ${parsed.scheduleInfo.intervalText}`.slice(0, 120),
      steps: [],
      doneSteps: 0,
      totalSteps: 0,
      percent: null,
      currentStep: null,
      scheduleInfo: parsed.scheduleInfo,
      swarmInfo: null,
      updatedAt: now,
    };
  }

  const hint =
    parsed.bgTaskHint ?? `后台任务运行中 · ${parsed.footerTaskCount} 项`;
  return {
    mode: 'background',
    active: true,
    goalTitle: null,
    phaseLabel: (parsed.bgTaskHint ? `后台运行 · ${parsed.bgTaskHint}` : hint).slice(0, 120),
    steps: [],
    doneSteps: 0,
    totalSteps: 0,
    percent: null,
    currentStep: parsed.bgTaskHint,
    scheduleInfo: null,
    swarmInfo: null,
    updatedAt: now,
  };
}

/**
 * Universal tmux capture-based detector for /goal, scheduled monitoring, active swarms,
 * background commands, and checklist progress. Works identically on local and remote SSH hosts.
 */
export function extractTerminalGoalProgress(
  plain: string,
  now: number = Date.now()
): GoalProgress | null {
  if (!plain) return null;
  const normalized = stripAnsi(plain);
  const lines = normalized
    .split('\n')
    .map((l) => stripSideBoxBorders(l).trim())
    .filter((l) => l.length > 0 && !PURE_BOX_LINE_REGEX.test(l));

  if (lines.length === 0) return null;

  const recentLines = lines.slice(-55);
  const bottomLines = lines.slice(-14);
  const joinedRecent = recentLines.join('\n');
  const liveFooter = parseLiveFooter(plain);

  // 1. Active Swarm banner (e.g. "● Swarm(Title) worker-1: ... · 13 posts" without "Done ·")
  //    or live `● Agent(...)` / `N subagents · /agents` footer indicators.
  let swarmInfo: GoalProgress['swarmInfo'] = null;
  let swarmActive = false;
  const liveSubagents = Math.max(liveFooter.agentLineCount, liveFooter.footerSubagentCount);
  if (liveFooter.swarmBanner && !liveFooter.swarmBanner.isDone) {
    swarmActive = true;
    swarmInfo = {
      title: liveFooter.swarmBanner.title,
      activeWorkers: Math.max(liveSubagents, 1),
      totalWorkers: Math.max(liveSubagents, 1),
      postCount: liveFooter.swarmBanner.postCount,
    };
  } else if (liveSubagents > 0 && liveFooter.hasSwarmWorkerAgent) {
    swarmActive = true;
    swarmInfo = {
      title: 'Swarm',
      activeWorkers: liveSubagents,
      totalWorkers: liveSubagents,
      postCount: 0,
    };
  } else if (!liveFooter.swarmBanner) {
    for (let i = bottomLines.length - 1; i >= 0; i--) {
      const line = bottomLines[i];
      const m = line.match(/Swarm\(([^)]+)\)\s+(.+)/);
      if (m) {
        const title = m[1].trim();
        const rest = m[2];
        const isDone = /\bDone\s*·|\[done\]/i.test(rest);
        const postsMatch = rest.match(/(\d+)\s+posts?/i);
        const postCount = postsMatch ? Number.parseInt(postsMatch[1], 10) : 0;
        if (!isDone) {
          swarmActive = true;
          swarmInfo = {
            title,
            activeWorkers: 1,
            totalWorkers: 1,
            postCount,
          };
        }
        break;
      }
    }
  }

  // 2. Active background command / timer / scheduled monitor line near the bottom
  let backgroundActive =
    liveFooter.scheduleInfo !== null ||
    liveFooter.bgTaskHint !== null ||
    liveFooter.footerTaskCount > 0 ||
    liveSubagents > 0;
  let scheduleInfo: GoalProgress['scheduleInfo'] = liveFooter.scheduleInfo;
  let bgHint: string | null =
    liveFooter.bgTaskHint ??
    liveFooter.firstAgentHint ??
    (liveFooter.footerTaskCount > 0 ? `后台任务 · ${liveFooter.footerTaskCount} 项` : null);

  if (!backgroundActive) {
    for (let i = bottomLines.length - 1; i >= 0; i--) {
      const line = bottomLines[i];
      if (/●\s*\[\d{2}:\d{2}:\d{2}\].*\brunning\b/i.test(line)) {
        backgroundActive = true;
        bgHint = line.replace(/^●\s*/, '').slice(0, 90);
        break;
      }
      if (/\b(?:waiting for timer|scheduled|next check|polling every)\b|等待\s*\d+\s*(?:秒|分钟|分|小时).*?(?:检查|复查|轮询|巡检)/i.test(line)) {
        const mInterval = line.match(/(\d+\s*(?:s|sec|min|m|h|秒|分钟|分|小时))/i);
        scheduleInfo = {
          kind: 'timer',
          intervalText: mInterval ? `每 ${mInterval[1]}` : '定时巡检',
          prompt: line.slice(0, 120),
          nextWakeAt: null,
        };
        backgroundActive = true;
        break;
      }
    }
  }

  // 3. Detect explicit /goal prompt in recent scrollback
  let hasGoalPrompt = false;
  let goalTitle: string | null = null;
  for (let i = recentLines.length - 1; i >= 0; i--) {
    const m = recentLines[i].match(/^[❯›>$]\s*\/goal\b\s*(.*)$/i);
    if (m) {
      hasGoalPrompt = true;
      goalTitle = m[1]?.trim() ? m[1].trim().slice(0, 72) : null;
      break;
    }
  }

  // 4. Parse step checklist lines or explicit X/Y step counters
  const steps: GoalStepItem[] = [];
  for (const line of recentLines) {
    if (line.length > 120) continue;
    const doneMatch = line.match(/^(?:[✓✔☑]|\[[xX]\])\s+(.{2,90})$/);
    if (doneMatch) {
      steps.push({ title: doneMatch[1].trim(), status: 'done' });
      continue;
    }
    const activeMatch = line.match(/^(?:[▶⏳⟳]|\[[~*]\])\s+(.{2,90})$/);
    if (activeMatch) {
      steps.push({ title: activeMatch[1].trim(), status: 'in_progress' });
      continue;
    }
    const pendingMatch = line.match(/^(?:[○☐]|\[\s\])\s+(.{2,90})$/);
    if (pendingMatch) {
      steps.push({ title: pendingMatch[1].trim(), status: 'pending' });
    }
  }

  let doneSteps = steps.filter((s) => s.status === 'done').length;
  let totalSteps = steps.length;

  // Fallback to explicit "第 2/5 步" / "Step 2/5" / "[2/5]" pattern if no checklist lines parsed
  if (totalSteps === 0) {
    const stepRatioMatch = joinedRecent.match(/(?:第\s*(\d+)\s*\/\s*(\d+)\s*步|Step\s*(\d+)\s*\/\s*(\d+)|\[(\d+)\/(\d+)\])/i);
    if (stepRatioMatch) {
      const a = Number.parseInt(stepRatioMatch[1] ?? stepRatioMatch[3] ?? stepRatioMatch[5] ?? '0', 10);
      const b = Number.parseInt(stepRatioMatch[2] ?? stepRatioMatch[4] ?? stepRatioMatch[6] ?? '0', 10);
      if (b >= 2 && b <= 30 && a >= 0 && a <= b) {
        doneSteps = a;
        totalSteps = b;
      }
    }
  }

  const hasActiveStreamingLine = bottomLines.some((l) =>
    /(?:^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s+\S|\b(?:Generating|Thinking|Running command)\.{2,3}\b|\besc\s+to\s+cancel\b)/i.test(l)
  );

  const hasUnfinishedSteps =
    steps.some((s) => s.status === 'in_progress' || s.status === 'pending') ||
    (totalSteps > 0 && doneSteps < totalSteps);

  const active =
    swarmActive ||
    Boolean(scheduleInfo) ||
    backgroundActive ||
    (hasGoalPrompt && (hasUnfinishedSteps || hasActiveStreamingLine));

  if (!active && !hasGoalPrompt && totalSteps === 0) {
    return null;
  }

  let mode: GoalWorkMode = 'background';
  if (hasGoalPrompt) mode = 'goal';
  else if (swarmActive) mode = 'swarm';
  else if (totalSteps > 0) mode = 'goal';
  else if (scheduleInfo) mode = 'schedule';

  const currentStep =
    steps.find((s) => s.status === 'in_progress')?.title ??
    steps.find((s) => s.status === 'pending')?.title ??
    bgHint;
  const percent = totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : null;

  let phaseLabel: string;
  if (swarmActive && swarmInfo) {
    phaseLabel = `Swarm 协作中 · ${swarmInfo.postCount} 条动态`;
  } else if (scheduleInfo && totalSteps > 0) {
    phaseLabel = `Goal 巡检 · ${doneSteps}/${totalSteps} 步 · ${scheduleInfo.intervalText}`;
  } else if (scheduleInfo) {
    phaseLabel = `定时监督中 · ${scheduleInfo.intervalText}`;
  } else if (totalSteps > 0 && currentStep) {
    phaseLabel = `${mode === 'goal' ? 'Goal' : '进度'} ${doneSteps}/${totalSteps} 步 · ${currentStep}`;
  } else if (totalSteps > 0) {
    phaseLabel = `${mode === 'goal' ? 'Goal' : '进度'} ${doneSteps}/${totalSteps} 步`;
  } else if (bgHint) {
    phaseLabel = `后台运行 · ${bgHint}`;
  } else {
    phaseLabel = 'Goal 持续监督中';
  }

  return {
    mode,
    active,
    goalTitle: goalTitle ?? swarmInfo?.title ?? null,
    phaseLabel: phaseLabel.slice(0, 120),
    steps,
    doneSteps,
    totalSteps,
    percent,
    currentStep,
    scheduleInfo,
    swarmInfo,
    updatedAt: now,
  };
}

export function cleanSingleLineText(raw: string, maxChars = 180): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const collapsed = raw
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return null;
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

const SYSTEM_WRAPPER_ONLY_PATTERNS: RegExp[] = [
  /<SYSTEM_MESSAGE>/i,
  /<CONTEXT_SUMMARY>/i,
  /^The following is a <SYSTEM_MESSAGE>/i,
  /^\[Message\]\s+timestamp=/i,
  /^\[board\]\s+/i,
  /^<local-command-caveat>/i,
  /^<command-name>/i,
  /^<local-command-stdout>/i,
  /^<environment_context>/i,
  /^<INSTRUCTIONS>/i,
  /^#\s*AGENTS\.md\s+instructions/i,
];

/**
 * Extracts a clean single-line real user prompt from transcript content.
 * - Prefers `<USER_REQUEST>...</USER_REQUEST>` when present.
 * - Ignores purely system/context wrapper messages that lack `<USER_REQUEST>`.
 */
/**
 * Extracts the raw (multiline-preserving) human user request text from a transcript
 * USER_INPUT entry, stripping `feishu-agent` bridge system wrappers
 * (`<<<BEGIN_USER_REQUEST>>> ... <<<END_USER_REQUEST>>>`) and `<USER_REQUEST>` /
 * `<ADDITIONAL_METADATA>` tags.
 */
export function extractRawUserPromptText(rawContent: unknown): string | null {
  let raw = '';
  if (typeof rawContent === 'string') {
    raw = rawContent;
  } else if (Array.isArray(rawContent)) {
    raw = rawContent
      .filter((blk): blk is { type?: string; text?: string } => Boolean(blk && typeof blk === 'object'))
      .filter((blk) => blk.type !== 'tool_result' && typeof blk.text === 'string')
      .map((blk) => blk.text!.trim())
      .filter(Boolean)
      .join('\n');
  } else {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 0. Explicit feishu-agent delimited user request always wins (strips bridge system prompt wrapper)
  const feishuMatches = [
    ...trimmed.matchAll(/<<<BEGIN_USER_REQUEST>>>([\s\S]*?)<<<END_USER_REQUEST>>>/g),
  ];
  if (feishuMatches.length > 0) {
    const latestFeishu = feishuMatches[feishuMatches.length - 1][1].trim();
    if (latestFeishu) return latestFeishu;
  }

  // 1. Explicit <USER_REQUEST>...</USER_REQUEST> always wins
  const userReqMatches = [...trimmed.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (userReqMatches.length > 0) {
    const latestReq = userReqMatches[userReqMatches.length - 1][1].trim();
    if (latestReq) {
      const innerFeishu = [
        ...latestReq.matchAll(/<<<BEGIN_USER_REQUEST>>>([\s\S]*?)<<<END_USER_REQUEST>>>/g),
      ];
      if (innerFeishu.length > 0) {
        const innerText = innerFeishu[innerFeishu.length - 1][1].trim();
        if (innerText) return innerText;
      }
      return latestReq;
    }
  }

  // 2. Ignore system-only / context-summary / CLI caveat wrappers without <USER_REQUEST>
  if (SYSTEM_WRAPPER_ONLY_PATTERNS.some((re) => re.test(trimmed))) {
    return null;
  }

  // 3. Strip trailing metadata blocks if any
  const stripped = trimmed
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, '')
    .trim();

  return stripped || null;
}

export function extractRealUserPrompt(rawContent: unknown, maxChars = 180): string | null {
  const text = extractRawUserPromptText(rawContent);
  if (!text) return null;
  return cleanSingleLineText(text, maxChars);
}

function unquoteArgValue(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim() || null;
    } catch {
      // fall through
    }
  }
  return trimmed;
}

function pickToolArgString(args: Record<string, unknown> | null, keys: string[]): string | null {
  if (!args) return null;
  for (const k of keys) {
    if (k in args) {
      const v = unquoteArgValue(args[k]);
      if (v) return v;
    }
  }
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(args)) {
    lowerMap.set(k.toLowerCase(), v);
  }
  for (const k of keys) {
    const v = unquoteArgValue(lowerMap.get(k.toLowerCase()));
    if (v) return v;
  }
  return null;
}

function shortSnippet(text: string, maxChars = 90): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractPathBasename(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = path.posix.basename(cleaned);
  return base || cleaned;
}

/**
 * Formats a native agent tool call into a concise, human-readable Chinese progress string.
 */
export function formatToolCallProgress(
  toolName: string,
  args: Record<string, unknown> | null
): string {
  const name = toolName.trim();
  const lower = name.toLowerCase();

  if (
    lower === 'run_command' ||
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'exec_command' ||
    lower === 'terminal'
  ) {
    const label = pickToolArgString(args, ['toolSummary', 'description', 'CommandLine', 'command', 'cmd']);
    return label ? `正在执行：${shortSnippet(label, 96)}` : '正在执行命令';
  }

  if (
    lower === 'edit_file' ||
    lower === 'write_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'write_to_file' ||
    lower === 'edit' ||
    lower === 'write' ||
    lower === 'multiedit' ||
    lower === 'apply_patch'
  ) {
    const filePath = pickToolArgString(args, ['Path', 'path', 'TargetFile', 'file_path', 'filePath', 'filename']);
    return filePath ? `正在修改 ${extractPathBasename(filePath)}` : '正在修改文件';
  }

  if (
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'read' ||
    lower === 'view_file_outline' ||
    lower === 'view_code_item'
  ) {
    const filePath = pickToolArgString(args, ['Path', 'path', 'AbsolutePath', 'file_path', 'filePath', 'filename']);
    return filePath ? `正在查看 ${extractPathBasename(filePath)}` : '正在查看文件';
  }

  if (lower === 'swarm') {
    const target = pickToolArgString(args, ['name', 'title', 'action']);
    return target ? `Swarm 调度：${shortSnippet(target, 80)}` : 'Swarm 调度中';
  }

  if (lower === 'swarm_wait') {
    return '等待 Swarm 成员回报中...';
  }

  if (lower === 'post_message') {
    return '正在同步 Swarm 协作进展';
  }

  if (lower === 'read_board') {
    return '正在查看 Swarm 讨论板';
  }

  if (lower === 'invoke_subagent' || lower === 'task' || lower === 'agent') {
    const role = pickToolArgString(args, ['Role', 'role', 'subagent_type', 'description', 'Name', 'name']);
    return role ? `子代理运行中：${shortSnippet(role, 80)}` : '子代理运行中';
  }

  if (
    lower === 'ask_question' ||
    lower === 'ask_user' ||
    lower === 'ask_user_question' ||
    lower === 'request_user_input' ||
    lower === 'notify_user'
  ) {
    let q = pickToolArgString(args, ['question', 'prompt', 'message', 'title']);
    if (!q && args && Array.isArray(args.questions) && args.questions.length > 0) {
      const first = args.questions[0] as Record<string, unknown> | undefined;
      if (first && typeof first === 'object') {
        q = pickToolArgString(first, ['question', 'prompt', 'title']);
      }
    }
    return q ? `等待确认：${shortSnippet(q, 90)}` : '等待用户确认';
  }

  if (
    lower === 'search_web' ||
    lower === 'grep_search' ||
    lower === 'find_by_name' ||
    lower === 'grep' ||
    lower === 'glob' ||
    lower === 'websearch' ||
    lower === 'web_search' ||
    lower === 'webfetch' ||
    lower === 'read_url_content'
  ) {
    const query = pickToolArgString(args, ['query', 'Query', 'pattern', 'Pattern', 'url', 'Url', 'SearchPath']);
    return query ? `正在检索：${shortSnippet(query, 90)}` : '正在检索信息';
  }

  if (lower === 'update_steps' && args && 'steps' in args) {
    let rawSteps: unknown = args.steps;
    if (typeof rawSteps === 'string') {
      try {
        rawSteps = JSON.parse(rawSteps);
      } catch {
        rawSteps = null;
      }
    }
    if (Array.isArray(rawSteps)) {
      const active = rawSteps.find(
        (s) => s && typeof s === 'object' && String((s as Record<string, unknown>).status).toLowerCase() === 'in_progress'
      ) as Record<string, unknown> | undefined;
      const title = active && typeof active.title === 'string' ? active.title.trim() : '';
      if (title) {
        return `正在推进：${shortSnippet(title, 88)}`;
      }
    }
    return '正在更新任务步骤';
  }

  if (lower === 'schedule') {
    const prompt = pickToolArgString(args, ['Prompt', 'prompt']);
    return prompt ? `正在安排定时巡检：${shortSnippet(prompt, 72)}` : '正在安排定时巡检';
  }

  if (lower === 'manage_task') {
    const action = pickToolArgString(args, ['Action', 'action']);
    return action ? `正在检查后台任务 (${action})` : '正在检查后台任务';
  }

  return `正在调用 ${name}`;
}

const PROGRESS_CHROME_PATTERNS: RegExp[] = [
  /^\s*(?:esc(?:ape)?\s+to\s+interrupt|ctrl\+c\s+(?:to\s+)?(?:exit|interrupt|cancel)|shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts)/i,
  /^\s*(?:\^C|\^D|\^X)\s+(?:exit|quit|cancel|help)/i,
  /^\s*(?:bypass\s+permissions|auto-accept\s+edits|plan\s+mode|accept\s+edits\s+on)\s*(?:\([^)]*\))?\s*$/i,
  /^\s*\d+(?:\.\d+)?[kKmM]?\s*tokens?\b.*(?:\$|%|\bcontext\b)/i,
  /^\s*context\s+(?:left|remaining|used)\s*[:：]?\s*\d+%/i,
  /^\s*--\s*(?:INSERT|NORMAL|VISUAL|REPLACE)\s*--(?:\s+.*)?$/i,
  /^\s*(?:alt\+[a-z]\s+\S+(?:\s*[·|]\s*)?)+$/i,
  /^\s*(?:gpt-|o[134]-|claude-|gemini-|deepseek-|qwen-)\S+\s+.*[·•]\s+(?:~\/|\/)/i,
  /^\s*←\s*for\s+agents\b/i,
  /^\s*browsing\s+transcript\b/i,
  /^\s*(?:esc(?:ape)?\s+to\s+dismiss|press\s+esc\s+to\s+close)\s*$/i,
];

const PROMPT_PLACEHOLDER_PATTERNS: RegExp[] = [
  /^(?:type|ask|send|enter|press)\b.*(?:message|prompt|follow-?up|anything|confirm|submit|continue|shortcut)/i,
  /^(?:--?\s*(?:INSERT|NORMAL|VISUAL)\s*--?|\?\s*for\s+shortcuts|esc\s+to\s+(?:cancel|interrupt)|shift\+tab|alt\+[a-z]|ctrl\+[a-z])/i,
  /^\d+\.\s*(?:yes|no|allow|deny|approve|reject|cancel|always)\b/i,
  /^try\s+["'`]/i,
  /^\/\s*$/,
];

const ACTIVE_PROGRESS_LINE_REGEX =
  /^(?:[•·●⏺▶⏳⟳⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s*\S|(?:Ran|Used|Explored|Read|Edited|Updated|Created|Running|Thinking|Working|Generating|Streaming|Searching|Checking|Waiting|Building|Testing|Installing)\b|Swarm\(|(?:正在|等待|执行中|处理中|思考中|检索中|分析中))/i;

function cleanProgressLine(line: string): string {
  return line
    .replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s*/, '')
    .replace(/\s*\((?:[^)]*?\s*[·|]\s*)?esc(?:ape)?\s+to\s+(?:interrupt|cancel)[^)]*\)/gi, (match) => {
      const prefix = match.match(/^\s*\(([^)·|]+?)\s*[·|]\s*esc/i)?.[1]?.trim();
      return prefix ? ` (${prefix})` : '';
    })
    .replace(/(?:\s*[·|]\s*)?(?:esc(?:ape)?\s+to\s+(?:interrupt|cancel)|alt\+[a-z]\s+\S+(?:\s*[·|]\s*alt\+[a-z]\s+\S+)*).*$/i, '')
    .replace(/\s*\(\s*\)\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export interface TerminalPromptAndProgress {
  latestPrompt: string | null;
  currentProgress: string | null;
}

/**
 * Extracts the latest user prompt line (`❯ ...` / `› ...` / `> ...`) and active live progress
 * lines below it (`• Ran ...`, `• Used ...`, `• Explored ...`, spinner/progress lines, or last 2
 * meaningful lines) from plain tmux capture text.
 */
export function extractTerminalPromptAndProgress(plainCapture: string): TerminalPromptAndProgress {
  if (!plainCapture) {
    return { latestPrompt: null, currentProgress: null };
  }

  const normalized = stripAnsi(plainCapture);
  const lines = normalized
    .split('\n')
    .map((raw) => stripSideBoxBorders(raw).trim())
    .filter((line) => line.length > 0 && !PURE_BOX_LINE_REGEX.test(line) && !PURE_SPINNER_REGEX.test(line));

  if (lines.length === 0) {
    return { latestPrompt: null, currentProgress: null };
  }

  const recentLines = lines.slice(-120);

  let lastPromptIdx = -1;
  let latestPrompt: string | null = null;
  for (let i = recentLines.length - 1; i >= 0; i--) {
    const line = recentLines[i];
    if (EMPTY_PROMPT_REGEX.test(line)) continue;
    const match = line.match(/^[❯›>]\s+(.+)$/);
    if (!match) continue;
    const candidate = match[1].trim();
    if (!candidate) continue;
    if (PROMPT_PLACEHOLDER_PATTERNS.some((re) => re.test(candidate))) continue;
    if (PROGRESS_CHROME_PATTERNS.some((re) => re.test(candidate))) continue;
    const cleaned = cleanSingleLineText(candidate, 180);
    if (cleaned) {
      lastPromptIdx = i;
      latestPrompt = cleaned;
      break;
    }
  }

  const candidateWindow = lastPromptIdx >= 0 ? recentLines.slice(lastPromptIdx + 1) : recentLines.slice(-20);
  const meaningful = candidateWindow.filter(
    (line) => !EMPTY_PROMPT_REGEX.test(line) && !PROGRESS_CHROME_PATTERNS.some((re) => re.test(line))
  );

  let currentProgress: string | null = null;
  if (meaningful.length > 0) {
    const explicitProgress: string[] = [];
    for (const line of meaningful) {
      if (!ACTIVE_PROGRESS_LINE_REGEX.test(line)) continue;
      // Ignore completed Swarm footer banners (`Done ·` / `[done]`)
      if (/Swarm\([^)]+\)/i.test(line) && /\bDone\s*·|\[done\]/i.test(line)) continue;
      const cleaned = cleanProgressLine(line);
      if (cleaned && explicitProgress[explicitProgress.length - 1] !== cleaned) {
        explicitProgress.push(cleaned);
      }
    }

    if (explicitProgress.length > 0) {
      const picked = explicitProgress.slice(-2).join('\n');
      currentProgress = picked.length <= 200 ? picked : `${picked.slice(0, 199).trimEnd()}…`;
    } else {
      const fallbackLines = meaningful
        .map((line) => cleanProgressLine(line))
        .filter((line) => line.length > 0)
        .slice(-2);
      if (fallbackLines.length > 0) {
        const preview = buildCompactPreview(fallbackLines.join('\n'), 2, 200);
        currentProgress = preview || null;
      }
    }
  }

  return { latestPrompt, currentProgress };
}

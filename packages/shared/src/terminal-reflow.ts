const ANSI_TOKEN_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

const PURE_RULE_RE = /^[\s─━═┄┅┈┉\-_=~•·]+$/;
const RULE_CHAR_RE = /[─━═┄┅┈┉\-_=~]/g;
const COMPOSER_PROMPT_PREFIX_RE = /^(\s{0,2}(?:[│┃║|]\s*)?[❯›>➜λ]\s+)/;
const STATUS_FOOTER_HINT_RE =
  /(?:--\s*(?:INSERT(?:\s*\([^)]*\))?|NORMAL|VISUAL(?:\s+(?:LINE|BLOCK))?|V-LINE|V-BLOCK|(?:V-)?REPLACE|SELECT|COMMAND)\s*--|^\s*(?:INSERT|NORMAL|VISUAL|REPLACE)\s*[│|]|\?\s+for\s+shortcuts|\besc(?:ape)?\s+(?:to\s+)?(?:interrupt|cancel|close|dismiss|go\s+back|back|exit)\b|(?:↑\/↓|▲\/▼)\s+(?:scroll|navigate|move|select)\b|shift\+tab\s+to\s+cycle|ctrl\+[a-z]\s+to\b)/i;

const BODY_CODE_FENCE_RE = /^\s*(?:```|~~~)/;
const BODY_TABLE_CANDIDATE_RE = /[│┃║┌┬┐├┼┤└┴┘╭╮╰╯╔╦╗╠╬╣╚╩╝]/;
const BODY_PIPE_TABLE_RE = /^\s*(?:\|.*\|.*|:?-{2,}:?\s*\|)/;
const BODY_DIFF_OR_PROMPT_RE =
  /^(?:\s*(?:[❯›>➜λ]\s|[❯›>➜λ]$|\$\s|@@\s|diff --git |index [0-9a-f]{4,}\.\.[0-9a-f]{4,}|#{1,6}\s|\+|-(?!\s)|\d+\s+[+-](?:\s|$))|(?:\+\+\+|---)(?:\s|$)|-)/;
const BODY_USER_PROMPT_STARTER_RE = /^([❯›>] +)(?=\S)/;
const BODY_TUI_STATUS_RE =
  /^\s*(?:[●○✓✗✕✖✔▸▾►▼▶◁▷◆◇■□▪▫★☆⏳⚡🔧🔍📋📌📎⎿└├╰┃│║]|…\s*\d+\s+more\s+actions?\b|Thought for\b|Run \/swarm board\b|\(\d+[–-]\d+\s+of\s+\d+\s+lines\)|[↓↑▼▲]\s*\d+\s+lines?\b)/i;
const BODY_LIST_ITEM_MARKER_RE =
  /^(?:(?:[•◦‣⁃]|[-*])\s+(?:\[[ xX]\]\s+)?|\d{1,3}[.)]\s+|\d{1,3}、|\(\d{1,3}\)\s+|（\d{1,3}）\s*|[一二三四五六七八九十百]+、|\[[ xX]\]\s+)/;
const BODY_STRUCTURED_RECORD_CASE_RE =
  /^(?:\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}|\d{2}:\d{2}:\d{2}|\[[A-Za-z0-9_.:\/-]{1,24}\]\s|[A-Za-z0-9_./-]+:\d+(?::\d+)?:|(?:[A-Z]{2,}[A-Za-z0-9_-]*|[A-Za-z][A-Za-z0-9_-]*\d+):\s)/;
const BODY_STRUCTURED_RECORD_ICASE_RE =
  /^(?:Line|Row|Item|Step|Task|Case|Test|Phase|Stage|Epoch|Iter)\s+#?\d+[:.)]\s/i;
const BODY_RIGHT_SCROLLBAR_RE = /\s{2,}[█▓▒░▎▍▌▋▊▉▐╽╿╷╵]+$/;

const TABLE_RULE_CHARS_RE = /^[\s─━═┌┬┐├┼┤└┴┘╭╮╰╯╔╦╗╠╬╣╚╩╝]+$/;
const TABLE_JUNCTION_RE = /[┼┬┴╬╦╩]/;
const TABLE_VBAR_SET = new Set(['│', '┃', '║']);
const TABLE_LEFT_BORDER_SET = new Set(['┌', '├', '└', '╭', '╰', '╔', '╠', '╚']);
const TABLE_RIGHT_BORDER_SET = new Set(['┐', '┤', '┘', '╮', '╯', '╗', '╣', '╝']);

export interface VisualRowSegment {
  /** Starting visual column on this rendered row (inclusive, 0-indexed). */
  visualStartCol: number;
  /** Ending visual column on this rendered row (exclusive, 0-indexed). */
  visualEndCol: number;
  /** Original logical line index in the input lines array (or raw remote screen row). */
  logicalLine: number;
  /** Starting logical column on `logicalLine` corresponding to `visualStartCol`. */
  logicalStartCol: number;
}

export interface VisualRowMapping {
  logicalLine: number;
  colOffset: number;
  /** True when this visual row is a soft-wrap continuation of the preceding visual row (never set on reflowed table rows). */
  softWrapped?: boolean;
  /**
   * Optional fine-grained column mapping when a single visual row spans characters joined
   * across multiple soft-wrapped raw logical lines (e.g., TUI composer input reflow).
   */
  segments?: VisualRowSegment[];
}

export interface AdaptAnsiLinesOptions {
  /** Optional raw remote pane width in columns used to unwrap soft-wrapped composer input. */
  sourceWidth?: number | null;
}

export interface ReflowSelectionBufferLine {
  readonly isWrapped: boolean;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface ReflowSelectionBuffer {
  readonly length: number;
  getLine(y: number): ReflowSelectionBufferLine | undefined;
}

export interface ReflowSelectionPosition {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

export interface AdaptedTerminalLines {
  lines: string[];
  totalVisualRows: number;
  cursorVisualRow: number;
  cursorVisualCol: number;
  visualRowMap: VisualRowMapping[];
}

type AnsiToken =
  | { kind: 'esc'; raw: string }
  | { kind: 'char'; raw: string; width: number };

/**
 * Estimates terminal display cell width (0, 1, or 2) for a Unicode code point,
 * matching xterm.js East Asian Wide / Fullwidth & emoji cell behavior.
 */
export function getCharDisplayWidth(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Zero-width combining marks, variation selectors, ZWJ/ZWS
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff
  ) {
    return 0;
  }
  // East Asian Wide / Fullwidth / CJK / Hangul / Wide Emoji
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    cp === 0x26a1 ||
    cp === 0x2705 ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x2b50 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

const SGR_ESC_RE = /^\x1b\[([0-9:;]*)m$/;
const INLINE_SGR_RE = /\x1b\[([0-9:;]*)m/g;

interface SgrState {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  /** null = off, '4' = standard underline, '4:x' = styled underline, '21' = double underline */
  underline: string | null;
  /** null = off, '5' = slow blink, '6' = rapid blink */
  blink: string | null;
  inverse: boolean;
  hidden: boolean;
  strike: boolean;
  fg: string | null;
  bg: string | null;
  ucolor: string | null;
}

function createDefaultSgrState(): SgrState {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: null,
    blink: null,
    inverse: false,
    hidden: false,
    strike: false,
    fg: null,
    bg: null,
    ucolor: null,
  };
}

function resetSgrState(state: SgrState): void {
  state.bold = false;
  state.dim = false;
  state.italic = false;
  state.underline = null;
  state.blink = null;
  state.inverse = false;
  state.hidden = false;
  state.strike = false;
  state.fg = null;
  state.bg = null;
  state.ucolor = null;
}

function isDefaultSgrState(state: SgrState): boolean {
  return (
    !state.bold &&
    !state.dim &&
    !state.italic &&
    state.underline === null &&
    state.blink === null &&
    !state.inverse &&
    !state.hidden &&
    !state.strike &&
    state.fg === null &&
    state.bg === null &&
    state.ucolor === null
  );
}

function applySgrParams(state: SgrState, paramsStr: string): void {
  if (paramsStr === '') {
    resetSgrState(state);
    return;
  }
  const parts = paramsStr.split(';');
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i];
    if (raw === '') {
      resetSgrState(state);
      continue;
    }
    if (raw.includes(':')) {
      const sub = raw.split(':');
      const main = Number.parseInt(sub[0] || '0', 10);
      if (main === 4) {
        if (sub.length === 1 || sub[1] === '') {
          state.underline = '4';
        } else {
          const style = Number.parseInt(sub[1], 10);
          state.underline = Number.isNaN(style) || style === 0 ? null : `4:${style}`;
        }
      } else if (main === 38) {
        if (sub.length >= 2) {
          state.fg = raw;
        }
      } else if (main === 48) {
        if (sub.length >= 2) {
          state.bg = raw;
        }
      } else if (main === 58) {
        if (sub.length >= 2) {
          state.ucolor = raw;
        }
      } else if (main === 0) {
        resetSgrState(state);
      }
      continue;
    }

    const code = Number.parseInt(raw, 10);
    if (Number.isNaN(code)) continue;

    switch (code) {
      case 0:
        resetSgrState(state);
        break;
      case 1:
        state.bold = true;
        break;
      case 2:
        state.dim = true;
        break;
      case 3:
        state.italic = true;
        break;
      case 4:
        state.underline = '4';
        break;
      case 5:
        state.blink = '5';
        break;
      case 6:
        state.blink = '6';
        break;
      case 7:
        state.inverse = true;
        break;
      case 8:
        state.hidden = true;
        break;
      case 9:
        state.strike = true;
        break;
      case 21:
        state.underline = '21';
        break;
      case 22:
        state.bold = false;
        state.dim = false;
        break;
      case 23:
        state.italic = false;
        break;
      case 24:
        state.underline = null;
        break;
      case 25:
        state.blink = null;
        break;
      case 27:
        state.inverse = false;
        break;
      case 28:
        state.hidden = false;
        break;
      case 29:
        state.strike = false;
        break;
      case 39:
        state.fg = null;
        break;
      case 49:
        state.bg = null;
        break;
      case 59:
        state.ucolor = null;
        break;
      case 38:
      case 48:
      case 58: {
        const modeRaw = parts[i + 1];
        if (modeRaw === undefined) break;
        const mode = Number.parseInt(modeRaw || '0', 10);
        let serialized: string | null = null;
        if (mode === 5) {
          if (i + 2 < parts.length) {
            const n = parts[i + 2] === '' ? 0 : Number.parseInt(parts[i + 2], 10);
            if (!Number.isNaN(n)) {
              serialized = `${code};5;${n}`;
            }
            i += 2;
          } else {
            i = parts.length - 1;
          }
        } else if (mode === 2) {
          if (i + 4 < parts.length) {
            const r = parts[i + 2] === '' ? 0 : Number.parseInt(parts[i + 2], 10);
            const g = parts[i + 3] === '' ? 0 : Number.parseInt(parts[i + 3], 10);
            const b = parts[i + 4] === '' ? 0 : Number.parseInt(parts[i + 4], 10);
            if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
              serialized = `${code};2;${r};${g};${b}`;
            }
            i += 4;
          } else {
            i = parts.length - 1;
          }
        }
        if (serialized !== null) {
          if (code === 38) state.fg = serialized;
          else if (code === 48) state.bg = serialized;
          else state.ucolor = serialized;
        }
        break;
      }
      default:
        if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
          state.fg = String(code);
        } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
          state.bg = String(code);
        }
        break;
    }
  }
}

function serializeSgrState(state: SgrState): string {
  if (isDefaultSgrState(state)) return '';
  const codes: string[] = [];
  if (state.bold) codes.push('1');
  if (state.dim) codes.push('2');
  if (state.italic) codes.push('3');
  if (state.underline !== null) codes.push(state.underline);
  if (state.blink !== null) codes.push(state.blink);
  if (state.inverse) codes.push('7');
  if (state.hidden) codes.push('8');
  if (state.strike) codes.push('9');
  if (state.fg !== null) codes.push(state.fg);
  if (state.bg !== null) codes.push(state.bg);
  if (state.ucolor !== null) codes.push(state.ucolor);
  return codes.length > 0 ? `\x1b[${codes.join(';')}m` : '';
}

function isSgrCode(esc: string): boolean {
  return SGR_ESC_RE.test(esc);
}

function updateSgrState(current: string, esc: string): string {
  const escMatch = SGR_ESC_RE.exec(esc);
  if (!escMatch) return current;
  const state = createDefaultSgrState();
  if (current) {
    const curMatch = SGR_ESC_RE.exec(current);
    if (curMatch) {
      applySgrParams(state, curMatch[1]);
    } else {
      INLINE_SGR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = INLINE_SGR_RE.exec(current)) !== null) {
        applySgrParams(state, m[1]);
      }
    }
  }
  applySgrParams(state, escMatch[1]);
  return serializeSgrState(state);
}

/**
 * Propagates carried-over ANSI SGR attributes across line breaks so each line is
 * 100% SGR-self-contained and strictly idempotent.
 *
 * `tmux capture-pane -e -p` maintains a single persistent SGR state across rows and omits
 * redundant leading SGR sequences on row `y+1` when attributes match row `y`. Splitting on
 * `\n` without propagation drops carried attributes when rows are later rendered with per-row
 * `\x1b[0m` resets or reflowed independently.
 */
export function propagateCrossLineSgr(lines: readonly string[]): string[] {
  const out: string[] = new Array(lines.length);
  const carried = createDefaultSgrState();
  const leadingSgrRe = /\x1b\[([0-9:;]*)m/y;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Preserve empty lines untouched while keeping carried state intact across blank rows
    if (line === '') {
      out[i] = '';
      continue;
    }

    const carriedWasDefault = isDefaultSgrState(carried);
    const hasCsi = line.includes('\x1b[');
    // Fast path: default carried state and no CSI sequences on this line
    if (carriedWasDefault && !hasCsi) {
      out[i] = line;
      continue;
    }

    // Fold any leading SGR-only escape sequences at col 0 into carriedState
    let pos = 0;
    if (hasCsi) {
      while (pos < line.length && line.charCodeAt(pos) === 0x1b && line.charCodeAt(pos + 1) === 0x5b) {
        leadingSgrRe.lastIndex = pos;
        const m = leadingSgrRe.exec(line);
        if (!m) break;
        applySgrParams(carried, m[1]);
        pos = leadingSgrRe.lastIndex;
      }
    }

    const rest = pos === 0 ? line : line.slice(pos);

    // SGR-only lines (e.g. "\x1b[0m", "\x1b[39m", or style-only "\x1b[94m") fold into carriedState and emit ""
    if (rest.length === 0) {
      out[i] = '';
      continue;
    }

    // When carried-in state was non-default, serialize the folded effective prefix;
    // when carried-in state was default, preserve the line's original leading bytes untouched.
    const prefix = carriedWasDefault ? (pos === 0 ? '' : line.slice(0, pos)) : serializeSgrState(carried);

    // Advance carriedState through all remaining SGR escapes in the line
    if (hasCsi && rest.includes('\x1b[')) {
      INLINE_SGR_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = INLINE_SGR_RE.exec(rest)) !== null) {
        applySgrParams(carried, m[1]);
      }
    }

    // Make line self-contained with trailing `\x1b[0m` when EOL state is non-default
    // (without clearing `carried` so subsequent lines inherit the real EOL state)
    const suffix = isDefaultSgrState(carried) ? '' : '\x1b[0m';
    if (carriedWasDefault && !suffix) {
      out[i] = line;
    } else {
      out[i] = prefix || suffix ? `${prefix}${rest}${suffix}` : rest;
    }
  }

  return out;
}

function tokenizeAnsiLine(line: string): AnsiToken[] {
  const tokens: AnsiToken[] = [];
  let lastIndex = 0;
  ANSI_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      const plain = line.slice(lastIndex, match.index);
      for (const ch of plain) {
        const cp = ch.codePointAt(0) ?? 0;
        tokens.push({ kind: 'char', raw: ch, width: getCharDisplayWidth(cp) });
      }
    }
    tokens.push({ kind: 'esc', raw: match[0] });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < line.length) {
    const plain = line.slice(lastIndex);
    for (const ch of plain) {
      const cp = ch.codePointAt(0) ?? 0;
      tokens.push({ kind: 'char', raw: ch, width: getCharDisplayWidth(cp) });
    }
  }

  return tokens;
}

function tokensDisplayWidth(tokens: AnsiToken[]): number {
  let w = 0;
  for (const t of tokens) {
    if (t.kind === 'char') w += t.width;
  }
  return w;
}

function tokensPlainText(tokens: AnsiToken[]): string {
  let out = '';
  for (const t of tokens) {
    if (t.kind === 'char') out += t.raw;
  }
  return out;
}

function trimTrailingSpaces(tokens: AnsiToken[]): AnsiToken[] {
  let lastNonSpace = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.kind === 'char' && t.raw !== ' ' && t.raw !== '\t') {
      lastNonSpace = i;
      break;
    }
  }
  if (lastNonSpace < 0) return [];

  const out = tokens.slice(0, lastNonSpace + 1);
  for (let i = lastNonSpace + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'esc') {
      out.push(t);
    }
  }
  return out;
}

function trimBothSpacesWithMeta(tokens: AnsiToken[]): {
  trimmed: AnsiToken[];
  leadSpaces: number;
  trailSpaces: number;
  width: number;
} {
  let firstNonSpace = -1;
  let lastNonSpace = -1;
  let leadSpaces = 0;
  let trailSpaces = 0;
  let sgrBeforeFirst = '';

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'esc') {
      if (firstNonSpace === -1) {
        sgrBeforeFirst = updateSgrState(sgrBeforeFirst, t.raw);
      }
      continue;
    }
    if (t.raw === ' ' || t.raw === '\t') {
      if (firstNonSpace === -1) {
        leadSpaces += t.width || 1;
      } else {
        trailSpaces += t.width || 1;
      }
    } else {
      if (firstNonSpace === -1) firstNonSpace = i;
      lastNonSpace = i;
      trailSpaces = 0;
    }
  }

  if (firstNonSpace === -1 || lastNonSpace === -1) {
    return { trimmed: [], leadSpaces, trailSpaces: 0, width: 0 };
  }

  const out: AnsiToken[] = [];
  if (sgrBeforeFirst) {
    out.push({ kind: 'esc', raw: sgrBeforeFirst });
  }
  let width = 0;
  for (let i = firstNonSpace; i <= lastNonSpace; i++) {
    const t = tokens[i];
    out.push(t);
    if (t.kind === 'char') width += t.width;
  }
  return { trimmed: out, leadSpaces, trailSpaces, width };
}

function tokensToString(tokens: AnsiToken[]): string {
  let out = '';
  for (const t of tokens) out += t.raw;
  return out;
}

function truncateTokensToCols(tokens: AnsiToken[], targetCols: number): string {
  let col = 0;
  let out = '';
  let truncated = false;
  for (const t of tokens) {
    if (t.kind === 'esc') {
      out += t.raw;
      continue;
    }
    if (col + t.width > targetCols) {
      truncated = true;
      break;
    }
    out += t.raw;
    col += t.width;
  }
  if (truncated) {
    out += '\x1b[0m';
  }
  return out;
}

export type TerminalCursorStyle = 'bar' | 'block' | 'underline';

const INSERT_MODE_RE = /(?:--\s*INSERT(?:\s*\([^)]*\))?\s*--|^\s*INSERT\s*[│|])/;
const REPLACE_MODE_RE = /(?:--\s*(?:V-)?REPLACE\s*--|^\s*REPLACE\s*[│|])/;
const BLOCK_MODE_RE = /(?:--\s*(?:NORMAL|VISUAL(?:\s+(?:LINE|BLOCK))?|V-LINE|V-BLOCK|SELECT)\s*--|^\s*(?:NORMAL|VISUAL|V-LINE|V-BLOCK|COMMAND)\s*[│|])/;

/**
 * Infers the active terminal cursor shape (`bar` / `underline` / `block`) from the bottom
 * status bar lines of a captured screen (since tmux 3.4 `capture-pane` / `display-message`
 * does not expose DECSCUSR cursor shape).
 *
 * Matches `agy` / Claude Code / Vim / Neovim mode indicators:
 * - `-- INSERT --` / `INSERT ` -> `'bar'`
 * - `-- REPLACE --` / `REPLACE ` -> `'underline'`
 * - `-- NORMAL --` / `-- VISUAL --` / default -> `'block'`
 */
export function inferTerminalCursorStyle(screenLines: string[]): TerminalCursorStyle {
  let checkedNonEmpty = 0;
  for (let i = screenLines.length - 1; i >= 0 && checkedNonEmpty < 4; i--) {
    const plain = screenLines[i].replace(ANSI_TOKEN_RE, '').trim();
    if (!plain) continue;
    checkedNonEmpty += 1;
    if (INSERT_MODE_RE.test(plain)) return 'bar';
    if (REPLACE_MODE_RE.test(plain)) return 'underline';
    if (BLOCK_MODE_RE.test(plain)) return 'block';
  }
  return 'block';
}

/**
 * Compresses wide interior whitespace gaps (e.g. right-aligned TUI status footers
 * like `-- INSERT --  ? for shortcuts           Gemini 4 Neon · xhigh`) OR excessive
 * right-alignment leading padding (e.g. `          Gemini 4 Neon · xhigh · 2 subagent(s)`)
 * so single-line status bars stay cleanly on 1 line at `targetCols` instead of wrapping
 * onto a ragged 2nd line with a blank row above.
 */
function isCompactSpaceChar(raw: string): boolean {
  return raw === ' ' || raw === '\u00a0';
}

function tryCompactWideSpaces(tokens: AnsiToken[], totalWidth: number, targetCols: number): string | null {
  const excess = totalWidth - targetCols;
  if (excess <= 0) return null;

  let firstNonSpace = -1;
  const leadingSpaceIndices: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'char' && isCompactSpaceChar(t.raw)) {
      leadingSpaceIndices.push(i);
    } else if (t.kind === 'char') {
      firstNonSpace = i;
      break;
    }
  }
  if (firstNonSpace < 0) return null;

  interface SpaceRun {
    spaceIndices: number[];
  }
  const runs: SpaceRun[] = [];
  let curIndices: number[] = [];

  for (let i = firstNonSpace; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'char' && isCompactSpaceChar(t.raw)) {
      curIndices.push(i);
    } else if (t.kind === 'char') {
      if (curIndices.length >= 6) {
        runs.push({ spaceIndices: curIndices });
      }
      curIndices = [];
    }
  }

  const MIN_GAP = 2;
  let maxInteriorReducible = 0;
  let hasWideAlignmentGap = false;
  for (const r of runs) {
    maxInteriorReducible += Math.max(0, r.spaceIndices.length - MIN_GAP);
    if (r.spaceIndices.length >= 10) {
      hasWideAlignmentGap = true;
    }
  }

  // 1) Prefer compressing wide interior gaps first (preserves any small intentional left indent)
  if (runs.length > 0 && maxInteriorReducible >= excess) {
    const sorted = [...runs].sort((a, b) => b.spaceIndices.length - a.spaceIndices.length);
    const dropSet = new Set<number>();
    let remaining = excess;

    for (const run of sorted) {
      if (remaining <= 0) break;
      const canDrop = Math.min(remaining, Math.max(0, run.spaceIndices.length - MIN_GAP));
      for (let k = 0; k < canDrop; k++) {
        dropSet.add(run.spaceIndices[run.spaceIndices.length - 1 - k]);
      }
      remaining -= canDrop;
    }

    if (remaining === 0) {
      let out = '';
      for (let i = 0; i < tokens.length; i++) {
        if (!dropSet.has(i)) {
          out += tokens[i].raw;
        }
      }
      return out;
    }
  }

  // 2) Combined interior wide alignment gap (>= 10 spaces) + leading indent reduction so tight
  // left+right status footers (e.g. `  ? for shortcuts <120 spaces> Gemini Neon · xhigh`) stay on 1 row
  if (
    hasWideAlignmentGap &&
    leadingSpaceIndices.length > 0 &&
    maxInteriorReducible + leadingSpaceIndices.length >= excess
  ) {
    const dropSet = new Set<number>();
    let remaining = excess;
    const sorted = [...runs].sort((a, b) => b.spaceIndices.length - a.spaceIndices.length);
    for (const run of sorted) {
      if (remaining <= 0) break;
      const canDrop = Math.min(remaining, Math.max(0, run.spaceIndices.length - MIN_GAP));
      for (let k = 0; k < canDrop; k++) {
        dropSet.add(run.spaceIndices[run.spaceIndices.length - 1 - k]);
      }
      remaining -= canDrop;
    }
    for (let k = 0; k < leadingSpaceIndices.length && remaining > 0; k++) {
      dropSet.add(leadingSpaceIndices[k]);
      remaining -= 1;
    }
    if (remaining === 0) {
      let out = '';
      for (let i = 0; i < tokens.length; i++) {
        if (!dropSet.has(i)) {
          out += tokens[i].raw;
        }
      }
      return out;
    }
  }

  // 3) Right-aligned single-line status bar with large leading padding (no left text, e.g. agy NORMAL/typing footer)
  if (leadingSpaceIndices.length >= 12 && leadingSpaceIndices.length >= excess) {
    const dropSet = new Set<number>();
    for (let k = 0; k < excess; k++) {
      dropSet.add(leadingSpaceIndices[k]);
    }
    let out = '';
    for (let i = 0; i < tokens.length; i++) {
      if (!dropSet.has(i)) {
        out += tokens[i].raw;
      }
    }
    return out;
  }

  return null;
}

/**
 * Fallback for narrow viewports (e.g., 360-390px mobile phones) where a left+right aligned
 * TUI status footer (`-- INSERT -- ? for shortcuts   ...   Gemini Neon · xhigh`) or
 * right-aligned footer (`       Gemini Neon · xhigh · 2 subagent(s)`) still exceeds `targetCols`
 * even after collapsing all alignment padding. Instead of wrapping 100+ alignment spaces into
 * empty blank spacer rows, splits cleanly at the wide alignment gap (or strips leading padding)
 * and wraps each compact part.
 */
function tryCompactNarrowStatusLine(
  tokens: AnsiToken[],
  targetCols: number,
): { text: string; lines: string[]; rowOffsets: number[] } | null {
  let firstNonSpace = -1;
  const leadingSpaceIndices: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'char' && t.raw === ' ') {
      leadingSpaceIndices.push(i);
    } else if (t.kind === 'char') {
      firstNonSpace = i;
      break;
    }
  }
  if (firstNonSpace < 0) return null;

  interface WideGap {
    startIdx: number;
    endIdx: number; // inclusive
    spaceIndices: number[];
    endLogicalCol: number;
  }
  const wideGaps: WideGap[] = [];
  let curIndices: number[] = [];
  let logicalCol = leadingSpaceIndices.length;

  for (let i = firstNonSpace; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'char' && t.raw === ' ') {
      curIndices.push(i);
      logicalCol += t.width;
    } else if (t.kind === 'char') {
      if (curIndices.length >= 16) {
        wideGaps.push({
          startIdx: curIndices[0],
          endIdx: curIndices[curIndices.length - 1],
          spaceIndices: curIndices,
          endLogicalCol: logicalCol,
        });
      }
      curIndices = [];
      logicalCol += t.width;
    }
  }

  // Single wide left-vs-right alignment gap (e.g. `-- INSERT -- ? for shortcuts [140 spaces] Gemini Neon · xhigh`)
  if (wideGaps.length === 1) {
    const gap = wideGaps[0];
    const leftTokens = trimTrailingSpaces(tokens.slice(0, gap.startIdx));
    let activeSgrBeforeRight = '';
    for (let i = 0; i <= gap.endIdx; i++) {
      if (tokens[i].kind === 'esc') {
        activeSgrBeforeRight = updateSgrState(activeSgrBeforeRight, tokens[i].raw);
      }
    }
    const rawRight = tokens.slice(gap.endIdx + 1);
    const rightTokens: AnsiToken[] = activeSgrBeforeRight
      ? [{ kind: 'esc', raw: activeSgrBeforeRight }, ...rawRight]
      : rawRight;

    const leftWrapped = wrapTokensToExplicitLines(leftTokens, targetCols, { wordBreak: false });
    const rightWrapped = wrapTokensToExplicitLines(rightTokens, targetCols, { wordBreak: false });
    const combinedLines = [...leftWrapped.lines, ...rightWrapped.lines];
    const combinedOffsets = [
      ...leftWrapped.rowOffsets,
      ...rightWrapped.rowOffsets.map((off) => gap.endLogicalCol + off),
    ];
    return {
      text: `${tokensToString(leftTokens)}  ${tokensToString(rightTokens)}`,
      lines: combinedLines,
      rowOffsets: combinedOffsets,
    };
  }

  // Multiple wide alignment gaps: collapse each wide gap down to 2 spaces before wrapping
  if (wideGaps.length > 1) {
    const dropSet = new Set<number>();
    for (const gap of wideGaps) {
      for (let k = 2; k < gap.spaceIndices.length; k++) {
        dropSet.add(gap.spaceIndices[k]);
      }
    }
    const collapsed = tokens.filter((_, idx) => !dropSet.has(idx));
    const wrapped = wrapTokensToExplicitLines(collapsed, targetCols, { wordBreak: false });
    return {
      text: tokensToString(collapsed),
      lines: wrapped.lines,
      rowOffsets: wrapped.rowOffsets,
    };
  }

  // Right-aligned-only status line with large leading padding (>= 20 spaces)
  if (leadingSpaceIndices.length >= 20) {
    const leadingSet = new Set(leadingSpaceIndices);
    const stripped = tokens.filter((_, idx) => !leadingSet.has(idx));
    const wrapped = wrapTokensToExplicitLines(stripped, targetCols, { wordBreak: false });
    return {
      text: tokensToString(stripped),
      lines: wrapped.lines,
      rowOffsets: wrapped.rowOffsets.map((off) => leadingSpaceIndices.length + off),
    };
  }

  return null;
}

/**
 * Simulates xterm.js exact line-wrapping row offsets for a tokenized line at `targetCols`.
 * Returns an array of starting logical column offsets for each visual row produced by this line.
 */
function computeWrappedRowOffsets(tokens: AnsiToken[], targetCols: number): number[] {
  const offsets: number[] = [0];
  let col = 0;
  let logicalCol = 0;

  for (const t of tokens) {
    if (t.kind === 'esc') continue;
    const w = t.width;
    if (w === 0) continue;
    if (col + w > targetCols && col > 0) {
      offsets.push(logicalCol);
      col = w;
    } else {
      col += w;
    }
    logicalCol += w;
  }

  return offsets;
}

/**
 * Explicitly splits a tokenized ANSI line into visual lines of display width <= `maxCols`,
 * carrying active SGR styling across line breaks and returning exact logical column offsets.
 */
function wrapTokensToExplicitLines(
  tokens: AnsiToken[],
  maxCols: number,
  options?: { wordBreak?: boolean },
): { lines: string[]; widths: number[]; rowOffsets: number[] } {
  const safeMax = Math.max(1, maxCols);
  if (tokens.length === 0) {
    return { lines: [''], widths: [0], rowOffsets: [0] };
  }

  const lines: string[] = [];
  const widths: number[] = [];
  const rowOffsets: number[] = [];

  let activeSgr = '';
  let curOut = '';
  let curWidth = 0;
  let logicalCol = 0;
  let rowStartCol = 0;
  // Optional soft break checkpoint at a space for readable table cell prose wrapping
  let lastSpaceCheckpoint: {
    outBeforeSpace: string;
    widthBeforeSpace: number;
    sgrBeforeSpace: string;
    sgrAfterSpace: string;
    tokenIdxAfterSpace: number;
    logicalColAfterSpace: number;
  } | null = null;

  const wordBreak = Boolean(options?.wordBreak);

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.kind === 'esc') {
      curOut += t.raw;
      activeSgr = updateSgrState(activeSgr, t.raw);
      i += 1;
      continue;
    }

    const w = t.width;
    if (w === 0) {
      curOut += t.raw;
      i += 1;
      continue;
    }

    if (curWidth + w > safeMax && curWidth > 0) {
      if (
        wordBreak &&
        lastSpaceCheckpoint &&
        lastSpaceCheckpoint.widthBeforeSpace >= Math.floor(safeMax * 0.45)
      ) {
        const cp = lastSpaceCheckpoint;
        lines.push(cp.outBeforeSpace + (cp.sgrBeforeSpace ? '\x1b[0m' : ''));
        widths.push(cp.widthBeforeSpace);
        rowOffsets.push(rowStartCol);
        activeSgr = cp.sgrAfterSpace;
        curOut = activeSgr;
        curWidth = 0;
        i = cp.tokenIdxAfterSpace;
        logicalCol = cp.logicalColAfterSpace;
        rowStartCol = logicalCol;
        lastSpaceCheckpoint = null;
        continue;
      }

      lines.push(curOut + (activeSgr ? '\x1b[0m' : ''));
      widths.push(curWidth);
      rowOffsets.push(rowStartCol);

      // In wordBreak mode (table cells), skip leading plain spaces at the start of the wrapped line
      if (wordBreak && t.raw === ' ') {
        logicalCol += w;
        i += 1;
        while (i < tokens.length) {
          const nt = tokens[i];
          if (nt.kind === 'esc') {
            activeSgr = updateSgrState(activeSgr, nt.raw);
            i += 1;
          } else if (nt.raw === ' ') {
            logicalCol += nt.width;
            i += 1;
          } else {
            break;
          }
        }
        curOut = activeSgr;
        curWidth = 0;
        rowStartCol = logicalCol;
        lastSpaceCheckpoint = null;
        continue;
      }

      curOut = activeSgr + t.raw;
      curWidth = w;
      rowStartCol = logicalCol;
      logicalCol += w;
      lastSpaceCheckpoint = null;
      i += 1;
      continue;
    }

    if (wordBreak && t.raw === ' ' && curWidth > 0) {
      // Record break point right before this space; if we break here, skip trailing spaces
      const sgrBeforeSpace = activeSgr;
      let nextIdx = i + 1;
      let nextLogicalCol = logicalCol + w;
      let nextSgr = activeSgr;
      while (nextIdx < tokens.length) {
        const nt = tokens[nextIdx];
        if (nt.kind === 'esc') {
          nextSgr = updateSgrState(nextSgr, nt.raw);
          nextIdx += 1;
        } else if (nt.raw === ' ') {
          nextLogicalCol += nt.width;
          nextIdx += 1;
        } else {
          break;
        }
      }
      lastSpaceCheckpoint = {
        outBeforeSpace: curOut,
        widthBeforeSpace: curWidth,
        sgrBeforeSpace,
        sgrAfterSpace: nextSgr,
        tokenIdxAfterSpace: nextIdx,
        logicalColAfterSpace: nextLogicalCol,
      };
    }

    curOut += t.raw;
    curWidth += w;
    logicalCol += w;
    i += 1;
  }

  lines.push(curOut + (activeSgr ? '\x1b[0m' : ''));
  widths.push(curWidth);
  rowOffsets.push(rowStartCol);

  return { lines, widths, rowOffsets };
}

// ---------- Box-drawing Table Detection & Full-Block Re-layout ----------

type CellAlign = 'left' | 'right' | 'center';

interface ParsedTableCell {
  tokens: AnsiToken[];
  trimmed: AnsiToken[];
  width: number;
  origInnerWidth: number;
  align: CellAlign;
}

interface ParsedRuleRow {
  kind: 'rule';
  logicalLine: number;
  indent: number;
  hasOuterBorder: boolean;
  allBarCols: number[];
  leftChar: string;
  midChar: string;
  rightChar: string;
  fillChar: string;
  stylePrefix: string;
  rawWidth: number;
}

interface ParsedDataRow {
  kind: 'data';
  logicalLine: number;
  trimmed: AnsiToken[];
  indent: number;
  allBarCols: number[];
  vbarTokenIndices: number[];
  vbarChar: string;
  vbarStyle: string;
  hasTextBeforeFirstBar: boolean;
  hasTextAfterLastBar: boolean;
  rawWidth: number;
}

type ParsedTableRow = ParsedRuleRow | ParsedDataRow;

function parseTableRow(line: string, logicalLine: number): ParsedTableRow | null {
  const tokens = tokenizeAnsiLine(line);
  const trimmed = trimTrailingSpaces(tokens);
  if (trimmed.length === 0) return null;

  const plain = tokensPlainText(trimmed);
  const rawWidth = tokensDisplayWidth(trimmed);

  // 1) Check table rule row (e.g. `  ────┼────┼────` or `┌───┬───┐` / `├───┼───┤` / `└───┴───┘`)
  if (TABLE_RULE_CHARS_RE.test(plain) && TABLE_JUNCTION_RE.test(plain)) {
    let indent = 0;
    let firstBoxIdx = -1;
    let stylePrefix = '';
    let activeSgr = '';
    for (let i = 0; i < trimmed.length; i++) {
      const t = trimmed[i];
      if (t.kind === 'esc') {
        activeSgr = updateSgrState(activeSgr, t.raw);
        continue;
      }
      if (t.raw === ' ') {
        indent += t.width;
      } else {
        firstBoxIdx = i;
        stylePrefix = activeSgr;
        break;
      }
    }
    if (firstBoxIdx < 0) return null;

    let lastBoxIdx = firstBoxIdx;
    for (let i = trimmed.length - 1; i >= firstBoxIdx; i--) {
      const t = trimmed[i];
      if (t.kind === 'char' && t.raw !== ' ') {
        lastBoxIdx = i;
        break;
      }
    }

    const firstBoxChar = trimmed[firstBoxIdx].kind === 'char' ? trimmed[firstBoxIdx].raw : '';
    const lastBoxChar = trimmed[lastBoxIdx].kind === 'char' ? trimmed[lastBoxIdx].raw : '';
    const hasOuterBorder =
      TABLE_LEFT_BORDER_SET.has(firstBoxChar) && TABLE_RIGHT_BORDER_SET.has(lastBoxChar);

    const allBarCols: number[] = [];
    let col = 0;
    let midChar = '┼';
    let fillChar = '─';
    for (let i = 0; i < trimmed.length; i++) {
      const t = trimmed[i];
      if (t.kind === 'esc') continue;
      if (hasOuterBorder && (i === firstBoxIdx || i === lastBoxIdx)) {
        allBarCols.push(col);
      } else if (TABLE_JUNCTION_RE.test(t.raw)) {
        allBarCols.push(col);
        midChar = t.raw;
      } else if (t.raw === '─' || t.raw === '━' || t.raw === '═') {
        fillChar = t.raw;
      }
      col += t.width;
    }

    const minBars = hasOuterBorder ? 3 : 1;
    if (allBarCols.length < minBars) return null;
    return {
      kind: 'rule',
      logicalLine,
      indent,
      hasOuterBorder,
      allBarCols,
      leftChar: hasOuterBorder ? firstBoxChar : '',
      midChar,
      rightChar: hasOuterBorder ? lastBoxChar : '',
      fillChar,
      stylePrefix,
      rawWidth,
    };
  }

  // 2) Check table data row containing vertical bar separators (`│`, `┃`, `║`)
  const vbarTokenIndices: number[] = [];
  const allBarCols: number[] = [];
  const vbarStyles: string[] = [];
  let col = 0;
  let activeSgr = '';
  let firstCharIdx = -1;
  let lastCharIdx = -1;
  let indent = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const t = trimmed[i];
    if (t.kind === 'esc') {
      activeSgr = updateSgrState(activeSgr, t.raw);
      continue;
    }
    if (firstCharIdx === -1) {
      if (t.raw === ' ') {
        indent += t.width;
      } else {
        firstCharIdx = i;
      }
    }
    if (t.raw !== ' ') {
      lastCharIdx = i;
    }
    if (TABLE_VBAR_SET.has(t.raw)) {
      vbarTokenIndices.push(i);
      allBarCols.push(col);
      vbarStyles.push(activeSgr);
    }
    col += t.width;
  }

  if (vbarTokenIndices.length === 0 || firstCharIdx < 0 || lastCharIdx < 0) {
    return null;
  }

  const hasTextBeforeFirstBar = firstCharIdx < vbarTokenIndices[0];
  const hasTextAfterLastBar = lastCharIdx > vbarTokenIndices[vbarTokenIndices.length - 1];

  // Reject single leading `│` blockquotes (`  │ some quoted text`) where the bar sits at col <= 3
  if (vbarTokenIndices.length === 1 && !hasTextBeforeFirstBar && allBarCols[0] <= 3) {
    return null;
  }

  const vbarChar = trimmed[vbarTokenIndices[0]].raw;
  const vbarStyle = vbarStyles[0] ?? '';

  return {
    kind: 'data',
    logicalLine,
    trimmed,
    indent,
    allBarCols,
    vbarTokenIndices,
    vbarChar,
    vbarStyle,
    hasTextBeforeFirstBar,
    hasTextAfterLastBar,
    rawWidth,
  };
}

function resolveBlockHasOuterBorder(rows: ParsedTableRow[]): boolean {
  const rule = rows.find((r): r is ParsedRuleRow => r.kind === 'rule');
  if (rule) return rule.hasOuterBorder;
  const dataRows = rows.filter((r): r is ParsedDataRow => r.kind === 'data');
  if (dataRows.length === 0 || dataRows[0].allBarCols.length < 3) return false;
  return dataRows.every((r) => !r.hasTextBeforeFirstBar && !r.hasTextAfterLastBar);
}

function sliceDataRowCells(
  row: ParsedDataRow,
  hasOuterBorder: boolean,
  blockIndent: number,
): ParsedTableCell[] {
  const { trimmed, vbarTokenIndices } = row;
  const innerVbarIndices = hasOuterBorder
    ? vbarTokenIndices.slice(1, -1)
    : vbarTokenIndices;

  const boundaries: Array<[number, number]> = [];
  const startIdx = hasOuterBorder ? vbarTokenIndices[0] + 1 : 0;
  const endIdx = hasOuterBorder ? vbarTokenIndices[vbarTokenIndices.length - 1] : trimmed.length;

  let prev = startIdx;
  for (const idx of innerVbarIndices) {
    boundaries.push([prev, idx]);
    prev = idx + 1;
  }
  boundaries.push([prev, endIdx]);

  const sgrAtIndex: string[] = new Array(trimmed.length + 1);
  let curSgr = '';
  for (let i = 0; i < trimmed.length; i++) {
    sgrAtIndex[i] = curSgr;
    const t = trimmed[i];
    if (t.kind === 'esc') {
      curSgr = updateSgrState(curSgr, t.raw);
    }
  }
  sgrAtIndex[trimmed.length] = curSgr;

  return boundaries.map(([s, e], cellIdx) => {
    const rawSlice: AnsiToken[] = [];
    if (sgrAtIndex[s]) {
      rawSlice.push({ kind: 'esc', raw: sgrAtIndex[s] });
    }
    for (let k = s; k < e; k++) {
      rawSlice.push(trimmed[k]);
    }

    let sliceForMeta = rawSlice;
    if (!hasOuterBorder && cellIdx === 0 && blockIndent > 0) {
      let toSkip = Math.min(blockIndent, 2);
      const stripped: AnsiToken[] = [];
      for (const tok of rawSlice) {
        if (toSkip > 0 && tok.kind === 'char' && tok.raw === ' ') {
          toSkip -= tok.width;
          continue;
        }
        stripped.push(tok);
      }
      sliceForMeta = stripped;
    }

    const meta = trimBothSpacesWithMeta(sliceForMeta);
    const origInnerWidth = Math.max(0, tokensDisplayWidth(sliceForMeta) - 2);
    const innerLead = Math.max(0, meta.leadSpaces - 1);
    const innerTrail = Math.max(0, meta.trailSpaces - 1);
    let align: CellAlign = 'left';
    if (meta.width > 0) {
      if (innerLead >= 2 && innerTrail <= 1) {
        align = 'right';
      } else if (innerLead >= 2 && innerTrail >= 2 && Math.abs(innerLead - innerTrail) <= 2) {
        align = 'center';
      }
    }

    return {
      tokens: sliceForMeta,
      trimmed: meta.trimmed,
      width: meta.width,
      origInnerWidth,
      align,
    };
  });
}

function sepColsCompatible(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > 1) return false;
  }
  return true;
}

function isValidTableBlock(rows: ParsedTableRow[]): boolean {
  if (rows.length < 2) return false;
  const hasRule = rows.some((r) => r.kind === 'rule');
  const dataRows = rows.filter((r): r is ParsedDataRow => r.kind === 'data');
  if (dataRows.length === 0) return false;
  if (hasRule) return true;

  // Headerless / scrolled table block: require >= 2 data rows with exact aligned `│` columns
  if (dataRows.length < 2) return false;
  const first = dataRows[0];
  if (first.allBarCols.length >= 2) {
    return true;
  }
  // 2-column table without visible rule row: require >= 1 row with content on BOTH sides of `│`
  const hasBothSides = dataRows.some(
    (r) => r.hasTextBeforeFirstBar && r.hasTextAfterLastBar,
  );
  return hasBothSides && first.allBarCols[0] >= 3;
}

function shouldConcatDirectly(prevText: string, nextText: string, prevWidth: number, origColW: number): boolean {
  if (!prevText || !nextText) return false;
  const lastCh = prevText[prevText.length - 1];
  const firstCh = nextText[0];
  const lastCp = prevText.codePointAt(prevText.length - 1) ?? 0;
  const firstCp = nextText.codePointAt(0) ?? 0;

  // Hard path/identifier wrap: ends or starts with path/identifier glue chars
  if (/[/_\-(（\[【「：:]$/.test(lastCh) || /^[_./\-）)\]】」,.，。：；、]/.test(firstCh)) {
    return true;
  }
  // CJK-to-CJK continuation without space
  if (getCharDisplayWidth(lastCp) === 2 && getCharDisplayWidth(firstCp) === 2) {
    return true;
  }
  // Previous line filled right up to the column wrap edge (soft mid-word wrap like `issue04_router_compare` + `_and...` or `dataset_2026122` + `0_135813`)
  if (origColW >= 8 && prevWidth >= origColW - 2) {
    if (/[A-Za-z0-9]/.test(lastCh) && /[A-Za-z0-9]/.test(firstCh)) {
      return true;
    }
  }
  return false;
}

function joinCellTokens(
  existing: AnsiToken[],
  next: AnsiToken[],
  prevWidth: number,
  origColW: number,
): AnsiToken[] {
  if (existing.length === 0) return next;
  if (next.length === 0) return existing;

  const prevPlain = tokensPlainText(existing);
  const nextPlain = tokensPlainText(next);
  const direct = shouldConcatDirectly(prevPlain, nextPlain, prevWidth, origColW);

  if (direct) {
    return [...existing, { kind: 'esc', raw: '\x1b[0m' }, ...next];
  }
  return [...existing, { kind: 'esc', raw: '\x1b[0m' }, { kind: 'char', raw: ' ', width: 1 }, ...next];
}

interface LogicalTableRow {
  kind: 'rule' | 'data';
  rule?: ParsedRuleRow;
  logicalLines: number[];
  cells: Array<{
    tokens: AnsiToken[];
    align: CellAlign;
    width: number;
    lastPhysWidth: number;
  }>;
}

function mergeLogicalTableRows(
  rows: ParsedTableRow[],
  hasOuterBorder: boolean,
  blockIndent: number,
): LogicalTableRow[] {
  const result: LogicalTableRow[] = [];
  const numCols = hasOuterBorder ? rows[0].allBarCols.length - 1 : rows[0].allBarCols.length + 1;

  const slicedPerRow: Array<ParsedTableCell[] | null> = rows.map((r) =>
    r.kind === 'data' ? sliceDataRowCells(r, hasOuterBorder, blockIndent) : null,
  );

  const origColWidths = new Array<number>(numCols).fill(0);
  for (const cells of slicedPerRow) {
    if (!cells) continue;
    for (let j = 0; j < numCols; j++) {
      origColWidths[j] = Math.max(origColWidths[j], cells[j]?.origInnerWidth ?? 0);
    }
  }

  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    if (r.kind === 'rule') {
      result.push({
        kind: 'rule',
        rule: r,
        logicalLines: [r.logicalLine],
        cells: [],
      });
      continue;
    }

    const cells = slicedPerRow[idx]!;
    const prev = result.length > 0 ? result[result.length - 1] : null;
    const nextIsRule = idx + 1 < rows.length && rows[idx + 1].kind === 'rule';
    const hasAnyNonZeroCol = cells.slice(1).some((c) => c.width > 0);
    const isContinuation =
      prev !== null &&
      prev.kind === 'data' &&
      !nextIsRule &&
      cells[0].width === 0 &&
      hasAnyNonZeroCol &&
      prev.cells[0].width > 0;

    if (isContinuation) {
      prev.logicalLines.push(r.logicalLine);
      for (let j = 1; j < numCols; j++) {
        const cell = cells[j];
        if (cell.width > 0) {
          const prevCell = prev.cells[j];
          prevCell.tokens = joinCellTokens(
            prevCell.tokens,
            cell.trimmed,
            prevCell.lastPhysWidth,
            origColWidths[j],
          );
          prevCell.width = tokensDisplayWidth(prevCell.tokens);
          prevCell.lastPhysWidth = cell.width;
        }
      }
    } else {
      result.push({
        kind: 'data',
        logicalLines: [r.logicalLine],
        cells: cells.map((c) => ({
          tokens: c.trimmed,
          align: c.align,
          width: c.width,
          lastPhysWidth: c.width,
        })),
      });
    }
  }

  return result;
}

/**
 * Water-filling column width allocation:
 * 1) Never exceeds each column's natural desired width (trims wasted empty padding first!).
 * 2) When total width exceeds `budget`, shrinks the widest columns first so short label/number
 *    columns (`#`, `IP`, `MP4`, `valid=True`) stay crisp on 1 line while wide prose/path columns
 *    wrap cleanly inside their cells.
 */
function allocateTableColumnWidths(desired: number[], budget: number): number[] {
  const n = desired.length;
  const widths = desired.map((d) => Math.max(2, d));
  let total = widths.reduce((a, b) => a + b, 0);
  if (total <= budget) {
    return widths;
  }

  const minFloor = widths.map((w) => Math.min(w, Math.max(2, Math.min(5, Math.floor(budget / Math.max(1, n))))));

  let guard = 0;
  while (total > budget && guard < 10_000) {
    guard += 1;
    let maxW = -1;
    for (let j = 0; j < n; j++) {
      if (widths[j] > minFloor[j] && widths[j] > maxW) {
        maxW = widths[j];
      }
    }
    if (maxW <= 0) {
      let anyShrunk = false;
      for (let j = 0; j < n && total > budget; j++) {
        if (widths[j] > 1) {
          widths[j] -= 1;
          total -= 1;
          anyShrunk = true;
        }
      }
      if (!anyShrunk) break;
      continue;
    }

    for (let j = 0; j < n && total > budget; j++) {
      if (widths[j] === maxW && widths[j] > minFloor[j]) {
        widths[j] -= 1;
        total -= 1;
      }
    }
  }

  return widths;
}

function padAlignedCell(text: string, width: number, targetW: number, align: CellAlign): string {
  const pad = Math.max(0, targetW - width);
  if (pad === 0) return text;
  if (align === 'right') {
    return `${' '.repeat(pad)}${text}`;
  }
  if (align === 'center') {
    const left = Math.floor(pad / 2);
    const right = pad - left;
    return `${' '.repeat(left)}${text}${' '.repeat(right)}`;
  }
  return `${text}${' '.repeat(pad)}`;
}

function renderReflowedTableBlock(
  rows: ParsedTableRow[],
  safeCols: number,
): { lines: string[]; visualRowMap: VisualRowMapping[] } | null {
  const hasOuterBorder = resolveBlockHasOuterBorder(rows);
  const numCols = hasOuterBorder ? rows[0].allBarCols.length - 1 : rows[0].allBarCols.length + 1;
  if (numCols < 2) return null;

  const firstData = rows.find((r): r is ParsedDataRow => r.kind === 'data');
  const firstRule = rows.find((r): r is ParsedRuleRow => r.kind === 'rule');
  if (!firstData) return null;

  const baseIndent = firstRule
    ? firstRule.indent
    : Math.min(...rows.map((r) => r.indent));
  const logicalRows = mergeLogicalTableRows(rows, hasOuterBorder, baseIndent);

  const desired = new Array<number>(numCols).fill(2);
  for (const lr of logicalRows) {
    if (lr.kind === 'data') {
      for (let j = 0; j < numCols; j++) {
        desired[j] = Math.max(desired[j], lr.cells[j].width);
      }
    }
  }

  let indent = Math.min(baseIndent, 2);
  let cellPad = 1;

  const computeOverhead = (ind: number, pad: number) =>
    ind + (hasOuterBorder ? 2 : 0) + (numCols - 1) + numCols * pad * 2;

  let overhead = computeOverhead(indent, cellPad);
  if (safeCols - overhead < numCols * 3) {
    indent = 0;
    overhead = computeOverhead(indent, cellPad);
  }
  if (safeCols - overhead < numCols * 2) {
    cellPad = 0;
    overhead = computeOverhead(indent, cellPad);
  }

  const budget = safeCols - overhead;
  if (budget < numCols * 2) {
    return null;
  }

  const colWidths = allocateTableColumnWidths(desired, budget);
  const indentStr = ' '.repeat(indent);
  const padStr = ' '.repeat(cellPad);
  const vbarStyled = firstData.vbarStyle
    ? `${firstData.vbarStyle}${firstData.vbarChar}\x1b[0m`
    : firstData.vbarChar;

  const outLines: string[] = [];
  const outMap: VisualRowMapping[] = [];

  for (const lr of logicalRows) {
    if (lr.kind === 'rule' && lr.rule) {
      const rule = lr.rule;
      const segs = colWidths.map((w) => rule.fillChar.repeat(w + cellPad * 2));
      const inner = segs.join(rule.midChar);
      const rawRule = hasOuterBorder
        ? `${rule.leftChar}${inner}${rule.rightChar}`
        : inner;
      const style = rule.stylePrefix || firstRule?.stylePrefix || firstData.vbarStyle;
      const styled = style ? `${indentStr}${style}${rawRule}\x1b[0m` : `${indentStr}${rawRule}`;
      outLines.push(styled);
      outMap.push({ logicalLine: lr.logicalLines[0], colOffset: 0 });
      continue;
    }

    const wrappedPerCol = lr.cells.map((cell, j) =>
      wrapTokensToExplicitLines(cell.tokens, colWidths[j], { wordBreak: true }),
    );
    const height = Math.max(1, ...wrappedPerCol.map((w) => w.lines.length));

    for (let r = 0; r < height; r++) {
      const renderedCells: string[] = [];
      for (let j = 0; j < numCols; j++) {
        const wCell = wrappedPerCol[j];
        const cellLine = r < wCell.lines.length ? wCell.lines[r] : '';
        const cellWidth = r < wCell.widths.length ? wCell.widths[r] : 0;
        const padded = padAlignedCell(cellLine, cellWidth, colWidths[j], lr.cells[j].align);
        renderedCells.push(`${padStr}${padded}${padStr}`);
      }
      const joined = renderedCells.join(vbarStyled);
      const lineStr = hasOuterBorder
        ? `${indentStr}${vbarStyled}${joined}${vbarStyled}`
        : `${indentStr}${joined}`;
      outLines.push(lineStr);
      const srcLine = lr.logicalLines[Math.min(r, lr.logicalLines.length - 1)];
      outMap.push({ logicalLine: srcLine, colOffset: 0 });
    }
  }

  return { lines: outLines, visualRowMap: outMap };
}

// ---------- Composer Soft-Wrap Unwrapping & Provenance Re-Wrapping ----------

type ProvenanceToken =
  | { kind: 'esc'; raw: string }
  | { kind: 'char'; raw: string; width: number; logicalLine: number; logicalCol: number };

interface ComposerLineMeta {
  logicalLine: number;
  rawTokens: AnsiToken[];
  trimmed: AnsiToken[];
  trimmedWidth: number;
  plain: string;
  leadSpaces: number;
  rawHadSingleTrailingSpace: boolean;
}

function measurePlainWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) w += getCharDisplayWidth(cp);
  }
  return w;
}

function detectComposerDividerWidth(line: string): number {
  const tokens = tokenizeAnsiLine(line);
  const trimmed = trimTrailingSpaces(tokens);
  if (trimmed.length === 0) return 0;
  const plain = tokensPlainText(trimmed);
  if (/^\s{2,}/.test(plain)) return 0;
  if (TABLE_JUNCTION_RE.test(plain)) return 0;
  if (!PURE_RULE_RE.test(plain)) return 0;
  const ruleCount = plain.match(/[─━═\-]/g)?.length ?? 0;
  if (ruleCount < 20) return 0;
  return tokensDisplayWidth(trimmed);
}

function measureFirstBreakableUnitWidth(plain: string): { width: number; firstCharWidth: number } {
  let firstCharWidth = 0;
  let asciiWordWidth = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    const w = getCharDisplayWidth(cp);
    if (w === 0) continue;
    if (firstCharWidth === 0) {
      firstCharWidth = w;
      if (w >= 2 || ch === ' ' || ch === '\t') {
        return { width: w, firstCharWidth };
      }
      asciiWordWidth = w;
      continue;
    }
    if (w >= 2 || ch === ' ' || ch === '\t') {
      break;
    }
    asciiWordWidth += w;
  }
  return { width: asciiWordWidth, firstCharWidth };
}

function lastVisibleCharWidth(plain: string): number {
  let lastW = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    const w = getCharDisplayWidth(cp);
    if (w > 0) lastW = w;
  }
  return lastW;
}

function analyzeComposerLine(line: string, logicalLine: number): ComposerLineMeta {
  const rawTokens = tokenizeAnsiLine(line);
  const trimmed = trimTrailingSpaces(rawTokens);
  const trimmedWidth = tokensDisplayWidth(trimmed);
  const rawWidth = tokensDisplayWidth(rawTokens);
  const plain = tokensPlainText(trimmed);

  let leadSpaces = 0;
  for (const t of trimmed) {
    if (t.kind === 'esc') continue;
    if (t.raw === ' ') {
      leadSpaces += t.width;
    } else {
      break;
    }
  }

  const rawHadSingleTrailingSpace =
    trimmedWidth > 0 && rawWidth === trimmedWidth + 1 && !plain.endsWith(' ');

  return {
    logicalLine,
    rawTokens,
    trimmed,
    trimmedWidth,
    plain,
    leadSpaces,
    rawHadSingleTrailingSpace,
  };
}

function findComposerInputBlock(
  lines: readonly string[],
  topDivIdx: number,
  targetCols: number,
  explicitSourceWidth: number | null,
): { inputStart: number; inputEnd: number; sourceWidth: number; promptPrefixWidth: number } | null {
  const topDivW = detectComposerDividerWidth(lines[topDivIdx]);
  if (topDivW === 0) return null;

  const firstIdx = topDivIdx + 1;
  if (firstIdx + 2 >= lines.length) return null; // need >= 2 input lines + bottom divider

  const firstMeta = analyzeComposerLine(lines[firstIdx], firstIdx);
  const promptMatch = COMPOSER_PROMPT_PREFIX_RE.exec(firstMeta.plain);
  if (!promptMatch) return null;
  const promptPrefixWidth = measurePlainWidth(promptMatch[1]);
  if (promptPrefixWidth < 2) return null;

  const maxSearchEnd = Math.min(lines.length - 1, topDivIdx + 25);
  let botDivIdx = -1;
  let botDivW = 0;
  for (let k = firstIdx + 1; k <= maxSearchEnd; k++) {
    const divW = detectComposerDividerWidth(lines[k]);
    if (divW > 0) {
      botDivIdx = k;
      botDivW = divW;
      break;
    }
  }
  if (botDivIdx < firstIdx + 2) return null; // 1-line composer or no closing divider
  if (Math.abs(botDivW - topDivW) > 2) return null;

  const sourceWidth =
    explicitSourceWidth !== null && explicitSourceWidth > 0
      ? Math.floor(explicitSourceWidth)
      : Math.max(topDivW, botDivW);
  if (sourceWidth <= targetCols) return null;

  return {
    inputStart: firstIdx,
    inputEnd: botDivIdx - 1,
    sourceWidth,
    promptPrefixWidth,
  };
}

function wrapProvenanceTokensToVisualRows(
  tokens: readonly ProvenanceToken[],
  maxCols: number,
  fallbackLogicalLine: number,
): { lines: string[]; visualRowMap: VisualRowMapping[] } {
  const safeMax = Math.max(1, maxCols);
  const outLines: string[] = [];
  const outMap: VisualRowMapping[] = [];

  let activeSgr = '';
  let curOut = '';
  let curWidth = 0;
  let curSegments: VisualRowSegment[] = [];

  const flushRow = (softWrapped: boolean) => {
    outLines.push(curOut + (activeSgr ? '\x1b[0m' : ''));
    const firstSeg = curSegments[0];
    const mapping: VisualRowMapping = {
      logicalLine: firstSeg ? firstSeg.logicalLine : fallbackLogicalLine,
      colOffset: firstSeg ? firstSeg.logicalStartCol : 0,
      ...(softWrapped ? { softWrapped: true } : {}),
      ...(curSegments.length > 0 ? { segments: curSegments } : {}),
    };
    outMap.push(mapping);
  };

  let rowIdx = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'esc') {
      curOut += t.raw;
      activeSgr = updateSgrState(activeSgr, t.raw);
      continue;
    }

    const w = t.width;
    if (w === 0) {
      curOut += t.raw;
      continue;
    }

    if (curWidth + w > safeMax && curWidth > 0) {
      flushRow(rowIdx > 0);
      rowIdx += 1;
      curOut = activeSgr;
      curWidth = 0;
      curSegments = [];
    }

    curOut += t.raw;
    const prevSeg = curSegments[curSegments.length - 1];
    if (
      prevSeg &&
      prevSeg.logicalLine === t.logicalLine &&
      prevSeg.visualEndCol === curWidth &&
      prevSeg.logicalStartCol + (prevSeg.visualEndCol - prevSeg.visualStartCol) === t.logicalCol
    ) {
      prevSeg.visualEndCol += w;
    } else {
      curSegments.push({
        visualStartCol: curWidth,
        visualEndCol: curWidth + w,
        logicalLine: t.logicalLine,
        logicalStartCol: t.logicalCol,
      });
    }
    curWidth += w;
  }

  flushRow(rowIdx > 0);
  return { lines: outLines, visualRowMap: outMap };
}

function reflowComposerInputBlock(
  lines: readonly string[],
  inputStart: number,
  inputEnd: number,
  targetCols: number,
  sourceWidth: number,
  promptPrefixWidth: number,
): { lines: string[]; visualRowMap: VisualRowMapping[] } {
  const metas: ComposerLineMeta[] = [];
  for (let k = inputStart; k <= inputEnd; k++) {
    metas.push(analyzeComposerLine(lines[k], k));
  }

  const outLines: string[] = [];
  const outMap: VisualRowMapping[] = [];

  let idx = 0;
  while (idx < metas.length) {
    const group: Array<{ meta: ComposerLineMeta; contStrip: number; insertSpace: boolean }> = [
      { meta: metas[idx], contStrip: 0, insertSpace: false },
    ];

    let cur = idx;
    while (cur + 1 < metas.length) {
      const a = metas[cur];
      const b = metas[cur + 1];
      if (a.trimmedWidth === 0 || b.trimmedWidth === 0) break;
      if (b.leadSpaces < promptPrefixWidth && COMPOSER_PROMPT_PREFIX_RE.test(b.plain)) break;

      const marginSlack = sourceWidth >= 40 ? 4 : 2;
      const isNearRightMargin = a.trimmedWidth >= sourceWidth - marginSlack;
      let contStrip = -1;
      if (b.leadSpaces >= promptPrefixWidth) {
        contStrip = promptPrefixWidth;
      } else if (b.leadSpaces === 0 && a.trimmedWidth >= sourceWidth - 2) {
        contStrip = 0;
      }
      if (contStrip < 0) break;

      const plainBContent = b.plain.slice(contStrip);
      if (plainBContent.trim().length === 0) break;

      const { width: firstUnitW, firstCharWidth } = measureFirstBreakableUnitWidth(plainBContent);
      const isWordWrap =
        !isNearRightMargin &&
        b.leadSpaces === promptPrefixWidth &&
        firstUnitW > 1 &&
        a.trimmedWidth >= Math.max(promptPrefixWidth + 4, Math.floor(sourceWidth * 0.4)) &&
        a.trimmedWidth + 1 + firstUnitW > sourceWidth - 2;

      if (!isNearRightMargin && !isWordWrap) break;

      // Determine exact join spacing: preserve zero-space CJK/mid-token joins and single-space English word-wraps
      const lastW = lastVisibleCharWidth(a.plain);
      const startsWithSpace = plainBContent.startsWith(' ');
      let insertSpace = false;
      if (!startsWithSpace) {
        if (a.rawHadSingleTrailingSpace) {
          insertSpace = true;
        } else if (isWordWrap) {
          insertSpace = true;
        } else if (lastW === 1 && firstCharWidth === 1) {
          // ASCII + ASCII at right margin: word-wrap leaves space if lineA didn't fill to sourceWidth,
          // or if lineA filled exactly to sourceWidth ending on a normal space-delimited word (not a
          // giant unbroken URL/path/CJK+identifier token that had to be hard-split mid-token).
          const aBodyText =
            cur === idx
              ? a.plain.slice(promptPrefixWidth)
              : a.plain.slice(Math.min(a.leadSpaces, promptPrefixWidth));
          if (a.trimmedWidth < sourceWidth) {
            insertSpace = true;
          } else {
            const lastSpaceIdx = aBodyText.lastIndexOf(' ');
            if (lastSpaceIdx >= 0) {
              const tailToken = aBodyText.slice(lastSpaceIdx + 1);
              if (
                tailToken.length > 0 &&
                !tailToken.includes('/') &&
                !tailToken.includes('\\') &&
                measurePlainWidth(tailToken) < Math.floor(sourceWidth * 0.5)
              ) {
                insertSpace = true;
              }
            }
          }
        }
      }

      group.push({ meta: b, contStrip, insertSpace });
      cur += 1;
    }

    if (group.length === 1) {
      // Unmerged standalone composer line (e.g. explicit Shift+Enter hard newline) -> standard wrap
      const m = group[0].meta;
      const adapted = adaptAnsiLineToCols(lines[m.logicalLine], targetCols);
      for (let r = 0; r < adapted.lines.length; r++) {
        outLines.push(adapted.lines[r]);
        outMap.push(
          r > 0
            ? { logicalLine: m.logicalLine, colOffset: adapted.rowOffsets[r] ?? 0, softWrapped: true }
            : { logicalLine: m.logicalLine, colOffset: adapted.rowOffsets[r] ?? 0 },
        );
      }
      idx += 1;
      continue;
    }

    const wrapped = reflowProvenanceLineGroup(group, targetCols);
    for (let r = 0; r < wrapped.lines.length; r++) {
      outLines.push(wrapped.lines[r]);
      outMap.push(wrapped.visualRowMap[r]);
    }
    idx = cur + 1;
  }

  return { lines: outLines, visualRowMap: outMap };
}

function reflowProvenanceLineGroup(
  group: ReadonlyArray<{ meta: ComposerLineMeta; contStrip: number; insertSpace: boolean }>,
  targetCols: number,
): { lines: string[]; visualRowMap: VisualRowMapping[] } {
  const provTokens: ProvenanceToken[] = [];
  let emittedSgr = '';
  for (let g = 0; g < group.length; g++) {
    const { meta, contStrip, insertSpace } = group[g];
    const trimmed = meta.trimmed;
    const isLastInGroup = g === group.length - 1;

    let lastCharIdx = -1;
    for (let k = trimmed.length - 1; k >= 0; k--) {
      if (trimmed[k].kind === 'char') {
        lastCharIdx = k;
        break;
      }
    }

    let startIdx = 0;
    let logicalCol = 0;

    if (g > 0) {
      let skippedSpaces = 0;
      let leadingSgrOnLine = '';
      const leadingNonSgr: string[] = [];
      let firstContentIdx = -1;

      for (let k = 0; k < trimmed.length; k++) {
        const tok = trimmed[k];
        if (tok.kind === 'esc') {
          if (isSgrCode(tok.raw)) {
            leadingSgrOnLine = updateSgrState(leadingSgrOnLine, tok.raw);
          } else {
            leadingNonSgr.push(tok.raw);
          }
          continue;
        }
        if (tok.raw === ' ' && skippedSpaces < contStrip) {
          skippedSpaces += tok.width;
          logicalCol += tok.width;
          continue;
        }
        firstContentIdx = k;
        break;
      }

      if (firstContentIdx < 0) {
        for (const rawEsc of leadingNonSgr) {
          provTokens.push({ kind: 'esc', raw: rawEsc });
        }
        continue;
      }

      if (leadingSgrOnLine === emittedSgr) {
        if (insertSpace) {
          const prevMeta = group[g - 1].meta;
          provTokens.push({
            kind: 'char',
            raw: ' ',
            width: 1,
            logicalLine: prevMeta.logicalLine,
            logicalCol: prevMeta.trimmedWidth,
          });
        }
      } else {
        if (emittedSgr) {
          provTokens.push({ kind: 'esc', raw: '\x1b[0m' });
          emittedSgr = '';
        }
        if (insertSpace) {
          const prevMeta = group[g - 1].meta;
          provTokens.push({
            kind: 'char',
            raw: ' ',
            width: 1,
            logicalLine: prevMeta.logicalLine,
            logicalCol: prevMeta.trimmedWidth,
          });
        }
        if (leadingSgrOnLine) {
          provTokens.push({ kind: 'esc', raw: leadingSgrOnLine });
          emittedSgr = leadingSgrOnLine;
        }
      }

      for (const rawEsc of leadingNonSgr) {
        provTokens.push({ kind: 'esc', raw: rawEsc });
      }
      startIdx = firstContentIdx;
    }

    const emitEnd = isLastInGroup ? trimmed.length : lastCharIdx + 1;
    for (let k = startIdx; k < emitEnd; k++) {
      const tok = trimmed[k];
      if (tok.kind === 'esc') {
        provTokens.push({ kind: 'esc', raw: tok.raw });
        emittedSgr = updateSgrState(emittedSgr, tok.raw);
      } else {
        provTokens.push({
          kind: 'char',
          raw: tok.raw,
          width: tok.width,
          logicalLine: meta.logicalLine,
          logicalCol,
        });
        logicalCol += tok.width;
      }
    }

    // Preserve any trailing non-SGR escapes (e.g. OSC 8 close) on non-final lines
    if (!isLastInGroup) {
      const tailStart = lastCharIdx >= 0 ? lastCharIdx + 1 : startIdx;
      for (let k = tailStart; k < trimmed.length; k++) {
        const tok = trimmed[k];
        if (tok.kind === 'esc' && !isSgrCode(tok.raw)) {
          provTokens.push({ kind: 'esc', raw: tok.raw });
        }
      }
    }
  }

  return wrapProvenanceTokensToVisualRows(provTokens, targetCols, group[0].meta.logicalLine);
}

// ---------- Body Prose & Bullet Soft-Wrap Unwrapping ----------

export interface BodyProseGroupMember {
  index: number;
  contStrip: number;
  insertSpace: boolean;
}

export function isProseCodeFenceLine(plain: string): boolean {
  return BODY_CODE_FENCE_RE.test(plain);
}

function measureLeadingSpaces(plain: string): number {
  let count = 0;
  for (let i = 0; i < plain.length; i++) {
    if (plain[i] === ' ') {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

function getLastVisibleChar(plain: string): string {
  let lastCh = '';
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (getCharDisplayWidth(cp) > 0) {
      lastCh = ch;
    }
  }
  return lastCh;
}

function measureFirstWhitespaceToken(plain: string): {
  width: number;
  firstChar: string;
  firstCharWidth: number;
  allAscii: boolean;
} {
  let width = 0;
  let firstChar = '';
  let firstCharWidth = 0;
  let allAscii = true;
  for (const ch of plain) {
    if (ch === ' ' || ch === '\t') break;
    const cp = ch.codePointAt(0) ?? 0;
    const w = getCharDisplayWidth(cp);
    if (w === 0) continue;
    if (!firstChar) {
      firstChar = ch;
      firstCharWidth = w;
    }
    if (cp > 0x7f || w > 1) {
      allAscii = false;
    }
    width += w;
  }
  return { width, firstChar, firstCharWidth, allAscii };
}

function hasSingleTrailingSpaceRaw(raw: string): boolean {
  const plain = raw.replace(ANSI_TOKEN_RE, '').replace(/\r/g, '');
  const trimmed = plain.trimEnd();
  return trimmed.length > 0 && plain.length === trimmed.length + 1 && plain.endsWith(' ');
}

function matchBodyUserPromptStarterWidth(contentAfterIndent: string): number {
  const m = BODY_USER_PROMPT_STARTER_RE.exec(contentAfterIndent);
  return m ? measurePlainWidth(m[1]) : 0;
}

function isBodyProseExcludedPlain(
  plain: string,
  trimmedWidth: number,
  allowUserPromptStarter = false,
): boolean {
  if (trimmedWidth === 0) return true;
  if (PURE_RULE_RE.test(plain) && (plain.match(RULE_CHAR_RE)?.length ?? 0) >= 4) return true;
  if (BODY_TABLE_CANDIDATE_RE.test(plain)) return true;
  if (BODY_PIPE_TABLE_RE.test(plain)) return true;
  if (BODY_CODE_FENCE_RE.test(plain)) return true;
  if (BODY_DIFF_OR_PROMPT_RE.test(plain)) {
    if (!allowUserPromptStarter) return true;
    const lead = measureLeadingSpaces(plain);
    if (matchBodyUserPromptStarterWidth(plain.slice(lead)) === 0) return true;
  }
  if (BODY_TUI_STATUS_RE.test(plain)) return true;
  if (STATUS_FOOTER_HINT_RE.test(plain)) return true;
  if (BODY_RIGHT_SCROLLBAR_RE.test(plain)) return true;
  return false;
}

function matchBodyListItemMarkerWidth(contentAfterIndent: string): number {
  const m = BODY_LIST_ITEM_MARKER_RE.exec(contentAfterIndent);
  return m ? measurePlainWidth(m[0]) : 0;
}

/**
 * Identifies a contiguous soft-wrapped transcript body prose paragraph, bullet/numbered list
 * item, or in-body user prompt (`> ` / `❯ ` / `› ` as starter only) starting at `startIdx`
 * when the remote pane width `sourceWidth` exceeds the client wrap width.
 *
 * Strictly excludes blanks, dividers, tables, code fences/blocks, diffs, shell prompts, headings,
 * TUI status/attachment/action rows, structured log/key-value rows, and deliberate short hard
 * newlines; a `> ` / `❯ ` / `› ` line is never joined as a continuation onto a preceding line.
 */
export function collectBodyProseGroup(
  items: readonly { raw: string; plain: string }[],
  startIdx: number,
  sourceWidth: number,
  inCodeFenceAt?: readonly boolean[],
): BodyProseGroupMember[] {
  const single: BodyProseGroupMember[] = [{ index: startIdx, contStrip: 0, insertSpace: false }];
  const first = items[startIdx];
  if (!first || sourceWidth < 20 || inCodeFenceAt?.[startIdx]) {
    return single;
  }

  const firstWidth = measurePlainWidth(first.plain);
  if (isBodyProseExcludedPlain(first.plain, firstWidth, true) || first.plain.endsWith('\\')) {
    return single;
  }

  const firstLead = measureLeadingSpaces(first.plain);
  const firstAfterIndent = first.plain.slice(firstLead);
  const firstPromptWidth = matchBodyUserPromptStarterWidth(firstAfterIndent);
  const isPromptStarter = firstPromptWidth > 0;
  const firstMarkerWidth = isPromptStarter
    ? firstPromptWidth
    : matchBodyListItemMarkerWidth(firstAfterIndent);
  const isListStarter = !isPromptStarter && firstMarkerWidth > 0;
  const hasHangingPrefix = isPromptStarter || isListStarter;

  // Plain non-bullet lines (including prompts) deeply indented (>= 6 spaces) are indented code/commands, not body prose
  if (!isListStarter && firstLead >= 6) {
    return single;
  }

  // Fast O(1) bailout when line 0 is too short to have reached or word-wrapped at the remote margin
  const firstContentStart = firstLead + firstMarkerWidth;
  const marginSlack = sourceWidth >= 40 ? 4 : 2;
  const minPossibleStartWidth = Math.min(
    sourceWidth - marginSlack,
    Math.max(firstContentStart + 8, Math.floor(sourceWidth * 0.35)),
  );
  if (firstWidth < minPossibleStartWidth) {
    return single;
  }

  const hangingIndent = hasHangingPrefix ? firstLead + firstMarkerWidth : firstLead;
  let establishedContIndent: number | null = hasHangingPrefix ? null : firstLead;

  const group: BodyProseGroupMember[] = [{ index: startIdx, contStrip: 0, insertSpace: false }];
  let curIdx = startIdx;
  let curPlain = first.plain;
  let curWidth = firstWidth;
  let curRaw = first.raw;

  while (curIdx + 1 < items.length) {
    const nextIdx = curIdx + 1;
    if (inCodeFenceAt?.[nextIdx]) break;
    if (curPlain.endsWith('\\')) break;

    const next = items[nextIdx];
    const nextWidth = measurePlainWidth(next.plain);
    if (isBodyProseExcludedPlain(next.plain, nextWidth)) break;

    const nextLead = measureLeadingSpaces(next.plain);
    const nextAfterIndent = next.plain.slice(nextLead);
    if (nextAfterIndent.length === 0) break;

    // Never merge a new list item, heading, or structured log/record row into the preceding line
    if (
      matchBodyListItemMarkerWidth(nextAfterIndent) > 0 ||
      BODY_STRUCTURED_RECORD_CASE_RE.test(nextAfterIndent) ||
      BODY_STRUCTURED_RECORD_ICASE_RE.test(nextAfterIndent)
    ) {
      break;
    }

    // Leading whitespace indent must match line i's continuation indent
    if (establishedContIndent !== null) {
      if (nextLead !== establishedContIndent) break;
    } else {
      const validHanging =
        nextLead === hangingIndent ||
        nextLead === firstLead ||
        (firstMarkerWidth >= 3 && (nextLead === firstLead + 2 || nextLead === hangingIndent - 1));
      if (!validHanging) break;
    }

    const contStrip = nextLead;
    const isNearRightMargin = curWidth >= sourceWidth - marginSlack;
    const curHasSingleTrailingSpace = hasSingleTrailingSpaceRaw(curRaw);

    const lastChar = getLastVisibleChar(curPlain);
    const lastCharWidth = lastChar ? getCharDisplayWidth(lastChar.codePointAt(0) ?? 0) : 0;
    const firstTok = measureFirstWhitespaceToken(nextAfterIndent);
    if (firstTok.width === 0) break;

    const curContentStart =
      curIdx === startIdx ? firstContentStart : (establishedContIndent ?? firstLead);
    const minFillForWordWrap = Math.max(
      curContentStart + 8,
      Math.floor(sourceWidth * (firstTok.allAscii ? 0.35 : 0.45)),
    );
    const isCjkToCjk = lastCharWidth === 2 && firstTok.firstCharWidth === 2;
    const endsWithCjkSentencePunct = /[。！？：；]$/.test(curPlain);

    const canWordWrap =
      !isNearRightMargin &&
      firstTok.width >= 2 &&
      curWidth >= minFillForWordWrap &&
      curWidth + 1 + firstTok.width > sourceWidth - 2 &&
      (!isCjkToCjk ||
        curHasSingleTrailingSpace ||
        (!endsWithCjkSentencePunct &&
          firstTok.width <= 24 &&
          curWidth >= sourceWidth - 24));

    if (!isNearRightMargin && !canWordWrap) break;

    let insertSpace = false;
    if (curHasSingleTrailingSpace && !(isCjkToCjk && curWidth === sourceWidth - 1)) {
      insertSpace = true;
    } else if (isCjkToCjk) {
      // Zero extra space between CJK-end and CJK-start (e.g. `一` + `次性` -> `一次性`),
      // unless this was an explicit space-delimited word-wrap before the right margin.
      insertSpace = canWordWrap && !isNearRightMargin;
    } else if (canWordWrap) {
      // Word-wrap across ASCII/CJK or English word boundary (e.g. `2560 envs` + `续训`, `S600` + `真机`)
      insertSpace = true;
    } else {
      // Reached remote right margin with at least one width-1 boundary
      const firstCh = firstTok.firstChar;
      const glueBoundary =
        /[/\\_\-(（\[【「"'`]$/.test(lastChar) ||
        /^[/\\_\-.,;:!?）)\]】」"'`、，。：；]/.test(firstCh);
      if (!glueBoundary) {
        if (lastCharWidth === 1 && firstTok.firstCharWidth === 2) {
          if (/[A-Za-z0-9)%]$/.test(lastChar)) {
            insertSpace = true;
          }
        } else if (lastCharWidth === 2 && firstTok.firstCharWidth === 1) {
          if (
            !/[，。：；、！？（）【】《》「」『』—…]$/.test(lastChar) &&
            /[A-Za-z0-9.~]/.test(firstCh)
          ) {
            insertSpace = true;
          }
        } else if (lastCharWidth === 1 && firstTok.firstCharWidth === 1) {
          const curBodyText = curPlain.slice(curContentStart);
          if (curWidth < sourceWidth) {
            insertSpace = true;
          } else {
            const lastSpaceIdx = curBodyText.lastIndexOf(' ');
            if (lastSpaceIdx >= 0) {
              const tailToken = curBodyText.slice(lastSpaceIdx + 1);
              if (
                tailToken.length > 0 &&
                !tailToken.includes('/') &&
                !tailToken.includes('\\') &&
                measurePlainWidth(tailToken) < Math.floor(sourceWidth * 0.5)
              ) {
                insertSpace = true;
              }
            }
          }
        }
      }
    }

    if (establishedContIndent === null) {
      establishedContIndent = nextLead;
    }
    group.push({ index: nextIdx, contStrip, insertSpace });

    curIdx = nextIdx;
    curPlain = next.plain;
    curWidth = nextWidth;
    curRaw = next.raw;
  }

  return group;
}

/**
 * Joins a collected soft-wrapped body prose/bullet group into a single provenance-tagged ANSI
 * stream and re-wraps continuously to `targetCols` with `softWrapped: true` and exact `segments`.
 */
export function reflowJoinedProseGroup(
  entries: ReadonlyArray<{ raw: string; logicalLine: number; contStrip: number; insertSpace: boolean }>,
  targetCols: number,
): { lines: string[]; visualRowMap: VisualRowMapping[] } {
  const analyzed = entries.map((e) => ({
    meta: analyzeComposerLine(e.raw, e.logicalLine),
    contStrip: e.contStrip,
    insertSpace: e.insertSpace,
  }));
  return reflowProvenanceLineGroup(analyzed, targetCols);
}

/**
 * Resolves a 0-indexed visual column on a reflowed row back to its exact original
 * `{ logicalLine, logicalCol }`, honoring fine-grained `segments` when multiple soft-wrapped
 * raw composer lines were joined onto the same visual row.
 */
export function resolveVisualCellToLogical(
  mapping: VisualRowMapping,
  visualCol: number,
): { logicalLine: number; logicalCol: number } {
  const safeCol = Math.max(0, Math.floor(visualCol));
  const segs = mapping.segments;
  if (segs && segs.length > 0) {
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (safeCol < seg.visualEndCol) {
        const clamped = Math.max(seg.visualStartCol, safeCol);
        return {
          logicalLine: seg.logicalLine,
          logicalCol: seg.logicalStartCol + (clamped - seg.visualStartCol),
        };
      }
    }
    const last = segs[segs.length - 1];
    return {
      logicalLine: last.logicalLine,
      logicalCol: last.logicalStartCol + (safeCol - last.visualStartCol),
    };
  }
  return {
    logicalLine: mapping.logicalLine,
    logicalCol: mapping.colOffset + safeCol,
  };
}

/**
 * Projects a raw `(logicalLine, logicalCol)` cursor onto a `visualRowMap` containing fine-grained
 * `segments`. Returns `null` if no segmented row references `logicalLine`.
 */
export function locateLogicalCursorInVisualRowMap(
  visualRowMap: readonly VisualRowMapping[],
  logicalLine: number,
  logicalCol: number,
  maxCols: number,
): { row: number; col: number } | null {
  const safeMax = Math.max(1, Math.floor(maxCols));
  const targetX = Math.max(0, Math.floor(logicalCol));
  const matches: Array<{ row: number; seg: VisualRowSegment }> = [];

  for (let r = 0; r < visualRowMap.length; r++) {
    const segs = visualRowMap[r]?.segments;
    if (!segs) continue;
    for (let s = 0; s < segs.length; s++) {
      if (segs[s].logicalLine === logicalLine) {
        matches.push({ row: r, seg: segs[s] });
      }
    }
  }

  if (matches.length === 0) return null;

  for (let i = 0; i < matches.length; i++) {
    const { row, seg } = matches[i];
    const segLogicalEnd = seg.logicalStartCol + (seg.visualEndCol - seg.visualStartCol);
    if (targetX >= seg.logicalStartCol && targetX < segLogicalEnd) {
      const col = seg.visualStartCol + (targetX - seg.logicalStartCol);
      return { row, col: Math.max(0, Math.min(safeMax - 1, col)) };
    }
  }

  let bestBefore: { row: number; seg: VisualRowSegment } | null = null;
  for (let i = 0; i < matches.length; i++) {
    if (matches[i].seg.logicalStartCol <= targetX) {
      bestBefore = matches[i];
    }
  }
  if (bestBefore) {
    const col = bestBefore.seg.visualStartCol + (targetX - bestBefore.seg.logicalStartCol);
    return { row: bestBefore.row, col: Math.max(0, Math.min(safeMax - 1, col)) };
  }

  const first = matches[0];
  return { row: first.row, col: Math.max(0, Math.min(safeMax - 1, first.seg.visualStartCol)) };
}

// ---------- Single-line Adaptation & Full-Frame Entry Point ----------

export function adaptAnsiLineToCols(
  line: string,
  targetCols: number,
): { text: string; lines: string[]; rowOffsets: number[] } {
  const safeCols = Math.max(20, Math.floor(targetCols));
  const tokens = tokenizeAnsiLine(line);
  const rawWidth = tokensDisplayWidth(tokens);

  if (rawWidth <= safeCols) {
    return { text: line, lines: [line], rowOffsets: [0] };
  }

  const trimmed = trimTrailingSpaces(tokens);
  const trimmedWidth = tokensDisplayWidth(trimmed);
  if (trimmedWidth <= safeCols) {
    const text = tokensToString(trimmed);
    return { text, lines: [text], rowOffsets: [0] };
  }

  // Pure horizontal rule / border line (e.g. ───────) -> clamp cleanly to targetCols
  const plain = tokensPlainText(trimmed);
  if (PURE_RULE_RE.test(plain) && (plain.match(RULE_CHAR_RE)?.length ?? 0) >= 8) {
    const text = truncateTokensToCols(trimmed, safeCols);
    return {
      text,
      lines: [text],
      rowOffsets: [0],
    };
  }

  // Right-aligned single-line status/footer chrome with wide interior gap -> compress gap to fit 1 line,
  // or split cleanly on narrow viewports so alignment padding never produces blank spacer lines.
  // Never run on box-drawing table rows (those are handled by full-block table reflow); only allow
  // lines containing `│`/`┃`/`║` when they are unbordered status-footer bars (e.g. `INSERT │ ? for shortcuts ...`).
  const hasVBar = plain.includes('│') || plain.includes('┃') || plain.includes('║');
  const trimmedPlain = plain.trim();
  const firstPlainCh = trimmedPlain[0] ?? '';
  const lastPlainCh = trimmedPlain[trimmedPlain.length - 1] ?? '';
  const isUnborderedStatusFooter =
    STATUS_FOOTER_HINT_RE.test(plain) &&
    !TABLE_VBAR_SET.has(firstPlainCh) &&
    !TABLE_VBAR_SET.has(lastPlainCh) &&
    !TABLE_LEFT_BORDER_SET.has(firstPlainCh) &&
    !TABLE_RIGHT_BORDER_SET.has(lastPlainCh);
  if (!hasVBar || isUnborderedStatusFooter) {
    const compacted = tryCompactWideSpaces(trimmed, trimmedWidth, safeCols);
    if (compacted !== null) {
      return { text: compacted, lines: [compacted], rowOffsets: [0] };
    }
    const narrowStatus = tryCompactNarrowStatusLine(trimmed, safeCols);
    if (narrowStatus !== null) {
      return narrowStatus;
    }
  }

  // Regular content line -> emit explicit pre-wrapped visual lines carrying SGR styling
  const wrapped = wrapTokensToExplicitLines(trimmed, safeCols, { wordBreak: false });
  return {
    text: tokensToString(trimmed),
    lines: wrapped.lines,
    rowOffsets: computeWrappedRowOffsets(trimmed, safeCols),
  };
}

/**
 * Adapts a full list of ANSI lines to fit `targetCols` without horizontal clipping or table misalignment:
 * - Detects contiguous box-drawing tables (`│` / `─┼─` / `┌┬┐` / scrolled partial tables) and re-lays out
 *   the ENTIRE table to `targetCols` with aligned vertical bars, water-filled column widths, and cell wrapping.
 * - Pure horizontal divider lines clamp cleanly to `targetCols`.
 * - Single-line status bars with wide padding compress interior spaces to stay on 1 row.
 * - Prose/code/command lines pre-wrap explicitly at `targetCols` preserving ANSI colors/styles.
 * - Computes exact post-wrap visual row counts, cursor coordinates, and click-row mapping.
 */
export function adaptAnsiLinesToCols(
  rawLines: string[],
  targetCols: number,
  cursorLogicalLine: number,
  cursorLogicalCol: number,
  options?: AdaptAnsiLinesOptions,
): AdaptedTerminalLines {
  const lines = propagateCrossLineSgr(rawLines);
  const safeCols = Math.max(20, Math.floor(targetCols));
  const explicitSourceWidth =
    typeof options?.sourceWidth === 'number' &&
    Number.isFinite(options.sourceWidth) &&
    options.sourceWidth > 0
      ? Math.floor(options.sourceWidth)
      : null;
  const outLines: string[] = [];
  const visualRowMap: VisualRowMapping[] = [];

  let cursorVisualRow = 0;
  let cursorVisualCol = Math.max(0, Math.min(safeCols - 1, cursorLogicalCol));
  const clampedCursorLine = Math.max(0, Math.min(Math.max(0, lines.length - 1), cursorLogicalLine));

  // Pre-parse potential table rows so contiguous table blocks can be detected & reflowed as a unit
  const parsedTableRows: Array<ParsedTableRow | null> = lines.map((line, idx) =>
    parseTableRow(line, idx),
  );

  // Resolve remote sourceWidth for body prose soft-wrap unwrapping (explicit option or full-width dividers)
  let proseSourceWidth: number | null = explicitSourceWidth;
  if (proseSourceWidth === null) {
    let maxDivW = 0;
    for (let k = 0; k < lines.length; k++) {
      const divW = detectComposerDividerWidth(lines[k]);
      if (divW > maxDivW) maxDivW = divW;
    }
    if (maxDivW > safeCols) {
      proseSourceWidth = maxDivW;
    }
  }
  const canUnwrapBodyProse = proseSourceWidth !== null && proseSourceWidth > safeCols;
  let proseScanItems: Array<{ raw: string; plain: string }> | null = null;
  let inCodeFenceAt: boolean[] | null = null;
  if (canUnwrapBodyProse) {
    proseScanItems = new Array(lines.length);
    inCodeFenceAt = new Array(lines.length);
    let inFence = false;
    for (let k = 0; k < lines.length; k++) {
      const plain = lines[k].replace(ANSI_TOKEN_RE, '').replace(/\r/g, '').trimEnd();
      proseScanItems[k] = { raw: lines[k], plain };
      if (isProseCodeFenceLine(plain)) {
        inCodeFenceAt[k] = true;
        inFence = !inFence;
      } else {
        inCodeFenceAt[k] = inFence;
      }
    }
  }

  let i = 0;
  while (i < lines.length) {
    const firstParsed = parsedTableRows[i];
    if (firstParsed) {
      // Collect maximal contiguous block with compatible vertical bar column positions
      const block: ParsedTableRow[] = [firstParsed];
      let j = i + 1;
      while (j < lines.length) {
        const cand = parsedTableRows[j];
        if (cand && sepColsCompatible(cand.allBarCols, firstParsed.allBarCols)) {
          block.push(cand);
          j += 1;
        } else {
          break;
        }
      }

      if (isValidTableBlock(block)) {
        const blockMaxWidth = block.reduce((m, r) => Math.max(m, r.rawWidth), 0);
        const startVisualRow = outLines.length;

        if (blockMaxWidth <= safeCols) {
          // Entire table already fits within safeCols — emit trimmed lines intact
          for (let k = i; k < j; k++) {
            const single = adaptAnsiLineToCols(lines[k], safeCols);
            const rowStart = outLines.length;
            for (let r = 0; r < single.lines.length; r++) {
              outLines.push(single.lines[r]);
              visualRowMap.push({ logicalLine: k, colOffset: single.rowOffsets[r] ?? 0 });
            }
            if (k === clampedCursorLine) {
              cursorVisualRow = rowStart;
              cursorVisualCol = Math.max(0, Math.min(safeCols - 1, cursorLogicalCol));
            }
          }
          i = j;
          continue;
        }

        const reflowed = renderReflowedTableBlock(block, safeCols);
        if (reflowed) {
          for (let r = 0; r < reflowed.lines.length; r++) {
            outLines.push(reflowed.lines[r]);
            visualRowMap.push(reflowed.visualRowMap[r]);
          }
          if (clampedCursorLine >= i && clampedCursorLine < j) {
            const matchIdx = reflowed.visualRowMap.findIndex(
              (m) => m.logicalLine === clampedCursorLine,
            );
            cursorVisualRow = startVisualRow + (matchIdx >= 0 ? matchIdx : 0);
            cursorVisualCol = Math.max(0, Math.min(safeCols - 1, cursorLogicalCol));
          }
          i = j;
          continue;
        }
      }
    }

    // Detect divider-enclosed multi-line TUI composer input block and continuously re-wrap
    // remote soft-wrapped paragraphs to `safeCols` instead of breaking early at `sourceWidth`.
    const composerBlock = findComposerInputBlock(lines, i, safeCols, explicitSourceWidth);
    if (composerBlock) {
      // Emit top divider line normally
      const topDivRow = outLines.length;
      const adaptedTopDiv = adaptAnsiLineToCols(lines[i], safeCols);
      for (let r = 0; r < adaptedTopDiv.lines.length; r++) {
        outLines.push(adaptedTopDiv.lines[r]);
        visualRowMap.push({ logicalLine: i, colOffset: adaptedTopDiv.rowOffsets[r] ?? 0 });
      }
      if (i === clampedCursorLine) {
        cursorVisualRow = topDivRow;
        cursorVisualCol = Math.max(0, Math.min(safeCols - 1, cursorLogicalCol));
      }

      const blockStartVisualRow = outLines.length;
      const reflowedComposer = reflowComposerInputBlock(
        lines,
        composerBlock.inputStart,
        composerBlock.inputEnd,
        safeCols,
        composerBlock.sourceWidth,
        composerBlock.promptPrefixWidth,
      );
      for (let r = 0; r < reflowedComposer.lines.length; r++) {
        outLines.push(reflowedComposer.lines[r]);
        visualRowMap.push(reflowedComposer.visualRowMap[r]);
      }

      if (
        clampedCursorLine >= composerBlock.inputStart &&
        clampedCursorLine <= composerBlock.inputEnd
      ) {
        const segHit = locateLogicalCursorInVisualRowMap(
          reflowedComposer.visualRowMap,
          clampedCursorLine,
          cursorLogicalCol,
          safeCols,
        );
        if (segHit) {
          cursorVisualRow = blockStartVisualRow + segHit.row;
          cursorVisualCol = segHit.col;
        } else {
          // Standalone unmerged line inside composer block
          const targetX = Math.max(0, cursorLogicalCol);
          let chosenRel = -1;
          for (let r = 0; r < reflowedComposer.visualRowMap.length; r++) {
            const m = reflowedComposer.visualRowMap[r];
            if (m.logicalLine === clampedCursorLine) {
              if (chosenRel < 0 || targetX >= m.colOffset) {
                chosenRel = r;
              } else {
                break;
              }
            }
          }
          if (chosenRel >= 0) {
            cursorVisualRow = blockStartVisualRow + chosenRel;
            const offsetInSubRow = Math.max(
              0,
              targetX - reflowedComposer.visualRowMap[chosenRel].colOffset,
            );
            cursorVisualCol = Math.max(0, Math.min(safeCols - 1, offsetInSubRow));
          }
        }
      }

      i = composerBlock.inputEnd + 1;
      continue;
    }

    // Unwrap soft-wrapped body prose paragraphs and bullet/numbered list items when sourceWidth > safeCols
    if (canUnwrapBodyProse && proseScanItems && inCodeFenceAt && !inCodeFenceAt[i]) {
      const proseGroup = collectBodyProseGroup(
        proseScanItems,
        i,
        proseSourceWidth!,
        inCodeFenceAt,
      );
      if (proseGroup.length >= 2) {
        const blockStartVisualRow = outLines.length;
        const reflowedProse = reflowJoinedProseGroup(
          proseGroup.map((m) => ({
            raw: lines[m.index],
            logicalLine: m.index,
            contStrip: m.contStrip,
            insertSpace: m.insertSpace,
          })),
          safeCols,
        );
        for (let r = 0; r < reflowedProse.lines.length; r++) {
          outLines.push(reflowedProse.lines[r]);
          visualRowMap.push(reflowedProse.visualRowMap[r]);
        }

        const groupEnd = proseGroup[proseGroup.length - 1].index;
        if (clampedCursorLine >= i && clampedCursorLine <= groupEnd) {
          const segHit = locateLogicalCursorInVisualRowMap(
            reflowedProse.visualRowMap,
            clampedCursorLine,
            cursorLogicalCol,
            safeCols,
          );
          if (segHit) {
            cursorVisualRow = blockStartVisualRow + segHit.row;
            cursorVisualCol = segHit.col;
          }
        }

        i = groupEnd + 1;
        continue;
      }
    }

    // Standard non-table line
    const startVisualRow = outLines.length;
    const adapted = adaptAnsiLineToCols(lines[i], safeCols);
    for (let r = 0; r < adapted.lines.length; r++) {
      outLines.push(adapted.lines[r]);
      visualRowMap.push(
        r > 0
          ? { logicalLine: i, colOffset: adapted.rowOffsets[r] ?? 0, softWrapped: true }
          : { logicalLine: i, colOffset: adapted.rowOffsets[r] ?? 0 },
      );
    }

    if (i === clampedCursorLine) {
      const targetX = Math.max(0, cursorLogicalCol);
      let subRowIdx = 0;
      for (let r = 0; r < adapted.rowOffsets.length; r++) {
        if (targetX >= adapted.rowOffsets[r]) {
          subRowIdx = r;
        } else {
          break;
        }
      }
      cursorVisualRow = startVisualRow + subRowIdx;
      const offsetInSubRow = targetX - adapted.rowOffsets[subRowIdx];
      cursorVisualCol = Math.max(0, Math.min(safeCols - 1, offsetInSubRow));
    }

    i += 1;
  }

  return {
    lines: outLines,
    totalVisualRows: Math.max(1, outLines.length),
    cursorVisualRow,
    cursorVisualCol,
    visualRowMap,
  };
}

/**
 * Resolves the `VisualRowMapping` entry for each buffer row in `[0 .. maxRow]`,
 * staying aligned even if xterm.js introduced an extra native `isWrapped` row
 * for any exotic Unicode character width mismatch.
 */
export function resolveVisualRowMappingAtBufferRow(
  buffer: ReflowSelectionBuffer,
  targetRow: number,
  visualRowMap?: readonly VisualRowMapping[] | null,
): VisualRowMapping | undefined {
  if (!visualRowMap || visualRowMap.length === 0 || targetRow < 0 || targetRow >= buffer.length) {
    return undefined;
  }
  const targetLine = buffer.getLine(targetRow);
  if (targetLine?.isWrapped) {
    return undefined;
  }
  let sourceIdx = -1;
  for (let y = 0; y <= targetRow; y++) {
    const line = buffer.getLine(y);
    if (!line?.isWrapped) {
      sourceIdx += 1;
    }
  }
  return sourceIdx >= 0 && sourceIdx < visualRowMap.length ? visualRowMap[sourceIdx] : undefined;
}

/**
 * Extracts selected text from an xterm.js buffer while rejoining soft-wrapped rows
 * introduced by client-side viewport reflow (`adaptAnsiLinesToCols`) so zoomed/narrow
 * terminal selections copy long paths, URLs, and shell commands without spurious `\n` breaks.
 *
 * Real hard newlines, reflowed box-drawing table rows, and Alt+Drag rectangular column
 * selections remain untouched.
 */
export function extractReflowAwareSelection(
  buffer: ReflowSelectionBuffer,
  selectionPos: ReflowSelectionPosition,
  visualRowMap?: readonly VisualRowMapping[] | null,
  fallbackSelection?: string,
): string {
  if (buffer.length <= 0) {
    return fallbackSelection ?? '';
  }

  let startX = selectionPos.start.x;
  let startY = selectionPos.start.y;
  let endX = selectionPos.end.x;
  let endY = selectionPos.end.y;

  if (startY > endY || (startY === endY && startX > endX)) {
    const tmpX = startX;
    const tmpY = startY;
    startX = endX;
    startY = endY;
    endX = tmpX;
    endY = tmpY;
  }

  if (startY === endY && startX === endX) {
    return '';
  }

  const clampedStartY = Math.max(0, startY);
  const clampedEndY = Math.min(buffer.length - 1, endY);
  if (clampedStartY > clampedEndY) {
    return fallbackSelection ?? '';
  }

  // Single visual row has no wrap boundaries to rejoin
  if (clampedStartY === clampedEndY) {
    if (fallbackSelection !== undefined) {
      return fallbackSelection;
    }
    const line = buffer.getLine(clampedStartY);
    return line ? line.translateToString(true, startX, endX).replace(/\u00a0/g, ' ') : '';
  }

  // Map buffer rows in [clampedStartY .. clampedEndY] to visualRowMap entries
  const rowMeta = new Map<number, VisualRowMapping | undefined>();
  let hasAnyReflowSoftWrap = false;
  if (visualRowMap && visualRowMap.length > 0) {
    let sourceIdx = -1;
    for (let y = 0; y <= clampedEndY; y++) {
      const line = buffer.getLine(y);
      if (!line?.isWrapped) {
        sourceIdx += 1;
      }
      if (y >= clampedStartY) {
        const meta =
          !line?.isWrapped && sourceIdx >= 0 && sourceIdx < visualRowMap.length
            ? visualRowMap[sourceIdx]
            : undefined;
        rowMeta.set(y, meta);
        if (y > clampedStartY && meta?.softWrapped) {
          hasAnyReflowSoftWrap = true;
        }
      }
    }
  }

  // Fast path: selection does not cross any client-reflow soft-wrap boundary
  if (!hasAnyReflowSoftWrap && fallbackSelection !== undefined) {
    return fallbackSelection;
  }

  // Preserve xterm.js Alt+Drag rectangular column selection untouched
  if (fallbackSelection !== undefined && startX !== endX) {
    const colLeft = Math.min(startX, endX);
    const colRight = Math.max(startX, endX);
    const colLines: string[] = [];
    for (let y = clampedStartY; y <= clampedEndY; y++) {
      const ln = buffer.getLine(y);
      colLines.push(ln ? ln.translateToString(true, colLeft, colRight).replace(/\u00a0/g, ' ') : '');
    }
    const normalizedFallback = fallbackSelection.replace(/\r\n/g, '\n');
    if (normalizedFallback === colLines.join('\n')) {
      const normalLines: string[] = [];
      for (let y = clampedStartY; y <= clampedEndY; y++) {
        const ln = buffer.getLine(y);
        const seg = ln
          ? ln
              .translateToString(
                true,
                y === clampedStartY ? startX : 0,
                y === clampedEndY ? endX : undefined,
              )
              .replace(/\u00a0/g, ' ')
          : '';
        if (y > clampedStartY && ln?.isWrapped && normalLines.length > 0) {
          normalLines[normalLines.length - 1] += seg;
        } else {
          normalLines.push(seg);
        }
      }
      if (normalizedFallback !== normalLines.join('\n')) {
        return fallbackSelection;
      }
    }
  }

  const logicalLines: string[] = [];
  for (let y = clampedStartY; y <= clampedEndY; y++) {
    const line = buffer.getLine(y);
    const colStart = y === clampedStartY ? startX : 0;
    const colEnd = y === clampedEndY ? endX : undefined;
    const segment = line
      ? line.translateToString(true, colStart, colEnd).replace(/\u00a0/g, ' ')
      : '';
    const isContinuation =
      y > clampedStartY && (Boolean(line?.isWrapped) || Boolean(rowMeta.get(y)?.softWrapped));

    if (isContinuation && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += segment;
    } else {
      logicalLines.push(segment);
    }
  }

  return logicalLines.join('\n');
}

export interface RestoredSelectionRange {
  startCol: number;
  startRow: number;
  length: number;
}

/**
 * Computes the restored linear xterm.js selection (`term.select(startCol, startRow, length)`)
 * after a full-frame rewrite (`\x1b[3J\x1b[2J\x1b[H...`).
 *
 * Without this, `\x1b[3J` triggers xterm.js `CircularList.trimStart(baseY)` -> `SelectionModel.handleTrim(baseY)`,
 * which shifts an active blue selection highlight upward by `baseY` rows on every live frame tick
 * (e.g. a 1-second timer ticking in a zoomed/reflowed `agy` pane).
 */
export function computeRestoredSelectionRange(
  prevSel: ReflowSelectionPosition,
  prevCols: number,
  prevTotalLines: number,
  anchorRowText: string,
  anchorOffsetFromStart: number,
  nextBuffer: ReflowSelectionBuffer,
  nextCols: number,
  nextTotalLines: number,
): RestoredSelectionRange | null {
  if (nextCols <= 0 || nextCols !== prevCols || nextBuffer.length <= 0) {
    return null;
  }

  let startX = prevSel.start.x;
  let startY = prevSel.start.y;
  let endX = prevSel.end.x;
  let endY = prevSel.end.y;

  if (startY > endY || (startY === endY && startX > endX)) {
    const tmpX = startX;
    const tmpY = startY;
    startX = endX;
    startY = endY;
    endX = tmpX;
    endY = tmpY;
  }

  if (startY === endY && startX === endX) {
    return null;
  }

  const trimmedAnchor = anchorRowText.trim();
  const safeAnchorOffset = Math.max(0, Math.min(endY - startY, anchorOffsetFromStart));
  const origAnchorY = startY + safeAnchorOffset;
  const maxBufRow = nextBuffer.length - 1;
  const lineDelta = nextTotalLines - prevTotalLines;

  const rowMatchesAnchor = (rowIdx: number): boolean => {
    if (rowIdx < 0 || rowIdx > maxBufRow) return false;
    const line = nextBuffer.getLine(rowIdx);
    if (!line) return false;
    return line.translateToString(true).trim() === trimmedAnchor;
  };

  let rowShift = 0;
  if (trimmedAnchor.length > 0) {
    if (rowMatchesAnchor(origAnchorY)) {
      rowShift = 0;
    } else if (lineDelta !== 0 && rowMatchesAnchor(origAnchorY + lineDelta)) {
      rowShift = lineDelta;
    } else {
      let found: number | null = null;
      for (let d = 1; d <= 12; d++) {
        if (rowMatchesAnchor(origAnchorY - d)) {
          found = -d;
          break;
        }
        if (rowMatchesAnchor(origAnchorY + d)) {
          found = d;
          break;
        }
      }
      // If selected text itself updated in-place (e.g. a ticking timer line), keep exact row instead of jumping
      rowShift = found !== null ? found : 0;
    }
  } else {
    rowShift = lineDelta;
  }

  const nextStartY = startY + rowShift;
  const nextEndY = endY + rowShift;
  if (nextStartY < 0 || nextEndY > maxBufRow) {
    return null;
  }

  const clampedStartX = Math.max(0, Math.min(nextCols, startX));
  const clampedEndX = Math.max(0, Math.min(nextCols, endX));
  const length = (nextEndY - nextStartY) * nextCols + (clampedEndX - clampedStartX);
  if (length <= 0) {
    return null;
  }

  return {
    startCol: clampedStartX,
    startRow: nextStartY,
    length,
  };
}

export interface AltScreenViewportSliceResult {
  lines: string[];
  visualRowMap: VisualRowMapping[] | null;
  sliceStart: number;
  maxBottomOffset: number;
  cursorViewportRow: number;
  cursorInViewport: boolean;
}

/**
 * Vertically fits an alt-screen TUI frame into an exact `viewportRows`-line
 * window (used on both desktop and mobile) so zoomed or wrapped fonts fill the
 * exact terminal viewport height without producing an extra vertical scrollbar
 * or pushing the bottom prompt / status bar off-screen.
 *
 * - Default (`bottomOffsetRows = 0`) anchors to the bottom `viewportRows` lines
 *   (keeping the `>` input box and `-- INSERT --` footer pinned at the bottom).
 * - If the live cursor sits above that bottom window (e.g. `vim` / `htop` / top menu)
 *   and `bottomOffsetRows === 0`, shifts the slice upward to keep the cursor in view.
 * - When `bottomOffsetRows > 0`, shifts the window upward by that many rows so the
 *   user can smoothly scroll through wrapped lines while keeping exact viewport height
 *   (`baseY === 0`, zero scrollbar) and preserving their reading position independently.
 * - Preserves exact `VisualRowMapping` indices so clicks and soft-wrap-aware copy
 *   remain pixel-accurate at any scroll offset.
 */
export function sliceAltScreenViewportRows(
  lines: readonly string[],
  viewportRows: number,
  cursorVisualRow: number,
  visualRowMap: readonly VisualRowMapping[] | null,
  bottomOffsetRows: number = 0,
): AltScreenViewportSliceResult {
  const total = lines.length;
  const rows = Math.max(1, Math.floor(viewportRows));

  if (total <= rows || rows < 5) {
    const clampedCursor = Math.max(0, Math.min(Math.max(0, total - 1), cursorVisualRow));
    return {
      lines: [...lines],
      visualRowMap: visualRowMap ? [...visualRowMap] : null,
      sliceStart: 0,
      maxBottomOffset: 0,
      cursorViewportRow: clampedCursor,
      cursorInViewport: cursorVisualRow >= 0 && cursorVisualRow < total,
    };
  }

  const maxBottomOffset = total - rows;
  const clampedOffset = Math.max(0, Math.min(maxBottomOffset, Math.floor(bottomOffsetRows || 0)));

  let sliceStart = maxBottomOffset - clampedOffset;
  if (clampedOffset === 0 && cursorVisualRow >= 0 && cursorVisualRow < sliceStart) {
    sliceStart = Math.max(0, Math.min(maxBottomOffset, cursorVisualRow - 2));
  }

  const slicedLines = lines.slice(sliceStart, sliceStart + rows);
  const nextRowMap: VisualRowMapping[] = visualRowMap
    ? visualRowMap.slice(sliceStart, sliceStart + rows)
    : Array.from({ length: slicedLines.length }, (_, idx) => ({
        logicalLine: sliceStart + idx,
        colOffset: 0,
      }));

  const cursorInViewport =
    cursorVisualRow >= sliceStart && cursorVisualRow < sliceStart + slicedLines.length;

  return {
    lines: slicedLines,
    visualRowMap: nextRowMap,
    sliceStart,
    maxBottomOffset,
    cursorViewportRow: Math.max(0, Math.min(rows - 1, cursorVisualRow - sliceStart)),
    cursorInViewport,
  };
}

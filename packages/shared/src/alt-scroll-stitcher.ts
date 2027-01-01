import {
  adaptAnsiLineToCols,
  adaptAnsiLinesToCols,
  collectBodyProseGroup,
  getCharDisplayWidth,
  isProseCodeFenceLine,
  locateLogicalCursorInVisualRowMap,
  propagateCrossLineSgr,
  reflowJoinedProseGroup,
  type VisualRowMapping,
} from './terminal-reflow.js';

export const DEFAULT_ALT_SCROLL_MAX_BODY_LINES = 1000;
export const DEFAULT_ALT_SCROLL_PREFETCH_THRESHOLD = 20;

const ANSI_STRIP_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

const PURE_RULE_RE = /^[\s─━═┄┅┈┉\-_=~•·╭╮╰╯┌┐└┘┬┴┼├┤╔╗╚╝╦╩╬╠╣]+$/;
const HORIZONTAL_DIVIDER_RE = /^\s*[╭┌╔]?[─━═\-]{6,}[╮┐╗]?\s*$/;
const BOTTOM_BORDER_RE = /^\s*[╰└╚]?[─━═\-]{6,}[╯┘╝]?\s*$/;
const COL0_WIDE_DIVIDER_RE = /^[─━═]{20,}$/;
const PROMPT_LINE_RE = /^\s*(?:[│┃║|]\s*)?[❯›>➜λ](?:\s.*)?$/;
const BARE_PROMPT_LINE_RE = /^\s*(?:[│┃║|]\s*)?[❯›>➜λ]\s*$/;
const STICKY_PROMPT_START_RE = /^[❯›>]\s+\S/;
const POPUP_TRIGGER_PROMPT_RE = /^\s*(?:[│┃║|]\s*)?[❯›>➜λ](?:\s+.*(?:^|\s)|\s*)[/@]\S*/;
const POPUP_ITEM_LINE_RE =
  /^\s*(?:[│┃║|╭┌╔]|[❯›>•▸▹→*]\s*[/@]|[/@][a-zA-Z0-9._:/-]+)/;
const TUI_FOOTER_HINT_RE =
  /(?:--\s*(?:INSERT(?:\s*\([^)]*\))?|NORMAL|VISUAL(?:\s+(?:LINE|BLOCK))?|V-LINE|V-BLOCK|(?:V-)?REPLACE|SELECT|COMMAND)\s*--|^\s*(?:INSERT|NORMAL|VISUAL|REPLACE)\s*[│|]|\?\s+for\s+shortcuts|\besc(?:ape)?\s+(?:to\s+)?(?:interrupt|cancel|close|dismiss|go\s+back|back|exit)\b|(?:↑\/↓|▲\/▼)\s+(?:scroll|navigate|move|select)\b|shift\+tab\s+to\s+cycle|ctrl\+[a-z]\s+to\b)/i;
const TUI_MODAL_FOOTER_RE =
  /(?:\besc(?:ape)?\s+(?:to\s+)?(?:cancel|close|dismiss|go\s+back|back|exit)\b|(?:↑\/↓|▲\/▼)\s+(?:scroll|navigate|move|select)\b|(?:←\/→|tab)\s+(?:to\s+)?(?:cycle|switch|effort)\b|pgup\/pgdown\s+page\b)/i;

const SCROLL_DEPTH_OVERLAY_RE =
  /^\s*([↓↑▼▲])\s*(\d+)\s+lines?(?:\s*[·•,|]\s*\d+\s+turns?|\s*[·•,|]\s*[^·•\n]{1,24})?(?:\s*…)?\s*$/i;
const INLINE_SCROLL_DEPTH_SUFFIX_RE =
  /\s{2,}([↓↑▼▲])\s*(\d+)\s+lines?(?:\s*[·•,|]\s*\d+\s+turns?|\s*[·•,|]\s*[^·•\n]{1,24})?(?:\s*…)?\s*$/i;
const MAX_LIVE_STATUS_BLOCK_ROWS = 20;
const LIVE_SPINNER_HEADER_RE = /^\s{0,4}[\u2801-\u28ff]\s+\S/;
const LIVE_STATUS_BRANCH_RE = /^\s{0,6}[⎿└╰┗├]\s+\S/;
const LIVE_CHECKLIST_STEP_RE = /^\s{1,10}[●○✓✔✗✕✖⊘◉◎◌•☐☑☒▸▶]\s+\S/;
const COMPOSER_MEDIA_ATTACHED_RE =
  /^\s*[▸▾►▼]\s*(?:📎\s*)?\d+\s+(?:media|files?|images?|attachments?)\s+attached\b/i;
const COMPOSER_EXPANDED_ATTACHMENT_RE =
  /^\s*[▾▼]\s*(?:📎\s*)?\d+\s+(?:media|files?|images?|attachments?)\s+attached\b/i;
const GENERIC_ATTACHMENT_PILL_RE =
  /^\s*[▸▾►▼]\s*📎\s*\d+\s+(?:media|files?|images?|attachments?)\b/i;

const RIGHT_SCROLLBAR_RE = /[█▓▒░│┃║▎▍▌▋▊▉▐╽╿╷╵]+\s*$/;
const TABLE_CANDIDATE_RE = /[│┃║┌┬┐├┼┤└┴┘╭╮╰╯╔╦╗╠╬╣╚╩╝]/;

export type AltScrollChromeMode = 'auto' | 'pinned' | 'inline';

export interface AltScrollFrameInput {
  /** Pane identifier; switching paneKey resets cached history cleanly. */
  paneKey?: string;
  /** Raw pane width in columns. Changing width resets cached history. */
  width: number;
  /** Raw pane height in rows. Changing height resets cached history. */
  height: number;
  /** Raw ANSI lines of the current screen frame. */
  lines: readonly string[];
  /** 0-indexed logical cursor column in the raw frame. */
  cursorX: number;
  /** 0-indexed logical cursor row in the raw frame. */
  cursorY: number;
  /** Whether the cursor is visible in the raw frame. Defaults to true. */
  cursorVisible?: boolean;
  /** Whether the pane is currently in alternate screen mode; false resets the stitcher. */
  alternateOn: boolean;
}

export interface AltScrollBodyLine {
  readonly id: number;
  raw: string;
  norm: string;
}

export type AltScrollIngestOutcome =
  | 'init'
  | 'reset'
  | 'noop'
  | 'updated'
  | 'scrolled_up'
  | 'scrolled_down';

export interface AltScrollIngestResult {
  outcome: AltScrollIngestOutcome;
  /**
   * Signed shift detected in the body region:
   * - `> 0`: content moved down on screen (user scrolled UP into older history).
   * - `< 0`: content moved up on screen (user scrolled DOWN or new output streamed at bottom).
   * - `0`: no shift (in-place update, chrome-only update, init, or reset).
   */
  shift: number;
  prependedLines: number;
  appendedLines: number;
  remoteScrolledUp: boolean;
  hasUnseenOutput: boolean;
  bodyLineCount: number;
  remoteWindowStart: number;
  remoteBodyHeight: number;
}

export interface AltScrollViewportOptions {
  /** Exact number of visible rows in the xterm.js viewport. */
  viewportRows: number;
  /**
   * Optional wrap column width when viewport cols < frame width.
   * Pass `null` or `undefined` when no client-side wrapping is active.
   */
  wrapCols?: number | null;
  /**
   * Chrome layout strategy:
   * - `'pinned'`: pins `topChrome` at top and `bottomChrome` at bottom; scrolls body in middle.
   * - `'inline'`: attaches `topChrome` before body and `bottomChrome` once at tail of body.
   * - `'auto'` (default): uses `'pinned'` when `bottomChrome` fits cleanly (<= 52% of `viewportRows`
   *   with >= 6 body rows on tall desktop viewports `viewportRows >= 18`, or <= 30% with >= 4 body
   *   rows on shorter viewports); otherwise `'inline'`.
   */
  chromeMode?: AltScrollChromeMode;
  /**
   * Optional explicit visual scroll offset from the bottom (`0` = bottom).
   * When omitted, uses the stitcher's internal `lineId`-anchored scroll position.
   */
  bottomOffsetRows?: number;
  /**
   * Number of visual rows from the top/bottom cached edge that triggers proactive edge prefetch.
   * Defaults to stitcher's `prefetchThresholdRows` (20).
   */
  prefetchThresholdRows?: number;
  /**
   * Optional symmetric top/bottom overscan row count for GPU-composited sub-pixel scrolling
   * in `'inline'` chrome mode (e.g., `6` adds 6 hidden rows above and 6 hidden rows below the
   * visible slice so `translate3d` tracks fingers at 120Hz with zero xterm writes per pixel).
   * Ignored in `'pinned'` mode; defaults to `0`.
   */
  overscanRows?: number;
}

export interface AltScrollEdgePrefetch {
  rowsAboveViewport: number;
  rowsBelowViewport: number;
  nearTopEdge: boolean;
  /** True when within bottom prefetch threshold AND `remoteScrolledUp` is true. */
  nearBottomEdge: boolean;
  /** True when within bottom prefetch threshold regardless of `remoteScrolledUp`. */
  withinBottomThreshold: boolean;
  recommendedDirection: 'up' | 'down' | null;
}

export interface AltScrollRemoteBodyRowRange {
  startRow0: number;
  endRow0: number;
  /** 1-indexed first row of scrollable body (safe for SGR mouse coordinates). */
  startRow1: number;
  /** 1-indexed last row of scrollable body (safe for SGR mouse coordinates). */
  endRow1: number;
  /** 1-indexed middle row of scrollable body (ideal target for SGR wheel sequences). */
  midRow1: number;
}

export interface AltScrollViewportResult {
  lines: string[];
  visualRowMap: VisualRowMapping[];
  cursorViewportRow: number;
  cursorViewportCol: number;
  cursorInViewport: boolean;
  cursorVisible: boolean;
  totalScrollableRows: number;
  scrollableViewportRows: number;
  topVisualRow: number;
  maxTopVisualRow: number;
  bottomOffsetRows: number;
  isAtLocalBottom: boolean;
  /** True only when BOTH local viewport AND remote TUI are anchored at the live bottom. */
  isAtLiveBottom: boolean;
  remoteScrolledUp: boolean;
  /** Exact remaining lines reported by a remote TUI scroll-down indicator (e.g. `↓ 482 lines`), or `0` when absent. */
  remoteDownScrollCount: number;
  hasUnseenOutput: boolean;
  effectiveChromeMode: 'pinned' | 'inline';
  topChromeRows: number;
  bottomChromeRows: number;
  /** Active symmetric overscan rows prepended/appended around the visible window (`0` in pinned mode). */
  overscanRows: number;
  edgePrefetch: AltScrollEdgePrefetch;
  remoteBodyRowRange: AltScrollRemoteBodyRowRange;
}

export interface AltScrollStepResult {
  /** Signed visual rows actually scrolled locally (+ = up, - = down). */
  consumedRows: number;
  /** Signed leftover visual rows past the local boundary (`consumedRows + remainingRows === deltaRows`). */
  remainingRows: number;
  viewport: AltScrollViewportResult;
}

export interface AltScrollAnchor {
  lineId: number;
  subRow: number;
}

export interface AltScrollStitcherOptions {
  /** Maximum logical body lines retained in the ring buffer (default 400). */
  maxBodyLines?: number;
  /** Default visual-row threshold for edge prefetch detection (default 5). */
  prefetchThresholdRows?: number;
}

export interface AltScrollStitcherSnapshot {
  initialized: boolean;
  paneKey: string | null;
  width: number;
  height: number;
  topChrome: string[];
  bodyLines: Array<{ id: number; raw: string }>;
  bottomChrome: string[];
  remoteWindowStart: number;
  remoteBodyHeight: number;
  evictedNewerCount: number;
  remoteScrolledUp: boolean;
  isPinnedToBottom: boolean;
  hasUnseenOutput: boolean;
  anchor: AltScrollAnchor | null;
  headStickyPrompt?: string | null;
}

export interface AltScrollFrameOverlayRegions {
  stickyTopCount: number;
  stickyTopPromptRaw: string | null;
  stickyTopPromptNorm: string | null;
  stickyTopDividerRaw: string | null;
  bodyStart: number;
  bodyEndExclusive: number;
  ephemeralBottomCount: number;
  ephemeralBottomScrollDir: 'down' | 'up' | null;
  ephemeralBottomScrollCount: number;
  liveStatusHeaderRow: number | null;
  inlineBottomScrollRow: number | null;
  ephemeralGapRow?: number | null;
  bottomChromeStart: number;
}

interface StickyPromptHeader {
  promptRaw: string;
  promptNorm: string;
  dividerRaw: string | null;
}

interface WrappedSingleCacheEntry {
  cols: number;
  raw: string;
  lines: string[];
  rowOffsets: number[];
}

interface WrappedTableCacheEntry {
  cols: number;
  lines: string[];
  visualRowMap: VisualRowMapping[];
}

interface WrappedProseGroupCacheEntry {
  cols: number;
  sourceWidth: number;
  raws: string[];
  lines: string[];
  visualRowMap: VisualRowMapping[];
}

interface VisualUnit {
  lineId: number;
  subRow: number;
  text: string;
  mapping: VisualRowMapping;
  sourceKind: 'top' | 'body' | 'bottom';
  sourceIdx: number;
  /** Additional logical `lineId`s merged into this visual row via prose soft-wrap unwrapping. */
  coveredLineIds?: number[];
}

interface ShiftAlignmentMatch {
  shift: number;
  bodyDelta: number;
  score: number;
  matchedCount: number;
  matchedNonBlank: number;
  /** Matched span [mStart..mEnd] in `next` coordinates. */
  mStart: number;
  mEnd: number;
  bodyTop: number;
  bodyBottom: number;
}

function stripAnsiPlain(text: string): string {
  if (!text) return '';
  return text.replace(ANSI_STRIP_RE, '');
}

function measurePlainDisplayWidth(plain: string): number {
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) {
      width += getCharDisplayWidth(cp);
    }
  }
  return width;
}

/**
 * Strips ANSI escapes and masks right-edge TUI scrollbar tracks/thumbs so
 * consecutive scrolled frames align cleanly even as the scrollbar moves.
 */
export function normalizeAltScrollLineForMatch(line: string, paneWidth?: number): string {
  if (!line) return '';
  let plain = stripAnsiPlain(line).replace(/\r/g, '');
  if (!plain) return '';

  const sbMatch = plain.match(RIGHT_SCROLLBAR_RE);
  if (sbMatch && sbMatch.index !== undefined) {
    const rightWidth = measurePlainDisplayWidth(plain.trimEnd());
    const prefix = plain.slice(0, sbMatch.index);
    const hasWideGapBeforeGlyph = /\s{2,}$/.test(prefix);
    const nearRightEdge =
      typeof paneWidth === 'number' && paneWidth >= 20 && rightWidth >= paneWidth - 2;
    if (nearRightEdge || (hasWideGapBeforeGlyph && rightWidth >= 20)) {
      plain = prefix;
    }
  }

  return plain.trimEnd();
}

function isHorizontalDivider(normLine: string): boolean {
  return HORIZONTAL_DIVIDER_RE.test(normLine) || BOTTOM_BORDER_RE.test(normLine);
}

function isPureRuleOrBorder(normLine: string): boolean {
  const trimmed = normLine.trim();
  return trimmed.length > 0 && PURE_RULE_RE.test(trimmed);
}

function parseScrollDepthOverlay(
  normLine: string
): { direction: 'down' | 'up'; count: number } | null {
  const m = SCROLL_DEPTH_OVERLAY_RE.exec(normLine);
  if (!m) return null;
  const arrow = m[1];
  const count = Number.parseInt(m[2], 10);
  if (!Number.isFinite(count) || count < 0) return null;
  return {
    direction: arrow === '↓' || arrow === '▼' ? 'down' : 'up',
    count,
  };
}

function parseInlineScrollDepthSuffix(
  normLine: string
): { direction: 'down' | 'up'; count: number; matchIndex: number } | null {
  const m = INLINE_SCROLL_DEPTH_SUFFIX_RE.exec(normLine);
  if (!m || m.index === undefined) return null;
  if (normLine.slice(0, m.index).trim().length === 0) return null;
  const arrow = m[1];
  const count = Number.parseInt(m[2], 10);
  if (!Number.isFinite(count) || count < 0) return null;
  return {
    direction: arrow === '↓' || arrow === '▼' ? 'down' : 'up',
    count,
    matchIndex: m.index,
  };
}

/**
 * Strips a right-aligned `↓ N lines` / `↓ N lines · M turns` suffix from a live Braille spinner
 * header row while preserving ANSI escapes on the left status text and preventing SGR color bleed.
 */
function stripInlineScrollDepthSuffixFromAnsi(rawLine: string): {
  strippedRaw: string;
  parsed: { direction: 'down' | 'up'; count: number } | null;
} {
  if (!rawLine) return { strippedRaw: rawLine, parsed: null };
  interface AnsiPiece {
    kind: 'esc' | 'char';
    raw: string;
  }
  const tokens: AnsiPiece[] = [];
  const plainChars: string[] = [];
  const charTokenIndices: number[] = [];

  ANSI_STRIP_RE.lastIndex = 0;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = ANSI_STRIP_RE.exec(rawLine)) !== null) {
    if (m.index > lastIdx) {
      for (const ch of rawLine.slice(lastIdx, m.index)) {
        charTokenIndices.push(tokens.length);
        plainChars.push(ch);
        tokens.push({ kind: 'char', raw: ch });
      }
    }
    tokens.push({ kind: 'esc', raw: m[0] });
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < rawLine.length) {
    for (const ch of rawLine.slice(lastIdx)) {
      charTokenIndices.push(tokens.length);
      plainChars.push(ch);
      tokens.push({ kind: 'char', raw: ch });
    }
  }

  let plain = plainChars.join('').replace(/\r/g, '');
  let parsed = parseInlineScrollDepthSuffix(plain);
  if (!parsed) {
    const sbMatch = plain.match(RIGHT_SCROLLBAR_RE);
    if (sbMatch && sbMatch.index !== undefined && /\s{2,}$/.test(plain.slice(0, sbMatch.index))) {
      plain = plain.slice(0, sbMatch.index);
      parsed = parseInlineScrollDepthSuffix(plain);
    }
  }
  if (!parsed) {
    return { strippedRaw: rawLine, parsed: null };
  }

  let lastKeepPlainIdx = parsed.matchIndex - 1;
  while (
    lastKeepPlainIdx >= 0 &&
    (plainChars[lastKeepPlainIdx] === ' ' || plainChars[lastKeepPlainIdx] === '\t')
  ) {
    lastKeepPlainIdx -= 1;
  }
  if (lastKeepPlainIdx < 0) {
    return { strippedRaw: rawLine, parsed: null };
  }

  const lastKeepTokenIdx = charTokenIndices[lastKeepPlainIdx];
  let out = '';
  let hasOpenSgr = false;
  for (let i = 0; i <= lastKeepTokenIdx; i++) {
    const tok = tokens[i];
    out += tok.raw;
    if (tok.kind === 'esc' && tok.raw.startsWith('\x1b[') && tok.raw.endsWith('m')) {
      hasOpenSgr = !(tok.raw === '\x1b[0m' || tok.raw === '\x1b[m' || tok.raw === '\x1b[00m');
    }
  }
  // Retain any immediately trailing SGR reset escapes before the stripped gap
  for (let i = lastKeepTokenIdx + 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== 'esc') break;
    if (
      tok.raw === '\x1b[0m' ||
      tok.raw === '\x1b[m' ||
      tok.raw === '\x1b[00m' ||
      tok.raw === '\x1b[39m' ||
      tok.raw === '\x1b[49m' ||
      tok.raw === '\x1b[22m'
    ) {
      out += tok.raw;
      if (tok.raw === '\x1b[0m' || tok.raw === '\x1b[m' || tok.raw === '\x1b[00m' || tok.raw === '\x1b[39m') {
        hasOpenSgr = false;
      }
    } else {
      break;
    }
  }
  if (hasOpenSgr) {
    out += '\x1b[0m';
  }
  return {
    strippedRaw: out,
    parsed: { direction: parsed.direction, count: parsed.count },
  };
}

/**
 * Validates that `[headerRow .. endExclusive - 1]` forms a contiguous `agy` live status block:
 * a Braille spinner header row (`LIVE_SPINNER_HEADER_RE`) optionally followed by a `⎿`/`└` tree
 * branch (`Tip:` or first Goal step), indented checklist step rows (`●○✓✔✗✕✖⊘...`), and their
 * indented wrapped continuation lines (with zero blank lines).
 */
function isValidLiveStatusBlock(
  normLines: readonly string[],
  headerRow: number,
  endExclusive: number
): boolean {
  const blockLen = endExclusive - headerRow;
  if (blockLen < 1 || blockLen > MAX_LIVE_STATUS_BLOCK_ROWS) return false;
  if (!LIVE_SPINNER_HEADER_RE.test(normLines[headerRow])) return false;
  if (blockLen === 1) return true;

  let sawBranchOrChecklist = false;
  let headerContLines = 0;
  let itemContLines = 0;

  for (let r = headerRow + 1; r < endExclusive; r++) {
    const nLine = normLines[r];
    if (nLine.trim().length === 0) return false;
    if (
      isHorizontalDivider(nLine) ||
      PROMPT_LINE_RE.test(nLine) ||
      LIVE_SPINNER_HEADER_RE.test(nLine) ||
      parseScrollDepthOverlay(nLine) !== null ||
      COMPOSER_MEDIA_ATTACHED_RE.test(nLine) ||
      GENERIC_ATTACHMENT_PILL_RE.test(nLine)
    ) {
      return false;
    }

    if (LIVE_STATUS_BRANCH_RE.test(nLine) || LIVE_CHECKLIST_STEP_RE.test(nLine)) {
      sawBranchOrChecklist = true;
      itemContLines = 0;
      continue;
    }

    if (!/^\s{2,}\S/.test(nLine)) {
      return false;
    }

    if (!sawBranchOrChecklist) {
      headerContLines += 1;
      if (headerContLines > 2) return false;
    } else {
      itemContLines += 1;
      if (itemContLines > 3) return false;
    }
  }

  return true;
}

function isCol0WideDivider(normLine: string, paneWidth?: number): boolean {
  if (!COL0_WIDE_DIVIDER_RE.test(normLine)) return false;
  const minWidth =
    typeof paneWidth === 'number' && paneWidth >= 30
      ? Math.max(20, Math.floor(paneWidth * 0.65))
      : 20;
  return measurePlainDisplayWidth(normLine) >= minWidth;
}

function isWideComposerDivider(normLine: string, paneWidth?: number): boolean {
  if (!isHorizontalDivider(normLine)) return false;
  const trimmedWidth = measurePlainDisplayWidth(normLine.trim());
  const minWidth =
    typeof paneWidth === 'number' && paneWidth >= 30
      ? Math.max(20, Math.floor(paneWidth * 0.65))
      : 16;
  return trimmedWidth >= minWidth;
}

function areMatchingComposerDividers(
  topLine: string,
  botLine: string,
  paneWidth?: number
): boolean {
  if (!isWideComposerDivider(topLine, paneWidth) || !isWideComposerDivider(botLine, paneWidth)) {
    return false;
  }
  const topW = measurePlainDisplayWidth(topLine.trim());
  const botW = measurePlainDisplayWidth(botLine.trim());
  return Math.abs(topW - botW) <= 4;
}

function areFullWidthComposerDividers(
  topLine: string,
  botLine: string,
  paneWidth?: number
): boolean {
  if (!isCol0WideDivider(topLine, paneWidth) || !isCol0WideDivider(botLine, paneWidth)) {
    return false;
  }
  const topW = measurePlainDisplayWidth(topLine);
  const botW = measurePlainDisplayWidth(botLine);
  if (Math.abs(topW - botW) > 4) return false;
  if (typeof paneWidth === 'number' && paneWidth >= 30) {
    return Math.min(topW, botW) >= Math.floor(paneWidth * 0.85);
  }
  return true;
}

function looksLikePopupItemsRange(
  normLines: readonly string[],
  startRow: number,
  endRowInclusive: number,
  minHits = 1
): boolean {
  let inspected = 0;
  let popupHits = 0;
  let firstIndentedMarker = false;
  let indentedRows = 0;
  let twoColMarker = false;
  for (let r = startRow; r <= endRowInclusive && inspected < 4; r++) {
    const line = normLines[r];
    if (line.trim().length === 0) continue;
    if (isHorizontalDivider(line) || TUI_FOOTER_HINT_RE.test(line)) break;
    if (inspected === 0) {
      firstIndentedMarker = /^\s{2,}[❯›>•▸▹→]\s+\S/.test(line);
      twoColMarker = /^\s*[❯›>]\s+\S.*\s{2,}\S/.test(line);
    }
    if (/^\s{2,}\S/.test(line)) {
      indentedRows += 1;
    }
    inspected += 1;
    if (POPUP_ITEM_LINE_RE.test(line)) {
      popupHits += 1;
    }
  }
  if (inspected === 0) return false;
  if (popupHits >= Math.min(Math.max(minHits, 1), inspected) && popupHits >= minHits) {
    return true;
  }
  // Also recognize indented menu selection lists (e.g. `/model` picker `  ❯ Gemini Neon   ...`)
  if (firstIndentedMarker && (indentedRows >= 2 || twoColMarker)) {
    return true;
  }
  if (twoColMarker && inspected >= 2 && indentedRows >= 1) {
    return true;
  }
  return false;
}

function looksLikePopupBelow(
  normLines: readonly string[],
  topDiv: number,
  botDiv: number,
  lastVisible: number
): boolean {
  for (let r = topDiv + 1; r < botDiv; r++) {
    if (POPUP_TRIGGER_PROMPT_RE.test(normLines[r])) {
      return true;
    }
  }
  return looksLikePopupItemsRange(normLines, botDiv + 1, lastVisible, 2);
}

/**
 * Inspects ANSI SGR state active at the first visible character of `rawLine` to distinguish
 * styled `agy` user prompt rows (bold + blue/accent, e.g. `\x1b[1m\x1b[34m> ...`) from
 * dim/gray/italic assistant Markdown blockquotes (`\x1b[90m> ...`, `\x1b[2m> ...`, `\x1b[3m> ...`).
 */
function inspectLeadingPromptAnsi(rawLine: string): {
  hasAnsi: boolean;
  isBoldAccent: boolean;
  isBlockquoteStyled: boolean;
} {
  let hasAnsi = false;
  let bold = false;
  let dim = false;
  let italic = false;
  let accentFg = false;
  let grayFg = false;

  let idx = 0;
  while (idx < rawLine.length) {
    if (rawLine[idx] === '\x1b') {
      ANSI_STRIP_RE.lastIndex = idx;
      const m = ANSI_STRIP_RE.exec(rawLine);
      if (m && m.index === idx) {
        hasAnsi = true;
        const seq = m[0];
        if (seq.startsWith('\x1b[') && seq.endsWith('m')) {
          const body = seq.slice(2, -1);
          const parts = body.length === 0 ? [0] : body.split(';').map((p) => Number.parseInt(p, 10));
          for (let k = 0; k < parts.length; k++) {
            const code = Number.isFinite(parts[k]) ? parts[k] : 0;
            if (code === 0) {
              bold = false;
              dim = false;
              italic = false;
              accentFg = false;
              grayFg = false;
            } else if (code === 1) {
              bold = true;
              dim = false;
            } else if (code === 2) {
              dim = true;
              bold = false;
            } else if (code === 3) {
              italic = true;
            } else if (code === 22) {
              bold = false;
              dim = false;
            } else if (code === 23) {
              italic = false;
            } else if (code === 39) {
              accentFg = false;
              grayFg = false;
            } else if (code === 90 || code === 37) {
              grayFg = true;
              accentFg = false;
            } else if (
              code === 34 ||
              code === 94 ||
              code === 36 ||
              code === 96 ||
              code === 32 ||
              code === 92 ||
              code === 35 ||
              code === 95
            ) {
              accentFg = true;
              grayFg = false;
            } else if (code === 38) {
              const mode = parts[k + 1];
              if (mode === 5 && k + 2 < parts.length) {
                const c = parts[k + 2];
                // Grayscale ramp 232..255 or standard gray 7/8
                if (c === 7 || c === 8 || (c >= 232 && c <= 255)) {
                  grayFg = true;
                  accentFg = false;
                } else {
                  accentFg = true;
                  grayFg = false;
                }
                k += 2;
              } else if (mode === 2 && k + 4 < parts.length) {
                const r = parts[k + 2];
                const g = parts[k + 3];
                const b = parts[k + 4];
                const spread = Math.max(r, g, b) - Math.min(r, g, b);
                if (spread < 24) {
                  grayFg = true;
                  accentFg = false;
                } else {
                  accentFg = true;
                  grayFg = false;
                }
                k += 4;
              }
            }
          }
        }
        idx += seq.length;
        continue;
      }
    }
    break;
  }

  return {
    hasAnsi,
    isBoldAccent: bold && accentFg && !dim && !grayFg,
    isBlockquoteStyled: dim || italic || grayFg,
  };
}

/**
 * Truncates a raw ANSI line to fit strictly within `maxCols` display cells on a single visual
 * row (CJK double-width and ANSI SGR safe), appending `…` when clipped so sticky headers never
 * wrap or jitter in height.
 */
function truncateAnsiToSingleRow(rawLine: string, maxCols: number): string {
  const safeMax = Math.max(8, Math.floor(maxCols));
  interface Token {
    kind: 'esc' | 'char';
    raw: string;
    width: number;
  }
  const tokens: Token[] = [];
  ANSI_STRIP_RE.lastIndex = 0;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = ANSI_STRIP_RE.exec(rawLine)) !== null) {
    if (m.index > lastIdx) {
      for (const ch of rawLine.slice(lastIdx, m.index)) {
        const cp = ch.codePointAt(0) ?? 0;
        tokens.push({ kind: 'char', raw: ch, width: getCharDisplayWidth(cp) });
      }
    }
    tokens.push({ kind: 'esc', raw: m[0], width: 0 });
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < rawLine.length) {
    for (const ch of rawLine.slice(lastIdx)) {
      const cp = ch.codePointAt(0) ?? 0;
      tokens.push({ kind: 'char', raw: ch, width: getCharDisplayWidth(cp) });
    }
  }

  // Trim trailing whitespace chars while retaining trailing SGR resets
  let lastNonSpace = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (tokens[i].kind === 'char' && tokens[i].raw !== ' ' && tokens[i].raw !== '\t') {
      lastNonSpace = i;
      break;
    }
  }
  if (lastNonSpace < 0) return '';

  const trimmed: Token[] = tokens.slice(0, lastNonSpace + 1);
  for (let i = lastNonSpace + 1; i < tokens.length; i++) {
    if (tokens[i].kind === 'esc') trimmed.push(tokens[i]);
  }

  let totalW = 0;
  for (const t of trimmed) {
    if (t.kind === 'char') totalW += t.width;
  }
  if (totalW <= safeMax) {
    let out = '';
    for (const t of trimmed) out += t.raw;
    return out;
  }

  const limit = Math.max(1, safeMax - 1);
  let col = 0;
  let out = '';
  for (const t of trimmed) {
    if (t.kind === 'esc') {
      out += t.raw;
      continue;
    }
    if (col + t.width > limit) break;
    out += t.raw;
    col += t.width;
  }
  return `${out}…\x1b[0m`;
}

function formatStickyDividerRow(dividerRaw: string | null, maxCols: number): string {
  const safeCols = Math.max(8, Math.floor(maxCols));
  const rule = '─'.repeat(safeCols);
  if (dividerRaw) {
    ANSI_STRIP_RE.lastIndex = 0;
    const lead = ANSI_STRIP_RE.exec(dividerRaw);
    if (lead && lead.index === 0) {
      return `${lead[0]}${rule}\x1b[39m`;
    }
    if (!dividerRaw.includes('\x1b')) {
      return rule;
    }
  }
  return `\x1b[90m${rule}\x1b[39m`;
}

function detectAltScreenFrameRegions(
  rawLines: readonly string[],
  normLines: readonly string[],
  cursorY: number,
  paneWidth?: number,
  cursorVisible = true
): AltScrollFrameOverlayRegions {
  const H = rawLines.length;
  if (H < 6) {
    return {
      stickyTopCount: 0,
      stickyTopPromptRaw: null,
      stickyTopPromptNorm: null,
      stickyTopDividerRaw: null,
      bodyStart: 0,
      bodyEndExclusive: H,
      ephemeralBottomCount: 0,
      ephemeralBottomScrollDir: null,
      ephemeralBottomScrollCount: 0,
      liveStatusHeaderRow: null,
      inlineBottomScrollRow: null,
      ephemeralGapRow: null,
      bottomChromeStart: H,
    };
  }

  // Scan bottom region (at most 45% of screen height, capped at 14 rows)
  const maxBottomRows = Math.min(14, Math.floor(H * 0.45));
  const searchMin = Math.max(2, H - maxBottomRows);

  // Extended scan window for strongly confirmed enclosed composer boxes pushed upward by
  // slash-command / @file autocomplete popups or tall multi-line composer input.
  const extendedMaxBottomRows = Math.min(32, Math.floor(H * 0.7));
  const extendedSearchMin = Math.max(3, H - extendedMaxBottomRows);

  // Ignore trailing purely empty rows when inspecting footer structure
  let lastVisible = H - 1;
  while (lastVisible > searchMin && normLines[lastVisible].trim().length === 0) {
    lastVisible -= 1;
  }

  let bottomChromeStart = H;
  let hasConfirmedEnclosedModal = false;

  // 0. Strongly confirmed enclosed composer box scan across `[0 .. lastVisible]`.
  // Running this BEFORE the bottom-up `PROMPT_LINE_RE` scan handles:
  // - tall composer + autocomplete popup menus (> 14 rows, e.g. `/swarm`, `/goal`, `/model`, `@file`)
  // - tall bottom-docked TUI modals below the composer (e.g. `agy` `/usage`, `/model`, `/help`,
  //   `/agents`, `/mcp`, pushing `──── / > / ────` all the way up to rows 0..14!)
  // - autocomplete popups / modal pickers containing `❯` / `›` / `>` selection markers below the real composer
  // - multi-line pasted prompts (including embedded `> quote` lines inside the composer box)
  const dividerRows: number[] = [];
  for (let r = 0; r <= lastVisible; r++) {
    if (isHorizontalDivider(normLines[r])) {
      dividerRows.push(r);
    }
  }

  interface EnclosedComposerCandidate {
    divIndex: number;
    topDiv: number;
    botDiv: number;
    cursorInside: boolean;
    hasPromptAtTop: boolean;
    hasBareOrTriggerPrompt: boolean;
    hasFooterBelow: boolean;
    hasModalFooterBelow: boolean;
    bothWideDividers: boolean;
    inNormalZone: boolean;
    isModalPanel: boolean;
  }

  const enclosedCandidates: EnclosedComposerCandidate[] = [];
  for (let i = 0; i + 1 < dividerRows.length; i++) {
    const topDiv = dividerRows[i];
    const botDiv = dividerRows[i + 1];
    const interiorHeight = botDiv - topDiv - 1;
    if (interiorHeight < 1 || interiorHeight > 24) continue;

    const cursorInside = cursorY > topDiv && cursorY < botDiv;
    let firstNonEmpty = -1;
    let nonEmptyCount = 0;
    for (let r = topDiv + 1; r < botDiv; r++) {
      if (normLines[r].trim().length > 0) {
        if (firstNonEmpty < 0) firstNonEmpty = r;
        nonEmptyCount += 1;
      }
    }
    const hasPromptAtTop = firstNonEmpty >= 0 && PROMPT_LINE_RE.test(normLines[firstNonEmpty]);
    const hasBareOrTriggerPrompt =
      firstNonEmpty >= 0 &&
      (POPUP_TRIGGER_PROMPT_RE.test(normLines[firstNonEmpty]) ||
        (nonEmptyCount === 1 && BARE_PROMPT_LINE_RE.test(normLines[firstNonEmpty])));

    let hasFooterBelow = false;
    let hasModalFooterBelow = false;
    for (let r = botDiv + 1; r <= lastVisible; r++) {
      if (!hasFooterBelow && TUI_FOOTER_HINT_RE.test(normLines[r])) {
        hasFooterBelow = true;
      }
      if (!hasModalFooterBelow && TUI_MODAL_FOOTER_RE.test(normLines[r])) {
        hasModalFooterBelow = true;
      }
      if (hasFooterBelow && hasModalFooterBelow) break;
    }

    const inNormalZone = topDiv >= searchMin;
    const bothWideDividers = areMatchingComposerDividers(
      normLines[topDiv],
      normLines[botDiv],
      paneWidth
    );
    const bothFullWidthDividers = areFullWidthComposerDividers(
      normLines[topDiv],
      normLines[botDiv],
      paneWidth
    );
    const modalPromptConfirmed =
      hasBareOrTriggerPrompt || (bothFullWidthDividers && hasPromptAtTop);

    let valid = false;
    let isModalPanel = false;
    if (inNormalZone) {
      if (interiorHeight <= 12) {
        valid =
          (hasPromptAtTop && (cursorInside || hasFooterBelow || cursorY >= topDiv)) ||
          (cursorInside && hasFooterBelow);
        isModalPanel = valid && modalPromptConfirmed && hasModalFooterBelow;
      }
    } else if (topDiv >= extendedSearchMin && bothWideDividers) {
      if (cursorInside && (hasPromptAtTop || hasFooterBelow)) {
        valid = true;
        isModalPanel = modalPromptConfirmed && hasModalFooterBelow;
      } else if (
        !cursorInside &&
        interiorHeight <= 12 &&
        hasPromptAtTop &&
        hasFooterBelow &&
        ((cursorY >= botDiv &&
          (lastVisible - botDiv <= 5 ||
            looksLikePopupBelow(normLines, topDiv, botDiv, lastVisible))) ||
          ((cursorY >= botDiv || !cursorVisible) && modalPromptConfirmed && hasModalFooterBelow))
      ) {
        valid = true;
        isModalPanel = modalPromptConfirmed && hasModalFooterBelow;
      }
    } else if (
      topDiv < extendedSearchMin &&
      bothWideDividers &&
      interiorHeight <= 6 &&
      modalPromptConfirmed &&
      hasModalFooterBelow &&
      (cursorInside || cursorY >= botDiv || !cursorVisible)
    ) {
      // Deep tall bottom-docked modal (e.g. `agy` `/usage`, `/model`, `/help`, `alt+s` Swarm board taking >70% of height).
      // While the modal owns focus, `cursorVisible` is false and background live-spinner repaints
      // above the composer can park `cursorY` above `topDiv`.
      valid = true;
      isModalPanel = true;
    }

    if (valid) {
      enclosedCandidates.push({
        divIndex: i,
        topDiv,
        botDiv,
        cursorInside,
        hasPromptAtTop,
        hasBareOrTriggerPrompt,
        hasFooterBelow,
        hasModalFooterBelow,
        bothWideDividers,
        inNormalZone,
        isModalPanel,
      });
    }
  }

  if (enclosedCandidates.length > 0) {
    // Prefer the enclosed box literally containing the visible terminal cursor; otherwise pick
    // the lowest valid candidate (closest to the bottom of the screen).
    const chosen =
      (cursorVisible ? enclosedCandidates.find((c) => c.cursorInside) : undefined) ??
      enclosedCandidates.find((c) => c.cursorInside) ??
      enclosedCandidates[enclosedCandidates.length - 1];

    bottomChromeStart = chosen.topDiv;
    hasConfirmedEnclosedModal = chosen.isModalPanel;

    // Guard against a popup menu or modal section below the composer that itself uses `❯`/`>`
    // markers and sits directly below the composer's bottom divider: if `chosen` sits directly
    // beneath an equal-width composer prompt box, expand up to the composer.
    if (chosen.divIndex > 0) {
      const prevTopDiv = dividerRows[chosen.divIndex - 1];
      const prevBotDiv = chosen.topDiv;
      const prevInterior = prevBotDiv - prevTopDiv - 1;
      if (
        prevInterior >= 1 &&
        prevInterior <= 12 &&
        areMatchingComposerDividers(normLines[prevTopDiv], normLines[prevBotDiv], paneWidth)
      ) {
        let prevFirstNonEmpty = -1;
        let prevNonEmptyCount = 0;
        for (let r = prevTopDiv + 1; r < prevBotDiv; r++) {
          if (normLines[r].trim().length > 0) {
            if (prevFirstNonEmpty < 0) prevFirstNonEmpty = r;
            prevNonEmptyCount += 1;
          }
        }
        const prevHasTriggerPrompt =
          prevFirstNonEmpty >= 0 && POPUP_TRIGGER_PROMPT_RE.test(normLines[prevFirstNonEmpty]);
        const prevHasBarePrompt =
          prevFirstNonEmpty >= 0 &&
          prevNonEmptyCount === 1 &&
          BARE_PROMPT_LINE_RE.test(normLines[prevFirstNonEmpty]);
        const chosenLooksLikePopup = looksLikePopupItemsRange(
          normLines,
          chosen.topDiv + 1,
          chosen.botDiv - 1,
          chosen.cursorInside ? 2 : 1
        );
        if (
          (prevTopDiv >= extendedSearchMin && prevHasTriggerPrompt && chosenLooksLikePopup) ||
          ((prevHasTriggerPrompt || prevHasBarePrompt) &&
            chosen.hasModalFooterBelow &&
            (!chosen.cursorInside || !cursorVisible))
        ) {
          bottomChromeStart = prevTopDiv;
          if (chosen.hasModalFooterBelow) {
            hasConfirmedEnclosedModal = true;
          }
        }
      }
    }
  }

  // 0b. Open-bottom cursor-confirmed composer in extended zone (wide top divider + prompt + cursor
  // inside composer + footer below, when an open popup below has no closing divider).
  if (
    bottomChromeStart === H &&
    cursorY >= extendedSearchMin &&
    cursorY < searchMin &&
    cursorY <= lastVisible
  ) {
    let topDiv = -1;
    for (let r = cursorY - 1; r >= Math.max(extendedSearchMin, cursorY - 12); r--) {
      if (isWideComposerDivider(normLines[r], paneWidth)) {
        topDiv = r;
        break;
      }
      if (isHorizontalDivider(normLines[r])) break;
    }
    if (topDiv >= extendedSearchMin) {
      let firstNonEmpty = -1;
      for (let r = topDiv + 1; r <= cursorY; r++) {
        if (normLines[r].trim().length > 0) {
          firstNonEmpty = r;
          break;
        }
      }
      const hasPromptAtTop = firstNonEmpty >= 0 && PROMPT_LINE_RE.test(normLines[firstNonEmpty]);
      let hasFooterBelow = false;
      for (let r = cursorY + 1; r <= lastVisible; r++) {
        if (TUI_FOOTER_HINT_RE.test(normLines[r])) {
          hasFooterBelow = true;
          break;
        }
      }
      if (hasPromptAtTop && hasFooterBelow) {
        bottomChromeStart = topDiv;
      }
    }
  }

  // 1. Check for a TUI prompt/input box in the normal bottom region (handles dividerless prompts)
  let promptRow = -1;
  if (bottomChromeStart === H) {
    for (let r = lastVisible; r >= searchMin; r--) {
      if (PROMPT_LINE_RE.test(normLines[r])) {
        promptRow = r;
        break;
      }
    }
  }

  // Also check if cursor sits directly inside a bottom divider-enclosed input box
  if (bottomChromeStart === H && promptRow < 0 && cursorY >= searchMin && cursorY <= lastVisible) {
    let hasDividerAbove = false;
    for (let r = cursorY - 1; r >= Math.max(1, searchMin - 2); r--) {
      if (isHorizontalDivider(normLines[r])) {
        hasDividerAbove = true;
        break;
      }
      if (normLines[r].trim().length > 0 && !/^\s*[│┃║|]/.test(normLines[r])) {
        break;
      }
    }
    let hasFooterOrDividerBelow = false;
    for (let r = cursorY + 1; r <= lastVisible; r++) {
      if (isHorizontalDivider(normLines[r]) || TUI_FOOTER_HINT_RE.test(normLines[r])) {
        hasFooterOrDividerBelow = true;
        break;
      }
    }
    if (hasDividerAbove && hasFooterOrDividerBelow) {
      promptRow = cursorY;
    }
  }

  if (bottomChromeStart === H && promptRow >= searchMin) {
    let dividerAbove = -1;
    for (let r = promptRow - 1; r >= Math.max(1, promptRow - 4); r--) {
      if (isHorizontalDivider(normLines[r])) {
        dividerAbove = r;
        break;
      }
      const trimmed = normLines[r].trim();
      if (trimmed.length > 0 && !/^[│┃║|]/.test(trimmed) && r < promptRow - 1) {
        break;
      }
    }

    let hasConfirmBelow = cursorY >= promptRow && cursorY <= lastVisible;
    for (let r = promptRow + 1; r <= lastVisible && !hasConfirmBelow; r++) {
      if (isHorizontalDivider(normLines[r]) || TUI_FOOTER_HINT_RE.test(normLines[r])) {
        hasConfirmBelow = true;
      }
    }

    if (dividerAbove >= 1 && (hasConfirmBelow || cursorY >= dividerAbove)) {
      bottomChromeStart = dividerAbove;
    } else if (hasConfirmBelow) {
      bottomChromeStart = promptRow;
    }
  }

  // 2. Fallback: standalone status/mode footer bar at the bottom
  if (bottomChromeStart === H && lastVisible >= searchMin) {
    let footerTop = H;
    for (let r = lastVisible; r >= Math.max(searchMin, lastVisible - 3); r--) {
      const text = normLines[r].trim();
      if (!text) continue;
      if (TUI_FOOTER_HINT_RE.test(text)) {
        footerTop = r;
        continue;
      }
      if (footerTop < H && isHorizontalDivider(normLines[r])) {
        footerTop = r;
        break;
      }
      break;
    }
    if (footerTop < H) {
      bottomChromeStart = footerTop;
    }
  }

  // 3. Detect composer attachment bar(s), `agy` live status / spinner / Goal checklist / Tip
  // block directly above the composer's top divider, AND any ephemeral scroll-depth indicator
  // (`↓ N lines · M turns`, standalone above the live block OR right-aligned on the spinner row).
  let bodyEndExclusive = bottomChromeStart;
  let ephemeralBottomCount = 0;
  let ephemeralBottomScrollDir: 'down' | 'up' | null = null;
  let ephemeralBottomScrollCount = 0;
  let liveStatusHeaderRow: number | null = null;
  let inlineBottomScrollRow: number | null = null;
  let ephemeralGapRow: number | null = null;

  if (
    bottomChromeStart < H &&
    (bottomChromeStart >= 4 || (hasConfirmedEnclosedModal && bottomChromeStart >= 1))
  ) {
    const composerAnchor = bottomChromeStart;
    // 3a. Absorb explicit composer media attachment rows directly above the composer top divider
    let scanR = bottomChromeStart - 1;
    let absorbedComposerRows = 0;
    while (scanR >= 3 && absorbedComposerRows < 4) {
      const nLine = normLines[scanR];
      if (COMPOSER_MEDIA_ATTACHED_RE.test(nLine)) {
        bottomChromeStart = scanR;
        scanR -= 1;
        absorbedComposerRows += 1;
        continue;
      }
      if (
        GENERIC_ATTACHMENT_PILL_RE.test(nLine) &&
        scanR >= 4 &&
        parseScrollDepthOverlay(normLines[scanR - 1]) !== null
      ) {
        bottomChromeStart = scanR;
        scanR -= 1;
        absorbedComposerRows += 1;
        continue;
      }
      // Expanded attachment list (`▾ 📎 1 media attached ...` followed by 1..3 indented rows)
      if (absorbedComposerRows === 0 && /^\s{2,}\S/.test(nLine) && !isHorizontalDivider(nLine)) {
        let expandedHeader = -1;
        for (let k = scanR - 1; k >= Math.max(3, scanR - 3); k--) {
          if (COMPOSER_EXPANDED_ATTACHMENT_RE.test(normLines[k])) {
            expandedHeader = k;
            break;
          }
          if (!/^\s{2,}\S/.test(normLines[k]) || isHorizontalDivider(normLines[k])) {
            break;
          }
        }
        if (expandedHeader >= 3) {
          absorbedComposerRows += scanR - expandedHeader + 1;
          bottomChromeStart = expandedHeader;
          scanR = expandedHeader - 1;
          continue;
        }
      }
      break;
    }

    // 3b. Absorb `agy`'s bottom-anchored live status / spinner / Goal checklist / `⎿`/`└ Tip:`
    // block sitting strictly contiguous above `bottomChromeStart` (or directly above a standalone
    // `↓ N lines` badge sandwiched between `└ Tip:` and the composer's top divider).
    let inlineScroll: { direction: 'down' | 'up'; count: number } | null = null;
    if (bottomChromeStart >= 4 || (hasConfirmedEnclosedModal && bottomChromeStart >= 1)) {
      const scanLiveStatusBlockAbove = (endExclusive: number): number => {
        const minLiveHeaderRow = Math.max(
          hasConfirmedEnclosedModal ? 0 : 3,
          endExclusive - MAX_LIVE_STATUS_BLOCK_ROWS
        );
        let candidateHeader = -1;
        for (let r = endExclusive - 1; r >= minLiveHeaderRow; r--) {
          const nLine = normLines[r];
          if (nLine.trim().length === 0) break;
          if (LIVE_SPINNER_HEADER_RE.test(nLine)) {
            candidateHeader = r;
            break;
          }
          if (
            isHorizontalDivider(nLine) ||
            PROMPT_LINE_RE.test(nLine) ||
            parseScrollDepthOverlay(nLine) !== null ||
            COMPOSER_MEDIA_ATTACHED_RE.test(nLine) ||
            GENERIC_ATTACHMENT_PILL_RE.test(nLine)
          ) {
            break;
          }
          const isPlausibleChild =
            LIVE_STATUS_BRANCH_RE.test(nLine) ||
            LIVE_CHECKLIST_STEP_RE.test(nLine) ||
            /^\s{2,}\S/.test(nLine);
          if (!isPlausibleChild) {
            break;
          }
        }
        if (
          candidateHeader >= minLiveHeaderRow &&
          isValidLiveStatusBlock(normLines, candidateHeader, endExclusive)
        ) {
          return candidateHeader;
        }
        return -1;
      };

      const liveEndDirectlyAbove = bottomChromeStart;
      let candidateHeader = scanLiveStatusBlockAbove(liveEndDirectlyAbove);
      let liveBlockEndExclusive = liveEndDirectlyAbove;

      // Also check for a standalone `↓ N lines` row sitting between `└ Tip:` and the composer top
      // divider (e.g. `agy` running + scrolled up on short split panes like 106x18).
      if (candidateHeader < 0 && bottomChromeStart >= 5) {
        const gapRow = bottomChromeStart - 1;
        const parsedGapBadge = parseScrollDepthOverlay(normLines[gapRow]);
        if (parsedGapBadge) {
          const headerAboveGap = scanLiveStatusBlockAbove(gapRow);
          if (headerAboveGap >= 0) {
            candidateHeader = headerAboveGap;
            liveBlockEndExclusive = gapRow;
            ephemeralGapRow = gapRow;
            ephemeralBottomCount = 1;
            ephemeralBottomScrollDir = parsedGapBadge.direction;
            ephemeralBottomScrollCount = parsedGapBadge.count;
          }
        }
      }

      if (candidateHeader >= 0) {
        bottomChromeStart = candidateHeader;
        liveStatusHeaderRow = candidateHeader;
        // `agy` may render right-aligned `↓ N lines` on either the spinner header row OR a child
        // row such as `└ Tip: Use /context ... ↓ 9 lines`. Scan the entire live status block.
        if (ephemeralGapRow === null) {
          for (let r = liveBlockEndExclusive - 1; r >= candidateHeader; r--) {
            const parsedInline = parseInlineScrollDepthSuffix(normLines[r]);
            if (parsedInline) {
              inlineScroll = { direction: parsedInline.direction, count: parsedInline.count };
              inlineBottomScrollRow = r;
              break;
            }
          }
        }
      }
    }

    // 3c. Look directly above `bottomChromeStart` (strictly 1 row above when a live spinner block
    // was absorbed, or up to 3 rows above when a composer pill sits between `↓ N lines` and the
    // composer's top divider) for an ephemeral standalone scroll-depth badge (`↓ N lines · M turns`).
    bodyEndExclusive = bottomChromeStart;
    if (ephemeralBottomCount === 0 && bottomChromeStart >= 4) {
      const minBadgeRow = Math.max(
        3,
        bottomChromeStart - (liveStatusHeaderRow !== null ? 1 : 3)
      );
      for (let k = bottomChromeStart - 1; k >= minBadgeRow; k--) {
        const parsed = parseScrollDepthOverlay(normLines[k]);
        if (parsed) {
          // Any non-empty rows sandwiched between `↓ N lines` (k) and the composer's top divider
          // (`composerAnchor`) belong to the composer UI (e.g. attachment bar), never body.
          let sandwichedValid = true;
          for (let s = k + 1; s < bottomChromeStart; s++) {
            const st = normLines[s].trim();
            if (st.length === 0 || isHorizontalDivider(normLines[s]) || PROMPT_LINE_RE.test(normLines[s])) {
              sandwichedValid = false;
              break;
            }
          }
          if (k === bottomChromeStart - 1 || (sandwichedValid && isHorizontalDivider(normLines[composerAnchor]))) {
            bottomChromeStart = k + 1;
            bodyEndExclusive = k;
            ephemeralBottomCount = 1;
            ephemeralBottomScrollDir = parsed.direction;
            ephemeralBottomScrollCount = parsed.count;
            break;
          }
        }
      }
    }

    if (ephemeralBottomCount === 0 && inlineScroll !== null) {
      ephemeralBottomScrollDir = inlineScroll.direction;
      ephemeralBottomScrollCount = inlineScroll.count;
    }
  }

  // Keep at least 3 body rows for heuristic fallback detectors, while permitting strongly
  // confirmed tall bottom-docked composer+modals (e.g. `agy` `/usage` on 28-row panes where
  // the composer sits at row 0..2) to occupy the screen cleanly without leaking modal rows into body.
  if (bodyEndExclusive < 3 && !hasConfirmedEnclosedModal) {
    bottomChromeStart = H;
    bodyEndExclusive = H;
    ephemeralBottomCount = 0;
    ephemeralBottomScrollDir = null;
    ephemeralBottomScrollCount = 0;
    liveStatusHeaderRow = null;
    inlineBottomScrollRow = null;
    ephemeralGapRow = null;
  }

  // 4. Detect `agy` dynamic sticky top prompt overlay at rows `0..stickyEnd`:
  // col-0 `> <prompt>` + optional wrapped continuation / `▸ 📎 ...` rows + col-0 wide `────` divider.
  let stickyTopCount = 0;
  let stickyTopPromptRaw: string | null = null;
  let stickyTopPromptNorm: string | null = null;
  let stickyTopDividerRaw: string | null = null;

  if (
    bodyEndExclusive >= 5 &&
    STICKY_PROMPT_START_RE.test(normLines[0]) &&
    !inspectLeadingPromptAnsi(rawLines[0]).isBlockquoteStyled
  ) {
    const maxDividerRow = Math.min(5, bodyEndExclusive - 4);
    for (let d = 1; d <= maxDividerRow; d++) {
      if (isCol0WideDivider(normLines[d], paneWidth)) {
        stickyTopCount = d + 1;
        stickyTopPromptRaw = rawLines[0];
        stickyTopPromptNorm = normLines[0];
        stickyTopDividerRaw = rawLines[d];
        break;
      }
      const mid = normLines[d].trim();
      const isAttachmentLine =
        GENERIC_ATTACHMENT_PILL_RE.test(normLines[d]) ||
        COMPOSER_MEDIA_ATTACHED_RE.test(normLines[d]);
      if (
        mid.length === 0 ||
        isHorizontalDivider(normLines[d]) ||
        (!isAttachmentLine && TUI_FOOTER_HINT_RE.test(normLines[d])) ||
        parseScrollDepthOverlay(normLines[d]) !== null
      ) {
        break;
      }
    }
  }

  return {
    stickyTopCount,
    stickyTopPromptRaw,
    stickyTopPromptNorm,
    stickyTopDividerRaw,
    bodyStart: stickyTopCount,
    bodyEndExclusive,
    ephemeralBottomCount,
    ephemeralBottomScrollDir,
    ephemeralBottomScrollCount,
    liveStatusHeaderRow,
    inlineBottomScrollRow,
    ephemeralGapRow,
    bottomChromeStart,
  };
}

/**
 * Inspects a single raw alt-screen frame and classifies `agy` dynamic sticky top prompt overlay,
 * scrollable body rows, ephemeral bottom scroll-depth badge (`↓ N lines · M turns`), and fixed
 * bottom chrome (including any composer attachment pill bar).
 */
export function detectAltScreenOverlayRegions(
  rawLines: readonly string[],
  cursorY: number,
  paneWidth?: number,
  cursorVisible = true
): AltScrollFrameOverlayRegions {
  const normLines = rawLines.map((l) => normalizeAltScrollLineForMatch(l, paneWidth));
  return detectAltScreenFrameRegions(rawLines, normLines, cursorY, paneWidth, cursorVisible);
}

/**
 * Heuristic detector for fixed TUI top/bottom chrome (e.g. `─` divider + `>` input prompt +
 * `-- INSERT --` / `? for shortcuts` status footer) on a single frame.
 */
export function detectAltScreenChromeBounds(
  rawLines: readonly string[],
  cursorY: number,
  paneWidth?: number,
  cursorVisible = true
): { topChromeCount: number; bottomChromeStart: number } {
  const regions = detectAltScreenOverlayRegions(rawLines, cursorY, paneWidth, cursorVisible);
  return { topChromeCount: 0, bottomChromeStart: regions.bottomChromeStart };
}

/**
 * Detects a post-zoom/resize `SIGWINCH` full-screen width reflow where `prevNorm` was captured
 * immediately after `tmux resize-pane -Z` (before the TUI finished handling `SIGWINCH`, so its
 * entire layout and dividers are still confined to the old narrow pane width) and `nextNorm`
 * now renders full-width dividers matching `frameWidth`.
 */
function detectPreSigwinchWidthReflow(
  prevNorm: readonly string[],
  nextNorm: readonly string[],
  frameWidth: number
): boolean {
  if (frameWidth < 80) return false;
  let prevMaxDiv = 0;
  let prevMaxLineWidth = 0;
  for (let i = 0; i < prevNorm.length; i++) {
    const line = prevNorm[i];
    if (!line) continue;
    const w = measurePlainDisplayWidth(line);
    if (w > prevMaxLineWidth) prevMaxLineWidth = w;
    if (isHorizontalDivider(line)) {
      const dw = measurePlainDisplayWidth(line.trim());
      if (dw > prevMaxDiv) prevMaxDiv = dw;
    }
  }
  if (prevMaxDiv < 30 || prevMaxDiv >= Math.floor(frameWidth * 0.78)) {
    return false;
  }
  if (prevMaxLineWidth > prevMaxDiv + 6) {
    return false;
  }

  let nextMaxDiv = 0;
  for (let i = 0; i < nextNorm.length; i++) {
    const line = nextNorm[i];
    if (line && isHorizontalDivider(line)) {
      const dw = measurePlainDisplayWidth(line.trim());
      if (dw > nextMaxDiv) nextMaxDiv = dw;
    }
  }
  return (
    nextMaxDiv >= Math.floor(frameWidth * 0.88) &&
    nextMaxDiv - prevMaxDiv >= 24 &&
    nextMaxDiv >= Math.floor(prevMaxDiv * 1.35)
  );
}

function buildLineWeights(
  normPrev: readonly string[],
  normNext: readonly string[],
  prevLimit: number,
  nextLimit: number
): { prevFreq: Map<string, number>; nextFreq: Map<string, number> } {
  const prevFreq = new Map<string, number>();
  const nextFreq = new Map<string, number>();
  for (let i = 0; i < prevLimit; i++) {
    const k = normPrev[i];
    prevFreq.set(k, (prevFreq.get(k) ?? 0) + 1);
  }
  for (let i = 0; i < nextLimit; i++) {
    const k = normNext[i];
    nextFreq.set(k, (nextFreq.get(k) ?? 0) + 1);
  }
  return { prevFreq, nextFreq };
}

function scoreMatchedLine(
  normLine: string,
  prevFreq: Map<string, number>,
  nextFreq: Map<string, number>
): number {
  const trimmed = normLine.trim();
  if (trimmed.length === 0) return 0.1;
  if (isPureRuleOrBorder(trimmed)) return 0.25;
  if (trimmed.length < 4) return 0.5;
  const pf = prevFreq.get(normLine) ?? 1;
  const nf = nextFreq.get(normLine) ?? 1;
  return pf === 1 && nf === 1 ? 2.0 : 1.0;
}

function hasSubstantiveChromeLine(
  normLines: readonly string[],
  start: number,
  endExclusive: number
): boolean {
  for (let r = start; r < endExclusive; r++) {
    const trimmed = normLines[r]?.trim() ?? '';
    if (trimmed.length > 0 && !isPureRuleOrBorder(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Computes the length of the strictly stationary top chrome prefix `[0..k-1]` where every row
 * is unchanged across `normPrev` and `normNext`, bounded to a small header region, stripped of
 * trailing blank lines, and containing at least one substantive (non-blank, non-pure-rule) row.
 */
function computeStationaryTopPrefix(
  normPrev: readonly string[],
  normNext: readonly string[],
  candidateLimit: number,
  screenHeight: number
): number {
  const maxTopChrome = Math.min(8, Math.floor(screenHeight * 0.25));
  const limit = Math.max(
    0,
    Math.min(candidateLimit, maxTopChrome, normPrev.length, normNext.length)
  );
  let stationary = 0;
  while (stationary < limit && normPrev[stationary] === normNext[stationary]) {
    stationary += 1;
  }
  while (stationary > 0 && normNext[stationary - 1].trim().length === 0) {
    stationary -= 1;
  }
  if (stationary === 0 || !hasSubstantiveChromeLine(normNext, 0, stationary)) {
    return 0;
  }
  return stationary;
}

/**
 * Computes the start row of a strictly stationary bottom chrome suffix `[start..upperLimit-1]`
 * where every row is unchanged across `normPrev` and `normNext`, bounded to a reasonable footer
 * region, stripped of leading blank lines, and containing at least one substantive row.
 * Returns `upperLimit` when no valid stationary suffix exists.
 */
function computeStationaryBottomSuffixStart(
  normPrev: readonly string[],
  normNext: readonly string[],
  candidateFloor: number,
  upperLimit: number,
  screenHeight: number
): number {
  const safeUpper = Math.max(0, Math.min(upperLimit, normPrev.length, normNext.length));
  const maxTotalBottom = Math.min(12, Math.floor(screenHeight * 0.4));
  const minAllowedStart = Math.max(4, screenHeight - maxTotalBottom, candidateFloor);
  if (minAllowedStart >= safeUpper) {
    return safeUpper;
  }

  let start = safeUpper;
  while (start > minAllowedStart && normPrev[start - 1] === normNext[start - 1]) {
    start -= 1;
  }
  while (start < safeUpper && normNext[start].trim().length === 0) {
    start += 1;
  }
  if (start >= safeUpper || !hasSubstantiveChromeLine(normNext, start, safeUpper)) {
    return safeUpper;
  }
  return start;
}

function findBestBodyShiftAlignment(
  normPrev: readonly string[],
  normNext: readonly string[],
  prevSearchStart: number,
  prevSearchEnd: number,
  nextSearchStart: number,
  nextSearchEnd: number,
  allowStaticTopChrome = true,
  allowStaticBottomChrome = true
): { best: ShiftAlignmentMatch | null; zeroScore: number; zeroMatchedNonBlank: number } {
  const prevLen = Math.max(0, prevSearchEnd - prevSearchStart);
  const nextLen = Math.max(0, nextSearchEnd - nextSearchStart);
  const minLen = Math.min(prevLen, nextLen);
  if (minLen < 3) {
    return { best: null, zeroScore: 0, zeroMatchedNonBlank: 0 };
  }

  const prevSlice = normPrev.slice(prevSearchStart, prevSearchEnd);
  const nextSlice = normNext.slice(nextSearchStart, nextSearchEnd);
  const { prevFreq, nextFreq } = buildLineWeights(prevSlice, nextSlice, prevLen, nextLen);

  // Compute shift = 0 baseline score in the search window
  let zeroScore = 0;
  let zeroMatchedNonBlank = 0;
  for (let i = 0; i < minLen; i++) {
    if (prevSlice[i] === nextSlice[i]) {
      zeroScore += scoreMatchedLine(nextSlice[i], prevFreq, nextFreq);
      if (nextSlice[i].trim().length > 0) zeroMatchedNonBlank += 1;
    }
  }

  const maxShift = Math.max(1, Math.max(prevLen, nextLen) - 2);
  const minRunRows = minLen >= 6 ? 3 : 2;
  const minRunScore = minLen >= 6 ? 4.0 : 2.5;

  let best: ShiftAlignmentMatch | null = null;

  for (let absD = 1; absD <= maxShift; absD++) {
    for (const sign of [1, -1] as const) {
      const d = absD * sign;
      // In relative coordinates inside the search window:
      // pair is (prevSlice[i - d], nextSlice[i])
      const iStart = Math.max(0, d);
      const iEnd = Math.min(nextLen - 1, prevLen - 1 + d);
      if (iEnd - iStart + 1 < minRunRows) continue;

      // Collect contiguous matched runs at shift `d`
      interface MatchRun {
        start: number;
        end: number;
        score: number;
        count: number;
        nonBlank: number;
      }
      const runs: MatchRun[] = [];
      let curStart = -1;
      let curScore = 0;
      let curCount = 0;
      let curNonBlank = 0;

      for (let i = iStart; i <= iEnd; i++) {
        const pIdx = i - d;
        const matched = prevSlice[pIdx] === nextSlice[i];
        if (matched) {
          if (curStart < 0) {
            curStart = i;
            curScore = 0;
            curCount = 0;
            curNonBlank = 0;
          }
          curScore += scoreMatchedLine(nextSlice[i], prevFreq, nextFreq);
          curCount += 1;
          if (nextSlice[i].trim().length > 0) curNonBlank += 1;
        } else if (curStart >= 0) {
          runs.push({
            start: curStart,
            end: i - 1,
            score: curScore,
            count: curCount,
            nonBlank: curNonBlank,
          });
          curStart = -1;
        }
      }
      if (curStart >= 0) {
        runs.push({
          start: curStart,
          end: iEnd,
          score: curScore,
          count: curCount,
          nonBlank: curNonBlank,
        });
      }

      if (runs.length === 0) continue;

      // Merge adjacent runs at the SAME shift `d` separated by a single transient/spinner row
      // when both flanks carry real information weight.
      const mergedRuns: MatchRun[] = [runs[0]];
      for (let r = 1; r < runs.length; r++) {
        const prevRun = mergedRuns[mergedRuns.length - 1];
        const nextRun = runs[r];
        const gap = nextRun.start - prevRun.end - 1;
        if (gap === 1 && prevRun.score >= 2.5 && nextRun.score >= 2.5) {
          prevRun.end = nextRun.end;
          prevRun.score += nextRun.score;
          prevRun.count += nextRun.count;
          prevRun.nonBlank += nextRun.nonBlank;
        } else {
          mergedRuns.push(nextRun);
        }
      }

      for (const run of mergedRuns) {
        if (run.count < minRunRows || run.score < minRunScore || run.nonBlank < 1) {
          continue;
        }

        // Trim leading stationary blank/rule rows ONLY when they sit directly beneath an already
        // strictly stationary substantive header (so ordinary blank/rule body lines at the top of
        // the scrolling region are never ratcheted into topChrome).
        let rStart = run.start;
        let rEnd = run.end;
        let rScore = run.score;
        let rCount = run.count;
        let rNonBlank = run.nonBlank;

        while (allowStaticTopChrome && rStart <= rEnd) {
          const absNext = nextSearchStart + rStart;
          const absPrev = prevSearchStart + rStart;
          const isStationary =
            absPrev < normPrev.length &&
            absNext < normNext.length &&
            normPrev[absPrev] === normNext[absNext];
          const text = nextSlice[rStart].trim();
          if (
            isStationary &&
            (text.length === 0 || isPureRuleOrBorder(text)) &&
            absNext > 0 &&
            computeStationaryTopPrefix(normPrev, normNext, absNext, normNext.length) === absNext
          ) {
            rScore -= scoreMatchedLine(nextSlice[rStart], prevFreq, nextFreq);
            rCount -= 1;
            if (text.length > 0) rNonBlank -= 1;
            rStart += 1;
          } else {
            break;
          }
        }

        // Trim trailing stationary pure-rule rows ONLY when they sit directly above an already
        // strictly stationary substantive footer within the search window (never trim blank lines
        // or rows sitting above heuristic bottom chrome).
        while (allowStaticBottomChrome && rEnd >= rStart) {
          const absNext = nextSearchStart + rEnd;
          const absPrev = prevSearchStart + rEnd;
          const isStationary =
            absPrev < normPrev.length &&
            absNext < normNext.length &&
            normPrev[absPrev] === normNext[absNext];
          const text = nextSlice[rEnd].trim();
          if (
            isStationary &&
            text.length > 0 &&
            isPureRuleOrBorder(text) &&
            absNext + 1 < nextSearchEnd &&
            computeStationaryBottomSuffixStart(
              normPrev,
              normNext,
              absNext + 1,
              nextSearchEnd,
              normNext.length
            ) ===
              absNext + 1
          ) {
            rScore -= scoreMatchedLine(nextSlice[rEnd], prevFreq, nextFreq);
            rCount -= 1;
            rNonBlank -= 1;
            rEnd -= 1;
          } else {
            break;
          }
        }

        if (rCount < minRunRows || rScore < minRunScore || rNonBlank < 1) {
          continue;
        }

        // Require at least 2 matched non-blank lines unless the frame itself is tiny
        if (minLen >= 6 && rNonBlank < 2 && rScore < 6.0) {
          continue;
        }

        const absShift = d + (nextSearchStart - prevSearchStart);
        // Allow `absShift === 0` ONLY when search starts shifted (dynamic sticky top overlay
        // appeared/disappeared/resized in-place while underlying body rows stayed stationary).
        if (absShift === 0 && nextSearchStart === prevSearchStart) {
          continue;
        }
        const absMStart = nextSearchStart + rStart;
        const absMEnd = nextSearchStart + rEnd;
        const rawBodyTop =
          absShift > 0 ? Math.max(nextSearchStart, absMStart - absShift) : absMStart;
        const rawBodyBottom =
          absShift > 0 ? absMEnd : Math.min(nextSearchEnd - 1, absMEnd + -absShift);

        // Validate topChrome strictly: rows `0..k-1` may ONLY be classified as fixed topChrome
        // when EVERY row in `0..k-1` is strictly stationary across the shift, contains substantive
        // non-rule text, stays bounded, and is not merely scrolling body content with a dirty top edge.
        let bodyTop = allowStaticTopChrome ? 0 : nextSearchStart;
        if (allowStaticTopChrome && rawBodyTop > 0 && absShift !== 0) {
          const maxTopByBody = Math.max(0, nextSearchEnd - 4);
          const candidateTop = computeStationaryTopPrefix(
            normPrev,
            normNext,
            Math.min(rawBodyTop, maxTopByBody),
            normNext.length
          );
          if (candidateTop > 0) {
            if (candidateTop <= nextSearchStart) {
              bodyTop = candidateTop;
            } else {
              let hasDirtyGap = false;
              for (let r = candidateTop; r < rawBodyTop; r++) {
                const nextTrim = normNext[r]?.trim() ?? '';
                const prevTrim = normPrev[r]?.trim() ?? '';
                if ((nextTrim.length > 0 || prevTrim.length > 0) && normPrev[r] !== normNext[r]) {
                  hasDirtyGap = true;
                  break;
                }
              }
              let hasUnshiftedRow = false;
              for (let r = 0; r < candidateTop; r++) {
                const shiftedPrevIdx = r - absShift;
                const shiftedNextIdx = r + absShift;
                const rowMatchesShift =
                  absShift < 0
                    ? shiftedPrevIdx >= 0 &&
                      shiftedPrevIdx < normPrev.length &&
                      normPrev[shiftedPrevIdx] === normNext[r]
                    : shiftedNextIdx >= 0 &&
                      shiftedNextIdx < normNext.length &&
                      normPrev[r] === normNext[shiftedNextIdx];
                if (!rowMatchesShift) {
                  hasUnshiftedRow = true;
                  break;
                }
              }
              if (!hasDirtyGap && hasUnshiftedRow) {
                bodyTop = candidateTop;
              } else {
                bodyTop = Math.min(nextSearchStart, candidateTop);
              }
            }
          }
        }

        // Validate bottomChrome symmetrically: never promote changing body rows or blank lines
        // into fixed bottomChrome when bottom rows fail to match at shift `absShift`.
        let bodyBottom = nextSearchEnd - 1;
        if (allowStaticBottomChrome && rawBodyBottom < nextSearchEnd - 1 && absShift !== 0) {
          const candidateBottomStart = computeStationaryBottomSuffixStart(
            normPrev,
            normNext,
            Math.max(rawBodyBottom + 1, bodyTop + 4),
            nextSearchEnd,
            normNext.length
          );
          if (candidateBottomStart < nextSearchEnd) {
            let hasDirtyGap = false;
            for (let r = rawBodyBottom + 1; r < candidateBottomStart; r++) {
              const nextTrim = normNext[r]?.trim() ?? '';
              const prevTrim = normPrev[r]?.trim() ?? '';
              if ((nextTrim.length > 0 || prevTrim.length > 0) && normPrev[r] !== normNext[r]) {
                hasDirtyGap = true;
                break;
              }
            }
            let hasUnshiftedRow = false;
            for (let r = candidateBottomStart; r < nextSearchEnd; r++) {
              const shiftedPrevIdx = r - absShift;
              const shiftedNextIdx = r + absShift;
              const rowMatchesShift =
                absShift < 0
                  ? shiftedPrevIdx >= 0 &&
                    shiftedPrevIdx < normPrev.length &&
                    normPrev[shiftedPrevIdx] === normNext[r]
                  : shiftedNextIdx >= 0 &&
                    shiftedNextIdx < normNext.length &&
                    normPrev[r] === normNext[shiftedNextIdx];
              if (!rowMatchesShift) {
                hasUnshiftedRow = true;
                break;
              }
            }
            if (!hasDirtyGap && hasUnshiftedRow) {
              bodyBottom = candidateBottomStart - 1;
            }
          }
        }

        // Rigid-shift overlap consistency guard: in a genuine vertical scroll over a large
        // overlap (>= 8 non-blank rows on both frames), most overlapping rows move together.
        // Reject accidental 3-line coincidences during full-screen SIGWINCH reflows or redraws
        // where >60% of overlapping non-blank lines completely disagree.
        const prevBodyStartEst = Math.max(
          prevSearchStart,
          allowStaticTopChrome ? bodyTop : prevSearchStart
        );
        const prevBodyEndEst = Math.min(
          prevSearchEnd - 1,
          allowStaticBottomChrome ? bodyBottom : prevSearchEnd - 1
        );
        const ovNextLo = Math.max(bodyTop, prevBodyStartEst + absShift);
        const ovNextHi = Math.min(bodyBottom, prevBodyEndEst + absShift);
        if (ovNextHi >= ovNextLo) {
          let ovPrevNb = 0;
          let ovNextNb = 0;
          let ovMatchedNb = 0;
          for (let r = ovNextLo; r <= ovNextHi; r++) {
            const pIdx = r - absShift;
            if (pIdx < prevSearchStart || pIdx >= prevSearchEnd) continue;
            const pLine = normPrev[pIdx];
            const nLine = normNext[r];
            const pHas = pLine.trim().length > 0;
            const nHas = nLine.trim().length > 0;
            if (pHas) ovPrevNb += 1;
            if (nHas) ovNextNb += 1;
            if (pHas && nHas && pLine === nLine) ovMatchedNb += 1;
          }
          const minOvNb = Math.min(ovPrevNb, ovNextNb);
          if (minOvNb >= 8 && ovMatchedNb / minOvNb < 0.4) {
            continue;
          }
        }

        const candidate: ShiftAlignmentMatch = {
          shift: absShift,
          bodyDelta: d,
          score: rScore,
          matchedCount: rCount,
          matchedNonBlank: rNonBlank,
          mStart: absMStart,
          mEnd: absMEnd,
          bodyTop,
          bodyBottom,
        };

        if (
          !best ||
          candidate.score > best.score + 0.01 ||
          (Math.abs(candidate.score - best.score) <= 0.01 &&
            (Math.abs(candidate.shift) < Math.abs(best.shift) ||
              (Math.abs(candidate.shift) === Math.abs(best.shift) &&
                candidate.matchedCount > best.matchedCount)))
        ) {
          best = candidate;
        }
      }
    }
  }

  // Must decisively beat the stationary (d === 0) alignment so small accidental repetitions
  // inside a non-scrolling frame never trigger a false shift.
  if (best && best.score <= zeroScore + 1.0) {
    return { best: null, zeroScore, zeroMatchedNonBlank };
  }

  return { best, zeroScore, zeroMatchedNonBlank };
}

/**
 * Pure helper computing edge-prefetch flags from remaining rows above/below the viewport.
 */
export function computeAltScrollEdgePrefetch(
  rowsAboveViewport: number,
  rowsBelowViewport: number,
  remoteScrolledUp: boolean,
  thresholdRows: number = DEFAULT_ALT_SCROLL_PREFETCH_THRESHOLD,
  scrollDir: 'up' | 'down' | null = null
): AltScrollEdgePrefetch {
  const safeAbove = Math.max(0, Math.floor(rowsAboveViewport));
  const safeBelow = Math.max(0, Math.floor(rowsBelowViewport));
  const threshold = Math.max(0, Math.floor(thresholdRows));

  const nearTopEdge = safeAbove <= threshold;
  const withinBottomThreshold = safeBelow <= threshold;
  const nearBottomEdge = withinBottomThreshold && remoteScrolledUp;

  let recommendedDirection: 'up' | 'down' | null = null;
  if (scrollDir === 'up') {
    recommendedDirection = nearTopEdge ? 'up' : null;
  } else if (scrollDir === 'down') {
    recommendedDirection = nearBottomEdge ? 'down' : null;
  } else if (nearTopEdge && !nearBottomEdge) {
    recommendedDirection = 'up';
  } else if (nearBottomEdge && !nearTopEdge) {
    recommendedDirection = 'down';
  } else if (nearTopEdge && nearBottomEdge) {
    recommendedDirection = safeAbove <= safeBelow ? 'up' : 'down';
  }

  return {
    rowsAboveViewport: safeAbove,
    rowsBelowViewport: safeBelow,
    nearTopEdge,
    nearBottomEdge,
    withinBottomThreshold,
    recommendedDirection,
  };
}

/**
 * Pure directional helper for deciding whether a scroll gesture approaching a cached
 * top/bottom edge should fire a proactive remote wheel prefetch.
 */
export function getEdgePrefetchDirection(
  viewport: Pick<AltScrollViewportResult, 'edgePrefetch' | 'remoteScrolledUp'>,
  scrollDir: 'up' | 'down',
  thresholdRows?: number
): 'up' | 'down' | null {
  if (thresholdRows !== undefined) {
    const recomputed = computeAltScrollEdgePrefetch(
      viewport.edgePrefetch.rowsAboveViewport,
      viewport.edgePrefetch.rowsBelowViewport,
      viewport.remoteScrolledUp,
      thresholdRows,
      scrollDir
    );
    return recomputed.recommendedDirection;
  }
  if (scrollDir === 'up') {
    return viewport.edgePrefetch.nearTopEdge ? 'up' : null;
  }
  return viewport.edgePrefetch.nearBottomEdge ? 'down' : null;
}

/**
 * Stateful, pure alt-screen scrollback stitcher for interactive TUIs (`agy`, `claude`, `codex`, etc.).
 *
 * Separates fixed `topChrome` / `bottomChrome` from the scrollable `body`, stitches consecutive
 * scrolled frames into a bounded logical ring buffer (~400 lines) with monotonic `lineId`s,
 * anchors viewport scroll position by `(lineId, subRow)` so prepends/streams/rewraps never jump,
 * memoizes per-`(lineId, wrapCols)` ANSI reflow, and exposes exact `visualRowMap`, cursor geometry,
 * `remoteScrolledUp` tracking, and edge-prefetch signals.
 */
export class AltScrollStitcher {
  private readonly maxBodyLines: number;
  private readonly defaultPrefetchThreshold: number;

  private initialized = false;
  private paneKey: string | null = null;
  private width = 0;
  private height = 0;
  private cursorX = 0;
  private cursorY = 0;
  private cursorVisible = true;

  private prevRawLines: string[] = [];
  private prevNormLines: string[] = [];
  private prevBodyTop = 0;
  private prevBodyBottom = -1;
  private prevBottomChromeStart = 0;
  private prevStickyTopCount = 0;
  private prevEphemeralBottomCount = 0;
  private prevEphemeralGapRow: number | null = null;
  private hasEmpiricalChrome = false;

  private remoteHasDownScrollBadge = false;
  private remoteDownScrollBadgeCount = 0;
  private liveBottomHadStickyOverlay = false;
  private headStickyHeader: StickyPromptHeader | null = null;
  private lastStickyDividerRaw: string | null = null;
  private readonly observedStickyPromptNorms = new Set<string>();

  private topChrome: string[] = [];
  private body: AltScrollBodyLine[] = [];
  private bottomChrome: string[] = [];

  /** Start index inside `this.body` corresponding to the remote TUI's live body window. */
  private remoteWindowStart = 0;
  /** Number of logical rows in the remote TUI's current body window. */
  private remoteBodyHeight = 0;
  /**
   * Tail body lines temporarily hidden behind expanded bottom chrome (e.g. slash-command popup or
   * multi-line composer growing upward without shifting body rows). Preserved in `this.body` so
   * closing the popup reconciles them in-place without falsely reporting `remoteScrolledUp`.
   */
  private bottomChromeCoveredCount = 0;
  /** Count of newer tail lines evicted when scrolling up past `maxBodyLines`. */
  private evictedNewerCount = 0;

  private nextLineId = 1;
  private isPinnedToBottom = true;
  private anchor: AltScrollAnchor | null = null;
  private unseenOutput = false;

  private readonly singleLineWrapCache = new Map<number, WrappedSingleCacheEntry>();
  private readonly tableBlockWrapCache = new Map<string, WrappedTableCacheEntry>();
  private readonly proseBlockWrapCache = new Map<string, WrappedProseGroupCacheEntry>();

  constructor(options?: AltScrollStitcherOptions) {
    this.maxBodyLines = Math.max(
      40,
      Math.floor(options?.maxBodyLines ?? DEFAULT_ALT_SCROLL_MAX_BODY_LINES)
    );
    this.defaultPrefetchThreshold = Math.max(
      0,
      Math.floor(options?.prefetchThresholdRows ?? DEFAULT_ALT_SCROLL_PREFETCH_THRESHOLD)
    );
  }

  public reset(): void {
    this.initialized = false;
    this.paneKey = null;
    this.width = 0;
    this.height = 0;
    this.cursorX = 0;
    this.cursorY = 0;
    this.cursorVisible = true;
    this.prevRawLines = [];
    this.prevNormLines = [];
    this.prevBodyTop = 0;
    this.prevBodyBottom = -1;
    this.prevBottomChromeStart = 0;
    this.prevStickyTopCount = 0;
    this.prevEphemeralBottomCount = 0;
    this.prevEphemeralGapRow = null;
    this.hasEmpiricalChrome = false;
    this.remoteHasDownScrollBadge = false;
    this.remoteDownScrollBadgeCount = 0;
    this.liveBottomHadStickyOverlay = false;
    this.headStickyHeader = null;
    this.lastStickyDividerRaw = null;
    this.observedStickyPromptNorms.clear();
    this.topChrome = [];
    this.body = [];
    this.bottomChrome = [];
    this.remoteWindowStart = 0;
    this.remoteBodyHeight = 0;
    this.bottomChromeCoveredCount = 0;
    this.evictedNewerCount = 0;
    this.isPinnedToBottom = true;
    this.anchor = null;
    this.unseenOutput = false;
    this.singleLineWrapCache.clear();
    this.tableBlockWrapCache.clear();
    this.proseBlockWrapCache.clear();
  }

  private allocBodyLine(raw: string, norm?: string): AltScrollBodyLine {
    const id = this.nextLineId++;
    return {
      id,
      raw,
      norm: norm ?? normalizeAltScrollLineForMatch(raw, this.width),
    };
  }

  private evictLineCache(id: number): void {
    this.singleLineWrapCache.delete(id);
    if (this.proseBlockWrapCache.size > 0) {
      this.proseBlockWrapCache.clear();
    }
  }

  private recordObservedStickyPrompt(norm: string): void {
    if (!norm) return;
    if (this.observedStickyPromptNorms.size >= 64 && !this.observedStickyPromptNorms.has(norm)) {
      const oldest = this.observedStickyPromptNorms.values().next().value;
      if (oldest !== undefined) this.observedStickyPromptNorms.delete(oldest);
    }
    this.observedStickyPromptNorms.add(norm);
  }

  private isRealUserPromptBodyLine(
    idx: number,
    list: readonly AltScrollBodyLine[] = this.body
  ): boolean {
    const line = list[idx];
    if (!line || !STICKY_PROMPT_START_RE.test(line.norm)) return false;
    const ansi = inspectLeadingPromptAnsi(line.raw);
    if (ansi.isBlockquoteStyled) return false;
    if (ansi.isBoldAccent) return true;
    if (this.observedStickyPromptNorms.has(line.norm)) return true;
    if (idx > 0 && COL0_WIDE_DIVIDER_RE.test(list[idx - 1].norm)) return true;
    return false;
  }

  private updateHeadStickyOnEviction(removed: readonly AltScrollBodyLine[]): void {
    for (let i = removed.length - 1; i >= 0; i--) {
      if (this.isRealUserPromptBodyLine(i, removed)) {
        this.headStickyHeader = {
          promptRaw: removed[i].raw,
          promptNorm: removed[i].norm,
          dividerRaw: this.lastStickyDividerRaw,
        };
        return;
      }
    }
  }

  private updateOverlayStateAfterIngest(
    regions: AltScrollFrameOverlayRegions,
    prependedLines = 0
  ): void {
    this.prevStickyTopCount = regions.stickyTopCount;
    this.prevEphemeralBottomCount = regions.ephemeralBottomCount;
    this.prevEphemeralGapRow = regions.ephemeralGapRow ?? null;
    this.remoteDownScrollBadgeCount =
      regions.ephemeralBottomScrollDir === 'down' && regions.ephemeralBottomScrollCount > 0
        ? regions.ephemeralBottomScrollCount
        : 0;
    this.remoteHasDownScrollBadge = this.remoteDownScrollBadgeCount > 0;

    if (regions.stickyTopDividerRaw) {
      this.lastStickyDividerRaw = regions.stickyTopDividerRaw;
    }
    if (regions.stickyTopPromptNorm) {
      this.recordObservedStickyPrompt(regions.stickyTopPromptNorm);
    }

    if (!this.isRemoteScrolledUp()) {
      this.liveBottomHadStickyOverlay = regions.stickyTopCount > 0;
    }

    if (
      regions.stickyTopCount > 0 &&
      regions.stickyTopPromptRaw !== null &&
      regions.stickyTopPromptNorm !== null
    ) {
      const header: StickyPromptHeader = {
        promptRaw: regions.stickyTopPromptRaw,
        promptNorm: regions.stickyTopPromptNorm,
        dividerRaw: regions.stickyTopDividerRaw ?? this.lastStickyDividerRaw,
      };
      if (this.remoteWindowStart === 0) {
        this.headStickyHeader = header;
      } else if (this.headStickyHeader === null) {
        let hasPromptBeforeRemoteWindow = false;
        for (let idx = 0; idx < this.remoteWindowStart && idx < this.body.length; idx++) {
          if (this.isRealUserPromptBodyLine(idx)) {
            hasPromptBeforeRemoteWindow = true;
            break;
          }
        }
        if (!hasPromptBeforeRemoteWindow) {
          this.headStickyHeader = header;
        }
      }
    } else if (this.remoteWindowStart === 0 && (this.isRemoteScrolledUp() || prependedLines > 0)) {
      this.headStickyHeader = null;
    }
  }

  private extractBottomChromeLines(
    rawLines: readonly string[],
    bottomChromeStart: number,
    regions: AltScrollFrameOverlayRegions
  ): string[] {
    const slice = rawLines.slice(bottomChromeStart);
    if (
      regions.inlineBottomScrollRow !== null &&
      regions.inlineBottomScrollRow >= bottomChromeStart
    ) {
      const relIdx = regions.inlineBottomScrollRow - bottomChromeStart;
      if (relIdx >= 0 && relIdx < slice.length) {
        slice[relIdx] = stripInlineScrollDepthSuffixFromAnsi(slice[relIdx]).strippedRaw;
      }
    }
    if (
      regions.ephemeralGapRow !== undefined &&
      regions.ephemeralGapRow !== null &&
      regions.ephemeralGapRow >= bottomChromeStart
    ) {
      const gapRel = regions.ephemeralGapRow - bottomChromeStart;
      if (gapRel >= 0 && gapRel < slice.length) {
        slice.splice(gapRel, 1);
      }
    }
    return slice;
  }

  private initFromFrame(frame: AltScrollFrameInput, outcome: 'init' | 'reset'): AltScrollIngestResult {
    this.reset();
    this.initialized = true;
    this.paneKey = frame.paneKey ?? null;
    this.width = frame.width;
    this.height = frame.height;
    this.cursorX = Math.max(0, frame.cursorX);
    this.cursorY = Math.max(0, frame.cursorY);
    this.cursorVisible = frame.cursorVisible ?? true;

    const rawLines = propagateCrossLineSgr(frame.lines);
    const normLines = rawLines.map((l) => normalizeAltScrollLineForMatch(l, frame.width));
    const regions = detectAltScreenFrameRegions(
      rawLines,
      normLines,
      this.cursorY,
      frame.width,
      this.cursorVisible
    );

    this.topChrome = [];
    const bodyRaw = rawLines.slice(regions.bodyStart, regions.bodyEndExclusive);
    this.bottomChrome = this.extractBottomChromeLines(rawLines, regions.bottomChromeStart, regions);

    this.body = bodyRaw.map((raw, idx) =>
      this.allocBodyLine(raw, normLines[regions.bodyStart + idx])
    );
    this.prevRawLines = rawLines;
    this.prevNormLines = normLines;
    this.prevBodyTop = regions.bodyStart;
    this.prevBodyBottom = regions.bodyEndExclusive - 1;
    this.prevBottomChromeStart = regions.bottomChromeStart;
    this.remoteWindowStart = 0;
    this.remoteBodyHeight = this.body.length;
    this.evictedNewerCount = 0;
    this.isPinnedToBottom = true;
    this.anchor = null;
    this.unseenOutput = false;
    this.updateOverlayStateAfterIngest(regions);

    return {
      outcome,
      shift: 0,
      prependedLines: 0,
      appendedLines: 0,
      remoteScrolledUp: this.isRemoteScrolledUp(),
      hasUnseenOutput: false,
      bodyLineCount: this.body.length,
      remoteWindowStart: this.remoteWindowStart,
      remoteBodyHeight: this.remoteBodyHeight,
    };
  }

  public getLinesBelowRemoteWindow(): number {
    const remoteEnd = this.remoteWindowStart + this.remoteBodyHeight;
    const rawBelow = Math.max(0, this.body.length - remoteEnd);
    return Math.max(0, rawBelow - this.bottomChromeCoveredCount);
  }

  public isRemoteScrolledUp(): boolean {
    return (
      this.getLinesBelowRemoteWindow() > 0 ||
      this.evictedNewerCount > 0 ||
      this.remoteHasDownScrollBadge
    );
  }

  public getRemoteDownScrollCount(): number {
    return this.remoteDownScrollBadgeCount;
  }

  public isAtLocalBottom(): boolean {
    return this.isPinnedToBottom;
  }

  public isAtLiveBottom(): boolean {
    return this.isPinnedToBottom && !this.isRemoteScrolledUp();
  }

  public hasUnseenOutput(): boolean {
    return this.unseenOutput;
  }

  public getBodyLineCount(): number {
    return this.body.length;
  }

  public getRemoteBodyRowRange(): AltScrollRemoteBodyRowRange {
    const totalRows = Math.max(
      1,
      this.prevRawLines.length ||
        this.height ||
        this.prevBodyTop + this.remoteBodyHeight + this.bottomChrome.length
    );
    const startRow0 = Math.max(0, Math.min(totalRows - 1, this.prevBodyTop));
    const endRow0 =
      this.prevBodyBottom >= startRow0
        ? Math.min(totalRows - 1, this.prevBodyBottom)
        : Math.max(
            startRow0,
            Math.min(
              totalRows - 1,
              startRow0 + Math.max(1, this.remoteBodyHeight || totalRows - startRow0 - this.bottomChrome.length) - 1
            )
          );
    const midRow0 = Math.floor((startRow0 + endRow0) / 2);
    return {
      startRow0,
      endRow0,
      startRow1: startRow0 + 1,
      endRow1: endRow0 + 1,
      midRow1: midRow0 + 1,
    };
  }

  public scrollToBottom(): void {
    this.isPinnedToBottom = true;
    this.anchor = null;
    this.unseenOutput = false;
  }

  /**
   * Called by the frontend once it confirms the remote TUI has returned to live bottom
   * (e.g., after completing a Scroll-to-Bottom sync or pressing End/sending input).
   */
  public markRemoteAtBottom(): void {
    this.evictedNewerCount = 0;
    this.remoteHasDownScrollBadge = false;
    this.remoteDownScrollBadgeCount = 0;
    this.liveBottomHadStickyOverlay = this.prevStickyTopCount > 0;
    const remoteEnd =
      this.remoteWindowStart + this.remoteBodyHeight + this.bottomChromeCoveredCount;
    if (remoteEnd < this.body.length) {
      const removed = this.body.splice(remoteEnd);
      for (const line of removed) this.evictLineCache(line.id);
    }
    this.bottomChromeCoveredCount = Math.max(
      0,
      Math.min(
        this.bottomChromeCoveredCount,
        Math.max(0, this.body.length - (this.remoteWindowStart + this.remoteBodyHeight))
      )
    );
  }

  public getSnapshot(): AltScrollStitcherSnapshot {
    return {
      initialized: this.initialized,
      paneKey: this.paneKey,
      width: this.width,
      height: this.height,
      topChrome: [...this.topChrome],
      bodyLines: this.body.map((b) => ({ id: b.id, raw: b.raw })),
      bottomChrome: [...this.bottomChrome],
      remoteWindowStart: this.remoteWindowStart,
      remoteBodyHeight: this.remoteBodyHeight,
      evictedNewerCount: this.evictedNewerCount,
      remoteScrolledUp: this.isRemoteScrolledUp(),
      isPinnedToBottom: this.isPinnedToBottom,
      hasUnseenOutput: this.unseenOutput,
      anchor: this.anchor ? { ...this.anchor } : null,
      headStickyPrompt: this.headStickyHeader ? this.headStickyHeader.promptRaw : null,
    };
  }

  /**
   * Ingests the next raw alt-screen frame, detecting fixed chrome vs scrolling body
   * and stitching any newly revealed older/newer lines into the bounded ring buffer.
   */
  public ingestFrame(frame: AltScrollFrameInput): AltScrollIngestResult {
    if (!frame.alternateOn) {
      const wasInit = this.initialized;
      this.reset();
      return {
        outcome: wasInit ? 'reset' : 'noop',
        shift: 0,
        prependedLines: 0,
        appendedLines: 0,
        remoteScrolledUp: false,
        hasUnseenOutput: false,
        bodyLineCount: 0,
        remoteWindowStart: 0,
        remoteBodyHeight: 0,
      };
    }

    const incomingPaneKey = frame.paneKey ?? null;
    if (!this.initialized) {
      return this.initFromFrame(frame, 'init');
    }

    if (
      incomingPaneKey !== this.paneKey ||
      frame.width !== this.width ||
      frame.height !== this.height
    ) {
      return this.initFromFrame(frame, 'reset');
    }

    const nextRaw = propagateCrossLineSgr(frame.lines);
    const nextNorm = nextRaw.map((l) => normalizeAltScrollLineForMatch(l, frame.width));
    const nextCursorX = Math.max(0, frame.cursorX);
    const nextCursorY = Math.max(0, frame.cursorY);
    const nextCursorVisible = frame.cursorVisible ?? true;

    // Fast path: byte-for-byte identical frame lines
    if (
      nextRaw.length === this.prevRawLines.length &&
      nextRaw.every((line, idx) => line === this.prevRawLines[idx])
    ) {
      this.cursorX = nextCursorX;
      this.cursorY = nextCursorY;
      this.cursorVisible = nextCursorVisible;
      return {
        outcome: 'noop',
        shift: 0,
        prependedLines: 0,
        appendedLines: 0,
        remoteScrolledUp: this.isRemoteScrolledUp(),
        hasUnseenOutput: this.unseenOutput,
        bodyLineCount: this.body.length,
        remoteWindowStart: this.remoteWindowStart,
        remoteBodyHeight: this.remoteBodyHeight,
      };
    }

    // If `prev` was a stale pre-SIGWINCH narrow layout captured right after `tmux resize-pane -Z`
    // and `next` now renders full-width dividers matching `frame.width`, reset cleanly instead of
    // stitching old narrow-wrapped lines alongside the reflowed wide layout.
    if (detectPreSigwinchWidthReflow(this.prevNormLines, nextNorm, frame.width)) {
      return this.initFromFrame(frame, 'reset');
    }

    const nextRegions = detectAltScreenFrameRegions(
      nextRaw,
      nextNorm,
      nextCursorY,
      frame.width,
      nextCursorVisible
    );
    const allowStaticTopChrome = nextRegions.stickyTopCount === 0 && this.prevStickyTopCount === 0;
    const allowStaticBottomChrome =
      nextRegions.ephemeralBottomCount === 0 && nextRegions.liveStatusHeaderRow === null;

    // Re-validate any previously detected static topChrome on EVERY frame (only when neither
    // frame has an `agy` dynamic sticky top overlay): if rows in `0..topChrome.length-1` changed
    // or scrolled, immediately shrink/clear topChrome so scrolling content never stays pinned.
    const confirmedStaticTop =
      allowStaticTopChrome && this.hasEmpiricalChrome && this.topChrome.length > 0
        ? computeStationaryTopPrefix(
            this.prevNormLines,
            nextNorm,
            Math.min(this.topChrome.length, Math.max(0, nextRegions.bodyEndExclusive - 4)),
            nextRaw.length
          )
        : 0;

    // Re-validate any empirical bottomChrome rows above the heuristic footer boundary on EVERY
    // frame (only when no ephemeral `↓ N lines` scroll-depth overlay separates body from footer).
    const confirmedBodyEndExclusive =
      allowStaticBottomChrome &&
      this.hasEmpiricalChrome &&
      this.prevEphemeralBottomCount === 0 &&
      this.prevBodyBottom >= 0 &&
      this.prevBodyBottom + 1 < nextRegions.bodyEndExclusive
        ? computeStationaryBottomSuffixStart(
            this.prevNormLines,
            nextNorm,
            Math.max(nextRegions.stickyTopCount + confirmedStaticTop + 4, this.prevBodyBottom + 1),
            nextRegions.bodyEndExclusive,
            nextRaw.length
          )
        : nextRegions.bodyEndExclusive;

    // Determine body search boundaries in `prev` and `next`, strictly excluding `agy` dynamic
    // sticky top prompt overlays and ephemeral bottom `↓ N lines` badges so they never enter
    // `this.body` or pollute shift alignment.
    const prevSearchStart =
      this.prevStickyTopCount > 0 ? this.prevStickyTopCount : confirmedStaticTop;
    const nextSearchStart =
      nextRegions.stickyTopCount > 0 ? nextRegions.stickyTopCount : confirmedStaticTop;
    const prevSearchEnd = Math.min(
      this.prevRawLines.length,
      this.prevBodyBottom >= 0 ? this.prevBodyBottom + 1 : this.prevRawLines.length
    );
    const nextSearchEnd = Math.min(nextRaw.length, confirmedBodyEndExclusive);

    let alignment = findBestBodyShiftAlignment(
      this.prevNormLines,
      nextNorm,
      prevSearchStart,
      prevSearchEnd,
      nextSearchStart,
      nextSearchEnd,
      allowStaticTopChrome,
      allowStaticBottomChrome
    );

    // If constrained empirical chrome bounds failed (e.g., chrome changed significantly), retry
    // against overlay-stripped heuristic bounds before giving up — never crossing into `agy`
    // sticky top overlays or ephemeral `↓ N lines` rows.
    const fallbackPrevStart = this.prevStickyTopCount;
    const fallbackNextStart = nextRegions.stickyTopCount;
    const fallbackPrevEnd = Math.min(
      this.prevRawLines.length,
      this.prevBottomChromeStart > 0
        ? Math.max(fallbackPrevStart, this.prevBottomChromeStart - this.prevEphemeralBottomCount)
        : nextRegions.bodyEndExclusive
    );
    const fallbackNextEnd = Math.min(nextRaw.length, nextRegions.bodyEndExclusive);
    if (
      !alignment.best &&
      (prevSearchStart !== fallbackPrevStart ||
        nextSearchStart !== fallbackNextStart ||
        prevSearchEnd !== fallbackPrevEnd ||
        nextSearchEnd !== fallbackNextEnd)
    ) {
      const fullFallback = findBestBodyShiftAlignment(
        this.prevNormLines,
        nextNorm,
        fallbackPrevStart,
        fallbackPrevEnd,
        fallbackNextStart,
        fallbackNextEnd,
        allowStaticTopChrome,
        allowStaticBottomChrome
      );
      if (fullFallback.best) {
        alignment = fullFallback;
      }
    }

    this.cursorX = nextCursorX;
    this.cursorY = nextCursorY;
    this.cursorVisible = nextCursorVisible;

    if (alignment.best) {
      return this.applyShiftedFrame(nextRaw, nextNorm, alignment.best, nextRegions);
    }

    // No reliable vertical shift detected (d === 0): either in-place update or disjoint screen reset
    return this.applyUnshiftedFrame(
      nextRaw,
      nextNorm,
      nextSearchStart,
      confirmedBodyEndExclusive,
      nextRegions
    );
  }

  private applyShiftedFrame(
    nextRaw: string[],
    nextNorm: string[],
    match: ShiftAlignmentMatch,
    nextRegions: AltScrollFrameOverlayRegions
  ): AltScrollIngestResult {
    const d = match.shift;
    const prevTop = this.prevBodyTop;
    const prevBottom = this.prevBodyBottom;

    // Adopt strictly validated chrome bounds derived from what shifted vs remained stationary,
    // while strictly honoring any `agy` dynamic sticky top overlay and ephemeral bottom badge.
    const nextBodyTop =
      nextRegions.stickyTopCount > 0
        ? nextRegions.stickyTopCount
        : Math.max(0, Math.min(Math.max(0, nextRaw.length - 1), match.bodyTop));
    const maxAllowedBodyBottom = Math.max(nextBodyTop, nextRegions.bodyEndExclusive - 1);
    const hasExplicitBottomBoundary =
      nextRegions.ephemeralBottomCount > 0 || nextRegions.liveStatusHeaderRow !== null;
    const nextBodyBottom = hasExplicitBottomBoundary
      ? maxAllowedBodyBottom
      : Math.min(maxAllowedBodyBottom, Math.max(nextBodyTop, match.bodyBottom));
    const nextBottomChromeStart = hasExplicitBottomBoundary
      ? nextRegions.bottomChromeStart
      : Math.min(nextRegions.bottomChromeStart, nextBodyBottom + 1);

    // Reconcile any newly discovered static fixed topChrome or bottomChrome that had previously
    // been included inside `this.body` on initial cold-start frames. Never splice when the top
    // region is an `agy` dynamic sticky prompt overlay.
    let topShiftAdj = nextBodyTop - prevTop;
    if (nextRegions.stickyTopCount === 0 && nextBodyTop > prevTop) {
      const trimTop = Math.min(nextBodyTop - prevTop, this.remoteBodyHeight);
      if (trimTop > 0 && this.remoteWindowStart + trimTop <= this.body.length) {
        let matchesNewTopChrome = true;
        for (let j = 0; j < trimTop; j++) {
          if (this.body[this.remoteWindowStart + j].norm !== nextNorm[prevTop + j]) {
            matchesNewTopChrome = false;
            break;
          }
        }
        if (matchesNewTopChrome) {
          const removed = this.body.splice(this.remoteWindowStart, trimTop);
          for (const l of removed) this.evictLineCache(l.id);
          this.remoteBodyHeight = Math.max(0, this.remoteBodyHeight - trimTop);
          topShiftAdj -= trimTop;
        }
      }
    }

    if (!hasExplicitBottomBoundary && prevBottom >= 0 && nextBodyBottom < prevBottom) {
      const trimBottom = Math.min(prevBottom - nextBodyBottom, this.remoteBodyHeight);
      if (trimBottom > 0) {
        const removeStart = this.remoteWindowStart + this.remoteBodyHeight - trimBottom;
        if (removeStart >= 0 && removeStart + trimBottom <= this.body.length) {
          let matchesNewBottomChrome = true;
          for (let j = 0; j < trimBottom; j++) {
            const chromeIdx = nextBottomChromeStart + j;
            if (
              chromeIdx >= nextNorm.length ||
              this.body[removeStart + j].norm !== nextNorm[chromeIdx]
            ) {
              matchesNewBottomChrome = false;
              break;
            }
          }
          if (matchesNewBottomChrome) {
            const removed = this.body.splice(removeStart, trimBottom);
            for (const l of removed) this.evictLineCache(l.id);
            this.remoteBodyHeight = Math.max(0, this.remoteBodyHeight - trimBottom);
          }
        }
      }
    }

    const nextBodyHeight = Math.max(0, nextBodyBottom - nextBodyTop + 1);
    const nextBodyRaw = nextRaw.slice(nextBodyTop, nextBodyBottom + 1);
    const nextBodyNorm = nextNorm.slice(nextBodyTop, nextBodyBottom + 1);
    const prevRemoteEnd = this.remoteWindowStart + this.remoteBodyHeight;
    const prevBottomChromeStart = this.prevBottomChromeStart;

    let prependedLines = 0;
    let appendedLines = 0;
    let headDrop = 0;

    // Unified body index alignment: screen row `nextBodyTop + i` came from `prev` row
    // `nextBodyTop + i - d`, mapping to `this.body[remoteWindowStart + topShiftAdj - d + i]`.
    // Handles normal shifts, shrinking/un-pinning static topChrome, and dynamic sticky overlays
    // appearing/disappearing/resizing simultaneously with or without vertical scroll.
    const wasAtLiveBottom = !this.isRemoteScrolledUp();
    const rawTargetStart = this.remoteWindowStart + topShiftAdj - d;

    if (rawTargetStart < 0) {
      // Need to prepend `-rawTargetStart` brand-new older lines before `this.body[0]`
      const needPrepend = Math.min(-rawTargetStart, nextBodyHeight);
      const newOlder: AltScrollBodyLine[] = [];
      for (let i = 0; i < needPrepend; i++) {
        newOlder.push(this.allocBodyLine(nextBodyRaw[i], nextBodyNorm[i]));
      }
      this.body.unshift(...newOlder);
      prependedLines = needPrepend;
      this.remoteWindowStart = 0;

      // Reconcile the overlapping portion cleanly (preserving existing `lineId`s!)
      for (let i = needPrepend; i < nextBodyHeight; i++) {
        if (i < this.body.length) {
          this.reconcileBodySlot(i, nextBodyRaw[i], nextBodyNorm[i]);
        } else {
          this.body.push(this.allocBodyLine(nextBodyRaw[i], nextBodyNorm[i]));
          appendedLines += 1;
        }
      }
    } else {
      const targetStart = Math.min(rawTargetStart, this.body.length);
      this.remoteWindowStart = targetStart;

      // Ensure `this.body` covers `[targetStart .. targetStart + nextBodyHeight - 1]`
      for (let i = 0; i < nextBodyHeight; i++) {
        const bIdx = targetStart + i;
        if (bIdx < this.body.length) {
          this.reconcileBodySlot(bIdx, nextBodyRaw[i], nextBodyNorm[i]);
        } else {
          this.body.push(this.allocBodyLine(nextBodyRaw[i], nextBodyNorm[i]));
          appendedLines += 1;
        }
      }
    }

    if (match.bodyDelta > 0) {
      // Enforce bounded ring buffer by trimming oldest-below-window tail lines
      if (this.body.length > this.maxBodyLines) {
        const excess = this.body.length - this.maxBodyLines;
        const evicted = this.body.splice(this.maxBodyLines, excess);
        for (const l of evicted) this.evictLineCache(l.id);
        this.evictedNewerCount += evicted.length;
      }
    } else {
      if (appendedLines > 0 && this.evictedNewerCount > 0) {
        this.evictedNewerCount = Math.max(0, this.evictedNewerCount - appendedLines);
      }

      // If remote was at live bottom and new output streamed while user was scrolled up locally,
      // flag unseen output without moving the user's anchor.
      if (wasAtLiveBottom && appendedLines > 0 && !this.isPinnedToBottom) {
        this.unseenOutput = true;
      }

      // Enforce bounded ring buffer by trimming oldest lines from the head
      if (this.body.length > this.maxBodyLines) {
        const drop = this.body.length - this.maxBodyLines;
        const removed = this.body.splice(0, drop);
        for (const l of removed) this.evictLineCache(l.id);
        this.updateHeadStickyOnEviction(removed);
        this.remoteWindowStart = Math.max(0, this.remoteWindowStart - drop);
        headDrop = drop;
        this.clampAnchorAfterHeadDrop();
      }
    }

    const prevBottomChromeLen = Math.max(0, this.prevRawLines.length - prevBottomChromeStart);
    const nextBottomChromeLen = Math.max(0, nextRaw.length - nextBottomChromeStart);
    const bottomChromeDelta = prevBottomChromeStart - nextBottomChromeStart;
    const prevRemoteEndInNewCoords = prevRemoteEnd + prependedLines - headDrop;
    const nextRemoteEnd = this.remoteWindowStart + nextBodyHeight;
    const hasRemoteDownScrollIndicator =
      nextRegions.ephemeralBottomCount > 0 || nextRegions.ephemeralBottomScrollDir === 'down';
    const restoredChromeFromUnframedPrev =
      prevBottomChromeLen <= 2 && nextBottomChromeLen >= 4 && bottomChromeDelta >= 2;
    const restoredChromeFromModalShift =
      bottomChromeDelta >= 2 &&
      nextRegions.stickyTopCount === 0 &&
      nextRegions.liveStatusHeaderRow === null &&
      (prevBottomChromeLen <= 2 || d >= 6);
    if (
      d > 0 &&
      !hasRemoteDownScrollIndicator &&
      (restoredChromeFromUnframedPrev || restoredChromeFromModalShift) &&
      nextRemoteEnd < this.body.length
    ) {
      // An unclassified bottom modal/overlay or pre-SIGWINCH unframed screen (which had replaced
      // bottom chrome and pushed transcript lines upward) just closed/reflowed and restored the
      // normal bottom composer while transcript shifted back down: discard the dead tail rows
      // instead of stranding them below `remoteWindowStart` as phantom `remoteScrolledUp` history.
      const removedModalTail = this.body.splice(nextRemoteEnd);
      for (const l of removedModalTail) this.evictLineCache(l.id);
      this.bottomChromeCoveredCount = 0;
      this.evictedNewerCount = 0;
    } else if (bottomChromeDelta > 0) {
      const coveredByChromeGrowth = Math.max(
        0,
        Math.min(bottomChromeDelta, prevRemoteEndInNewCoords - nextRemoteEnd - Math.max(0, d))
      );
      this.bottomChromeCoveredCount += coveredByChromeGrowth;
    } else if (bottomChromeDelta < 0) {
      this.bottomChromeCoveredCount = Math.max(
        0,
        this.bottomChromeCoveredCount + bottomChromeDelta
      );
    }
    this.bottomChromeCoveredCount = Math.max(
      0,
      Math.min(this.bottomChromeCoveredCount, Math.max(0, this.body.length - nextRemoteEnd))
    );

    this.remoteBodyHeight = nextBodyHeight;
    this.topChrome = nextRegions.stickyTopCount > 0 ? [] : nextRaw.slice(0, nextBodyTop);
    this.bottomChrome = this.extractBottomChromeLines(nextRaw, nextBottomChromeStart, nextRegions);
    this.prevRawLines = nextRaw;
    this.prevNormLines = nextNorm;
    this.prevBodyTop = nextBodyTop;
    this.prevBodyBottom = nextBodyBottom;
    this.prevBottomChromeStart = nextBottomChromeStart;
    this.hasEmpiricalChrome = true;
    this.tableBlockWrapCache.clear();
    this.proseBlockWrapCache.clear();
    this.updateOverlayStateAfterIngest(nextRegions, prependedLines);

    return {
      outcome: d > 0 ? 'scrolled_up' : d < 0 ? 'scrolled_down' : 'updated',
      shift: d,
      prependedLines,
      appendedLines,
      remoteScrolledUp: this.isRemoteScrolledUp(),
      hasUnseenOutput: this.unseenOutput,
      bodyLineCount: this.body.length,
      remoteWindowStart: this.remoteWindowStart,
      remoteBodyHeight: this.remoteBodyHeight,
    };
  }

  private applyUnshiftedFrame(
    nextRaw: string[],
    nextNorm: string[],
    nextSearchStart: number,
    confirmedBodyEndExclusive: number,
    nextRegions: AltScrollFrameOverlayRegions
  ): AltScrollIngestResult {
    const nextBodyTop = Math.min(nextSearchStart, Math.max(0, nextRaw.length - 1));
    const effectiveBodyEndExclusive = Math.min(
      nextRegions.bodyEndExclusive,
      confirmedBodyEndExclusive
    );
    const hasEmptyBody = effectiveBodyEndExclusive <= nextBodyTop;
    const nextBodyBottom = hasEmptyBody ? nextBodyTop - 1 : effectiveBodyEndExclusive - 1;
    const nextBottomChromeStart = hasEmptyBody
      ? nextRegions.bottomChromeStart
      : nextRegions.ephemeralBottomCount > 0 || nextRegions.liveStatusHeaderRow !== null
        ? nextRegions.bottomChromeStart
        : Math.min(nextRegions.bottomChromeStart, nextBodyBottom + 1);

    const nextBodyRaw = hasEmptyBody ? [] : nextRaw.slice(nextBodyTop, nextBodyBottom + 1);
    const nextBodyNorm = hasEmptyBody ? [] : nextNorm.slice(nextBodyTop, nextBodyBottom + 1);
    const nextBodyHeight = nextBodyRaw.length;
    const bottomChromeDelta = this.prevBottomChromeStart - nextBottomChromeStart;

    // 1. Tall bottom-docked modal OPEN leaving `0..2` visible body rows above composer
    // (below `findBestBodyShiftAlignment`'s 3-row minimum, e.g. `agy` `/usage` on 108x28):
    // align those `0..2` rows against the tail of the previous remote window instead of
    // overwriting `this.body[remoteWindowStart..]` in-place.
    if (
      nextBodyHeight <= 2 &&
      nextBodyHeight < this.remoteBodyHeight &&
      bottomChromeDelta >= 4 &&
      this.body.length > 0
    ) {
      const prevRemoteEnd = Math.min(this.body.length, this.remoteWindowStart + this.remoteBodyHeight);
      if (nextBodyHeight === 0) {
        this.remoteWindowStart = prevRemoteEnd;
        this.remoteBodyHeight = 0;
        this.topChrome = nextRegions.stickyTopCount > 0 ? [] : nextRaw.slice(0, nextBodyTop);
        this.bottomChrome = this.extractBottomChromeLines(nextRaw, nextBottomChromeStart, nextRegions);
        this.prevRawLines = nextRaw;
        this.prevNormLines = nextNorm;
        this.prevBodyTop = nextBodyTop;
        this.prevBodyBottom = nextBodyBottom;
        this.prevBottomChromeStart = nextBottomChromeStart;
        this.updateOverlayStateAfterIngest(nextRegions);
        return {
          outcome: 'updated',
          shift: 0,
          prependedLines: 0,
          appendedLines: 0,
          remoteScrolledUp: this.isRemoteScrolledUp(),
          hasUnseenOutput: this.unseenOutput,
          bodyLineCount: this.body.length,
          remoteWindowStart: this.remoteWindowStart,
          remoteBodyHeight: this.remoteBodyHeight,
        };
      }

      let headMatches = true;
      let nextHasNonBlank = false;
      for (let i = 0; i < nextBodyHeight; i++) {
        if (nextBodyNorm[i].trim().length > 0) nextHasNonBlank = true;
        const bIdx = this.remoteWindowStart + i;
        if (bIdx >= this.body.length || this.body[bIdx].norm !== nextBodyNorm[i]) {
          headMatches = false;
        }
      }

      if (!headMatches) {
        let hitStart = -1;
        if (nextHasNonBlank) {
          for (let cand = prevRemoteEnd - 1; cand > this.remoteWindowStart; cand--) {
            let ok = true;
            let matchedNonBlank = 0;
            for (let i = 0; i < nextBodyHeight; i++) {
              const nNorm = nextBodyNorm[i];
              const bIdx = cand + i;
              if (bIdx < prevRemoteEnd) {
                if (this.body[bIdx].norm !== nNorm) {
                  ok = false;
                  break;
                }
                if (nNorm.trim().length > 0) matchedNonBlank += 1;
              } else if (nNorm.trim().length > 0) {
                ok = false;
                break;
              }
            }
            if (ok && matchedNonBlank > 0) {
              hitStart = cand;
              break;
            }
          }
        } else {
          // All-blank 1..2 row slice above tall modal: align to tail blank rows if present
          const tailCand = Math.max(this.remoteWindowStart + 1, prevRemoteEnd - nextBodyHeight);
          if (tailCand > this.remoteWindowStart && tailCand < prevRemoteEnd) {
            let tailAllBlank = true;
            for (let i = 0; i < nextBodyHeight && tailCand + i < prevRemoteEnd; i++) {
              if (this.body[tailCand + i].norm.trim().length > 0) {
                tailAllBlank = false;
                break;
              }
            }
            if (tailAllBlank) {
              hitStart = tailCand;
            }
          }
        }

        if (hitStart > this.remoteWindowStart) {
          const prevStart = this.remoteWindowStart;
          let bodyChanged = false;
          let appendedLines = 0;
          this.remoteWindowStart = hitStart;
          for (let i = 0; i < nextBodyHeight; i++) {
            const bIdx = hitStart + i;
            if (bIdx < this.body.length) {
              if (this.reconcileBodySlot(bIdx, nextBodyRaw[i], nextBodyNorm[i])) {
                bodyChanged = true;
              }
            } else {
              this.body.push(this.allocBodyLine(nextBodyRaw[i], nextBodyNorm[i]));
              appendedLines += 1;
              bodyChanged = true;
            }
          }
          const newlyCovered = Math.max(0, prevRemoteEnd - (hitStart + nextBodyHeight));
          this.remoteBodyHeight = nextBodyHeight;
          this.bottomChromeCoveredCount = Math.max(
            0,
            Math.min(
              this.bottomChromeCoveredCount + Math.min(bottomChromeDelta, newlyCovered),
              Math.max(0, this.body.length - (this.remoteWindowStart + this.remoteBodyHeight))
            )
          );
          this.topChrome = nextRegions.stickyTopCount > 0 ? [] : nextRaw.slice(0, nextBodyTop);
          this.bottomChrome = this.extractBottomChromeLines(nextRaw, nextBottomChromeStart, nextRegions);
          this.prevRawLines = nextRaw;
          this.prevNormLines = nextNorm;
          this.prevBodyTop = nextBodyTop;
          this.prevBodyBottom = nextBodyBottom;
          this.prevBottomChromeStart = nextBottomChromeStart;
          if (bodyChanged) {
            this.tableBlockWrapCache.clear();
            this.proseBlockWrapCache.clear();
          }
          this.updateOverlayStateAfterIngest(nextRegions);
          return {
            outcome: 'scrolled_down',
            shift: -(hitStart - prevStart),
            prependedLines: 0,
            appendedLines,
            remoteScrolledUp: this.isRemoteScrolledUp(),
            hasUnseenOutput: this.unseenOutput,
            bodyLineCount: this.body.length,
            remoteWindowStart: this.remoteWindowStart,
            remoteBodyHeight: this.remoteBodyHeight,
          };
        }
      }
    }

    // 2. Tall bottom-docked modal CLOSE restoring normal body height from `0..2` rows:
    // align `nextBodyNorm` directly against the cached `this.body` tail so scrollback history
    // & lineIds stay intact (and any newly appended lines like `Exited /model` attach cleanly).
    if (
      this.remoteBodyHeight < 3 &&
      nextBodyHeight >= 4 &&
      bottomChromeDelta <= -4 &&
      this.body.length >= 4
    ) {
      const wasRemoteScrolledUp = this.isRemoteScrolledUp();
      const prevWindowEnd = this.remoteWindowStart + this.remoteBodyHeight;
      const expectedStart = Math.max(0, prevWindowEnd - nextBodyHeight);
      const searchLo = Math.max(0, this.body.length - nextBodyHeight - 24);
      const searchHi = Math.max(searchLo, this.body.length - 2);
      let bestStart = -1;
      let bestMatched = 0;
      let bestRatio = 0;

      for (let cand = searchLo; cand <= searchHi; cand++) {
        const cmpLen = Math.min(nextBodyHeight, this.body.length - cand);
        let prevNb = 0;
        let nextNb = 0;
        let matchedNb = 0;
        for (let i = 0; i < cmpLen; i++) {
          const pNorm = this.body[cand + i].norm;
          const nNorm = nextBodyNorm[i];
          const pHas = pNorm.trim().length > 0;
          const nHas = nNorm.trim().length > 0;
          if (pHas) prevNb += 1;
          if (nHas) nextNb += 1;
          if (pHas && nHas && pNorm === nNorm) matchedNb += 1;
        }
        const denom = Math.min(prevNb, nextNb);
        if (denom === 0 || matchedNb < 3) continue;
        const ratio = matchedNb / denom;
        if (ratio < 0.5) continue;
        if (
          matchedNb > bestMatched ||
          (matchedNb === bestMatched &&
            (ratio > bestRatio + 0.01 ||
              (Math.abs(ratio - bestRatio) <= 0.01 &&
                Math.abs(cand - expectedStart) < Math.abs(bestStart - expectedStart))))
        ) {
          bestStart = cand;
          bestMatched = matchedNb;
          bestRatio = ratio;
        }
      }

      if (bestStart >= 0) {
        const prevStart = this.remoteWindowStart;
        let bodyChanged = false;
        let appendedLines = 0;
        this.remoteWindowStart = bestStart;
        for (let i = 0; i < nextBodyHeight; i++) {
          const bIdx = bestStart + i;
          if (bIdx < this.body.length) {
            if (this.reconcileBodySlot(bIdx, nextBodyRaw[i], nextBodyNorm[i])) {
              bodyChanged = true;
            }
          } else {
            this.body.push(this.allocBodyLine(nextBodyRaw[i], nextBodyNorm[i]));
            appendedLines += 1;
            bodyChanged = true;
          }
        }
        const nextRemoteEnd = bestStart + nextBodyHeight;
        if (!wasRemoteScrolledUp && nextRemoteEnd < this.body.length) {
          let onlyBlankTail = true;
          for (let i = nextRemoteEnd; i < this.body.length; i++) {
            if (this.body[i].norm.trim().length > 0) {
              onlyBlankTail = false;
              break;
            }
          }
          if (onlyBlankTail) {
            const removed = this.body.splice(nextRemoteEnd);
            for (const l of removed) this.evictLineCache(l.id);
          }
        }
        if (this.body.length > this.maxBodyLines) {
          const drop = this.body.length - this.maxBodyLines;
          const removed = this.body.splice(0, drop);
          for (const l of removed) this.evictLineCache(l.id);
          this.updateHeadStickyOnEviction(removed);
          this.remoteWindowStart = Math.max(0, this.remoteWindowStart - drop);
          this.clampAnchorAfterHeadDrop();
        }
        this.remoteBodyHeight = nextBodyHeight;
        this.bottomChromeCoveredCount = 0;
        this.topChrome = nextRegions.stickyTopCount > 0 ? [] : nextRaw.slice(0, nextBodyTop);
        this.bottomChrome = this.extractBottomChromeLines(nextRaw, nextBottomChromeStart, nextRegions);
        this.prevRawLines = nextRaw;
        this.prevNormLines = nextNorm;
        this.prevBodyTop = nextBodyTop;
        this.prevBodyBottom = nextBodyBottom;
        this.prevBottomChromeStart = nextBottomChromeStart;
        if (bodyChanged) {
          this.tableBlockWrapCache.clear();
          this.proseBlockWrapCache.clear();
        }
        this.updateOverlayStateAfterIngest(nextRegions);
        const shift = prevStart - bestStart;
        return {
          outcome: shift > 0 ? 'scrolled_up' : shift < 0 ? 'scrolled_down' : 'updated',
          shift,
          prependedLines: 0,
          appendedLines,
          remoteScrolledUp: this.isRemoteScrolledUp(),
          hasUnseenOutput: this.unseenOutput,
          bodyLineCount: this.body.length,
          remoteWindowStart: this.remoteWindowStart,
          remoteBodyHeight: this.remoteBodyHeight,
        };
      }
    }

    const rawExpandTop = Math.max(0, this.prevBodyTop - nextBodyTop);

    // Evaluate overlap at both `offset = 0` (body shifted up into space freed by a vanishing
    // dynamic sticky overlay) and `offset = rawExpandTop` (static topChrome un-pinned in-place,
    // exposing new rows above the stationary body) so neither case triggers a false disjoint reset.
    const measureOverlap = (offset: number) => {
      const compareLen = Math.min(this.remoteBodyHeight, Math.max(0, nextBodyHeight - offset));
      let prevNonBlank = 0;
      let nextNonBlank = 0;
      let matchedNonBlank = 0;
      for (let i = 0; i < compareLen; i++) {
        const bIdx = this.remoteWindowStart + i;
        const pNorm = bIdx < this.body.length ? this.body[bIdx].norm : '';
        const nNorm = nextBodyNorm[offset + i];
        const pHas = pNorm.trim().length > 0;
        const nHas = nNorm.trim().length > 0;
        if (pHas) prevNonBlank += 1;
        if (nHas) nextNonBlank += 1;
        if (pHas && nHas && pNorm === nNorm) {
          matchedNonBlank += 1;
        }
      }
      return { prevNonBlank, nextNonBlank, matchedNonBlank };
    };

    const overlapAtExpand = measureOverlap(rawExpandTop);
    let expandTop = rawExpandTop;
    let bestOverlap = overlapAtExpand;
    if (rawExpandTop > 0) {
      const overlapAtZero = measureOverlap(0);
      if (overlapAtZero.matchedNonBlank > overlapAtExpand.matchedNonBlank) {
        expandTop = 0;
        bestOverlap = overlapAtZero;
      }
    }

    const minNonBlank = Math.min(bestOverlap.prevNonBlank, bestOverlap.nextNonBlank);
    const maxNonBlank = Math.max(bestOverlap.prevNonBlank, bestOverlap.nextNonBlank);
    const isClearedScreen = bestOverlap.prevNonBlank >= 4 && bestOverlap.nextNonBlank === 0;
    const isZeroOverlapReplace =
      bestOverlap.matchedNonBlank === 0 && maxNonBlank >= 6 && minNonBlank >= 1;
    const isDisjointReplace =
      isClearedScreen ||
      isZeroOverlapReplace ||
      (minNonBlank >= 4 && bestOverlap.matchedNonBlank / minNonBlank < 0.25);

    if (isDisjointReplace) {
      return this.initFromFrame(
        {
          paneKey: this.paneKey ?? undefined,
          width: this.width,
          height: this.height,
          lines: nextRaw,
          cursorX: this.cursorX,
          cursorY: this.cursorY,
          cursorVisible: this.cursorVisible,
          alternateOn: true,
        },
        'reset'
      );
    }

    // If previously pinned topChrome shrank/un-pinned in-place, re-absorb the newly revealed top
    // rows into `this.body` (reusing matching cached rows right above `remoteWindowStart`).
    let bodyChanged = false;
    if (expandTop > 0) {
      const absorbCount = Math.min(expandTop, nextBodyHeight);
      if (absorbCount > 0) {
        let matchedCachedAbove = false;
        if (this.remoteWindowStart >= absorbCount) {
          matchedCachedAbove = true;
          for (let i = 0; i < absorbCount; i++) {
            if (this.body[this.remoteWindowStart - absorbCount + i].norm !== nextBodyNorm[i]) {
              matchedCachedAbove = false;
              break;
            }
          }
        }
        if (matchedCachedAbove) {
          this.remoteWindowStart -= absorbCount;
          this.remoteBodyHeight += absorbCount;
        } else {
          const newTopLines: AltScrollBodyLine[] = [];
          for (let i = 0; i < absorbCount; i++) {
            newTopLines.push(this.allocBodyLine(nextBodyRaw[i], nextBodyNorm[i]));
          }
          if (this.remoteWindowStart === 0) {
            this.body.unshift(...newTopLines);
          } else {
            this.body.splice(this.remoteWindowStart, 0, ...newTopLines);
          }
          this.remoteBodyHeight += absorbCount;
        }
        bodyChanged = true;
      }
    }

    // Measure whether the lower boundary of the overlapping body (directly above any newly
    // grown bottomChrome) was completely replaced by disjoint content (e.g. a partial-screen
    // modal closing back to normal transcript), BEFORE mutating `this.body` slots in-place.
    const commonLen = Math.min(this.remoteBodyHeight, nextBodyHeight);
    let lowerTailPrevNonBlank = 0;
    let lowerTailNextNonBlank = 0;
    let lowerTailMatchedNonBlank = 0;
    const lowerCheckLen = Math.min(6, commonLen);
    const lowerCheckStart = Math.max(0, commonLen - lowerCheckLen);
    for (let i = lowerCheckStart; i < commonLen; i++) {
      const bIdx = this.remoteWindowStart + i;
      const pNorm = bIdx < this.body.length ? this.body[bIdx].norm : '';
      const nNorm = nextBodyNorm[i];
      const pHas = pNorm.trim().length > 0;
      const nHas = nNorm.trim().length > 0;
      if (pHas) lowerTailPrevNonBlank += 1;
      if (nHas) lowerTailNextNonBlank += 1;
      if (pHas && nHas && pNorm === nNorm) lowerTailMatchedNonBlank += 1;
    }
    const lowerTailReplaced =
      Math.min(lowerTailPrevNonBlank, lowerTailNextNonBlank) >= 2 &&
      lowerTailMatchedNonBlank === 0;

    // In-place update inside the active remote window (preserves `lineId` for every unchanged line!)
    for (let i = 0; i < commonLen; i++) {
      const bIdx = this.remoteWindowStart + i;
      if (bIdx < this.body.length) {
        if (this.reconcileBodySlot(bIdx, nextBodyRaw[i], nextBodyNorm[i])) {
          bodyChanged = true;
        }
      }
    }

    // Handle remote body height adjustment (e.g. bottom input box / popup grew/shrank or overlay appeared/vanished)
    let appendedLines = 0;
    if (nextBodyHeight > this.remoteBodyHeight) {
      const extraCount = nextBodyHeight - this.remoteBodyHeight;
      const insertAt = this.remoteWindowStart + this.remoteBodyHeight;
      let matchedCachedTail = false;
      if (insertAt + extraCount <= this.body.length) {
        matchedCachedTail = true;
        for (let i = 0; i < extraCount; i++) {
          if (this.body[insertAt + i].norm !== nextBodyNorm[this.remoteBodyHeight + i]) {
            matchedCachedTail = false;
            break;
          }
        }
      }
      if (matchedCachedTail) {
        for (let i = 0; i < extraCount; i++) {
          if (
            this.reconcileBodySlot(
              insertAt + i,
              nextBodyRaw[this.remoteBodyHeight + i],
              nextBodyNorm[this.remoteBodyHeight + i]
            )
          ) {
            bodyChanged = true;
          }
        }
      } else if (
        this.bottomChromeCoveredCount > 0 &&
        bottomChromeDelta < 0 &&
        insertAt < this.body.length
      ) {
        // Bottom chrome shrank and uncovered previously covered tail lines (which may have
        // updated in-place while covered, e.g. a ticking spinner): reconcile covered slots
        // in-place instead of splicing duplicates ahead of them.
        const coveredToReconcile = Math.min(
          extraCount,
          this.bottomChromeCoveredCount,
          this.body.length - insertAt
        );
        for (let i = 0; i < coveredToReconcile; i++) {
          if (
            this.reconcileBodySlot(
              insertAt + i,
              nextBodyRaw[this.remoteBodyHeight + i],
              nextBodyNorm[this.remoteBodyHeight + i]
            )
          ) {
            bodyChanged = true;
          }
        }
        const remainingExtra = extraCount - coveredToReconcile;
        if (remainingExtra > 0) {
          const extraLines: AltScrollBodyLine[] = [];
          for (let i = coveredToReconcile; i < extraCount; i++) {
            extraLines.push(
              this.allocBodyLine(
                nextBodyRaw[this.remoteBodyHeight + i],
                nextBodyNorm[this.remoteBodyHeight + i]
              )
            );
          }
          const spliceAt = insertAt + coveredToReconcile;
          if (spliceAt >= this.body.length) {
            this.body.push(...extraLines);
            appendedLines = remainingExtra;
          } else {
            this.body.splice(spliceAt, 0, ...extraLines);
          }
          bodyChanged = true;
        }
      } else {
        const extraLines: AltScrollBodyLine[] = [];
        for (let i = 0; i < extraCount; i++) {
          extraLines.push(
            this.allocBodyLine(
              nextBodyRaw[this.remoteBodyHeight + i],
              nextBodyNorm[this.remoteBodyHeight + i]
            )
          );
        }
        if (insertAt >= this.body.length) {
          this.body.push(...extraLines);
          appendedLines = extraCount;
        } else {
          this.body.splice(insertAt, 0, ...extraLines);
        }
        bodyChanged = true;
      }
      if (bottomChromeDelta < 0) {
        this.bottomChromeCoveredCount = Math.max(
          0,
          this.bottomChromeCoveredCount + bottomChromeDelta
        );
      }
    } else if (nextBodyHeight < this.remoteBodyHeight) {
      const shrinkCount = this.remoteBodyHeight - nextBodyHeight;
      const removeAt = this.remoteWindowStart + nextBodyHeight;
      const hasRawCachedBelow = this.remoteWindowStart + this.remoteBodyHeight < this.body.length;
      const coveredByOverlay =
        nextRegions.ephemeralBottomCount > 0 ||
        nextRegions.stickyTopCount > this.prevStickyTopCount;
      if (removeAt < this.body.length) {
        const firstNewBottomChromeNorm =
          nextBottomChromeStart < nextNorm.length ? nextNorm[nextBottomChromeStart] : null;
        const looksLikeChrome =
          firstNewBottomChromeNorm !== null &&
          this.body[removeAt].norm === firstNewBottomChromeNorm;
        let allCoveredBlank = true;
        for (let i = 0; i < shrinkCount && removeAt + i < this.body.length; i++) {
          if (this.body[removeAt + i].norm.trim().length > 0) {
            allCoveredBlank = false;
            break;
          }
        }
        if (looksLikeChrome || lowerTailReplaced) {
          const removed = this.body.splice(removeAt, shrinkCount);
          for (const l of removed) this.evictLineCache(l.id);
          bodyChanged = true;
        } else if (bottomChromeDelta > 0 && !allCoveredBlank) {
          // Real body lines temporarily covered by an expanding bottom chrome (e.g. slash-command
          // popup or multi-line composer): preserve them in `this.body` and track them as
          // chrome-covered so `isRemoteScrolledUp()` stays false and closing the popup reconciles
          // cleanly with zero lost lines or duplicates.
          this.bottomChromeCoveredCount += Math.min(shrinkCount, bottomChromeDelta);
        } else if (!hasRawCachedBelow && !coveredByOverlay) {
          const removed = this.body.splice(removeAt, shrinkCount);
          for (const l of removed) this.evictLineCache(l.id);
          bodyChanged = true;
        } else if (bottomChromeDelta > 0) {
          this.bottomChromeCoveredCount += Math.min(shrinkCount, bottomChromeDelta);
        }
      }
    }

    if (this.body.length > this.maxBodyLines) {
      const drop = this.body.length - this.maxBodyLines;
      const removed = this.body.splice(0, drop);
      for (const l of removed) this.evictLineCache(l.id);
      this.updateHeadStickyOnEviction(removed);
      this.remoteWindowStart = Math.max(0, this.remoteWindowStart - drop);
      this.clampAnchorAfterHeadDrop();
    }

    this.remoteBodyHeight = nextBodyHeight;
    this.bottomChromeCoveredCount = Math.max(
      0,
      Math.min(
        this.bottomChromeCoveredCount,
        Math.max(0, this.body.length - (this.remoteWindowStart + this.remoteBodyHeight))
      )
    );

    if (bodyChanged && !this.isRemoteScrolledUp() && !this.isPinnedToBottom) {
      this.unseenOutput = true;
    }

    this.topChrome = nextRegions.stickyTopCount > 0 ? [] : nextRaw.slice(0, nextBodyTop);
    this.bottomChrome = this.extractBottomChromeLines(nextRaw, nextBottomChromeStart, nextRegions);
    this.prevRawLines = nextRaw;
    this.prevNormLines = nextNorm;
    this.prevBodyTop = nextBodyTop;
    this.prevBodyBottom = nextBodyBottom;
    this.prevBottomChromeStart = nextBottomChromeStart;
    if (bodyChanged) {
      this.tableBlockWrapCache.clear();
      this.proseBlockWrapCache.clear();
    }
    this.updateOverlayStateAfterIngest(nextRegions);

    return {
      outcome: 'updated',
      shift: 0,
      prependedLines: 0,
      appendedLines,
      remoteScrolledUp: this.isRemoteScrolledUp(),
      hasUnseenOutput: this.unseenOutput,
      bodyLineCount: this.body.length,
      remoteWindowStart: this.remoteWindowStart,
      remoteBodyHeight: this.remoteBodyHeight,
    };
  }

  /**
   * Updates an existing slot in `this.body` while preserving its `lineId` whenever normalized
   * content matches (or refreshing raw ANSI styling without breaking viewport anchoring).
   * Returns true if the normalized text itself changed.
   */
  private reconcileBodySlot(idx: number, raw: string, norm: string): boolean {
    const slot = this.body[idx];
    if (!slot) return false;
    if (slot.raw === raw) return false;
    const normChanged = slot.norm !== norm;
    slot.raw = raw;
    slot.norm = norm;
    this.evictLineCache(slot.id);
    return normChanged;
  }

  private clampAnchorAfterHeadDrop(): void {
    if (!this.anchor || this.body.length === 0) return;
    if (this.anchor.lineId > 0 && !this.body.some((b) => b.id === this.anchor!.lineId)) {
      this.anchor = { lineId: this.body[0].id, subRow: 0 };
    }
  }

  private wrapSingleBodyLine(
    line: AltScrollBodyLine,
    wrapCols: number | null
  ): { lines: string[]; rowOffsets: number[] } {
    if (wrapCols === null) {
      return { lines: [line.raw], rowOffsets: [0] };
    }
    const cached = this.singleLineWrapCache.get(line.id);
    if (cached && cached.cols === wrapCols && cached.raw === line.raw) {
      return { lines: cached.lines, rowOffsets: cached.rowOffsets };
    }
    const adapted = adaptAnsiLineToCols(line.raw, wrapCols);
    this.singleLineWrapCache.set(line.id, {
      cols: wrapCols,
      raw: line.raw,
      lines: adapted.lines,
      rowOffsets: adapted.rowOffsets,
    });
    return { lines: adapted.lines, rowOffsets: adapted.rowOffsets };
  }

  private mapBodyIdxToRemoteRow(bodyIdx: number): number {
    const bodyStart = this.prevBodyTop;
    const maxBodyOffset = Math.max(0, this.remoteBodyHeight - 1);
    const rel = bodyIdx - this.remoteWindowStart;
    return bodyStart + Math.max(0, Math.min(maxBodyOffset, rel));
  }

  private buildBodyVisualUnits(wrapCols: number | null): VisualUnit[] {
    const units: VisualUnit[] = [];
    const total = this.body.length;
    if (total === 0) return units;

    if (wrapCols === null) {
      for (let i = 0; i < total; i++) {
        const line = this.body[i];
        units.push({
          lineId: line.id,
          subRow: 0,
          text: line.raw,
          mapping: {
            logicalLine: this.mapBodyIdxToRemoteRow(i),
            colOffset: 0,
          },
          sourceKind: 'body',
          sourceIdx: i,
        });
      }
      return units;
    }

    const safeCols = Math.max(20, Math.floor(wrapCols));
    const canUnwrapProse = this.width > safeCols;
    let proseScanItems: Array<{ raw: string; plain: string }> | null = null;
    let inCodeFenceAt: boolean[] | null = null;
    if (canUnwrapProse) {
      proseScanItems = new Array(total);
      inCodeFenceAt = new Array(total);
      let inFence = false;
      for (let k = 0; k < total; k++) {
        const plain = this.body[k].norm;
        proseScanItems[k] = { raw: this.body[k].raw, plain };
        if (isProseCodeFenceLine(plain)) {
          inCodeFenceAt[k] = true;
          inFence = !inFence;
        } else {
          inCodeFenceAt[k] = inFence;
        }
      }
    }

    let i = 0;
    while (i < total) {
      // Detect contiguous box-drawing table candidate blocks so tables reflow as aligned units
      if (TABLE_CANDIDATE_RE.test(this.body[i].norm)) {
        let j = i + 1;
        while (j < total && TABLE_CANDIDATE_RE.test(this.body[j].norm)) {
          j += 1;
        }
        if (j - i >= 2) {
          const blockSlice = this.body.slice(i, j);
          const blockKey = `${safeCols}:${blockSlice.map((b) => b.id).join(',')}`;
          let cachedBlock = this.tableBlockWrapCache.get(blockKey);
          if (!cachedBlock) {
            const adapted = adaptAnsiLinesToCols(
              blockSlice.map((b) => b.raw),
              safeCols,
              0,
              0
            );
            cachedBlock = {
              cols: safeCols,
              lines: adapted.lines,
              visualRowMap: adapted.visualRowMap,
            };
            this.tableBlockWrapCache.set(blockKey, cachedBlock);
          }

          const subRowCounter = new Map<number, number>();
          for (let r = 0; r < cachedBlock.lines.length; r++) {
            const m = cachedBlock.visualRowMap[r] ?? { logicalLine: 0, colOffset: 0 };
            const localBodyIdx = i + Math.max(0, Math.min(blockSlice.length - 1, m.logicalLine));
            const lineObj = this.body[localBodyIdx];
            const subRow = subRowCounter.get(lineObj.id) ?? 0;
            subRowCounter.set(lineObj.id, subRow + 1);
            units.push({
              lineId: lineObj.id,
              subRow,
              text: cachedBlock.lines[r],
              mapping: {
                logicalLine: this.mapBodyIdxToRemoteRow(localBodyIdx),
                colOffset: m.colOffset,
                ...(m.softWrapped ? { softWrapped: true } : {}),
              },
              sourceKind: 'body',
              sourceIdx: localBodyIdx,
            });
          }
          i = j;
          continue;
        }
      }

      // Unwrap soft-wrapped body prose paragraphs and bullet/numbered list items when wrapCols < width
      if (canUnwrapProse && proseScanItems && inCodeFenceAt && !inCodeFenceAt[i]) {
        const proseGroup = collectBodyProseGroup(
          proseScanItems,
          i,
          this.width,
          inCodeFenceAt
        );
        if (proseGroup.length >= 2) {
          const groupLines = proseGroup.map((m) => this.body[m.index]);
          const blockKey = `${safeCols}:${this.width}:${groupLines.map((b) => b.id).join(',')}`;
          let cachedProse = this.proseBlockWrapCache.get(blockKey);
          if (
            !cachedProse ||
            cachedProse.raws.length !== groupLines.length ||
            cachedProse.raws.some((r, k) => r !== groupLines[k].raw)
          ) {
            const reflowed = reflowJoinedProseGroup(
              proseGroup.map((m, localIdx) => ({
                raw: this.body[m.index].raw,
                logicalLine: localIdx,
                contStrip: m.contStrip,
                insertSpace: m.insertSpace,
              })),
              safeCols
            );
            cachedProse = {
              cols: safeCols,
              sourceWidth: this.width,
              raws: groupLines.map((b) => b.raw),
              lines: reflowed.lines,
              visualRowMap: reflowed.visualRowMap,
            };
            this.proseBlockWrapCache.set(blockKey, cachedProse);
          }

          const subRowCounter = new Map<number, number>();
          for (let r = 0; r < cachedProse.lines.length; r++) {
            const m = cachedProse.visualRowMap[r] ?? { logicalLine: 0, colOffset: 0 };
            const localOffset = Math.max(0, Math.min(groupLines.length - 1, m.logicalLine));
            const localBodyIdx = i + localOffset;
            const lineObj = this.body[localBodyIdx];
            const subRow = subRowCounter.get(lineObj.id) ?? 0;
            subRowCounter.set(lineObj.id, subRow + 1);
            const translatedSegments = m.segments?.map((seg) => ({
              ...seg,
              logicalLine: this.mapBodyIdxToRemoteRow(i + seg.logicalLine),
            }));
            let coveredLineIds: number[] | undefined;
            if (m.segments && m.segments.length > 1) {
              const idSet = new Set<number>();
              for (const seg of m.segments) {
                const segLine = groupLines[seg.logicalLine];
                if (segLine) idSet.add(segLine.id);
              }
              if (idSet.size > 1) {
                coveredLineIds = [...idSet];
              }
            }
            units.push({
              lineId: lineObj.id,
              subRow,
              text: cachedProse.lines[r],
              mapping: {
                logicalLine: this.mapBodyIdxToRemoteRow(localBodyIdx),
                colOffset: m.colOffset,
                ...(m.softWrapped ? { softWrapped: true } : {}),
                ...(translatedSegments ? { segments: translatedSegments } : {}),
              },
              sourceKind: 'body',
              sourceIdx: localBodyIdx,
              ...(coveredLineIds ? { coveredLineIds } : {}),
            });
          }

          i = proseGroup[proseGroup.length - 1].index + 1;
          continue;
        }
      }

      const lineObj = this.body[i];
      const wrapped = this.wrapSingleBodyLine(lineObj, safeCols);
      const remoteRow = this.mapBodyIdxToRemoteRow(i);
      for (let r = 0; r < wrapped.lines.length; r++) {
        units.push({
          lineId: lineObj.id,
          subRow: r,
          text: wrapped.lines[r],
          mapping:
            r > 0
              ? { logicalLine: remoteRow, colOffset: wrapped.rowOffsets[r] ?? 0, softWrapped: true }
              : { logicalLine: remoteRow, colOffset: wrapped.rowOffsets[r] ?? 0 },
          sourceKind: 'body',
          sourceIdx: i,
        });
      }
      i += 1;
    }

    return units;
  }

  private buildChromeVisualUnits(
    chromeLines: readonly string[],
    sourceKind: 'top' | 'bottom',
    remoteStartRow: number,
    wrapCols: number | null
  ): VisualUnit[] {
    const units: VisualUnit[] = [];
    if (chromeLines.length === 0) return units;
    const idBase = sourceKind === 'top' ? -1000 : -2000;
    const gapOffset =
      sourceKind === 'bottom' &&
      this.prevEphemeralGapRow !== null &&
      this.prevEphemeralGapRow >= remoteStartRow
        ? this.prevEphemeralGapRow - remoteStartRow
        : -1;
    const toRemoteRow = (idx: number) =>
      remoteStartRow + idx + (gapOffset >= 0 && idx >= gapOffset ? 1 : 0);

    if (wrapCols === null) {
      for (let i = 0; i < chromeLines.length; i++) {
        units.push({
          lineId: idBase - i,
          subRow: 0,
          text: chromeLines[i],
          mapping: { logicalLine: toRemoteRow(i), colOffset: 0 },
          sourceKind,
          sourceIdx: i,
        });
      }
      return units;
    }

    const safeCols = Math.max(20, Math.floor(wrapCols));
    const adapted = adaptAnsiLinesToCols(
      [...chromeLines],
      safeCols,
      0,
      0,
      this.width > 0 ? { sourceWidth: this.width } : undefined
    );
    const subRowCounter = new Map<number, number>();
    for (let r = 0; r < adapted.lines.length; r++) {
      const m = adapted.visualRowMap[r] ?? { logicalLine: 0, colOffset: 0 };
      const localIdx = Math.max(0, Math.min(chromeLines.length - 1, m.logicalLine));
      const lineId = idBase - localIdx;
      const subRow = subRowCounter.get(lineId) ?? 0;
      subRowCounter.set(lineId, subRow + 1);
      const translatedSegments = m.segments?.map((seg) => ({
        ...seg,
        logicalLine: toRemoteRow(seg.logicalLine),
      }));
      units.push({
        lineId,
        subRow,
        text: adapted.lines[r],
        mapping: {
          logicalLine: toRemoteRow(localIdx),
          colOffset: m.colOffset,
          ...(m.softWrapped ? { softWrapped: true } : {}),
          ...(translatedSegments ? { segments: translatedSegments } : {}),
        },
        sourceKind,
        sourceIdx: localIdx,
      });
    }
    return units;
  }

  private resolveEffectiveChromeMode(
    requested: AltScrollChromeMode,
    viewportRows: number,
    topChromeRows: number,
    bottomChromeRows: number
  ): 'pinned' | 'inline' {
    const middleRows = viewportRows - topChromeRows - bottomChromeRows;
    if (requested === 'inline') return 'inline';
    if (requested === 'pinned') {
      return middleRows >= 4 ? 'pinned' : 'inline';
    }
    // 'auto': on tall desktop viewports (>= 18 rows), allow expanded bottomChrome (live Goal
    // checklist + composer + Swarm/Agent status rows + footer, up to 52% of viewportRows) to
    // stay pinned while requiring >= 6 body rows so temporary chrome growth never causes jarring
    // pinned -> inline flips.
    if (viewportRows >= 18) {
      if (middleRows >= 6 && bottomChromeRows <= Math.floor(viewportRows * 0.52)) {
        return 'pinned';
      }
      return 'inline';
    }
    if (middleRows >= 4 && bottomChromeRows <= Math.floor(viewportRows * 0.3)) {
      return 'pinned';
    }
    return 'inline';
  }

  private findAnchorIndexInUnits(scrollableUnits: readonly VisualUnit[]): number {
    if (!this.anchor) return -1;
    const { lineId, subRow } = this.anchor;
    let bestIdx = -1;
    let fallbackLineIdx = -1;
    let coveredFallbackIdx = -1;
    for (let i = 0; i < scrollableUnits.length; i++) {
      const u = scrollableUnits[i];
      if (u.lineId === lineId) {
        if (fallbackLineIdx < 0) fallbackLineIdx = i;
        if (u.subRow === subRow) {
          bestIdx = i;
          break;
        }
        if (u.subRow < subRow) {
          bestIdx = i;
        }
      } else if (coveredFallbackIdx < 0 && u.coveredLineIds?.includes(lineId)) {
        coveredFallbackIdx = i;
      }
    }
    if (bestIdx >= 0) return bestIdx;
    if (fallbackLineIdx >= 0) return fallbackLineIdx;
    return coveredFallbackIdx;
  }

  private resolveTopVisualRow(
    scrollableUnits: readonly VisualUnit[],
    maxTop: number,
    explicitBottomOffset?: number
  ): number {
    if (maxTop <= 0) return 0;

    if (typeof explicitBottomOffset === 'number' && Number.isFinite(explicitBottomOffset)) {
      const clampedOff = Math.max(0, Math.min(maxTop, Math.floor(explicitBottomOffset)));
      return maxTop - clampedOff;
    }

    if (this.isPinnedToBottom || !this.anchor) {
      return maxTop;
    }

    const found = this.findAnchorIndexInUnits(scrollableUnits);
    const resolved = found >= 0 ? found : maxTop;
    return Math.max(0, Math.min(maxTop, resolved));
  }

  private resolveLocalStickyHeader(
    firstVisibleBodyIdx: number,
    isAtLiveBottomCandidate: boolean
  ): StickyPromptHeader | null {
    if (this.topChrome.length > 0 || this.body.length === 0) return null;
    if (isAtLiveBottomCandidate && !this.liveBottomHadStickyOverlay) return null;

    const safeIdx = Math.max(0, Math.min(this.body.length - 1, firstVisibleBodyIdx));

    // Scan strictly ABOVE `firstVisibleBodyIdx` for the latest real in-body user prompt
    for (let idx = safeIdx - 1; idx >= 0; idx--) {
      if (this.isRealUserPromptBodyLine(idx)) {
        return {
          promptRaw: this.body[idx].raw,
          promptNorm: this.body[idx].norm,
          dividerRaw: this.lastStickyDividerRaw,
        };
      }
    }

    // Fallback to `headStickyHeader` ONLY if non-empty AND no real user prompt is sitting right
    // at `firstVisibleBodyIdx` (and never duplicate a prompt immediately below its turn divider).
    if (this.headStickyHeader) {
      if (this.isRealUserPromptBodyLine(safeIdx)) {
        return null;
      }
      if (
        safeIdx + 1 < this.body.length &&
        COL0_WIDE_DIVIDER_RE.test(this.body[safeIdx].norm) &&
        this.isRealUserPromptBodyLine(safeIdx + 1) &&
        this.body[safeIdx + 1].norm === this.headStickyHeader.promptNorm
      ) {
        return null;
      }
      return this.headStickyHeader;
    }

    return null;
  }

  private buildStickyHeaderVisualUnits(
    header: StickyPromptHeader,
    wrapCols: number | null
  ): VisualUnit[] {
    const targetCols = Math.max(20, wrapCols ?? (this.width || 80));
    const promptLine = truncateAnsiToSingleRow(header.promptRaw, targetCols);
    const dividerLine = formatStickyDividerRow(header.dividerRaw, targetCols);
    const secondLogicalRow = Math.min(1, Math.max(0, this.height - 1));
    return [
      {
        lineId: -1500,
        subRow: 0,
        text: promptLine,
        mapping: { logicalLine: 0, colOffset: 0 },
        sourceKind: 'top',
        sourceIdx: -1,
      },
      {
        lineId: -1501,
        subRow: 0,
        text: dividerLine,
        mapping: { logicalLine: secondLogicalRow, colOffset: 0 },
        sourceKind: 'top',
        sourceIdx: -2,
      },
    ];
  }

  private resolveEffectiveViewportLayout(
    layout: ReturnType<AltScrollStitcher['buildLayout']>,
    explicitBottomOffset?: number
  ): {
    effectiveTopUnits: VisualUnit[];
    scrollableViewportRows: number;
    maxTop: number;
    topVisualRow: number;
  } {
    if (layout.effectiveMode !== 'pinned' || layout.topUnits.length > 0) {
      const topVisualRow = this.resolveTopVisualRow(
        layout.scrollableUnits,
        layout.maxTop,
        explicitBottomOffset
      );
      return {
        effectiveTopUnits: layout.topUnits,
        scrollableViewportRows: layout.scrollableViewportRows,
        maxTop: layout.maxTop,
        topVisualRow,
      };
    }

    const totalUnits = layout.scrollableUnits.length;
    const baseBodyRows = Math.max(1, layout.rows - layout.bottomUnits.length);
    const canShowSticky = baseBodyRows >= 6 && totalUnits > 0;
    const maxTop0 = Math.max(0, totalUnits - baseBodyRows);
    const maxTop2 = canShowSticky ? Math.max(0, totalUnits - (baseBodyRows - 2)) : maxTop0;

    const bodyIdxAt = (visualIdx: number): number => {
      if (totalUnits === 0) return 0;
      const clamped = Math.max(0, Math.min(totalUnits - 1, visualIdx));
      return layout.scrollableUnits[clamped].sourceIdx;
    };

    const stickyAt = (visualIdx: number, liveBottomCandidate: boolean): StickyPromptHeader | null =>
      canShowSticky ? this.resolveLocalStickyHeader(bodyIdxAt(visualIdx), liveBottomCandidate) : null;

    const finishWithSticky = (
      header: StickyPromptHeader | null,
      topVisualRow: number
    ): {
      effectiveTopUnits: VisualUnit[];
      scrollableViewportRows: number;
      maxTop: number;
      topVisualRow: number;
    } => {
      if (header) {
        return {
          effectiveTopUnits: this.buildStickyHeaderVisualUnits(header, layout.wrapCols),
          scrollableViewportRows: baseBodyRows - 2,
          maxTop: maxTop2,
          topVisualRow: Math.max(0, Math.min(maxTop2, topVisualRow)),
        };
      }
      return {
        effectiveTopUnits: [],
        scrollableViewportRows: baseBodyRows,
        maxTop: maxTop0,
        topVisualRow: Math.max(0, Math.min(maxTop0, topVisualRow)),
      };
    };

    // 1. Explicit bottomOffsetRows override (pure read without mutating internal anchor)
    if (typeof explicitBottomOffset === 'number' && Number.isFinite(explicitBottomOffset)) {
      const off = Math.max(0, Math.floor(explicitBottomOffset));
      const liveBottomCandidate = off === 0 && !this.isRemoteScrolledUp();
      if (liveBottomCandidate && !this.liveBottomHadStickyOverlay) {
        return finishWithSticky(null, maxTop0);
      }
      const cand2 = Math.max(0, maxTop2 - Math.min(maxTop2, off));
      const sticky2 = stickyAt(cand2, liveBottomCandidate);
      if (sticky2) {
        return finishWithSticky(sticky2, cand2);
      }
      const cand0 = Math.max(0, maxTop0 - Math.min(maxTop0, off));
      const sticky0 = stickyAt(cand0, liveBottomCandidate);
      if (sticky0) {
        return finishWithSticky(sticky0, cand0);
      }
      return finishWithSticky(null, cand0);
    }

    // 2. Pinned to local bottom
    if (this.isPinnedToBottom || !this.anchor) {
      const liveBottomCandidate = !this.isRemoteScrolledUp();
      if (liveBottomCandidate && !this.liveBottomHadStickyOverlay) {
        return finishWithSticky(null, maxTop0);
      }
      const sticky = stickyAt(maxTop2, liveBottomCandidate);
      return sticky ? finishWithSticky(sticky, maxTop2) : finishWithSticky(null, maxTop0);
    }

    // 3. Locally scrolled up via `(lineId, subRow)` anchor
    const found = this.findAnchorIndexInUnits(layout.scrollableUnits);
    const anchorIdx = found >= 0 ? Math.min(maxTop2, found) : maxTop0;
    const sticky = stickyAt(anchorIdx, false);
    if (sticky) {
      return finishWithSticky(sticky, anchorIdx);
    }
    const clamped0 = Math.min(maxTop0, anchorIdx);
    if (clamped0 !== anchorIdx) {
      const stickyAtClamped = stickyAt(clamped0, false);
      if (stickyAtClamped) {
        return finishWithSticky(stickyAtClamped, clamped0);
      }
    }
    return finishWithSticky(null, clamped0);
  }

  private locateCursorInUnits(
    displayUnits: readonly VisualUnit[],
    wrapCols: number | null
  ): { row: number; col: number; inViewport: boolean } {
    const safeCols = wrapCols !== null ? Math.max(20, Math.floor(wrapCols)) : Math.max(1, this.width);
    let targetKind: 'top' | 'body' | 'bottom' | 'overlay';
    let targetSourceIdx: number;

    if (this.cursorY < this.prevBodyTop) {
      if (this.topChrome.length > 0 && this.cursorY < this.topChrome.length) {
        targetKind = 'top';
        targetSourceIdx = this.cursorY;
      } else {
        targetKind = 'overlay';
        targetSourceIdx = -1;
      }
    } else if (this.cursorY <= this.prevBodyBottom) {
      targetKind = 'body';
      targetSourceIdx = this.remoteWindowStart + (this.cursorY - this.prevBodyTop);
    } else if (this.cursorY >= this.prevBottomChromeStart) {
      if (this.prevEphemeralGapRow !== null && this.cursorY === this.prevEphemeralGapRow) {
        targetKind = 'overlay';
        targetSourceIdx = -1;
      } else {
        targetKind = 'bottom';
        targetSourceIdx =
          this.cursorY -
          this.prevBottomChromeStart -
          (this.prevEphemeralGapRow !== null && this.cursorY > this.prevEphemeralGapRow ? 1 : 0);
      }
    } else {
      targetKind = 'overlay';
      targetSourceIdx = -1;
    }

    // Fast path for continuously re-wrapped multi-line composer or body prose rows carrying fine-grained segments
    if (targetKind === 'bottom' || targetKind === 'top' || targetKind === 'body') {
      const remoteBodyEnd = this.remoteWindowStart + this.remoteBodyHeight;
      const kindMaps: VisualRowMapping[] = displayUnits.map((u) => {
        if (u.sourceKind !== targetKind || !u.mapping.segments) {
          return { logicalLine: -1, colOffset: 0 };
        }
        if (
          targetKind === 'body' &&
          (u.sourceIdx < this.remoteWindowStart || u.sourceIdx >= remoteBodyEnd)
        ) {
          return { logicalLine: -1, colOffset: 0 };
        }
        return u.mapping;
      });
      const segHit = locateLogicalCursorInVisualRowMap(
        kindMaps,
        this.cursorY,
        this.cursorX,
        safeCols
      );
      if (segHit) {
        return {
          row: segHit.row,
          col: segHit.col,
          inViewport: true,
        };
      }
    }

    const matchingIndices: number[] = [];
    if (targetKind !== 'overlay') {
      for (let i = 0; i < displayUnits.length; i++) {
        const u = displayUnits[i];
        if (u.sourceKind === targetKind && u.sourceIdx === targetSourceIdx) {
          matchingIndices.push(i);
        }
      }
    }

    if (matchingIndices.length === 0) {
      return {
        row: Math.max(0, displayUnits.length - 1),
        col: Math.max(0, Math.min(safeCols - 1, this.cursorX)),
        inViewport: false,
      };
    }

    let chosenIdx = matchingIndices[0];
    const targetX = Math.max(0, this.cursorX);
    for (const idx of matchingIndices) {
      const colOff = displayUnits[idx].mapping.colOffset;
      if (targetX >= colOff) {
        chosenIdx = idx;
      } else {
        break;
      }
    }

    const offsetInSubRow = Math.max(0, targetX - displayUnits[chosenIdx].mapping.colOffset);
    return {
      row: chosenIdx,
      col: Math.max(0, Math.min(safeCols - 1, offsetInSubRow)),
      inViewport: true,
    };
  }

  /**
   * Collapses giant vertical layout spacer runs (`>= 3` consecutive blank visual rows) emitted
   * by tall desktop full-screen AI CLIs (`agy`, `claude`, `codex` on e.g. `213x56` panes) when
   * rendering in `'inline'` mobile mode, so short conversations never push real messages off the
   * top of a 33-row phone screen behind 25+ empty rows.
   *
   * Strictly render-time only: preserves original `this.body`, `lineId`s, `logicalLine` mappings,
   * 1–2 line normal paragraph spacing, any cursor/anchor row, and desktop `'pinned'` mode.
   */
  private compactInlineSpacerUnits(
    bodyUnits: readonly VisualUnit[],
    hasTopUnits: boolean
  ): VisualUnit[] {
    const len = bodyUnits.length;
    if (len < 3) return [...bodyUnits];

    const cursorBodyIdx =
      this.cursorY >= this.prevBodyTop && this.cursorY <= this.prevBodyBottom
        ? this.remoteWindowStart + (this.cursorY - this.prevBodyTop)
        : -1;
    const anchor = this.anchor;

    const isProtected = (u: VisualUnit): boolean => {
      if (cursorBodyIdx >= 0 && u.sourceKind === 'body' && u.sourceIdx === cursorBodyIdx) {
        return true;
      }
      if (anchor && u.lineId === anchor.lineId && u.subRow === anchor.subRow) {
        return true;
      }
      return false;
    };

    const isBlankUnit = (u: VisualUnit): boolean => stripAnsiPlain(u.text).trim().length === 0;

    const out: VisualUnit[] = [];
    let i = 0;
    while (i < len) {
      if (!isBlankUnit(bodyUnits[i])) {
        out.push(bodyUnits[i]);
        i += 1;
        continue;
      }

      let j = i + 1;
      while (j < len && isBlankUnit(bodyUnits[j])) {
        j += 1;
      }
      const runLen = j - i;
      if (runLen < 3) {
        for (let k = i; k < j; k++) {
          out.push(bodyUnits[k]);
        }
      } else {
        const isLeadingSpacer = i === 0 && !hasTopUnits;
        let keptAny = false;
        if (!isLeadingSpacer) {
          // Keep 1 crisp blank separator row between content blocks / above status or composer
          out.push(bodyUnits[i]);
          keptAny = true;
        }
        // Always retain any cursor or scroll-anchor unit inside the run
        for (let k = keptAny ? i + 1 : i; k < j; k++) {
          if (isProtected(bodyUnits[k])) {
            out.push(bodyUnits[k]);
          }
        }
      }
      i = j;
    }

    return out;
  }

  private buildLayout(options: AltScrollViewportOptions): {
    rows: number;
    wrapCols: number | null;
    effectiveMode: 'pinned' | 'inline';
    topUnits: VisualUnit[];
    bottomUnits: VisualUnit[];
    scrollableUnits: VisualUnit[];
    scrollableViewportRows: number;
    maxTop: number;
  } {
    const rows = Math.max(1, Math.floor(options.viewportRows));
    const wrapCols =
      typeof options.wrapCols === 'number' && Number.isFinite(options.wrapCols) && options.wrapCols > 0
        ? Math.max(20, Math.floor(options.wrapCols))
        : null;

    const topUnits = this.buildChromeVisualUnits(this.topChrome, 'top', 0, wrapCols);
    const bodyUnits = this.buildBodyVisualUnits(wrapCols);
    const bottomRemoteStart =
      this.prevBottomChromeStart > 0
        ? this.prevBottomChromeStart
        : this.prevBodyTop + this.remoteBodyHeight;
    const bottomUnits = this.buildChromeVisualUnits(
      this.bottomChrome,
      'bottom',
      bottomRemoteStart,
      wrapCols
    );

    const effectiveMode = this.resolveEffectiveChromeMode(
      options.chromeMode ?? 'auto',
      rows,
      topUnits.length,
      bottomUnits.length
    );

    const inlineBodyUnits =
      effectiveMode === 'inline' && bottomUnits.length > 0
        ? this.compactInlineSpacerUnits(bodyUnits, topUnits.length > 0)
        : bodyUnits;

    const scrollableUnits =
      effectiveMode === 'pinned' ? bodyUnits : [...topUnits, ...inlineBodyUnits, ...bottomUnits];

    const scrollableViewportRows =
      effectiveMode === 'pinned'
        ? Math.max(1, rows - topUnits.length - bottomUnits.length)
        : rows;

    const maxTop = Math.max(0, scrollableUnits.length - scrollableViewportRows);

    return {
      rows,
      wrapCols,
      effectiveMode,
      topUnits,
      bottomUnits,
      scrollableUnits,
      scrollableViewportRows,
      maxTop,
    };
  }

  /**
   * Renders an exact `viewportRows`-tall slice of the stitched buffer (respecting pinned or inline
   * chrome layout), returning adapted ANSI lines, exact `visualRowMap`, cursor coordinates,
   * bottom-state flags, and proactive edge-prefetch signals.
   */
  public renderViewport(options: AltScrollViewportOptions): AltScrollViewportResult {
    const layout = this.buildLayout(options);
    const resolved = this.resolveEffectiveViewportLayout(layout, options.bottomOffsetRows);
    return this.assembleViewportResult(
      layout,
      resolved.effectiveTopUnits,
      resolved.scrollableViewportRows,
      resolved.maxTop,
      resolved.topVisualRow,
      options.prefetchThresholdRows,
      null,
      options.overscanRows
    );
  }

  /**
   * Scrolls the local cached viewport by `deltaRows` visual rows using `lineId` anchoring.
   *
   * Convention:
   * - `deltaRows > 0`: scroll UP into older cached history
   * - `deltaRows < 0`: scroll DOWN toward newer content / live bottom
   *
   * Invariant: `consumedRows + remainingRows === deltaRows`.
   */
  public scrollByVisualRows(
    deltaRows: number,
    options: AltScrollViewportOptions
  ): AltScrollStepResult {
    const layout = this.buildLayout(options);
    const requested = Math.trunc(deltaRows);
    const curState = this.resolveEffectiveViewportLayout(layout);
    const curTop = curState.topVisualRow;
    const curMaxTop = curState.maxTop;

    if (requested === 0 || curMaxTop <= 0) {
      const viewport = this.assembleViewportResult(
        layout,
        curState.effectiveTopUnits,
        curState.scrollableViewportRows,
        curMaxTop,
        curTop,
        options.prefetchThresholdRows,
        requested > 0 ? 'up' : requested < 0 ? 'down' : null,
        options.overscanRows
      );
      return {
        consumedRows: 0,
        remainingRows: requested,
        viewport,
      };
    }

    // Positive deltaRows moves UP (decreases topVisualRow); negative deltaRows moves DOWN (increases topVisualRow)
    const nextTop = Math.max(0, Math.min(curMaxTop, curTop - requested));
    const consumedRows = curTop - nextTop; // signed matching deltaRows
    const remainingRows = requested - consumedRows;

    if (nextTop >= curMaxTop) {
      this.isPinnedToBottom = true;
      this.anchor = null;
      this.unseenOutput = false;
    } else {
      this.isPinnedToBottom = false;
      const anchorUnit = layout.scrollableUnits[nextTop];
      this.anchor = anchorUnit
        ? { lineId: anchorUnit.lineId, subRow: anchorUnit.subRow }
        : null;
    }

    const scrollDir: 'up' | 'down' | null =
      requested > 0 ? 'up' : requested < 0 ? 'down' : null;
    const nextState = this.resolveEffectiveViewportLayout(layout);
    const viewport = this.assembleViewportResult(
      layout,
      nextState.effectiveTopUnits,
      nextState.scrollableViewportRows,
      nextState.maxTop,
      nextState.topVisualRow,
      options.prefetchThresholdRows,
      scrollDir,
      options.overscanRows
    );

    return {
      consumedRows,
      remainingRows,
      viewport,
    };
  }

  private assembleViewportResult(
    layout: ReturnType<AltScrollStitcher['buildLayout']>,
    effectiveTopUnits: VisualUnit[],
    scrollableViewportRows: number,
    maxTop: number,
    topVisualRow: number,
    prefetchThresholdRows?: number,
    scrollDir: 'up' | 'down' | null = null,
    requestedOverscanRows?: number
  ): AltScrollViewportResult {
    const sliceEnd = Math.min(
      layout.scrollableUnits.length,
      topVisualRow + scrollableViewportRows
    );
    const middleUnits = layout.scrollableUnits.slice(topVisualRow, sliceEnd);

    const overscan =
      layout.effectiveMode === 'inline' && typeof requestedOverscanRows === 'number'
        ? Math.max(0, Math.min(16, Math.floor(requestedOverscanRows)))
        : 0;

    let effectiveMiddleUnits = middleUnits;
    if (
      layout.effectiveMode === 'inline' &&
      middleUnits.length < scrollableViewportRows &&
      layout.bottomUnits.length > 0 &&
      topVisualRow === 0 &&
      sliceEnd === layout.scrollableUnits.length &&
      middleUnits.length >= layout.bottomUnits.length
    ) {
      const headCount = middleUnits.length - layout.bottomUnits.length;
      const padCount = scrollableViewportRows - middleUnits.length;
      const padLogicalLine = Math.max(0, this.prevBodyBottom);
      const padUnits: VisualUnit[] = [];
      for (let p = 0; p < padCount; p++) {
        padUnits.push({
          lineId: -9800 - p,
          subRow: 0,
          text: '',
          mapping: { logicalLine: padLogicalLine, colOffset: 0 },
          sourceKind: 'body',
          sourceIdx: -1,
        });
      }
      effectiveMiddleUnits = [
        ...middleUnits.slice(0, headCount),
        ...padUnits,
        ...middleUnits.slice(headCount),
      ];
    }

    let displayUnits: VisualUnit[];
    if (layout.effectiveMode === 'pinned') {
      if (
        middleUnits.length < scrollableViewportRows &&
        this.body.length > 0 &&
        layout.bottomUnits.length > 0
      ) {
        const padCount = scrollableViewportRows - middleUnits.length;
        const padLogicalLine = Math.max(0, this.prevBodyBottom);
        const padUnits: VisualUnit[] = [];
        for (let p = 0; p < padCount; p++) {
          padUnits.push({
            lineId: -9800 - p,
            subRow: 0,
            text: '',
            mapping: { logicalLine: padLogicalLine, colOffset: 0 },
            sourceKind: 'body',
            sourceIdx: -1,
          });
        }
        displayUnits = [...effectiveTopUnits, ...middleUnits, ...padUnits, ...layout.bottomUnits];
      } else {
        displayUnits = [...effectiveTopUnits, ...middleUnits, ...layout.bottomUnits];
      }
    } else if (overscan > 0) {
      displayUnits = [];
      for (let i = 0; i < overscan; i++) {
        const idx = topVisualRow - (overscan - i);
        if (idx >= 0 && idx < layout.scrollableUnits.length) {
          displayUnits.push(layout.scrollableUnits[idx]);
        } else {
          displayUnits.push({
            lineId: -9000 - i,
            subRow: 0,
            text: '',
            mapping: { logicalLine: 0, colOffset: 0 },
            sourceKind: 'body',
            sourceIdx: -1,
          });
        }
      }
      for (let i = 0; i < effectiveMiddleUnits.length; i++) {
        displayUnits.push(effectiveMiddleUnits[i]);
      }
      for (let j = 0; j < overscan; j++) {
        const idx = sliceEnd + j;
        if (idx >= 0 && idx < layout.scrollableUnits.length) {
          displayUnits.push(layout.scrollableUnits[idx]);
        } else {
          displayUnits.push({
            lineId: -9500 - j,
            subRow: 0,
            text: '',
            mapping: { logicalLine: Math.max(0, this.height - 1), colOffset: 0 },
            sourceKind: 'body',
            sourceIdx: -1,
          });
        }
      }
    } else {
      displayUnits = effectiveMiddleUnits;
    }

    const cursorInfo = this.locateCursorInUnits(displayUnits, layout.wrapCols);
    const cursorInVisibleWindow =
      cursorInfo.inViewport &&
      (overscan === 0 ||
        (cursorInfo.row >= overscan && cursorInfo.row < overscan + effectiveMiddleUnits.length));
    const rowsAboveViewport = topVisualRow;
    const rowsBelowViewport = Math.max(0, maxTop - topVisualRow);
    const remoteScrolledUp = this.isRemoteScrolledUp();
    const isAtLocalBottom = rowsBelowViewport === 0;
    const isAtLiveBottom = isAtLocalBottom && !remoteScrolledUp;

    const threshold =
      prefetchThresholdRows !== undefined
        ? prefetchThresholdRows
        : this.defaultPrefetchThreshold;

    const edgePrefetch = computeAltScrollEdgePrefetch(
      rowsAboveViewport,
      rowsBelowViewport,
      remoteScrolledUp,
      threshold,
      scrollDir
    );

    return {
      lines: displayUnits.map((u) => u.text),
      visualRowMap: displayUnits.map((u) => u.mapping),
      cursorViewportRow: cursorInfo.row,
      cursorViewportCol: cursorInfo.col,
      cursorInViewport: cursorInVisibleWindow,
      cursorVisible: this.cursorVisible && cursorInVisibleWindow,
      totalScrollableRows: layout.scrollableUnits.length,
      scrollableViewportRows,
      topVisualRow,
      maxTopVisualRow: maxTop,
      bottomOffsetRows: rowsBelowViewport,
      isAtLocalBottom,
      isAtLiveBottom,
      remoteScrolledUp,
      remoteDownScrollCount: this.remoteDownScrollBadgeCount,
      hasUnseenOutput: this.unseenOutput,
      effectiveChromeMode: layout.effectiveMode,
      topChromeRows: layout.effectiveMode === 'pinned' ? effectiveTopUnits.length : 0,
      bottomChromeRows: layout.effectiveMode === 'pinned' ? layout.bottomUnits.length : 0,
      overscanRows: overscan,
      edgePrefetch,
      remoteBodyRowRange: this.getRemoteBodyRowRange(),
    };
  }
}

export interface PromptBufferCell {
  getChars(): string;
  getWidth(): number;
  isDim?: () => number;
}

export interface PromptBufferLine {
  readonly length: number;
  getCell(x: number): PromptBufferCell | undefined;
}

export interface PromptSelectionRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

export interface PromptCutAction {
  /** Minimal terminal edit sequence (Left/Right arrows + Backspace/Delete) to delete the selected prompt text. */
  seq: string;
  /** Exact text removed from the prompt line (excluding prompt prefix and trailing empty screen cells). */
  cutText: string;
}

const SIMPLE_PROMPT_PREFIX_RE = /^\s*(?:[❯›>$#%➜λ]+)\s+/;
const SEGMENTED_PROMPT_PREFIX_RE = /^.{1,80}?(?:[❯›➜λ])\s+/;
const RPROMPT_SPACE_GAP = 6;
const MAX_PROMPT_CUT_CHARS = 400;

function readLinePrefixCols(
  line: PromptBufferLine,
  maxCol: number,
): { raw: string; charEndCols: number[] } {
  let raw = '';
  const charEndCols: number[] = [];
  const limit = Math.min(maxCol, line.length);
  for (let c = 0; c < limit; c++) {
    const cell = line.getCell(c);
    if (!cell) continue;
    const w = cell.getWidth();
    if (w === 0) continue;
    const ch = cell.getChars() || ' ';
    raw += ch;
    for (let k = 0; k < ch.length; k++) {
      charEndCols.push(c + w);
    }
  }
  return { raw, charEndCols };
}

function findPromptPrefixEndCol(line: PromptBufferLine, cursorX: number): number | null {
  const limit = Math.max(0, Math.min(cursorX, line.length));
  if (limit <= 0) return null;

  const { raw, charEndCols } = readLinePrefixCols(line, limit);
  if (!raw) return null;

  const match = raw.match(SIMPLE_PROMPT_PREFIX_RE) ?? raw.match(SEGMENTED_PROMPT_PREFIX_RE);
  if (!match) return null;

  const prefixLen = match[0].length;
  if (prefixLen <= 0 || prefixLen > charEndCols.length) return null;

  const endCol = charEndCols[prefixLen - 1];
  return endCol <= cursorX ? endCol : null;
}

function findPromptContentEndCol(
  line: PromptBufferLine,
  promptEndCol: number,
  cursorX: number,
): number {
  let lastNonSpaceEnd = promptEndCol;
  let consecutiveSpacesAfterCursor = 0;

  for (let c = promptEndCol; c < line.length; c++) {
    const cell = line.getCell(c);
    if (!cell) continue;
    const w = cell.getWidth();
    if (w === 0) continue;
    const ch = cell.getChars();
    if (!ch || ch === ' ') {
      if (c >= cursorX) {
        consecutiveSpacesAfterCursor += w;
        if (consecutiveSpacesAfterCursor >= RPROMPT_SPACE_GAP) {
          break;
        }
      }
    } else {
      consecutiveSpacesAfterCursor = 0;
      lastNonSpaceEnd = c + w;
    }
  }

  return Math.max(lastNonSpaceEnd, Math.min(cursorX, line.length));
}

function snapStartCol(line: PromptBufferLine, col: number, minCol: number): number {
  let c = Math.max(minCol, Math.min(col, line.length));
  if (c > minCol && c < line.length) {
    const cell = line.getCell(c);
    if (cell && cell.getWidth() === 0) {
      c -= 1;
    }
  }
  return Math.max(minCol, c);
}

function snapEndCol(line: PromptBufferLine, col: number, maxCol: number): number {
  let c = Math.max(0, Math.min(col, maxCol));
  if (c > 0 && c < maxCol && c < line.length) {
    const cell = line.getCell(c);
    if (cell && cell.getWidth() === 0) {
      c += 1;
    }
  }
  return Math.min(maxCol, c);
}

function countVisibleCharsInCols(
  line: PromptBufferLine,
  startCol: number,
  endCol: number,
): number {
  if (endCol <= startCol) return 0;
  let count = 0;
  for (let c = startCol; c < endCol && c < line.length; c++) {
    const cell = line.getCell(c);
    if (!cell) continue;
    if (cell.getWidth() === 0) continue;
    count += 1;
  }
  return count;
}

function extractTextInCols(line: PromptBufferLine, startCol: number, endCol: number): string {
  if (endCol <= startCol) return '';
  let out = '';
  for (let c = startCol; c < endCol && c < line.length; c++) {
    const cell = line.getCell(c);
    if (!cell) continue;
    if (cell.getWidth() === 0) continue;
    out += cell.getChars() || ' ';
  }
  return out;
}

/**
 * Computes the minimal terminal edit keystrokes (Left/Right arrows + Backspace/Delete)
 * and exact cut substring to remove a single-line selection located inside an active
 * CLI prompt line (`> ...`, `› ...`, `❯ ...`, `$ ...`, Powerlevel10k `~  ...`).
 *
 * Expects 0-based `selection` coordinates as returned by xterm.js `getSelectionPosition()`
 * (`[start.x, end.x)` half-open columns, `start.y` / `end.y` 0-based buffer row indices).
 *
 * Returns `null` when the selection is outside the active cursor/prompt line or targets
 * dim placeholder text so cut safely degrades to copy-only.
 */
export function computePromptCutAction(
  line: PromptBufferLine | undefined,
  cursorAbsY: number,
  cursorX: number,
  selection: PromptSelectionRange | undefined,
): PromptCutAction | null {
  if (!line || !selection) return null;
  if (selection.start.y !== cursorAbsY || selection.end.y !== cursorAbsY) {
    return null;
  }

  const clampedCursorX = Math.max(0, Math.min(cursorX, line.length));
  const promptEndCol = findPromptPrefixEndCol(line, clampedCursorX);
  if (promptEndCol === null) {
    return null;
  }

  const effectiveEndCol = findPromptContentEndCol(line, promptEndCol, clampedCursorX);
  if (effectiveEndCol <= promptEndCol) {
    return null;
  }

  // Guard against dim placeholder hints (e.g. Codex `› Ask Codex to do anything`) on an empty prompt
  if (clampedCursorX === promptEndCol) {
    const firstCell = line.getCell(promptEndCol);
    if (firstCell && typeof firstCell.isDim === 'function' && firstCell.isDim() !== 0) {
      return null;
    }
  }

  const rawStart = Math.min(selection.start.x, selection.end.x);
  const rawEnd = Math.max(selection.start.x, selection.end.x);
  const cutStart = snapStartCol(line, rawStart, promptEndCol);
  const cutEnd = snapEndCol(line, Math.max(cutStart, rawEnd), effectiveEndCol);
  if (cutEnd <= cutStart) {
    return null;
  }

  const curCol = Math.max(promptEndCol, Math.min(clampedCursorX, effectiveEndCol));
  const totalSelectedChars = countVisibleCharsInCols(line, cutStart, cutEnd);
  if (totalSelectedChars <= 0 || totalSelectedChars > MAX_PROMPT_CUT_CHARS) {
    return null;
  }

  const cutText = extractTextInCols(line, cutStart, cutEnd);
  if (!cutText) {
    return null;
  }

  let seq: string;
  if (cutEnd < curCol) {
    const moveLeft = countVisibleCharsInCols(line, cutEnd, curCol);
    seq = `${'\x1b[D'.repeat(moveLeft)}${'\x7f'.repeat(totalSelectedChars)}`;
  } else if (cutStart > curCol) {
    const moveRight = countVisibleCharsInCols(line, curCol, cutStart);
    seq = `${'\x1b[C'.repeat(moveRight)}${'\x1b[3~'.repeat(totalSelectedChars)}`;
  } else {
    const charsBeforeCursor = countVisibleCharsInCols(line, cutStart, curCol);
    const charsAfterCursor = countVisibleCharsInCols(line, curCol, cutEnd);
    seq = `${'\x7f'.repeat(charsBeforeCursor)}${'\x1b[3~'.repeat(charsAfterCursor)}`;
  }

  return { seq, cutText };
}

import type { PaneTerminalFrame } from './protocol.js';

export interface PaneTermMeta {
  paneKey: string;
  width: number;
  height: number;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  alternateOn: boolean;
  mouseEnabled: boolean;
  mouseSgr: boolean;
}

export interface PaneTermState {
  meta: PaneTermMeta;
  screenLines: string[];
  historyLines: string[];
}

export type HistoryDeltaOp =
  | { kind: 'shift_append'; drop: number; append: string[] }
  | { kind: 'replace'; lines: string[] };

export interface PaneTermDelta {
  seq: number;
  baseSeq: number;
  capturedAt: number;
  meta?: Partial<PaneTermMeta>;
  screenShift?: number;
  screenLineCount?: number;
  screenPatches?: Array<[number, string]>;
  historyOp?: HistoryDeltaOp;
}

export type ApplyPaneTermDeltaResult =
  | {
      ok: true;
      seq: number;
      state: PaneTermState;
      frame: PaneTerminalFrame;
      historyChanged: boolean;
    }
  | { ok: false; reason: 'seq_mismatch' };

export function splitTermAnsiLines(ansi: string): string[] {
  if (!ansi) return [];
  const normalized = ansi.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

export function joinTermAnsiLines(lines: string[]): string {
  if (lines.length === 0) return '';
  return `${lines.join('\n')}\n`;
}

export function createPaneTermStateFromFrame(frame: PaneTerminalFrame): PaneTermState {
  return {
    meta: {
      paneKey: frame.paneKey,
      width: frame.width,
      height: frame.height,
      cursorX: frame.cursorX,
      cursorY: frame.cursorY,
      cursorVisible: frame.cursorVisible,
      alternateOn: frame.alternateOn,
      mouseEnabled: Boolean(frame.mouseEnabled),
      mouseSgr: Boolean(frame.mouseSgr),
    },
    screenLines: splitTermAnsiLines(frame.screenAnsi),
    historyLines: splitTermAnsiLines(frame.historyAnsi),
  };
}

export function materializePaneTermFrame(
  state: PaneTermState,
  capturedAt: number,
  includeHistory = false
): PaneTerminalFrame {
  return {
    paneKey: state.meta.paneKey,
    width: state.meta.width,
    height: state.meta.height,
    cursorX: state.meta.cursorX,
    cursorY: state.meta.cursorY,
    cursorVisible: state.meta.cursorVisible,
    alternateOn: state.meta.alternateOn,
    mouseEnabled: state.meta.mouseEnabled,
    mouseSgr: state.meta.mouseSgr,
    historyAnsi: includeHistory ? joinTermAnsiLines(state.historyLines) : '',
    screenAnsi: joinTermAnsiLines(state.screenLines),
    capturedAt,
  };
}

function diffMeta(prev: PaneTermMeta, next: PaneTermMeta): Partial<PaneTermMeta> | null {
  const patch: Partial<PaneTermMeta> = {};
  let changed = false;
  if (prev.width !== next.width) {
    patch.width = next.width;
    changed = true;
  }
  if (prev.height !== next.height) {
    patch.height = next.height;
    changed = true;
  }
  if (prev.cursorX !== next.cursorX) {
    patch.cursorX = next.cursorX;
    changed = true;
  }
  if (prev.cursorY !== next.cursorY) {
    patch.cursorY = next.cursorY;
    changed = true;
  }
  if (prev.cursorVisible !== next.cursorVisible) {
    patch.cursorVisible = next.cursorVisible;
    changed = true;
  }
  if (prev.alternateOn !== next.alternateOn) {
    patch.alternateOn = next.alternateOn;
    changed = true;
  }
  if (prev.mouseEnabled !== next.mouseEnabled) {
    patch.mouseEnabled = next.mouseEnabled;
    changed = true;
  }
  if (prev.mouseSgr !== next.mouseSgr) {
    patch.mouseSgr = next.mouseSgr;
    changed = true;
  }
  return changed ? patch : null;
}

function diffScreenLines(
  prev: string[],
  next: string[]
): { screenShift: number; screenLineCount?: number; screenPatches: Array<[number, string]> } | null {
  const sameLen = prev.length === next.length;
  if (sameLen) {
    let identical = true;
    for (let i = 0; i < next.length; i++) {
      if (prev[i] !== next[i]) {
        identical = false;
        break;
      }
    }
    if (identical) return null;
  }

  // Evaluate shift = 0 and signed vertical shifts -12..+12:
  // - shift > 0: content shifted up (scrolling down / new output appended at bottom)
  // - shift < 0: content shifted down (scrolling up into older TUI history)
  const maxPosShift = Math.min(12, Math.max(0, prev.length - 1));
  const maxNegShift = Math.min(12, Math.max(0, prev.length > 0 ? next.length - 1 : 0));
  const candidateShifts: number[] = [0];
  const maxAbsShift = Math.max(maxPosShift, maxNegShift);
  for (let d = 1; d <= maxAbsShift; d++) {
    if (d <= maxPosShift) candidateShifts.push(d);
    if (d <= maxNegShift) candidateShifts.push(-d);
  }

  let bestShift = 0;
  let bestBytes = Number.POSITIVE_INFINITY;
  let bestPatches: Array<[number, string]> = [];

  for (const shift of candidateShifts) {
    const patches: Array<[number, string]> = [];
    let bytes = shift !== 0 ? 16 : 0; // tiny cost bias favoring shift=0 on ties

    for (let i = 0; i < next.length; i++) {
      const prevIdx = i + shift;
      const prevLine = prevIdx >= 0 && prevIdx < prev.length ? prev[prevIdx] : undefined;
      if (prevLine !== next[i]) {
        patches.push([i, next[i]]);
        bytes += next[i].length + 8;
        if (bytes >= bestBytes) break;
      }
    }

    if (bytes < bestBytes) {
      bestBytes = bytes;
      bestShift = shift;
      bestPatches = patches;
    }
  }

  return {
    screenShift: bestShift,
    ...(sameLen ? {} : { screenLineCount: next.length }),
    screenPatches: bestPatches,
  };
}

function computeHistoryDelta(prev: string[], next: string[]): HistoryDeltaOp | null {
  if (prev.length === next.length) {
    let identical = true;
    for (let i = 0; i < next.length; i++) {
      if (prev[i] !== next[i]) {
        identical = false;
        break;
      }
    }
    if (identical) return null;
  }

  if (prev.length === 0 || next.length === 0) {
    return { kind: 'replace', lines: next };
  }

  // Common tmux scrollback case:
  // `prev.slice(drop)` equals `next.slice(0, prev.length - drop)` and `next` appends new tail lines.
  const maxDrop = Math.min(prev.length - 1, 128);
  let totalNextChars = 0;
  for (let i = 0; i < next.length; i++) {
    totalNextChars += next[i].length + 4;
  }

  for (let drop = 0; drop <= maxDrop; drop++) {
    const overlapLen = prev.length - drop;
    if (overlapLen <= 0 || overlapLen > next.length) continue;
    // Fast boundary check before full overlap verification
    if (prev[drop] !== next[0] || prev[prev.length - 1] !== next[overlapLen - 1]) {
      continue;
    }
    let matched = true;
    for (let i = 1; i < overlapLen - 1; i++) {
      if (prev[drop + i] !== next[i]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const append = next.slice(overlapLen);
    let appendChars = 0;
    for (let i = 0; i < append.length; i++) {
      appendChars += append[i].length + 4;
    }
    if (appendChars < totalNextChars * 0.85) {
      return { kind: 'shift_append', drop, append };
    }
    break;
  }

  return { kind: 'replace', lines: next };
}

export function computePaneTermDelta(
  prev: PaneTermState,
  next: PaneTermState,
  seq: number,
  baseSeq: number,
  capturedAt: number
): PaneTermDelta | null {
  const metaPatch = diffMeta(prev.meta, next.meta);
  const screenDiff = diffScreenLines(prev.screenLines, next.screenLines);
  const historyOp = computeHistoryDelta(prev.historyLines, next.historyLines);

  if (!metaPatch && !screenDiff && !historyOp) {
    return null;
  }

  const delta: PaneTermDelta = {
    seq,
    baseSeq,
    capturedAt,
  };
  if (metaPatch) delta.meta = metaPatch;
  if (screenDiff) {
    if (screenDiff.screenShift !== 0) delta.screenShift = screenDiff.screenShift;
    if (screenDiff.screenLineCount !== undefined) {
      delta.screenLineCount = screenDiff.screenLineCount;
    }
    if (screenDiff.screenPatches.length > 0) {
      delta.screenPatches = screenDiff.screenPatches;
    }
  }
  if (historyOp) delta.historyOp = historyOp;

  return delta;
}

export function applyPaneTermDelta(
  prev: PaneTermState,
  prevSeq: number,
  delta: PaneTermDelta
): ApplyPaneTermDeltaResult {
  if (delta.baseSeq !== prevSeq) {
    return { ok: false, reason: 'seq_mismatch' };
  }

  const meta: PaneTermMeta = delta.meta ? { ...prev.meta, ...delta.meta } : prev.meta;

  let screenLines = prev.screenLines;
  const shift = delta.screenShift ?? 0;
  const hasScreenChange =
    shift !== 0 ||
    delta.screenLineCount !== undefined ||
    (delta.screenPatches !== undefined && delta.screenPatches.length > 0);

  if (hasScreenChange) {
    const nextLen = delta.screenLineCount ?? prev.screenLines.length;
    const nextScreen = new Array<string>(nextLen);
    for (let i = 0; i < nextLen; i++) {
      const srcIdx = i + shift;
      nextScreen[i] = srcIdx >= 0 && srcIdx < prev.screenLines.length ? prev.screenLines[srcIdx] : '';
    }
    if (delta.screenPatches) {
      for (const [idx, line] of delta.screenPatches) {
        if (idx >= 0 && idx < nextScreen.length) {
          nextScreen[idx] = line;
        }
      }
    }
    screenLines = nextScreen;
  }

  let historyLines = prev.historyLines;
  let historyChanged = false;
  if (delta.historyOp) {
    historyChanged = true;
    if (delta.historyOp.kind === 'replace') {
      historyLines = [...delta.historyOp.lines];
    } else {
      const kept =
        delta.historyOp.drop > 0
          ? prev.historyLines.slice(delta.historyOp.drop)
          : [...prev.historyLines];
      historyLines = delta.historyOp.append.length > 0 ? [...kept, ...delta.historyOp.append] : kept;
    }
  }

  const nextState: PaneTermState = {
    meta,
    screenLines,
    historyLines,
  };

  return {
    ok: true,
    seq: delta.seq,
    state: nextState,
    frame: materializePaneTermFrame(nextState, delta.capturedAt, false),
    historyChanged,
  };
}

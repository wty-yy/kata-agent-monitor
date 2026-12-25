import os from 'node:os';
import path from 'node:path';
import { shellQuote, validateTmuxPaneId, validateTmuxSessionName } from './tmux-parser.js';
import type { CreatedTmuxPane, MovedTmuxPane } from './types.js';

export const TMUX_WINDOW_PANES_LAYOUT_FORMAT =
  '#{pane_id}\t#{pane_left}\t#{pane_top}\t#{pane_width}\t#{pane_height}';

export const TMUX_WINDOW_META_FORMAT =
  '#{window_id}\t#{window_index}\t#{session_name}\t#{window_zoomed_flag}';

export const TMUX_CREATED_PANE_FORMAT =
  '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}';

export const TMUX_MOVE_SOURCE_META_FORMAT =
  '#{pane_id}\t#{window_id}\t#{window_index}\t#{window_panes}\t#{window_zoomed_flag}\t#{session_name}';

export const TMUX_MOVE_TARGET_WINDOW_META_FORMAT =
  '#{window_id}\t#{window_index}\t#{window_zoomed_flag}\t#{session_name}';

export interface TmuxMoveSourceMeta {
  paneId: string;
  windowId: string;
  windowIndex: number;
  windowPanes: number;
  windowZoomed: boolean;
  sessionName: string;
}

export interface TmuxMoveTargetWindowMeta {
  windowId: string;
  windowIndex: number;
  windowZoomed: boolean;
  sessionName: string;
}

export interface PaneGeometry {
  paneId: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PaneResizeStep {
  paneId: string;
  targetHeight: number;
}

export interface PaneSplitPlan {
  /** Existing pane passed to `tmux split-window -t <targetPaneId>`. */
  targetPaneId: string;
  /** `'h'` splits side-by-side (`split-window -h`), `'v'` splits top/bottom (`split-window -v`). */
  direction: 'h' | 'v';
  /** When true, passes `-f` so a horizontal split spans the full window height. */
  fullWindow: boolean;
  /** Logical column where the new pane will appear. */
  column: 'left' | 'right';
  /** Optional pre-split resizes when the bottom target pane is too short (<3 rows) to split vertically. */
  preSplitResize: PaneResizeStep[];
  /** Post-split vertical height rebalance for existing panes in the column when the column reaches >= 3 panes. */
  rebalance: PaneResizeStep[];
}

export function validateTmuxWindowId(windowId: string): void {
  if (!/^@\d+$/.test(windowId)) {
    throw new Error(`Invalid tmux window id: ${windowId}`);
  }
}

export function validateNoControlChars(value: string, fieldName: string): void {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`Invalid ${fieldName}: contains control characters`);
  }
}

/**
 * Safely expands a leading `~` or `~/` against the local user's home directory.
 */
export function expandLocalTilde(cwd: string, homeDir: string = os.homedir()): string {
  const trimmed = cwd.trim();
  validateNoControlChars(trimmed, 'cwd');
  if (!trimmed) return '';
  if (trimmed === '~' || trimmed === '~/') {
    return homeDir;
  }
  if (trimmed.startsWith('~/')) {
    const rest = trimmed.slice(2).replace(/^\/+/, '');
    return rest ? path.join(homeDir, rest) : homeDir;
  }
  return trimmed;
}

/**
 * Safely quotes a remote filesystem path for POSIX shells while expanding only a leading `~`
 * or `~/` via `"$HOME"`. Everything after the leading `~/` is strictly single-quoted so
 * shell metacharacters (`$()`, backticks, quotes, spaces, semicolons) can never execute.
 */
export function shellQuoteRemotePath(cwd: string): string {
  const trimmed = cwd.trim();
  validateNoControlChars(trimmed, 'cwd');
  if (trimmed === '~' || trimmed === '~/') {
    return '"$HOME"';
  }
  if (trimmed.startsWith('~/')) {
    const rest = trimmed.slice(2).replace(/^\/+/, '');
    if (!rest) return '"$HOME"';
    return `"$HOME/"${shellQuote(rest)}`;
  }
  return shellQuote(trimmed);
}

/**
 * Parses `tmux list-panes -t <window> -F '#{pane_id}\t#{pane_left}\t#{pane_top}\t#{pane_width}\t#{pane_height}'`.
 */
export function parsePaneGeometries(stdout: string): PaneGeometry[] {
  const panes: PaneGeometry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t');
    if (cols.length < 5) continue;
    const paneId = cols[0].trim();
    if (!/^%\d+$/.test(paneId)) continue;
    const left = Number.parseInt(cols[1], 10);
    const top = Number.parseInt(cols[2], 10);
    const width = Number.parseInt(cols[3], 10);
    const height = Number.parseInt(cols[4], 10);
    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height)
    ) {
      continue;
    }
    panes.push({
      paneId,
      left: Math.max(0, left),
      top: Math.max(0, top),
      width: Math.max(1, width),
      height: Math.max(1, height),
    });
  }
  return panes;
}

/**
 * Parses `tmux ... -P -F '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}'`.
 */
export function parseCreatedPaneOutput(stdout: string): CreatedTmuxPane {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) {
    throw new Error('tmux did not return created pane metadata');
  }
  const cols = firstLine.split('\t');
  if (cols.length < 4) {
    throw new Error(`Unexpected tmux created pane output: ${firstLine}`);
  }
  const paneId = cols[0].trim();
  const windowId = cols[1].trim();
  const windowIndex = Number.parseInt(cols[2].trim(), 10);
  const sessionName = cols.slice(3).join('\t').trim();

  validateTmuxPaneId(paneId);
  validateTmuxWindowId(windowId);
  if (!Number.isInteger(windowIndex) || windowIndex < 0) {
    throw new Error(`Invalid tmux window index: ${cols[2]}`);
  }
  validateTmuxSessionName(sessionName);

  return { paneId, windowId, windowIndex, sessionName };
}

/**
 * Parses `tmux display-message -p -t <pane> '#{pane_id}\t#{window_id}\t#{window_index}\t#{window_panes}\t#{window_zoomed_flag}\t#{session_name}'`.
 */
export function parseMoveSourceMeta(stdout: string): TmuxMoveSourceMeta {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) {
    throw new Error('tmux did not return source pane metadata');
  }
  const cols = firstLine.split('\t');
  if (cols.length < 6) {
    throw new Error(`Unexpected tmux source pane metadata: ${firstLine}`);
  }
  const paneId = cols[0].trim();
  const windowId = cols[1].trim();
  const windowIndex = Number.parseInt(cols[2].trim(), 10);
  const windowPanes = Number.parseInt(cols[3].trim(), 10);
  const windowZoomed = cols[4].trim() === '1';
  const sessionName = cols.slice(5).join('\t').trim();

  validateTmuxPaneId(paneId);
  validateTmuxWindowId(windowId);
  if (!Number.isInteger(windowIndex) || windowIndex < 0) {
    throw new Error(`Invalid tmux window index: ${cols[2]}`);
  }
  if (!Number.isInteger(windowPanes) || windowPanes < 1) {
    throw new Error(`Invalid tmux window pane count: ${cols[3]}`);
  }
  validateTmuxSessionName(sessionName);

  return { paneId, windowId, windowIndex, windowPanes, windowZoomed, sessionName };
}

/**
 * Parses `tmux display-message -p -t <window> '#{window_id}\t#{window_index}\t#{window_zoomed_flag}\t#{session_name}'`.
 */
export function parseMoveTargetWindowMeta(stdout: string): TmuxMoveTargetWindowMeta {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) {
    throw new Error('tmux did not return target window metadata');
  }
  const cols = firstLine.split('\t');
  if (cols.length < 4) {
    throw new Error(`Unexpected tmux target window metadata: ${firstLine}`);
  }
  const windowId = cols[0].trim();
  const windowIndex = Number.parseInt(cols[1].trim(), 10);
  const windowZoomed = cols[2].trim() === '1';
  const sessionName = cols.slice(3).join('\t').trim();

  validateTmuxWindowId(windowId);
  if (!Number.isInteger(windowIndex) || windowIndex < 0) {
    throw new Error(`Invalid tmux window index: ${cols[1]}`);
  }
  validateTmuxSessionName(sessionName);

  return { windowId, windowIndex, windowZoomed, sessionName };
}

/**
 * Parses `tmux display-message -p -t <pane> '#{pane_id}\t#{window_id}\t#{window_index}\t#{session_name}'`
 * after moving a pane.
 */
export function parseMovedPaneOutput(stdout: string): MovedTmuxPane {
  return parseCreatedPaneOutput(stdout);
}

function compareTopAsc(a: PaneGeometry, b: PaneGeometry): number {
  if (a.top !== b.top) return a.top - b.top;
  if (a.left !== b.left) return a.left - b.left;
  return a.paneId.localeCompare(b.paneId, undefined, { numeric: true });
}

function pickBottomMost(col: PaneGeometry[], preferRightmostTie: boolean): PaneGeometry {
  return [...col].sort((a, b) => {
    if (a.top !== b.top) return b.top - a.top;
    if (a.left !== b.left) return preferRightmostTie ? b.left - a.left : a.left - b.left;
    return a.paneId.localeCompare(b.paneId, undefined, { numeric: true });
  })[0];
}

function computeVerticalColumnRebalance(
  col: PaneGeometry[],
  targetPane: PaneGeometry
): { preSplitResize: PaneResizeStep[]; rebalance: PaneResizeStep[] } {
  // Only rebalance panes vertically stacked at the same x-band as the target pane
  const sameXStack = col
    .filter((p) => Math.abs(p.left - targetPane.left) <= 2)
    .sort(compareTopAsc);

  const existingCount = sameXStack.length;
  const nextCount = existingCount + 1;
  if (existingCount < 2) {
    return { preSplitResize: [], rebalance: [] };
  }

  // Total vertical span including 1-row tmux borders between existing panes
  const colTotalH =
    sameXStack.reduce((acc, p) => acc + p.height, 0) + Math.max(0, existingCount - 1);
  const usableAfterSplit = colTotalH - (nextCount - 1);
  const baseH = Math.floor(usableAfterSplit / nextCount);

  if (baseH < 2) {
    return { preSplitResize: [], rebalance: [] };
  }

  const preSplitResize: PaneResizeStep[] = [];
  // If the bottom pane was manually squished below 3 rows (tmux minimum to split vertically),
  // shrink upper panes in the stack first so split-window -v succeeds cleanly.
  if (targetPane.height < 3) {
    for (const pane of sameXStack) {
      if (pane.paneId === targetPane.paneId) continue;
      preSplitResize.push({ paneId: pane.paneId, targetHeight: baseH });
    }
  }

  // Distribute remainder rows (+1) across top panes so every pane differs by at most 1 row.
  // Resizing indices 0 .. existingCount-1 top-down automatically leaves the new bottom pane
  // with the exact remaining height (`baseH`).
  const rem = usableAfterSplit - baseH * nextCount;
  const rebalance: PaneResizeStep[] = [];
  for (let i = 0; i < existingCount; i++) {
    const targetHeight = i < rem ? baseH + 1 : baseH;
    rebalance.push({ paneId: sameXStack[i].paneId, targetHeight });
  }

  return { preSplitResize, rebalance };
}

/**
 * Pure left-to-right pane layout planner ("先左后右：如果没有新的，就在左下角生成；
 * 生成完以后，再在右下角生成，以此类推"):
 *
 * - 1 pane: split horizontally (`-h`) on that pane -> `[L | R]` (pane #2 forms right column).
 * - Multiple panes stacked in 1 column (`rightCol.length === 0`): split horizontally (`-h -f`)
 *   on the bottom-most pane to establish the full-height right column.
 * - Multiple panes in 2 columns:
 *   - If `leftCol.length <= rightCol.length`: split vertically (`-v`) on bottom-most pane of `leftCol`
 *     -> new pane lands at bottom-left (左下角).
 *   - Else (`rightCol.length < leftCol.length`): split vertically (`-v`) on bottom-most pane of `rightCol`
 *     -> new pane lands at bottom-right (右下角).
 * - When a vertical split brings a column to >= 3 panes, computes gentle top-down vertical height
 *   rebalance steps so all panes in that column stay evenly proportioned.
 */
export function planNextPaneSplit(panes: PaneGeometry[]): PaneSplitPlan {
  if (panes.length === 0) {
    throw new Error('Cannot plan pane split for an empty window');
  }

  // 1 pane -> horizontal split to create the right column [L | R]
  if (panes.length === 1) {
    return {
      targetPaneId: panes[0].paneId,
      direction: 'h',
      fullWindow: false,
      column: 'right',
      preSplitResize: [],
      rebalance: [],
    };
  }

  let minLeft = Number.POSITIVE_INFINITY;
  let maxLeft = Number.NEGATIVE_INFINITY;
  for (const p of panes) {
    if (p.left < minLeft) minLeft = p.left;
    if (p.left > maxLeft) maxLeft = p.left;
  }

  // All panes stacked in a single column -> split horizontally full-height to create right column
  if (maxLeft - minLeft <= 2) {
    const bottomMost = pickBottomMost(panes, false);
    return {
      targetPaneId: bottomMost.paneId,
      direction: 'h',
      fullWindow: true,
      column: 'right',
      preSplitResize: [],
      rebalance: [],
    };
  }

  // Partition into leftCol and rightCol using the midpoint between distinct x-bands
  // (works even when the user dragged the vertical divider asymmetrically, e.g. 25%/75%).
  const splitThreshold = (minLeft + maxLeft) / 2;
  const leftCol: PaneGeometry[] = [];
  const rightCol: PaneGeometry[] = [];
  for (const p of panes) {
    if (p.left < splitThreshold) {
      leftCol.push(p);
    } else {
      rightCol.push(p);
    }
  }

  if (rightCol.length === 0) {
    const bottomMost = pickBottomMost(leftCol, false);
    return {
      targetPaneId: bottomMost.paneId,
      direction: 'h',
      fullWindow: true,
      column: 'right',
      preSplitResize: [],
      rebalance: [],
    };
  }

  if (leftCol.length <= rightCol.length) {
    const targetPane = pickBottomMost(leftCol, false);
    const { preSplitResize, rebalance } = computeVerticalColumnRebalance(leftCol, targetPane);
    return {
      targetPaneId: targetPane.paneId,
      direction: 'v',
      fullWindow: false,
      column: 'left',
      preSplitResize,
      rebalance,
    };
  }

  const targetPane = pickBottomMost(rightCol, true);
  const { preSplitResize, rebalance } = computeVerticalColumnRebalance(rightCol, targetPane);
  return {
    targetPaneId: targetPane.paneId,
    direction: 'v',
    fullWindow: false,
    column: 'right',
    preSplitResize,
    rebalance,
  };
}

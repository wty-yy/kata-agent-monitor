import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import {
  AlertCircle,
  ArrowDown,
  Maximize2,
  Minimize2,
  RefreshCw,
  TerminalSquare,
} from 'lucide-react';
import {
  AltScrollStitcher,
  adaptAnsiLinesToCols,
  applyPaneTermDelta,
  computeRestoredSelectionRange,
  createPaneTermStateFromFrame,
  getEdgePrefetchDirection,
  inferTerminalCursorStyle,
  propagateCrossLineSgr,
  resolveVisualCellToLogical,
  resolveVisualRowMappingAtBufferRow,
  sanitizePasteText,
  shouldUseAtomicPaste,
  trimMobileTuiFooterLines,
  type AltScrollChromeMode,
  type AltScrollIngestResult,
  type AltScrollStepResult,
  type AltScrollViewportResult,
  type ClientPaneTermMessage,
  type PaneInfo,
  type PaneTermState,
  type PaneTerminalFrame,
  type ReflowSelectionPosition,
  type ServerPaneTermMessage,
  type VisualRowMapping,
} from '@agent-monitor/shared';
import { getXtermTheme, type TerminalThemeMode } from '../utils/ansi';
import { buildWsUrl } from '../utils/api';
import { attachTerminalPasteInterceptors } from '../utils/terminal-paste';
import {
  attachTerminalClipboardController,
  attachTerminalTouchSelection,
  beginSelectionHandleDrag,
  clientPointToBufferCell,
  computeSelectionHandlePixels,
  copyTextToClipboard,
  getTerminalSelectionText,
  pasteImageToPane,
  selectLogicalLineAtBufferRow,
  selectXtermCellRange,
  uploadImagesToPane,
  type SelectionHandleDragState,
  type SelectionHandlePixels,
  type TerminalClipboardController,
  type TerminalTouchSelectionController,
  type XtermSelectionEndpoints,
} from '../utils/terminal-clipboard';
import {
  attachTerminalImePunctuationBridge,
  type TerminalImePunctuationBridge,
} from '../utils/terminal-ime';
import {
  applyModifiersToData,
  clearTerminalModifiers,
  encodeSpecialKey,
  hasActiveModifiers,
  toggleTerminalModifier,
  type TerminalModifierKey,
  type TerminalModifierState,
  type TerminalSpecialKey,
} from '../utils/terminal-modifiers';
import { MobileTerminalKeybar } from './MobileTerminalKeybar';
import { MobileTerminalSelectionHud } from './MobileTerminalSelectionHud';

export { trimMobileTuiFooterLines };
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useI18n } from '../hooks/useI18n';
import { tGlobal } from '../i18n';
import {
  TERMINAL_FONT_FAMILY,
  TerminalClipboardBadge,
  TerminalFullscreenButton,
  TerminalPinchZoomBadge,
  TerminalThemeToggleButton,
  TerminalZoomControls,
  attachTerminalPinchZoom,
  clampTerminalFontSize,
  getDefaultTerminalFontSize,
  handleTerminalZoomKeyEvent,
  type TerminalFontSize,
  type TerminalFontSizeSetter,
} from './TerminalToolbarControls';

export interface SinglePaneContentSize {
  widthPx: number;
  heightPx: number;
  alternateOn: boolean;
}

interface SinglePaneTerminalViewProps {
  pane: PaneInfo;
  terminalTheme: TerminalThemeMode;
  resolvedTheme: 'dark' | 'light';
  keepTerminalDark: boolean;
  onSetKeepTerminalDark: (keep: boolean) => void;
  fontSize: TerminalFontSize;
  fontAutoFit?: boolean;
  onChangeFontSize: TerminalFontSizeSetter;
  onResetFontAutoFit?: () => void;
  onSwitchToWindowPty?: () => void;
  onToggleZoom?: () => void;
  onToggleWidenWindow?: () => void;
  isWindowWidened?: boolean;
  zoomBusy?: boolean;
  deferConnect?: boolean;
  isMobile?: boolean;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onMeasureContentWidth?: (px: number) => void;
  onMeasureContentSize?: (dims: SinglePaneContentSize) => void;
}

type StreamStatus = 'connecting' | 'ready' | 'reconnecting' | 'error' | 'closed';

const RECONNECT_DELAYS_MS = [600, 1200, 2200, 3500, 5000, 8000];
const HEARTBEAT_INTERVAL_MS = 15000;
const HEARTBEAT_TIMEOUT_MS = 4500;

const DEFAULT_CELL_RATIO = 0.62;
const MIN_CELL_RATIO = 0.52;
const MAX_CELL_RATIO = 0.72;
const DEFAULT_LINE_HEIGHT = 1.22;
const DESKTOP_MIN_LINE_HEIGHT = 1.04;
const DESKTOP_VERTICAL_CHROME_PX = 6; // 5px .xterm vertical padding (3px top + 2px bottom) + 1px subpixel safety cushion
const DESKTOP_SCROLLBAR_CHROME_PX = 6; // net horizontal clearance for 8px webkit scrollbar in normal-buffer scrollback
const MOBILE_SLICE_MIN_LINE_HEIGHT = 1.12;
const MOBILE_SLICE_MAX_LINE_HEIGHT = 1.34;
const MOBILE_EXACT_FIT_CHROME_PX = 9; // 8px (.xterm padding 4px top + 4px bottom) + 1px subpixel guard
const DEFAULT_CHAR_HEIGHT_RATIO = 1.18;
const MIN_CHAR_HEIGHT_RATIO = 1.0;
const MAX_CHAR_HEIGHT_RATIO = 1.48;
const AUTO_FIT_MIN_FONT_SIZE = 6;
const AUTO_FIT_CHROME_PX = 13; // 12px .xterm horizontal padding (6px left + 6px right) + 1px crisp subpixel guard
const MOBILE_WRAP_CHROME_PX = 8; // exact 8px mobile .xterm horizontal padding (4px left + 4px right)
const PREFERRED_CONTENT_CHROME_PX = 24;
const RIGHT_EDGE_GUARD_PX = 4;
const MOBILE_RIGHT_EDGE_GUARD_PX = 8;
const MIN_DESKTOP_WRAP_COLS = 30;
const MIN_MOBILE_WRAP_COLS = 24;
const MAX_NATIVE_ALT_VISUAL_ROWS = 600;
const MAX_VERIFY_PASSES = 4;
const MOBILE_WRAP_STORAGE_KEY = 'am-term-mobile-wrap-v1';
const ALT_OVERSCAN_ROWS = 10;
const ALT_PREFETCH_THRESHOLD_ROWS = 36;
const ALT_EDGE_PREFETCH_COOLDOWN_MS = 60;
const ALT_REVERSAL_PREFETCH_GRACE_MS = 220;
const ALT_REVERSAL_MIN_MONOTONIC_ROWS = 6;
const ALT_URGENT_EDGE_ROWS = 8;
const IN_FLIGHT_REMOTE_WHEEL_TTL_MS = 260;
const PENDING_REMOTE_SCROLL_UP_TTL_MS = 700;
const DESKTOP_LOCAL_ROW_PX = 18;
const DESKTOP_REMOTE_WHEEL_PX = 100;
const LIVE_BOTTOM_DOWN_PROBE_LIMIT = 2;
const LIVE_BOTTOM_DOWN_PROBE_GAP_MS = 120;
const LIVE_BOTTOM_DOWN_COOLDOWN_MS = 600;
const LIVE_BOTTOM_ACTIVE_SCROLL_WINDOW_MS = 900;

interface PaintedRowsState {
  cols: number;
  rows: number;
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  cursorVisible: boolean;
  alternateOn: boolean;
}

function buildAltScreenWritePayload(
  cols: number,
  rows: number,
  displayLines: readonly string[],
  cursorRow1: number,
  cursorCol1: number,
  cursorVisible: boolean,
  prev: PaintedRowsState | null,
  canDiff: boolean,
): { payload: string | null; nextPainted: PaintedRowsState | null; isDiff: boolean; changedRows: number } {
  const cursorSeq = `\x1b[${cursorRow1};${cursorCol1}H${cursorVisible ? '\x1b[?25h' : '\x1b[?25l'}`;

  if (displayLines.length <= rows) {
    const paddedLines: string[] = new Array(rows);
    for (let i = 0; i < rows; i++) {
      paddedLines[i] = i < displayLines.length ? displayLines[i] : '';
    }
    const nextPainted: PaintedRowsState = {
      cols,
      rows,
      lines: paddedLines,
      cursorRow: cursorRow1,
      cursorCol: cursorCol1,
      cursorVisible,
      alternateOn: true,
    };

    if (
      canDiff &&
      prev &&
      prev.alternateOn &&
      prev.cols === cols &&
      prev.rows === rows &&
      prev.lines.length === rows
    ) {
      let diffChunks = '';
      let changedRows = 0;
      for (let i = 0; i < rows; i++) {
        if (paddedLines[i] !== prev.lines[i]) {
          // Reset SGR before EL 2 (`\x1b[2K`) so background color from previous row never bleeds
          diffChunks += `\x1b[0m\x1b[${i + 1};1H\x1b[2K${paddedLines[i]}`;
          changedRows += 1;
        }
      }
      if (changedRows === 0) {
        if (
          prev.cursorRow === cursorRow1 &&
          prev.cursorCol === cursorCol1 &&
          prev.cursorVisible === cursorVisible
        ) {
          return { payload: null, nextPainted, isDiff: true, changedRows: 0 };
        }
        return {
          payload: `\x1b[?2026h${cursorSeq}\x1b[?2026l`,
          nextPainted,
          isDiff: true,
          changedRows: 0,
        };
      }
      // If every row changed (e.g. full-screen scroll), fall through to full clear+paint below
      // so any unexpected residual state is self-healed in fewer bytes.
      if (changedRows < rows) {
        // Disable DECAWM (`\x1b[?7l`) while writing pre-wrapped rows so a single Unicode/CJK
        // width discrepancy on the right edge can never wrap into row `i+1` or push `baseY > 0`.
        return {
          payload: `\x1b[?2026h\x1b[?25l\x1b[?7l${diffChunks}\x1b[0m\x1b[?7h${cursorSeq}\x1b[?2026l`,
          nextPainted,
          isDiff: true,
          changedRows,
        };
      }
    }

    // Position each non-empty row explicitly with DECAWM disabled so row `i` strictly occupies
    // terminal row `i+1`, guaranteeing `baseY === 0` and zero spillover across rows.
    let fullChunks = '';
    for (let i = 0; i < displayLines.length; i++) {
      if (displayLines[i].length > 0) {
        fullChunks += `\x1b[0m\x1b[${i + 1};1H${displayLines[i]}`;
      }
    }
    return {
      payload: `\x1b[?2026h\x1b[?25l\x1b[?7l\x1b[0m\x1b[3J\x1b[2J\x1b[H${fullChunks}\x1b[0m\x1b[?7h${cursorSeq}\x1b[?2026l`,
      nextPainted,
      isDiff: false,
      changedRows: rows,
    };
  }

  const body = displayLines.join('\x1b[0m\r\n');
  return {
    payload: `\x1b[?2026h\x1b[?25l\x1b[0m\x1b[3J\x1b[2J\x1b[H${body}\x1b[0m${cursorSeq}\x1b[?2026l`,
    nextPainted: null,
    isDiff: false,
    changedRows: displayLines.length,
  };
}

function readStoredMobileWrap(): boolean {
  try {
    const raw = localStorage.getItem(MOBILE_WRAP_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

/**
 * Computes a gentle lineHeight on mobile so an integer number of terminal rows
 * fills the exact visible screen height between the top toolbar and bottom composer
 * with zero vertical overflow, zero vertical scrollbar, and no awkward bottom gap.
 */
function computeMobileExactViewportLineHeight(
  fontSize: number,
  hostClientHeight: number,
  charHeightRatio: number,
): number {
  if (fontSize <= 0 || hostClientHeight < 120) {
    return DEFAULT_LINE_HEIGHT;
  }
  const availH = Math.max(80, hostClientHeight - MOBILE_EXACT_FIT_CHROME_PX);
  const baseCellH = Math.max(6, fontSize * charHeightRatio);
  const nominalRows = Math.max(5, Math.floor(availH / (baseCellH * DEFAULT_LINE_HEIGHT)));

  // First check whether 1 extra row fits comfortably with minimal tightening
  const tightLh = Math.floor((availH / ((nominalRows + 1) * baseCellH)) * 100) / 100;
  if (tightLh >= 1.16 && tightLh <= DEFAULT_LINE_HEIGHT) {
    return tightLh;
  }

  // Otherwise gently expand lineHeight so `nominalRows` fills the exact screen height
  const fillLh = Math.floor((availH / (nominalRows * baseCellH)) * 100) / 100;
  return Math.max(
    MOBILE_SLICE_MIN_LINE_HEIGHT,
    Math.min(MOBILE_SLICE_MAX_LINE_HEIGHT, fillLh),
  );
}

const ANSI_STRIP_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

function computeAutoFitFontSize(
  frameWidth: number,
  prefFontSize: number,
  hostClientWidth: number,
  cellRatio: number,
  reserveScrollbar = false,
): number {
  if (frameWidth <= 0 || hostClientWidth <= 0) return prefFontSize;
  const chromePx =
    AUTO_FIT_CHROME_PX + (reserveScrollbar ? DESKTOP_SCROLLBAR_CHROME_PX : 0);
  const innerCanvasPx = Math.max(120, hostClientWidth - chromePx);
  const neededAtPref = frameWidth * prefFontSize * cellRatio;
  if (neededAtPref <= innerCanvasPx) {
    return prefFontSize;
  }
  const rawFit = (innerCanvasPx - 1) / (frameWidth * cellRatio);
  const stepped = Math.floor(rawFit * 2) / 2;
  return Math.max(AUTO_FIT_MIN_FONT_SIZE, Math.min(prefFontSize, stepped));
}

function computeDesktopAutoFit(
  frameWidth: number,
  frameHeight: number,
  alternateOn: boolean,
  prefFontSize: number,
  hostClientWidth: number,
  hostClientHeight: number,
  cellRatio: number,
  charHeightRatio: number,
): { fontSize: number; lineHeight: number } {
  const widthFont = computeAutoFitFontSize(
    frameWidth,
    prefFontSize,
    hostClientWidth,
    cellRatio,
    !alternateOn,
  );
  if (!alternateOn || frameHeight <= 0 || hostClientHeight < 180) {
    return { fontSize: widthFont, lineHeight: DEFAULT_LINE_HEIGHT };
  }

  const availH = Math.max(120, hostClientHeight - DESKTOP_VERTICAL_CHROME_PX);
  const targetCellH = availH / frameHeight;
  const baseLinePxAtWidthFont = widthFont * charHeightRatio;

  if (baseLinePxAtWidthFont * DEFAULT_LINE_HEIGHT <= targetCellH) {
    return { fontSize: widthFont, lineHeight: DEFAULT_LINE_HEIGHT };
  }

  // First gently tighten lineHeight (1.22 -> 1.04) so tall alt-screen panes fit vertically without shrinking font unnecessarily
  const neededLh = targetCellH / Math.max(1, baseLinePxAtWidthFont);
  if (neededLh >= DESKTOP_MIN_LINE_HEIGHT) {
    const steppedLh = Math.max(
      DESKTOP_MIN_LINE_HEIGHT,
      Math.min(DEFAULT_LINE_HEIGHT, Math.floor(neededLh * 100) / 100),
    );
    return { fontSize: widthFont, lineHeight: steppedLh };
  }

  // If still taller than viewport at DESKTOP_MIN_LINE_HEIGHT, step fontSize down so all rows fit cleanly with zero vertical scrollbar
  const rawVertFont = targetCellH / Math.max(0.5, charHeightRatio * DESKTOP_MIN_LINE_HEIGHT);
  const steppedVertFont = Math.floor(rawVertFont * 2) / 2;
  const clampedFont = Math.max(AUTO_FIT_MIN_FONT_SIZE, Math.min(widthFont, steppedVertFont));
  const bestLh = Math.max(
    DESKTOP_MIN_LINE_HEIGHT,
    Math.min(
      DEFAULT_LINE_HEIGHT,
      Math.floor((targetCellH / Math.max(1, clampedFont * charHeightRatio)) * 100) / 100,
    ),
  );
  return { fontSize: clampedFont, lineHeight: bestLh };
}

function computeViewportFitCols(
  hostClientWidth: number,
  fontSize: number,
  cellRatio: number,
  isMobileLayout = false,
  reserveScrollbar = false,
): number {
  if (hostClientWidth <= 0 || fontSize <= 0) return 80;
  const chromePx = isMobileLayout
    ? MOBILE_WRAP_CHROME_PX
    : AUTO_FIT_CHROME_PX + (reserveScrollbar ? DESKTOP_SCROLLBAR_CHROME_PX : 0);
  const minCols = isMobileLayout ? MIN_MOBILE_WRAP_COLS : MIN_DESKTOP_WRAP_COLS;
  const innerCanvasPx = Math.max(120, hostClientWidth - chromePx);
  const estCellW = Math.max(2.5, fontSize * cellRatio);
  return Math.max(minCols, Math.floor((innerCanvasPx - (isMobileLayout ? 0.5 : 0)) / estCellW));
}

function splitCaptureLines(ansi: string): string[] {
  if (!ansi) return [];
  const normalized = ansi.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  // capture-pane ends with a trailing newline; drop the final empty sentinel
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return propagateCrossLineSgr(lines);
}

function hasVisibleText(ansiLine: string): boolean {
  if (!ansiLine) return false;
  return ansiLine.replace(ANSI_STRIP_RE, '').trim().length > 0;
}

function clampHelperTextareaToScreen(term: Terminal, screenEl: Element | null): void {
  const ta = term.textarea;
  if (!ta || !screenEl) return;
  const screenRect = screenEl.getBoundingClientRect();
  if (screenRect.height <= 0 || screenRect.width <= 0) return;

  const taTop = Number.parseFloat(ta.style.top);
  const taH = Number.parseFloat(ta.style.height) || 0;
  const cellH = term.rows > 0 ? screenRect.height / term.rows : 0;
  if (Number.isFinite(taTop) && taTop + taH > screenRect.height + 0.5) {
    const nextH = cellH > 0 && taH > cellH + 0.5 ? cellH : Math.min(taH, screenRect.height);
    const maxTop = Math.max(0, screenRect.height - nextH);
    const cursorRow = Math.max(
      0,
      Math.min(Math.max(0, term.rows - 1), term.buffer.active.cursorY),
    );
    const alignedTop = cellH > 0 ? Math.min(maxTop, cursorRow * cellH) : maxTop;
    ta.style.top = `${Math.max(0, alignedTop)}px`;
    if (nextH > 0 && Math.abs(nextH - taH) > 0.5) {
      ta.style.height = `${nextH}px`;
      ta.style.lineHeight = `${nextH}px`;
    }
  }

  const taLeft = Number.parseFloat(ta.style.left);
  const taW = Number.parseFloat(ta.style.width) || 0;
  if (Number.isFinite(taLeft) && taLeft > 0 && taLeft + taW > screenRect.width + 0.5) {
    ta.style.left = `${Math.max(0, screenRect.width - taW)}px`;
  }
}

/**
 * Computes the strict maximum number of terminal rows that fit 100% inside `hostEl.clientHeight`
 * (excluding `.xterm` vertical padding, any horizontal scrollbar, and a subpixel safety cushion).
 * Guards against FitAddon reading `getComputedStyle(hostEl).height` (border-box / ignores horizontal
 * scrollbars), returning `undefined` before layout, or holding stale `css.cell.height` metrics.
 */
function computeMaxFitRowsForHost(
  hostEl: HTMLElement | null,
  estCellH: number,
  isMobileLayout: boolean,
  metricsJustChanged: boolean,
): number | null {
  if (!hostEl || hostEl.clientHeight <= 0) return null;
  const xtermEl = hostEl.querySelector('.xterm') as HTMLElement | null;
  const xtermCs = xtermEl ? window.getComputedStyle(xtermEl) : null;
  const xtermPadY = xtermCs
    ? (parseFloat(xtermCs.paddingTop) || 0) + (parseFloat(xtermCs.paddingBottom) || 0)
    : isMobileLayout
      ? 8
      : 5;
  const safetyPx = 1;
  const availH = hostEl.clientHeight - xtermPadY - safetyPx;
  if (availH <= 0) return null;

  const firstRowEl = hostEl.querySelector('.xterm-rows > div') as HTMLElement | null;
  const styleRowH = firstRowEl ? Number.parseFloat(firstRowEl.style.height) : NaN;
  const rectRowH =
    !metricsJustChanged && firstRowEl ? firstRowEl.getBoundingClientRect().height : NaN;

  const hasPlausibleStyleH =
    Number.isFinite(styleRowH) &&
    styleRowH >= 4 &&
    styleRowH <= 64 &&
    Math.abs(styleRowH - estCellH) <= estCellH * 0.45;
  const hasPlausibleRectH =
    Number.isFinite(rectRowH) &&
    rectRowH >= 4 &&
    rectRowH <= 64 &&
    Math.abs(rectRowH - estCellH) <= estCellH * 0.45;

  let cellH = estCellH;
  if (hasPlausibleStyleH && hasPlausibleRectH) {
    cellH = Math.max(styleRowH, rectRowH);
  } else if (hasPlausibleStyleH) {
    cellH = styleRowH;
  } else if (hasPlausibleRectH) {
    cellH = rectRowH;
  }

  if (!Number.isFinite(cellH) || cellH <= 0) return null;
  return Math.max(1, Math.floor(availH / cellH));
}

export function SinglePaneTerminalView({
  pane,
  terminalTheme,
  resolvedTheme,
  keepTerminalDark,
  onSetKeepTerminalDark,
  fontSize,
  fontAutoFit = true,
  onChangeFontSize,
  onResetFontAutoFit,
  onSwitchToWindowPty,
  onToggleZoom,
  onToggleWidenWindow,
  isWindowWidened = false,
  zoomBusy = false,
  deferConnect = false,
  isMobile = false,
  isFullscreen = false,
  onToggleFullscreen,
  onMeasureContentWidth,
  onMeasureContentSize,
}: SinglePaneTerminalViewProps) {
  const { t } = useI18n();
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const isNarrowViewport = useMediaQuery('(max-width: 900px)');
  const showMobileKeybar = isMobile || isCoarsePointer || isNarrowViewport;
  const disableAutoShrink = isMobile || isCoarsePointer;
  const disableAutoShrinkRef = useRef(disableAutoShrink);
  disableAutoShrinkRef.current = disableAutoShrink;
  const isMobileTouchComposerMode = disableAutoShrink && showMobileKeybar;
  const mobileComposerOnlyRef = useRef(isMobileTouchComposerMode);
  mobileComposerOnlyRef.current = isMobileTouchComposerMode;
  const [mobileWrap, setMobileWrap] = useState<boolean>(() => readStoredMobileWrap());
  const mobileWrapRef = useRef(mobileWrap);
  mobileWrapRef.current = mobileWrap;
  const isMobileAutoWrap = disableAutoShrink && mobileWrap;
  const handleToggleMobileWrap = useCallback(() => {
    setMobileWrap((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(MOBILE_WRAP_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);
  const fontAutoFitRef = useRef(fontAutoFit);
  fontAutoFitRef.current = fontAutoFit;
  const shouldAutoFitWidth = !disableAutoShrink && fontAutoFit;
  const shouldAutoFitWidthRef = useRef(shouldAutoFitWidth);
  shouldAutoFitWidthRef.current = shouldAutoFitWidth;
  const onResetFontAutoFitRef = useRef(onResetFontAutoFit);
  onResetFontAutoFitRef.current = onResetFontAutoFit;
  const defaultFontSize = getDefaultTerminalFontSize(isMobile);
  const defaultFontSizeRef = useRef(defaultFontSize);
  defaultFontSizeRef.current = defaultFontSize;
  const isFullscreenRef = useRef(isFullscreen);
  isFullscreenRef.current = isFullscreen;
  const prevIsFullscreenRef = useRef(isFullscreen);

  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const terminalWrapperRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const historyLinesRef = useRef<string[]>([]);
  const lastFrameRef = useRef<PaneTerminalFrame | null>(null);
  const pendingFrameRef = useRef<PaneTerminalFrame | null>(null);
  const stickToBottomRef = useRef(true);
  const altLocalViewportOffsetRef = useRef(0);
  const paneKeyRef = useRef(pane.key);
  paneKeyRef.current = pane.key;
  const stitcherRef = useRef<AltScrollStitcher>(
    new AltScrollStitcher({
      maxBodyLines: 1000,
      prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
    }),
  );
  const lastAltViewportRef = useRef<AltScrollViewportResult | null>(null);
  const lastAltRenderMetaRef = useRef<{
    frame: PaneTerminalFrame;
    wrapCols: number | null;
    chromeMode: AltScrollChromeMode;
    visibleRows: number;
    overscanRows: number;
    rows: number;
    cols: number;
  } | null>(null);
  const lastPaintedRowsRef = useRef<PaintedRowsState | null>(null);
  const pendingRemoteScrollUpRef = useRef<{ rows: number; at: number } | null>(null);
  const visibleAltRowsRef = useRef<number>(30);
  const activeOverscanRowsRef = useRef<number>(0);
  const subRowPxRef = useRef<number>(0);
  const actualCellHeightPxRef = useRef<number>(18);
  const renderedScrollBoundsRef = useRef<{ rowsAbove: number; rowsBelow: number }>({
    rowsAbove: 0,
    rowsBelow: 0,
  });
  const pendingTransformRebaseRef = useRef<{
    shiftRows: number;
    ready: boolean;
    token: number;
    nextRowsAbove: number;
    nextRowsBelow: number;
  } | null>(null);
  const rebaseTokenRef = useRef<number>(0);
  const renderObservedForTokenRef = useRef<number>(0);
  const pendingRebaseOverflowPxRef = useRef<number>(0);
  const rebaseFallbackRafRef = useRef<number | null>(null);
  const onAfterRebaseCommitRef = useRef<(() => void) | null>(null);
  const isTouchDraggingRef = useRef(false);
  const isMomentumActiveRef = useRef(false);
  const activeScrollUntilRef = useRef(0);
  const remoteBottomSyncActiveRef = useRef(false);
  const syncRemoteToBottomRef = useRef<((totalBelowLines: number) => void) | null>(null);
  const onRemoteBottomSyncFrameRef = useRef<
    ((ingest: AltScrollIngestResult, vp: AltScrollViewportResult) => void) | null
  >(null);
  const cancelRemoteBottomSyncRef = useRef<(() => void) | null>(null);
  const mobileBackfillActiveRef = useRef(false);
  const mobileBackfillStartedRemoteScrolledUpRef = useRef(false);
  const mobileBackfillCompletedKeyRef = useRef<string | null>(null);
  const maybeStartMobileBackfillRef = useRef<
    ((frame: PaneTerminalFrame, vp: AltScrollViewportResult, visibleRows: number) => void) | null
  >(null);
  const onMobileBackfillUpProgressRef = useRef<
    ((vp: AltScrollViewportResult, visibleRows: number) => void) | null
  >(null);
  const cancelMobileBackfillRef = useRef<(() => void) | null>(null);
  const cancelAllMomentumRef = useRef<(() => void) | null>(null);
  const cancelPendingRemoteWheelRef = useRef<(() => void) | null>(null);
  const resetScrollControlStateRef = useRef<(() => void) | null>(null);
  const inFlightRemoteWheelRef = useRef<{
    dir: 'up' | 'down';
    ticks: number;
    sentAt: number;
  } | null>(null);
  const altSliceDrawRafRef = useRef<number | null>(null);
  const lastRemoteScrolledDownRevealAtRef = useRef<number>(-Infinity);
  const liveBottomDownProbeCountRef = useRef<number>(0);
  const lastLiveBottomDownProbeAtRef = useRef<number>(-Infinity);
  const prevZoomedRef = useRef(pane.windowZoomed);
  const pendingWritesRef = useRef(0);
  const ignoreScrollUntilRef = useRef(0);
  const disposedRef = useRef(false);
  const focusedOnceRef = useRef(false);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const cellRatioRef = useRef<number>(DEFAULT_CELL_RATIO);
  const charHeightRatioRef = useRef<number>(DEFAULT_CHAR_HEIGHT_RATIO);
  const appliedFontSizeRef = useRef<number>(fontSize);
  const appliedLineHeightRef = useRef<number>(DEFAULT_LINE_HEIGHT);
  const lockedMobileFitRef = useRef<{
    hostHeight: number;
    fontSize: number;
    lineHeight: number;
    mobileWrap: boolean;
  } | null>(null);
  const prevMobileFitRowsRef = useRef<number>(0);
  const verifyPassCountRef = useRef<number>(0);
  const maxFailedMobileLhRef = useRef<{ fontSize: number; lh: number } | null>(null);
  const verifyRafRef = useRef<number | null>(null);
  const lastFitContextRef = useRef<{
    frameWidth: number;
    frameHeight: number;
    hostWidth: number;
    hostHeight: number;
    prefFontSize: number;
    mobileWrap: boolean;
  } | null>(null);
  const lockedMaxFontRef = useRef<{
    frameWidth: number;
    frameHeight: number;
    hostWidth: number;
    hostHeight: number;
    prefFontSize: number;
    maxFontSize: number;
    maxLineHeight: number;
  } | null>(null);
  const lockedWrapColsRef = useRef<{
    frameWidth: number;
    hostWidth: number;
    fontSize: number;
    maxCols: number;
    cellW: number;
  } | null>(null);
  const lockedMaxDesktopRowsRef = useRef<{
    frameWidth: number;
    frameHeight: number;
    hostHeight: number;
    fontSize: number;
    lineHeight: number;
    maxRows: number;
  } | null>(null);
  const visualRowMapRef = useRef<VisualRowMapping[] | null>(null);
  const lastVisualRowsRef = useRef<number>(0);
  const activeWrapColsRef = useRef<number | null>(null);
  const clipboardCtrlRef = useRef<TerminalClipboardController | null>(null);
  const imeBridgeRef = useRef<TerminalImePunctuationBridge | null>(null);
  const selectionMutationSeqRef = useRef<number>(0);
  const activeSavedSelectionRef = useRef<{
    pos: ReflowSelectionPosition;
    cols: number;
    totalLines: number;
    anchorRowText: string;
    anchorOffset: number;
    mutationSeq: number;
  } | null>(null);
  const [activeWrapCols, setActiveWrapCols] = useState<number | null>(null);
  const onChangeFontSizeRef = useRef(onChangeFontSize);
  onChangeFontSizeRef.current = onChangeFontSize;
  const onMeasureContentWidthRef = useRef(onMeasureContentWidth);
  onMeasureContentWidthRef.current = onMeasureContentWidth;
  const onMeasureContentSizeRef = useRef(onMeasureContentSize);
  onMeasureContentSizeRef.current = onMeasureContentSize;
  const lastReportedWidthRef = useRef<number | null>(null);
  const lastReportedSizeRef = useRef<SinglePaneContentSize | null>(null);

  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [paneDims, setPaneDims] = useState<{ width: number; height: number }>({
    width: pane.width || 100,
    height: pane.height || 30,
  });
  const [effectiveFontSize, setEffectiveFontSize] = useState<number>(fontSize);
  const [pinchHudSize, setPinchHudSize] = useState<number | null>(null);
  const pinchHudTimerRef = useRef<number | null>(null);
  const [clipboardHudLabel, setClipboardHudLabel] = useState<string | null>(null);
  const clipboardHudTimerRef = useRef<number | null>(null);
  const showClipboardHud = useCallback((label: string) => {
    if (clipboardHudTimerRef.current !== null) {
      window.clearTimeout(clipboardHudTimerRef.current);
    }
    setClipboardHudLabel(label);
    const durationMs = label.includes('正在') || label.endsWith('...') ? 30_000 : 1800;
    clipboardHudTimerRef.current = window.setTimeout(() => {
      clipboardHudTimerRef.current = null;
      setClipboardHudLabel(null);
    }, durationMs);
  }, []);
  const [uploadingImage, setUploadingImage] = useState(false);
  const uploadingImageRef = useRef(false);
  const handleUploadImages = useCallback(
    (files: File[]) => {
      if (uploadingImageRef.current || files.length === 0) return;
      uploadingImageRef.current = true;
      setUploadingImage(true);
      void uploadImagesToPane(
        { key: pane.key, hostId: pane.hostId },
        files,
        showClipboardHud,
        {
          onAfterEach: () => {
            const ws = wsRef.current;
            if (ws && ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ type: 'refresh' } satisfies ClientPaneTermMessage));
              } catch {
                // ignore
              }
            }
          },
        },
      ).finally(() => {
        uploadingImageRef.current = false;
        setUploadingImage(false);
      });
    },
    [pane.key, pane.hostId, showClipboardHud],
  );
  const lastTouchGestureAtRef = useRef<number>(0);
  const lastTapClickHandledAtRef = useRef<number>(0);
  const mouseDownPointRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const emitRemoteClickRef = useRef<((clientX: number, clientY: number) => boolean) | null>(null);
  const sendRawInputRef = useRef<
    ((data: string, options?: { snapToBottom?: boolean }) => void) | null
  >(null);
  const sendPasteRef = useRef<
    ((text: string, options?: { snapToBottom?: boolean }) => void) | null
  >(null);
  const composerFocusedRef = useRef<boolean>(false);
  const composerSubmitTimersRef = useRef<number[]>([]);
  const forceReconnectRef = useRef<(() => void) | null>(null);

  // Sticky mobile modifier state (Ctrl / Alt / Shift) combining with mobile soft keyboard & special keys
  const [modifiers, setModifiers] = useState<TerminalModifierState>(() => clearTerminalModifiers());
  const modifiersRef = useRef<TerminalModifierState>(modifiers);
  modifiersRef.current = modifiers;

  const resetModifiers = useCallback(() => {
    if (!hasActiveModifiers(modifiersRef.current)) return;
    const cleared = clearTerminalModifiers();
    modifiersRef.current = cleared;
    setModifiers(cleared);
  }, []);
  const resetModifiersRef = useRef(resetModifiers);
  resetModifiersRef.current = resetModifiers;

  const focusTerminalKeepingKeyboard = useCallback(() => {
    if (mobileComposerOnlyRef.current) return;
    const term = termRef.current;
    const ta = term?.textarea;
    if (ta) {
      if (document.activeElement !== ta) {
        try {
          ta.focus({ preventScroll: true });
        } catch {
          term?.focus();
        }
      }
    } else {
      term?.focus();
    }
  }, []);

  const handleToggleModifier = useCallback(
    (mod: TerminalModifierKey) => {
      const next = toggleTerminalModifier(modifiersRef.current, mod);
      modifiersRef.current = next;
      setModifiers(next);
      if (!selectModeRef.current && !disableAutoShrinkRef.current) {
        focusTerminalKeepingKeyboard();
      }
    },
    [focusTerminalKeepingKeyboard],
  );
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [hasUnseenOutput, setHasUnseenOutput] = useState(false);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);

  useEffect(() => {
    return () => {
      for (const id of composerSubmitTimersRef.current) {
        window.clearTimeout(id);
      }
      composerSubmitTimersRef.current = [];
    };
  }, []);

  const handleSendComposerText = useCallback((text: string, submit: boolean) => {
    if (selectModeRef.current) {
      selectModeRef.current = false;
      setSelectMode(false);
      setSelectionHandles(null);
      setSelectedCharCount(0);
    }
    // Bottom composer is completely independent: never yank the upper terminal to bottom
    if (text.length > 0) {
      sendPasteRef.current?.(text, { snapToBottom: false });
      if (submit) {
        const timerId = window.setTimeout(() => {
          sendRawInputRef.current?.('\r', { snapToBottom: false });
        }, 60);
        composerSubmitTimersRef.current.push(timerId);
      }
    } else if (submit) {
      sendRawInputRef.current?.('\r', { snapToBottom: false });
    }
  }, []);

  const handleComposerFocusChange = useCallback((focused: boolean) => {
    composerFocusedRef.current = focused;
  }, []);

  // Direct in-place xterm.js touch selection (explicitly enabled only via the "选字" keybar toggle)
  const [selectMode, setSelectMode] = useState(false);
  const selectModeRef = useRef(false);
  selectModeRef.current = selectMode;
  const selectionEndpointsRef = useRef<XtermSelectionEndpoints | null>(null);
  const handleDragStateRef = useRef<SelectionHandleDragState | null>(null);
  const [selectionHandles, setSelectionHandles] = useState<SelectionHandlePixels | null>(null);
  const [selectedCharCount, setSelectedCharCount] = useState(0);

  const syncSelectionHud = useCallback(() => {
    const term = termRef.current;
    const hostEl = containerRef.current;
    const wrapperEl = terminalWrapperRef.current;
    const endpoints = selectionEndpointsRef.current;
    if (!term || !selectModeRef.current) {
      setSelectedCharCount(0);
      setSelectionHandles(null);
      return;
    }
    const selText = getTerminalSelectionText(term, visualRowMapRef.current);
    setSelectedCharCount(selText.length);
    if (endpoints && selText.length > 0 && hostEl && wrapperEl) {
      setSelectionHandles(computeSelectionHandlePixels(hostEl, wrapperEl, term, endpoints));
    } else {
      setSelectionHandles(null);
    }
  }, []);
  const syncSelectionHudRef = useRef(syncSelectionHud);
  syncSelectionHudRef.current = syncSelectionHud;

  const applySelectionEndpoints = useCallback(
    (endpoints: XtermSelectionEndpoints, enterMode: boolean) => {
      selectionEndpointsRef.current = endpoints;
      if (enterMode && !selectModeRef.current) {
        selectModeRef.current = true;
        setSelectMode(true);
      }
      syncSelectionHud();
    },
    [syncSelectionHud],
  );
  const applySelectionEndpointsRef = useRef(applySelectionEndpoints);
  applySelectionEndpointsRef.current = applySelectionEndpoints;

  const exitSelectMode = useCallback((options?: { refocus?: boolean }) => {
    selectModeRef.current = false;
    selectionEndpointsRef.current = null;
    handleDragStateRef.current = null;
    setSelectMode(false);
    setSelectionHandles(null);
    setSelectedCharCount(0);
    const term = termRef.current;
    term?.clearSelection();

    // Resume any live terminal frame deferred while selecting
    if (pendingFrameRef.current && renderFrameToXtermRef.current) {
      const deferred = pendingFrameRef.current;
      if (deferred.alternateOn || stickToBottomRef.current) {
        pendingFrameRef.current = null;
        setHasUnseenOutput(false);
        renderFrameToXtermRef.current(deferred);
      }
    }

    if (options?.refocus && term && !mobileComposerOnlyRef.current) {
      const ta = term.textarea;
      if (ta) {
        try {
          ta.focus({ preventScroll: true });
        } catch {
          term.focus();
        }
      } else {
        term.focus();
      }
    }
  }, []);

  const handleDragSelectionHandle = useCallback(
    (which: 'start' | 'end', clientX: number, clientY: number) => {
      const term = termRef.current;
      const hostEl = containerRef.current;
      const endpoints = selectionEndpointsRef.current;
      if (!term || !hostEl || !endpoints) return;
      if (!handleDragStateRef.current) {
        handleDragStateRef.current = beginSelectionHandleDrag(
          hostEl,
          term,
          endpoints,
          which,
          clientX,
          clientY,
        );
      }
      const drag = handleDragStateRef.current;
      const cell = clientPointToBufferCell(
        hostEl,
        term,
        clientX + drag.offsetX,
        clientY + drag.offsetY,
      );
      if (!cell) return;
      lastTouchGestureAtRef.current = performance.now();
      const next = selectXtermCellRange(term, drag.fixedEndpoint, cell);
      if (next) {
        applySelectionEndpoints(next, true);
      }
    },
    [applySelectionEndpoints],
  );

  const handleDragSelectionHandleEnd = useCallback(() => {
    handleDragStateRef.current = null;
    lastTouchGestureAtRef.current = performance.now();
  }, []);

  const handleCopyInPlaceSelection = useCallback(() => {
    const term = termRef.current;
    const text = term ? getTerminalSelectionText(term, visualRowMapRef.current) : '';
    if (!text) {
      showClipboardHud(t('term.selectFirstHint'));
      return;
    }
    void copyTextToClipboard(text).then((ok) => {
      showClipboardHud(ok ? t('term.copiedChars', { count: text.length }) : t('term.copyFailed'));
      if (ok) {
        exitSelectMode();
      }
    });
  }, [exitSelectMode, showClipboardHud, t]);

  const handleSelectInPlaceLine = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const targetRow = selectionEndpointsRef.current?.start.row ?? buf.baseY + buf.cursorY;
    const endpoints = selectLogicalLineAtBufferRow(term, targetRow, visualRowMapRef.current);
    if (endpoints) {
      applySelectionEndpoints(endpoints, true);
    }
  }, [applySelectionEndpoints]);

  // Reset in-place selection and armed modifiers when switching panes
  useEffect(() => {
    selectModeRef.current = false;
    selectionEndpointsRef.current = null;
    handleDragStateRef.current = null;
    setSelectMode(false);
    setSelectionHandles(null);
    setSelectedCharCount(0);
    resetModifiersRef.current();
  }, [pane.key]);

  const handleSpecialKey = useCallback(
    (key: TerminalSpecialKey) => {
      if (selectModeRef.current) {
        exitSelectMode();
        if (key === 'esc') {
          resetModifiersRef.current();
          return;
        }
      }
      const activeMods = modifiersRef.current;
      const seq = encodeSpecialKey(key, activeMods, false);
      if (hasActiveModifiers(activeMods)) {
        resetModifiersRef.current();
      }
      imeBridgeRef.current?.resetTextarea();
      sendRawInputRef.current?.(
        seq,
        disableAutoShrinkRef.current ? { snapToBottom: false } : undefined,
      );
      if (!disableAutoShrinkRef.current) {
        focusTerminalKeepingKeyboard();
      }
    },
    [exitSelectMode, focusTerminalKeepingKeyboard],
  );

  const handleToggleSelectMode = useCallback(() => {
    if (selectModeRef.current) {
      exitSelectMode();
    } else {
      resetModifiersRef.current();
      try {
        termRef.current?.textarea?.blur();
      } catch {
        // ignore
      }
      selectModeRef.current = true;
      setSelectMode(true);
      syncSelectionHud();
    }
  }, [exitSelectMode, syncSelectionHud]);

  // Press Escape to exit in-place selection mode cleanly
  useEffect(() => {
    if (!selectMode) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        exitSelectMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [selectMode, exitSelectMode]);

  const resetMobileContainerScroll = useCallback(() => {
    const hostEl = containerRef.current;
    if (!hostEl) return;
    if (hostEl.scrollTop !== 0) {
      hostEl.scrollTop = 0;
    }
    const xtermEl = hostEl.querySelector('.xterm') as HTMLElement | null;
    if (xtermEl && xtermEl.scrollTop !== 0) {
      xtermEl.scrollTop = 0;
    }
    if (activeOverscanRowsRef.current > 0) {
      const vpEl = hostEl.querySelector('.xterm-viewport') as HTMLElement | null;
      if (vpEl && vpEl.scrollTop !== 0) {
        vpEl.scrollTop = 0;
      }
    }
  }, []);

  const applySubRowTransform = useCallback(() => {
    const hostEl = containerRef.current;
    if (!hostEl) return;
    resetMobileContainerScroll();
    const screenEl = hostEl.querySelector('.xterm-screen') as HTMLElement | null;
    if (!screenEl) return;
    const overscan = activeOverscanRowsRef.current;
    if (overscan <= 0) {
      if (screenEl.style.transform) {
        screenEl.style.transform = '';
        screenEl.style.willChange = '';
      }
      return;
    }
    const cellH = Math.max(8, actualCellHeightPxRef.current);
    const yPx = -overscan * cellH + subRowPxRef.current;
    screenEl.style.transform = `translate3d(0, ${yPx.toFixed(2)}px, 0)`;
    screenEl.style.willChange = 'transform';
  }, [resetMobileContainerScroll]);

  const cancelScheduledAltSliceDraw = useCallback(() => {
    if (altSliceDrawRafRef.current !== null) {
      window.cancelAnimationFrame(altSliceDrawRafRef.current);
      altSliceDrawRafRef.current = null;
    }
  }, []);

  const resetOverscanTransform = useCallback(() => {
    pendingTransformRebaseRef.current = null;
    pendingRebaseOverflowPxRef.current = 0;
    if (rebaseFallbackRafRef.current !== null) {
      window.cancelAnimationFrame(rebaseFallbackRafRef.current);
      rebaseFallbackRafRef.current = null;
    }
    subRowPxRef.current = 0;
    applySubRowTransform();
  }, [applySubRowTransform]);

  const commitPendingTransformRebase = useCallback(() => {
    const pending = pendingTransformRebaseRef.current;
    if (!pending || !pending.ready) return;
    pendingTransformRebaseRef.current = null;
    if (rebaseFallbackRafRef.current !== null) {
      window.cancelAnimationFrame(rebaseFallbackRafRef.current);
      rebaseFallbackRafRef.current = null;
    }
    const cellH = Math.max(8, actualCellHeightPxRef.current);
    const overscan = activeOverscanRowsRef.current;
    const nextSubPx = subRowPxRef.current - pending.shiftRows * cellH;
    const maxUpPx = Math.min(overscan, pending.nextRowsAbove) * cellH;
    const minDownPx = -Math.min(overscan, pending.nextRowsBelow) * cellH;
    subRowPxRef.current =
      overscan > 0 ? Math.max(minDownPx, Math.min(maxUpPx, nextSubPx)) : 0;
    renderedScrollBoundsRef.current = {
      rowsAbove: pending.nextRowsAbove,
      rowsBelow: pending.nextRowsBelow,
    };
    applySubRowTransform();
    onAfterRebaseCommitRef.current?.();
  }, [applySubRowTransform]);

  const scheduleRebaseFallbackCommit = useCallback(
    (token: number) => {
      if (rebaseFallbackRafRef.current !== null) {
        window.cancelAnimationFrame(rebaseFallbackRafRef.current);
      }
      // Single RAF fallback: `term.write`'s callback runs only after buffer parse completes,
      // so the very next animation frame already has the repainted DOM ready.
      rebaseFallbackRafRef.current = window.requestAnimationFrame(() => {
        rebaseFallbackRafRef.current = null;
        if (
          !disposedRef.current &&
          pendingTransformRebaseRef.current?.token === token &&
          pendingTransformRebaseRef.current.ready
        ) {
          commitPendingTransformRebase();
        }
      });
    },
    [commitPendingTransformRebase],
  );

  const applyFontAndResize = useCallback(
    (
      term: Terminal,
      fit: FitAddon | null,
      frame: PaneTerminalFrame,
      nextFontSize: number,
      nextLineHeight: number = DEFAULT_LINE_HEIGHT,
      effectiveAltRows?: number,
      overrideCols?: number | null,
      overrideTotalVisualRows?: number,
      overscanRows: number = 0,
      overrideMaxRows?: number | null,
    ) => {
      const currentFontSize = term.options.fontSize ?? appliedFontSizeRef.current;
      const fontSizeChanged = Math.abs(currentFontSize - nextFontSize) >= 0.25;
      if (fontSizeChanged) {
        term.options.fontSize = nextFontSize;
      }
      const currentLineHeight = term.options.lineHeight ?? appliedLineHeightRef.current;
      const lineHeightChanged = Math.abs(currentLineHeight - nextLineHeight) >= 0.015;
      if (lineHeightChanged) {
        term.options.lineHeight = nextLineHeight;
      }
      const actualApplied = term.options.fontSize ?? nextFontSize;
      const actualLineHeight = term.options.lineHeight ?? nextLineHeight;
      appliedFontSizeRef.current = actualApplied;
      appliedLineHeightRef.current = actualLineHeight;
      setEffectiveFontSize((prev) =>
        Math.abs(prev - actualApplied) >= 0.05 ? actualApplied : prev,
      );

      const estCellH = Math.max(6, actualApplied * charHeightRatioRef.current * actualLineHeight);
      const minMobileRows = disableAutoShrinkRef.current ? 4 : 5;
      const minNormalRows = disableAutoShrinkRef.current ? 4 : 10;
      const altRows = Math.max(minMobileRows, effectiveAltRows ?? frame.height ?? minMobileRows);
      const wrapMode =
        typeof overrideCols === 'number' && overrideCols >= 20 && overrideCols < frame.width;
      const visualAltRows = wrapMode
        ? Math.min(MAX_NATIVE_ALT_VISUAL_ROWS, Math.max(altRows, overrideTotalVisualRows ?? altRows))
        : altRows;
      let targetCols = wrapMode ? overrideCols : Math.max(40, frame.width);
      let visibleRows =
        frame.alternateOn && frame.height > 0
          ? visualAltRows
          : Math.max(minNormalRows, term.rows || 28);
      let gotProposed = false;

      if (fit) {
        try {
          const proposed = fit.proposeDimensions();
          if (proposed) {
            gotProposed = true;
            if (!wrapMode) {
              const hostEl = containerRef.current;
              let safeProposedCols = proposed.cols;
              if (hostEl && hostEl.clientWidth > 0) {
                const estCellW = Math.max(2.5, actualApplied * cellRatioRef.current);
                const safeChromePx = disableAutoShrinkRef.current
                  ? MOBILE_WRAP_CHROME_PX
                  : AUTO_FIT_CHROME_PX + (frame.alternateOn ? 0 : DESKTOP_SCROLLBAR_CHROME_PX);
                const maxSafeCols = Math.floor((hostEl.clientWidth - safeChromePx) / estCellW);
                if (maxSafeCols >= frame.width) {
                  safeProposedCols = Math.min(safeProposedCols, maxSafeCols);
                }
              }
              targetCols = Math.max(frame.width, safeProposedCols);
            }
            if (frame.alternateOn && frame.height > 0) {
              // Fit alt-screen TUI panes to exact viewport height on BOTH desktop and mobile
              // so `baseY === 0` (zero vertical overflow, zero vertical scrollbar).
              // On mobile overscan mode, keep the full viewport row capacity (`proposed.rows`)
              // so short split panes (e.g. 106x18) never trigger a mid-scroll `term.resize()`
              // as older history stitches in beyond 1 screen.
              visibleRows =
                disableAutoShrinkRef.current && overscanRows > 0
                  ? Math.max(minMobileRows, proposed.rows)
                  : Math.max(minMobileRows, Math.min(proposed.rows, visualAltRows));
            } else {
              visibleRows = Math.max(minNormalRows, proposed.rows);
            }
          }
        } catch {
          // Container may still be measuring
        }
      }

      // Strictly cap visibleRows against actual `hostEl.clientHeight` on Desktop (and as a
      // fallback on mobile when FitAddon has not measured yet) so bottom rows (composer `>`,
      // Swarm status, `? for shortcuts` footer) can NEVER overflow `hostEl` and get clipped.
      if (frame.alternateOn && frame.height > 0) {
        const hostMaxRows = computeMaxFitRowsForHost(
          containerRef.current,
          estCellH,
          disableAutoShrinkRef.current,
          fontSizeChanged || lineHeightChanged,
        );
        if (hostMaxRows !== null && (!disableAutoShrinkRef.current || !gotProposed)) {
          visibleRows = Math.max(minMobileRows, Math.min(visibleRows, hostMaxRows));
        }
        if (typeof overrideMaxRows === 'number' && overrideMaxRows >= minMobileRows) {
          visibleRows = Math.max(minMobileRows, Math.min(visibleRows, Math.floor(overrideMaxRows)));
        }
      }

      const safeOverscan =
        frame.alternateOn && frame.height > 0 && overscanRows > 0
          ? Math.min(16, Math.floor(overscanRows))
          : 0;
      const prevOverscan = activeOverscanRowsRef.current;
      visibleAltRowsRef.current = visibleRows;
      activeOverscanRowsRef.current = safeOverscan;
      const targetRows = visibleRows + 2 * safeOverscan;
      const didResize = term.cols !== targetCols || term.rows !== targetRows;

      if (prevOverscan !== safeOverscan || didResize) {
        subRowPxRef.current = 0;
        pendingTransformRebaseRef.current = null;
        pendingRebaseOverflowPxRef.current = 0;
        if (rebaseFallbackRafRef.current !== null) {
          window.cancelAnimationFrame(rebaseFallbackRafRef.current);
          rebaseFallbackRafRef.current = null;
        }
      }

      if (didResize) {
        try {
          // Suppress transient xterm onScroll events triggered by resize so altLocalViewportOffsetRef
          // and stickToBottomRef are never corrupted when toggling fullscreen or opening the keyboard.
          ignoreScrollUntilRef.current = performance.now() + 140;
          lastPaintedRowsRef.current = null;
          term.resize(targetCols, targetRows);
        } catch {
          // Ignore resize race
        }
      }

      const screenElNow = containerRef.current?.querySelector('.xterm-screen') as HTMLElement | null;
      // Only divide DOM `.xterm-screen` height by `term.rows` when rows/font/lineHeight did NOT
      // just change synchronously; immediately after `term.resize()`, DomRenderer still holds the
      // previous row count's height until the next frame, which would severely corrupt `translate3d`.
      if (!didResize && !fontSizeChanged && !lineHeightChanged && screenElNow && term.rows > 0) {
        const measuredH = screenElNow.getBoundingClientRect().height / term.rows;
        if (measuredH >= 4 && measuredH <= 48 && Math.abs(measuredH - estCellH) <= estCellH * 0.45) {
          actualCellHeightPxRef.current = measuredH;
        } else {
          actualCellHeightPxRef.current = estCellH;
        }
      } else {
        actualCellHeightPxRef.current = estCellH;
      }
      applySubRowTransform();

      // xterm.js only repositions .xterm-helper-textarea on cursor movement, not when fontSize/lineHeight shrinks.
      // Proactively keep the hidden IME textarea inside the live terminal bounds so it never protrudes below the
      // terminal or leaves the IME anchor stale after font/lineHeight shrink.
      const ta = term.textarea;
      if (ta) {
        const estScreenH = Math.max(0, targetRows * actualCellHeightPxRef.current);
        const curTop = Number.parseFloat(ta.style.top);
        const curH = Number.parseFloat(ta.style.height) || 0;
        if (Number.isFinite(curTop) && curTop + curH > estScreenH) {
          const nextH =
            curH > actualCellHeightPxRef.current
              ? actualCellHeightPxRef.current
              : Math.min(curH, estScreenH);
          const maxTop = Math.max(0, estScreenH - nextH);
          const cursorRow = Math.max(
            0,
            Math.min(Math.max(0, targetRows - 1), term.buffer.active.cursorY),
          );
          const alignedTop = Math.min(maxTop, cursorRow * actualCellHeightPxRef.current);
          ta.style.top = `${Math.max(0, alignedTop)}px`;
          if (nextH > 0 && Math.abs(nextH - curH) > 0.5) {
            ta.style.height = `${nextH}px`;
            ta.style.lineHeight = `${nextH}px`;
          }
        }
        const curLeft = Number.parseFloat(ta.style.left);
        const curW = Number.parseFloat(ta.style.width) || 0;
        const estCellW = Math.max(2.5, actualApplied * cellRatioRef.current);
        const estScreenW = Math.max(0, targetCols * estCellW);
        if (Number.isFinite(curLeft) && curLeft > 0 && curLeft + curW > estScreenW) {
          ta.style.left = `${Math.max(0, estScreenW - curW)}px`;
        }
      }
    },
    [applySubRowTransform],
  );

  const renderFrameToXtermRef = useRef<
    ((
      frame: PaneTerminalFrame,
      options?: {
        overrideFontSize?: number;
        overrideLineHeight?: number;
        overrideWrapCols?: number;
        overrideMaxRows?: number;
      },
    ) => void) | null
  >(null);

  const measureAndReport = useCallback(
    (frame: PaneTerminalFrame, allowOverflowNudge: boolean) => {
      const hostEl = containerRef.current;
      const term = termRef.current;
      if (
        disposedRef.current ||
        !hostEl ||
        !term ||
        frame.width <= 0 ||
        hostEl.clientWidth <= 0
      ) {
        return;
      }

      const screenEl = hostEl.querySelector('.xterm-screen');
      if (!screenEl) return;
      const screenRect = screenEl.getBoundingClientRect();
      const hostRect = hostEl.getBoundingClientRect();
      if (screenRect.width <= 0 || term.cols <= 0) return;

      clampHelperTextareaToScreen(term, screenEl);

      const appliedSize = appliedFontSizeRef.current || fontSizeRef.current;
      const appliedLh = appliedLineHeightRef.current || DEFAULT_LINE_HEIGHT;
      const cellW = screenRect.width / term.cols;
      if (cellW >= 2.0 && cellW <= 30 && appliedSize > 0) {
        const rawRatio = cellW / appliedSize;
        cellRatioRef.current = Math.max(MIN_CELL_RATIO, Math.min(MAX_CELL_RATIO, rawRatio));
      }

      const estCellH = Math.max(6, appliedSize * charHeightRatioRef.current * appliedLh);
      const measuredCellH = term.rows > 0 && screenRect.height > 0 ? screenRect.height / term.rows : 0;
      if (
        measuredCellH >= 4 &&
        measuredCellH <= 48 &&
        appliedSize > 0 &&
        appliedLh > 0 &&
        Math.abs(measuredCellH - estCellH) <= estCellH * 0.45
      ) {
        if (Math.abs(actualCellHeightPxRef.current - measuredCellH) >= 0.05) {
          actualCellHeightPxRef.current = measuredCellH;
          applySubRowTransform();
        }
        const rawHRatio = measuredCellH / (appliedSize * appliedLh);
        charHeightRatioRef.current = Math.max(
          MIN_CHAR_HEIGHT_RATIO,
          Math.min(MAX_CHAR_HEIGHT_RATIO, rawHRatio),
        );
      }
      resetMobileContainerScroll();

      // Mobile exact-viewport vertical calibration (works both with keyboard closed AND open):
      // 1) Eliminates 1px DPR overflow if xterm cell height quantized slightly taller than estimated,
      // 2) Fine-tunes lineHeight (up to MOBILE_SLICE_MAX_LINE_HEIGHT) so full-screen alt-screen rows
      //    fill the exact terminal height between top bar and bottom composer with zero bottom gap,
      // 3) Locks converged lineHeight in lockedMobileFitRef keyed on (hostHeight, fontSize, mobileWrap)
      //    so subsequent live frames NEVER oscillate.
      const targetFontSize = fontAutoFitRef.current
        ? defaultFontSizeRef.current
        : fontSizeRef.current;
      const shouldMobileExactFit =
        disableAutoShrinkRef.current &&
        frame.alternateOn &&
        hostEl.clientHeight >= 120 &&
        !selectModeRef.current;

      if (allowOverflowNudge && shouldMobileExactFit) {
        const xtermEl = hostEl.querySelector('.xterm') as HTMLElement | null;
        const xtermCs = xtermEl ? window.getComputedStyle(xtermEl) : null;
        const xtermPadY = xtermCs
          ? (parseFloat(xtermCs.paddingTop) || 0) + (parseFloat(xtermCs.paddingBottom) || 0)
          : 8;
        const availMobileH = Math.max(80, hostEl.clientHeight - xtermPadY);
        const viewportElNow = hostEl.querySelector('.xterm-viewport') as HTMLElement | null;
        const overscanNow = activeOverscanRowsRef.current;
        const visibleRowsNow = Math.max(1, term.rows - 2 * overscanNow);
        const visibleScreenH =
          measuredCellH > 0 ? visibleRowsNow * measuredCellH : screenRect.height;
        const overflowsBottomMobile =
          term.buffer.active.baseY > 0 ||
          visibleScreenH > availMobileH + 0.5 ||
          hostEl.scrollHeight > hostEl.clientHeight + 1 ||
          (overscanNow === 0 &&
            Boolean(viewportElNow && viewportElNow.scrollHeight > viewportElNow.clientHeight + 1));
        const droppedRowAfterExpand =
          prevMobileFitRowsRef.current > 0 &&
          visibleRowsNow < prevMobileFitRowsRef.current &&
          appliedLh > DEFAULT_LINE_HEIGHT + 0.01;
        const bottomGapPx = availMobileH - visibleScreenH;

        if (
          (overflowsBottomMobile || droppedRowAfterExpand) &&
          verifyPassCountRef.current < MAX_VERIFY_PASSES
        ) {
          verifyPassCountRef.current += 1;
          const prevFailed = maxFailedMobileLhRef.current;
          if (!prevFailed || Math.abs(prevFailed.fontSize - appliedSize) >= 0.05 || appliedLh < prevFailed.lh) {
            maxFailedMobileLhRef.current = { fontSize: appliedSize, lh: appliedLh };
          }
          const nextLh = Math.max(
            MOBILE_SLICE_MIN_LINE_HEIGHT,
            Math.round((appliedLh - 0.02) * 100) / 100,
          );
          if (nextLh < appliedLh - 0.01) {
            lockedMobileFitRef.current = {
              hostHeight: hostEl.clientHeight,
              fontSize: appliedSize,
              lineHeight: nextLh,
              mobileWrap: mobileWrapRef.current,
            };
            if (renderFrameToXtermRef.current) {
              renderFrameToXtermRef.current(frame, {
                overrideFontSize: appliedSize,
                overrideLineHeight: nextLh,
              });
            } else {
              applyFontAndResize(
                term,
                fitRef.current,
                frame,
                appliedSize,
                nextLh,
                undefined,
                undefined,
                undefined,
                overscanNow,
              );
            }
            return;
          }
        } else if (
          !overflowsBottomMobile &&
          bottomGapPx > 6 &&
          lastVisualRowsRef.current >= visibleRowsNow &&
          measuredCellH > 4 &&
          verifyPassCountRef.current < MAX_VERIFY_PASSES
        ) {
          const failedAtSize = maxFailedMobileLhRef.current;
          const lhCeiling =
            failedAtSize && Math.abs(failedAtSize.fontSize - appliedSize) < 0.05
              ? Math.min(MOBILE_SLICE_MAX_LINE_HEIGHT, Math.round((failedAtSize.lh - 0.02) * 100) / 100)
              : MOBILE_SLICE_MAX_LINE_HEIGHT;
          if (appliedLh < lhCeiling - 0.015) {
            const baseCellH = measuredCellH / appliedLh;
            const targetCellH = (availMobileH - 2) / Math.max(1, visibleRowsNow);
            const expandedLh = Math.max(
              MOBILE_SLICE_MIN_LINE_HEIGHT,
              Math.min(lhCeiling, Math.floor((targetCellH / Math.max(1, baseCellH)) * 100) / 100),
            );
            if (expandedLh > appliedLh + 0.015) {
              verifyPassCountRef.current += 1;
              prevMobileFitRowsRef.current = visibleRowsNow;
              lockedMobileFitRef.current = {
                hostHeight: hostEl.clientHeight,
                fontSize: appliedSize,
                lineHeight: expandedLh,
                mobileWrap: mobileWrapRef.current,
              };
              if (renderFrameToXtermRef.current) {
                renderFrameToXtermRef.current(frame, {
                  overrideFontSize: appliedSize,
                  overrideLineHeight: expandedLh,
                });
              } else {
                applyFontAndResize(
                  term,
                  fitRef.current,
                  frame,
                  appliedSize,
                  expandedLh,
                  undefined,
                  undefined,
                  undefined,
                  overscanNow,
                );
              }
              return;
            }
          }
        }

        // Converged cleanly: lock so subsequent live frames NEVER oscillate
        prevMobileFitRowsRef.current = visibleRowsNow;
        lockedMobileFitRef.current = {
          hostHeight: hostEl.clientHeight,
          fontSize: appliedSize,
          lineHeight: appliedLh,
          mobileWrap: mobileWrapRef.current,
        };
      }

      // Post-render safety check: guarantee ZERO right-edge truncation & ZERO bottom-row clipping
      const canNudgeLayout =
        allowOverflowNudge &&
        !selectModeRef.current &&
        !clipboardCtrlRef.current?.isPointerSelecting();
      const isMobileLayout = disableAutoShrinkRef.current;
      const isMobileWrapActive = isMobileLayout && mobileWrapRef.current;
      const xtermElNow = hostEl.querySelector('.xterm') as HTMLElement | null;
      const xtermCsNow = xtermElNow ? window.getComputedStyle(xtermElNow) : null;
      const xtermPadXNow = xtermCsNow
        ? (parseFloat(xtermCsNow.paddingLeft) || 0) + (parseFloat(xtermCsNow.paddingRight) || 0)
        : 12;
      const xtermPadYNow = xtermCsNow
        ? (parseFloat(xtermCsNow.paddingTop) || 0) + (parseFloat(xtermCsNow.paddingBottom) || 0)
        : isMobileLayout
          ? 8
          : 5;
      const desktopScrollbarReservePx =
        !isMobileLayout && (!frame.alternateOn || term.buffer.active.baseY > 0)
          ? DESKTOP_SCROLLBAR_CHROME_PX
          : 0;
      const rightMarginGuardPx = isMobileLayout
        ? 2
        : Math.max(RIGHT_EDGE_GUARD_PX, desktopScrollbarReservePx > 0 ? desktopScrollbarReservePx + 2 : 0);
      const maxAllowedScreenWidth = Math.max(
        120,
        isMobileLayout
          ? hostEl.clientWidth - Math.max(xtermPadXNow, MOBILE_RIGHT_EDGE_GUARD_PX)
          : hostEl.clientWidth - xtermPadXNow - desktopScrollbarReservePx - 1,
      );
      const renderedCols = activeWrapColsRef.current ?? frame.width;
      const contentWidthPx = renderedCols * cellW;
      const overflowsRight =
        contentWidthPx > maxAllowedScreenWidth + 0.5 ||
        (term.cols <= renderedCols && screenRect.width > maxAllowedScreenWidth + 0.5) ||
        (hostRect.width > 0 && screenRect.right > hostRect.right - rightMarginGuardPx + 0.5) ||
        (!isMobileLayout && hostEl.scrollWidth > hostEl.clientWidth + 1);
      const rowsContainerNow = hostEl.querySelector('.xterm-rows');
      const lastRowElNow = rowsContainerNow?.lastElementChild as HTMLElement | null;
      const lastRowRectNow = lastRowElNow?.getBoundingClientRect() ?? null;
      const desktopAvailScreenH = Math.max(
        80,
        hostEl.clientHeight - Math.max(xtermPadYNow + 1, DESKTOP_VERTICAL_CHROME_PX),
      );
      const clipsBottomDomDesktop =
        !isMobileLayout &&
        frame.alternateOn &&
        frame.height > 0 &&
        hostEl.clientHeight >= 120 &&
        (term.buffer.active.baseY > 0 ||
          (lastRowRectNow !== null && lastRowRectNow.bottom > hostRect.bottom - 0.5) ||
          screenRect.bottom > hostRect.bottom - 0.5 ||
          screenRect.height > hostEl.clientHeight - xtermPadYNow + 0.5 ||
          hostEl.scrollHeight > hostEl.clientHeight + 1);
      const overflowsBottomDesktop =
        !isMobileLayout &&
        shouldAutoFitWidthRef.current &&
        frame.alternateOn &&
        frame.height > 0 &&
        hostEl.clientHeight >= 180 &&
        (clipsBottomDomDesktop ||
          screenRect.height > desktopAvailScreenH + 0.5 ||
          term.rows < frame.height);
      const canWrapTighten =
        (!isMobileLayout && !shouldAutoFitWidthRef.current) || isMobileWrapActive;
      const minWrapCols = isMobileLayout ? MIN_MOBILE_WRAP_COLS : MIN_DESKTOP_WRAP_COLS;

      if (
        canNudgeLayout &&
        shouldAutoFitWidthRef.current &&
        (overflowsRight || overflowsBottomDesktop) &&
        (appliedSize > AUTO_FIT_MIN_FONT_SIZE || appliedLh > DESKTOP_MIN_LINE_HEIGHT + 0.015) &&
        verifyPassCountRef.current < MAX_VERIFY_PASSES
      ) {
        verifyPassCountRef.current += 1;
        const calibrated = computeDesktopAutoFit(
          frame.width,
          frame.height,
          frame.alternateOn,
          targetFontSize,
          hostEl.clientWidth,
          hostEl.clientHeight,
          cellRatioRef.current,
          charHeightRatioRef.current,
        );
        let nudgedFont = calibrated.fontSize;
        let nudgedLh = calibrated.lineHeight;
        if (overflowsRight) {
          nudgedFont = Math.max(
            AUTO_FIT_MIN_FONT_SIZE,
            Math.min(nudgedFont, Math.round((appliedSize - 0.5) * 2) / 2),
          );
        } else if (overflowsBottomDesktop) {
          if (nudgedFont >= appliedSize - 0.05 && nudgedLh >= appliedLh - 0.015) {
            if (appliedLh > DESKTOP_MIN_LINE_HEIGHT + 0.02) {
              nudgedFont = appliedSize;
              nudgedLh = Math.max(DESKTOP_MIN_LINE_HEIGHT, Math.round((appliedLh - 0.04) * 100) / 100);
            } else {
              nudgedFont = Math.max(AUTO_FIT_MIN_FONT_SIZE, Math.round((appliedSize - 0.5) * 2) / 2);
              nudgedLh = DESKTOP_MIN_LINE_HEIGHT;
            }
          }
        }
        if (nudgedFont < appliedSize - 0.05 || nudgedLh < appliedLh - 0.015) {
          lockedMaxFontRef.current = {
            frameWidth: frame.width,
            frameHeight: frame.height,
            hostWidth: hostEl.clientWidth,
            hostHeight: hostEl.clientHeight,
            prefFontSize: targetFontSize,
            maxFontSize: nudgedFont,
            maxLineHeight: nudgedLh,
          };
          if ((frame.alternateOn || stickToBottomRef.current) && renderFrameToXtermRef.current) {
            renderFrameToXtermRef.current(frame, {
              overrideFontSize: nudgedFont,
              overrideLineHeight: nudgedLh,
            });
          } else {
            applyFontAndResize(term, fitRef.current, frame, nudgedFont, nudgedLh);
            if (verifyRafRef.current !== null) {
              window.cancelAnimationFrame(verifyRafRef.current);
            }
            verifyRafRef.current = window.requestAnimationFrame(() => {
              verifyRafRef.current = null;
              if (!disposedRef.current && lastFrameRef.current) {
                measureAndReport(lastFrameRef.current, true);
              }
            });
          }
          return;
        }
      }

      // Desktop manual zoom / wrap mode (and auto-fit min-font fallback):
      // NEVER shrink manual fontSize; tighten wrap columns and/or clamp rendered viewport rows
      // strictly inside `hostEl.clientHeight` so the bottom-most row (`? for shortcuts` / `>`)
      // is 100% visible with zero pixel clipping and `baseY === 0`.
      const needWrapNudge = canWrapTighten && overflowsRight && term.cols > minWrapCols;
      const needDesktopRowClamp =
        clipsBottomDomDesktop && (term.rows > 5 || term.buffer.active.baseY > 0);
      if (
        canNudgeLayout &&
        (needWrapNudge || needDesktopRowClamp) &&
        verifyPassCountRef.current < MAX_VERIFY_PASSES
      ) {
        let nudgedCols: number | undefined;
        if (needWrapNudge) {
          const maxFitCols = Math.max(
            minWrapCols,
            Math.floor((maxAllowedScreenWidth - (isMobileLayout ? 0.5 : 2)) / Math.max(2.5, cellW)),
          );
          const candidateCols = Math.min(maxFitCols, term.cols - 1);
          if (candidateCols >= minWrapCols && candidateCols < term.cols) {
            nudgedCols = candidateCols;
            lockedWrapColsRef.current = {
              frameWidth: frame.width,
              hostWidth: hostEl.clientWidth,
              fontSize: appliedSize,
              maxCols: candidateCols,
              cellW,
            };
          }
        }
        let nudgedRows: number | undefined;
        if (needDesktopRowClamp) {
          const actualRowH =
            lastRowRectNow && lastRowRectNow.height >= 4
              ? lastRowRectNow.height
              : measuredCellH >= 4
                ? measuredCellH
                : estCellH;
          const exactAvailH = Math.max(40, hostEl.clientHeight - xtermPadYNow - 1);
          const fitRowsByDom = Math.max(5, Math.floor(exactAvailH / Math.max(4, actualRowH)));
          const candidateRows =
            term.rows > 5 && (fitRowsByDom >= term.rows ? term.buffer.active.baseY === 0 : true)
              ? Math.max(5, Math.min(fitRowsByDom, term.rows - 1))
              : fitRowsByDom;
          if (candidateRows < term.rows || term.buffer.active.baseY > 0) {
            nudgedRows = candidateRows;
            lockedMaxDesktopRowsRef.current = {
              frameWidth: frame.width,
              frameHeight: frame.height,
              hostHeight: hostEl.clientHeight,
              fontSize: appliedSize,
              lineHeight: appliedLh,
              maxRows: candidateRows,
            };
          }
        }
        if (nudgedCols !== undefined || nudgedRows !== undefined) {
          verifyPassCountRef.current += 1;
          if (renderFrameToXtermRef.current && (frame.alternateOn || stickToBottomRef.current)) {
            renderFrameToXtermRef.current(frame, {
              ...(nudgedCols !== undefined ? { overrideWrapCols: nudgedCols } : {}),
              ...(nudgedRows !== undefined ? { overrideMaxRows: nudgedRows } : {}),
            });
          } else {
            applyFontAndResize(
              term,
              fitRef.current,
              frame,
              appliedSize,
              appliedLh,
              undefined,
              nudgedCols,
              undefined,
              0,
              nudgedRows ?? null,
            );
          }
          return;
        }
      }

      // Mobile wrap upward recalibration: if actual measured cellW (e.g. after webfont loads or
      // narrower cell ratio than initial DEFAULT_CELL_RATIO) fits MORE columns cleanly inside the
      // viewport, expand up to exact edge-to-edge width without ever oscillating past lockedWrapColsRef.
      if (
        canNudgeLayout &&
        isMobileWrapActive &&
        !overflowsRight &&
        term.cols < frame.width &&
        (frame.alternateOn || stickToBottomRef.current) &&
        verifyPassCountRef.current < MAX_VERIFY_PASSES
      ) {
        const exactFitCols = Math.max(
          minWrapCols,
          Math.min(frame.width, Math.floor((maxAllowedScreenWidth - 0.5) / Math.max(2.5, cellW))),
        );
        const wLock = lockedWrapColsRef.current;
        const lockMatches =
          wLock !== null &&
          wLock.frameWidth === frame.width &&
          Math.abs(wLock.fontSize - appliedSize) < 0.05 &&
          Math.abs(wLock.hostWidth - hostEl.clientWidth) < 4 &&
          Math.abs(wLock.cellW - cellW) <= 0.08;
        const targetExpandCols = lockMatches ? Math.min(exactFitCols, wLock.maxCols) : exactFitCols;
        if (targetExpandCols > term.cols) {
          verifyPassCountRef.current += 1;
          if (renderFrameToXtermRef.current) {
            renderFrameToXtermRef.current(frame, {
              overrideWrapCols: targetExpandCols,
            });
          }
          return;
        }
      }

      // Always report preferred-font width so PaneWorkspace knows whether side-docking fits without squeezing
      const prefFontSize = targetFontSize;
      const exactPrefWidthPx =
        Math.ceil(frame.width * (prefFontSize * cellRatioRef.current)) +
        PREFERRED_CONTENT_CHROME_PX;

      const widthCb = onMeasureContentWidthRef.current;
      if (
        widthCb &&
        (lastReportedWidthRef.current === null ||
          Math.abs(exactPrefWidthPx - lastReportedWidthRef.current) >= 4)
      ) {
        lastReportedWidthRef.current = exactPrefWidthPx;
        widthCb(exactPrefWidthPx);
      }

      // Report exact snug height for alt-screen TUI panes using actual measured toolbar & xterm padding
      // (+6px for outer border & subpixel safety cushion so FitAddon never floors 1 row short).
      // When Desktop auto-fit had to shrink font/lineHeight vertically (height-constrained, not width-constrained),
      // report the height needed at width-fitted font & DEFAULT_LINE_HEIGHT so PaneWorkspace never locks
      // the card at a shrunken snug height when the window or top banner later expands.
      const sizeCb = onMeasureContentSizeRef.current;
      if (sizeCb && screenRect.height > 0) {
        const cellH = term.rows > 0 ? screenRect.height / term.rows : 0;
        const visualRowsForHeight =
          activeWrapColsRef.current !== null
            ? Math.max(frame.height, lastVisualRowsRef.current || frame.height)
            : frame.height;
        let fullRowsHeight =
          frame.alternateOn && visualRowsForHeight > 0 && cellH > 4
            ? visualRowsForHeight * cellH
            : screenRect.height;
        if (
          !isMobileLayout &&
          shouldAutoFitWidthRef.current &&
          frame.alternateOn &&
          visualRowsForHeight > 0
        ) {
          const widthOnlyFont = computeAutoFitFontSize(
            frame.width,
            prefFontSize,
            hostEl.clientWidth,
            cellRatioRef.current,
            !frame.alternateOn,
          );
          if (appliedSize < widthOnlyFont - 0.1 || appliedLh < DEFAULT_LINE_HEIGHT - 0.02) {
            const unconstrainedRowH = Math.max(
              cellH,
              widthOnlyFont * charHeightRatioRef.current * DEFAULT_LINE_HEIGHT,
            );
            fullRowsHeight = Math.max(fullRowsHeight, visualRowsForHeight * unconstrainedRowH);
          }
        }
        const toolbarH = toolbarRef.current?.offsetHeight ?? 33;
        const xtermPadY = xtermPadYNow;
        const snugHeightPx = toolbarH + Math.ceil(fullRowsHeight) + Math.ceil(xtermPadY) + 4;
        const prev = lastReportedSizeRef.current;
        const changed =
          !prev ||
          prev.alternateOn !== Boolean(frame.alternateOn) ||
          Math.abs(prev.widthPx - exactPrefWidthPx) >= 4 ||
          Math.abs(prev.heightPx - snugHeightPx) >= 4;
        if (changed) {
          const nextSize: SinglePaneContentSize = {
            widthPx: exactPrefWidthPx,
            heightPx: snugHeightPx,
            alternateOn: Boolean(frame.alternateOn),
          };
          lastReportedSizeRef.current = nextSize;
          sizeCb(nextSize);
        }
      }
    },
    [applyFontAndResize],
  );

  const scheduleMeasureAndVerify = useCallback(
    (frame: PaneTerminalFrame, allowOverflowNudge: boolean) => {
      if (verifyRafRef.current !== null) {
        window.cancelAnimationFrame(verifyRafRef.current);
      }
      verifyRafRef.current = window.requestAnimationFrame(() => {
        verifyRafRef.current = null;
        if (disposedRef.current) return;
        measureAndReport(frame, allowOverflowNudge);
      });
    },
    [measureAndReport],
  );

  const renderFrameToXterm = useCallback(
    (
      frame: PaneTerminalFrame,
      options?: {
        overrideFontSize?: number;
        overrideLineHeight?: number;
        overrideWrapCols?: number;
        overrideMaxRows?: number;
      },
    ) => {
      const term = termRef.current;
      const fit = fitRef.current;
      const hostEl = containerRef.current;
      if (!term) return;
      cancelScheduledAltSliceDraw();

      const hostWidth = hostEl?.clientWidth ?? 0;
      const hostHeight = hostEl?.clientHeight ?? 0;
      const prefFontSize = fontAutoFitRef.current
        ? defaultFontSizeRef.current
        : fontSizeRef.current;

      const screenLines = splitCaptureLines(frame.screenAnsi);
      const historyLines = frame.alternateOn ? [] : historyLinesRef.current;

      let visibleScreenLines: string[];
      if (frame.alternateOn) {
        visibleScreenLines =
          disableAutoShrinkRef.current && screenLines.length >= 12
            ? trimMobileTuiFooterLines(screenLines, frame.cursorY)
            : screenLines;
      } else {
        // Trim trailing empty blank rows below both the last non-empty row and the cursor
        // so short outputs in tall tmux panes stay cleanly visible instead of pushing off-screen
        let lastNonEmpty = -1;
        for (let i = screenLines.length - 1; i >= 0; i--) {
          if (hasVisibleText(screenLines[i])) {
            lastNonEmpty = i;
            break;
          }
        }
        const effectiveScreenLen = Math.min(
          screenLines.length,
          Math.max(lastNonEmpty, frame.cursorY, 0) + 1,
        );
        visibleScreenLines = screenLines.slice(0, effectiveScreenLen);
      }

      const effectiveRowCount =
        frame.alternateOn && disableAutoShrinkRef.current && visibleScreenLines.length > 0
          ? Math.max(5, visibleScreenLines.length)
          : frame.height;
      const hasExplicitLayoutOverride =
        options?.overrideFontSize !== undefined ||
        options?.overrideLineHeight !== undefined ||
        options?.overrideWrapCols !== undefined ||
        options?.overrideMaxRows !== undefined;
      const activelyScrolling =
        isTouchDraggingRef.current ||
        isMomentumActiveRef.current ||
        performance.now() < activeScrollUntilRef.current;

      if (!hasExplicitLayoutOverride) {
        const prevCtx = lastFitContextRef.current;
        // Key frameHeight on raw `frame.height` (never transient `trimMobileTuiFooterLines`
        // length) so 1-row footer jitter never resets `lockedMobileFitRef` mid-scroll.
        const contextChanged =
          !prevCtx ||
          prevCtx.frameWidth !== frame.width ||
          prevCtx.frameHeight !== frame.height ||
          prevCtx.prefFontSize !== prefFontSize ||
          prevCtx.mobileWrap !== mobileWrapRef.current ||
          Math.abs(prevCtx.hostWidth - hostWidth) >= 4 ||
          Math.abs(prevCtx.hostHeight - hostHeight) >= 4;
        if (contextChanged) {
          const mobileGeometryChanged =
            !prevCtx ||
            prevCtx.frameWidth !== frame.width ||
            prevCtx.frameHeight !== frame.height ||
            prevCtx.prefFontSize !== prefFontSize ||
            prevCtx.mobileWrap !== mobileWrapRef.current ||
            Math.abs(prevCtx.hostHeight - hostHeight) >= 4;
          lastFitContextRef.current = {
            frameWidth: frame.width,
            frameHeight: frame.height,
            hostWidth,
            hostHeight,
            prefFontSize,
            mobileWrap: mobileWrapRef.current,
          };
          verifyPassCountRef.current = 0;
          prevMobileFitRowsRef.current = 0;
          maxFailedMobileLhRef.current = null;
          lockedMaxFontRef.current = null;
          lockedWrapColsRef.current = null;
          lockedMaxDesktopRowsRef.current = null;
          if (
            !prevCtx ||
            Math.abs(prevCtx.hostWidth - hostWidth) >= 4 ||
            Math.abs(prevCtx.hostHeight - hostHeight) >= 4
          ) {
            lastPaintedRowsRef.current = null;
          }
          if (mobileGeometryChanged && !activelyScrolling) {
            lockedMobileFitRef.current = null;
          } else if (
            lockedMobileFitRef.current &&
            (lockedMobileFitRef.current.mobileWrap !== mobileWrapRef.current ||
              Math.abs(lockedMobileFitRef.current.fontSize - prefFontSize) >= 0.05 ||
              Math.abs(lockedMobileFitRef.current.hostHeight - hostHeight) >= 4)
          ) {
            lockedMobileFitRef.current = null;
          }
        }
      } else {
        lastPaintedRowsRef.current = null;
      }

      let nextFontSize = prefFontSize;
      let nextLineHeight = DEFAULT_LINE_HEIGHT;

      if (options?.overrideFontSize !== undefined || options?.overrideLineHeight !== undefined) {
        nextFontSize = options?.overrideFontSize ?? appliedFontSizeRef.current ?? prefFontSize;
        nextLineHeight = options?.overrideLineHeight ?? appliedLineHeightRef.current ?? DEFAULT_LINE_HEIGHT;
      } else if (disableAutoShrinkRef.current) {
        if (hostHeight >= 120) {
          const mLock = lockedMobileFitRef.current;
          if (
            mLock &&
            mLock.mobileWrap === mobileWrapRef.current &&
            Math.abs(mLock.fontSize - nextFontSize) < 0.05 &&
            Math.abs(mLock.hostHeight - hostHeight) < 4
          ) {
            nextLineHeight = mLock.lineHeight;
          } else if (frame.alternateOn) {
            nextLineHeight = computeMobileExactViewportLineHeight(
              nextFontSize,
              hostHeight,
              charHeightRatioRef.current,
            );
          }
        }
      } else if (shouldAutoFitWidthRef.current) {
        const fitted = computeDesktopAutoFit(
          frame.width,
          frame.height,
          frame.alternateOn,
          prefFontSize,
          hostWidth,
          hostHeight,
          cellRatioRef.current,
          charHeightRatioRef.current,
        );
        nextFontSize = fitted.fontSize;
        nextLineHeight = fitted.lineHeight;
        const lock = lockedMaxFontRef.current;
        if (
          lock &&
          lock.frameWidth === frame.width &&
          lock.frameHeight === frame.height &&
          lock.prefFontSize === prefFontSize &&
          Math.abs(lock.hostWidth - hostWidth) < 4 &&
          Math.abs(lock.hostHeight - hostHeight) < 4
        ) {
          if (lock.maxFontSize < nextFontSize) {
            nextFontSize = lock.maxFontSize;
            nextLineHeight = lock.maxLineHeight;
          } else if (Math.abs(lock.maxFontSize - nextFontSize) < 0.05) {
            nextLineHeight = Math.min(nextLineHeight, lock.maxLineHeight);
          }
        }
      }

      const shouldViewportWrap =
        (!disableAutoShrinkRef.current && !shouldAutoFitWidthRef.current) ||
        (disableAutoShrinkRef.current && mobileWrapRef.current);
      const minWrapCols = disableAutoShrinkRef.current
        ? MIN_MOBILE_WRAP_COLS
        : MIN_DESKTOP_WRAP_COLS;
      let wrapCols: number | null = null;
      if (typeof options?.overrideWrapCols === 'number' && options.overrideWrapCols < frame.width) {
        wrapCols = Math.max(minWrapCols, Math.floor(options.overrideWrapCols));
      } else if (shouldViewportWrap && hostWidth > 0) {
        let fitCols = computeViewportFitCols(
          hostWidth,
          nextFontSize,
          cellRatioRef.current,
          disableAutoShrinkRef.current,
          !frame.alternateOn,
        );
        const wLock = lockedWrapColsRef.current;
        const estCellWNow = nextFontSize * cellRatioRef.current;
        if (
          wLock &&
          wLock.frameWidth === frame.width &&
          Math.abs(wLock.fontSize - nextFontSize) < 0.05 &&
          Math.abs(wLock.hostWidth - hostWidth) < 4 &&
          estCellWNow >= wLock.cellW - 0.08
        ) {
          fitCols = Math.min(fitCols, wLock.maxCols);
        }
        if (fitCols < frame.width) {
          wrapCols = fitCols;
        }
      }

      // Snapshot active desktop selection BEFORE resize / `\x1b[3J` so xterm.js `trimStart(baseY)`
      // never shifts the blue selection highlight upward on live timer/output frame redraws.
      if (
        pendingWritesRef.current === 0 &&
        !selectModeRef.current &&
        !clipboardCtrlRef.current?.isPointerSelecting() &&
        term.hasSelection()
      ) {
        const selPos = term.getSelectionPosition();
        if (selPos) {
          const buf = term.buffer.active;
          const sY = Math.min(selPos.start.y, selPos.end.y);
          const eY = Math.max(selPos.start.y, selPos.end.y);
          let anchorRowText = '';
          let anchorOffset = 0;
          for (let y = sY; y <= eY && y < buf.length; y++) {
            const text = buf.getLine(y)?.translateToString(true).trim() ?? '';
            if (text.length > 0) {
              anchorRowText = text;
              anchorOffset = y - sY;
              break;
            }
          }
          activeSavedSelectionRef.current = {
            pos: {
              start: { x: selPos.start.x, y: selPos.start.y },
              end: { x: selPos.end.x, y: selPos.end.y },
            },
            cols: term.cols,
            totalLines: buf.length,
            anchorRowText,
            anchorOffset,
            mutationSeq: selectionMutationSeqRef.current,
          };
        }
      }

      // Infer cursor shape from raw untrimmed screenLines and keep inactive cursor style aligned
      // so unfocused INSERT panes still render a vertical bar instead of an outline square block.
      const nextCursorStyle = inferTerminalCursorStyle(screenLines);
      const nextInactiveCursorStyle = nextCursorStyle === 'block' ? 'outline' : nextCursorStyle;
      if (term.options.cursorStyle !== nextCursorStyle) {
        term.options.cursorStyle = nextCursorStyle;
      }
      if (term.options.cursorInactiveStyle !== nextInactiveCursorStyle) {
        term.options.cursorInactiveStyle = nextInactiveCursorStyle;
      }

      if (frame.alternateOn) {
        // Unified alt-screen scrollback stitching (`AltScrollStitcher`): separates fixed top/bottom
        // chrome from scrollable body, anchors viewport by `(lineId, subRow)`, and memoizes per-line
        // width wrapping. Mobile uses `'inline'` + symmetric 6-row GPU overscan for 120Hz pixel-glued
        // webpage-like dragging; desktop uses `'pinned'` so the bottom input box stays rock-solid.
        const stitcher = stitcherRef.current;
        const ingest = stitcher.ingestFrame({
          paneKey: paneKeyRef.current,
          width: frame.width,
          height: frame.height,
          lines: visibleScreenLines,
          cursorX: frame.cursorX,
          cursorY: frame.cursorY,
          cursorVisible: frame.cursorVisible,
          alternateOn: true,
        });
        if (ingest.outcome === 'scrolled_down') {
          if (inFlightRemoteWheelRef.current?.dir === 'down') {
            inFlightRemoteWheelRef.current = null;
          }
          if (
            ingest.appendedLines > 0 &&
            performance.now() - lastLiveBottomDownProbeAtRef.current < 1000
          ) {
            lastRemoteScrolledDownRevealAtRef.current = performance.now();
          }
          liveBottomDownProbeCountRef.current = 0;
        } else if (ingest.outcome === 'scrolled_up') {
          if (inFlightRemoteWheelRef.current?.dir === 'up') {
            inFlightRemoteWheelRef.current = null;
          }
          liveBottomDownProbeCountRef.current = 0;
        } else if (ingest.outcome === 'reset') {
          inFlightRemoteWheelRef.current = null;
          liveBottomDownProbeCountRef.current = 0;
        }
        const altChromeMode: AltScrollChromeMode = disableAutoShrinkRef.current ? 'inline' : 'pinned';

        const probeVisibleRows = Math.max(
          5,
          visibleAltRowsRef.current || term.rows - 2 * activeOverscanRowsRef.current || frame.height || effectiveRowCount,
        );
        let vp = stitcher.renderViewport({
          viewportRows: probeVisibleRows,
          wrapCols,
          chromeMode: altChromeMode,
          prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
        });
        const totalStitchedVisualRows = vp.totalScrollableRows + vp.topChromeRows + vp.bottomChromeRows;
        // Keep wrapped desktop viewport height stable when dynamic local sticky top headers
        // transition 0 <-> 2 rows while scrolled, so `term.resize()` never flickers mid-scroll.
        const stableWrappedVisualRows = vp.isAtLiveBottom
          ? totalStitchedVisualRows
          : Math.max(
              lastVisualRowsRef.current || frame.height,
              vp.totalScrollableRows + vp.bottomChromeRows,
            );
        // Always enable symmetric overscan on mobile inline alt-screen panes so short split panes
        // (e.g. 106x18) never toggle overscan / trigger a mid-swipe resize once remote history loads.
        const desiredOverscan =
          disableAutoShrinkRef.current && altChromeMode === 'inline'
            ? ALT_OVERSCAN_ROWS
            : 0;

        let maxDesktopRowsCap: number | null = null;
        if (!disableAutoShrinkRef.current) {
          if (typeof options?.overrideMaxRows === 'number' && options.overrideMaxRows >= 5) {
            maxDesktopRowsCap = Math.floor(options.overrideMaxRows);
          } else {
            const rLock = lockedMaxDesktopRowsRef.current;
            if (
              rLock &&
              rLock.frameWidth === frame.width &&
              rLock.frameHeight === frame.height &&
              Math.abs(rLock.hostHeight - hostHeight) < 2 &&
              Math.abs(rLock.fontSize - nextFontSize) < 0.05 &&
              Math.abs(rLock.lineHeight - nextLineHeight) < 0.015
            ) {
              maxDesktopRowsCap = rLock.maxRows;
            } else if (rLock && Math.abs(rLock.hostHeight - hostHeight) >= 2) {
              lockedMaxDesktopRowsRef.current = null;
            }
          }
        }

        activeWrapColsRef.current = wrapCols;
        setActiveWrapCols((prev) => (prev === wrapCols ? prev : wrapCols));
        applyFontAndResize(
          term,
          fit,
          frame,
          nextFontSize,
          nextLineHeight,
          Math.max(5, frame.height || effectiveRowCount),
          wrapCols,
          wrapCols !== null ? stableWrappedVisualRows : undefined,
          desiredOverscan,
          maxDesktopRowsCap,
        );

        const rawOverscan = activeOverscanRowsRef.current;
        const rows = Math.max(1, term.rows);
        const cols = Math.max(1, term.cols);
        const overscan = rawOverscan > 0 && rows > 2 * rawOverscan ? rawOverscan : 0;
        if (overscan !== rawOverscan) {
          activeOverscanRowsRef.current = overscan;
          resetOverscanTransform();
        }
        const visibleRows = Math.max(
          1,
          overscan > 0
            ? rows - 2 * overscan
            : Math.min(rows, Math.max(1, visibleAltRowsRef.current || rows)),
        );

        // When user explicitly scrolled UP past the cached top wall and newly prepended older lines
        // just arrived from remote, glide into those lines cleanly (while background edge prefetches
        // keep `pendingRemoteScrollUpRef === null` so `anchorLineId` stays frozen with 0 jump!).
        if (ingest.outcome === 'reset') {
          cancelAllMomentumRef.current?.();
          if (!remoteBottomSyncActiveRef.current) {
            cancelRemoteBottomSyncRef.current?.();
          }
          cancelPendingRemoteWheelRef.current?.();
          resetScrollControlStateRef.current?.();
          inFlightRemoteWheelRef.current = null;
          pendingRemoteScrollUpRef.current = null;
          lastPaintedRowsRef.current = null;
          lastRemoteScrolledDownRevealAtRef.current = -Infinity;
          resetOverscanTransform();
        }
        const pendingUp = pendingRemoteScrollUpRef.current;
        if (pendingUp && performance.now() - pendingUp.at >= PENDING_REMOTE_SCROLL_UP_TTL_MS) {
          pendingRemoteScrollUpRef.current = null;
        } else if (
          pendingUp &&
          pendingUp.rows > 0 &&
          ingest.outcome === 'scrolled_up' &&
          ingest.prependedLines > 0
        ) {
          const step = stitcher.scrollByVisualRows(pendingUp.rows, {
            viewportRows: visibleRows,
            wrapCols,
            chromeMode: altChromeMode,
            prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
            overscanRows: overscan,
          });
          vp = step.viewport;
          const left = pendingUp.rows - Math.abs(step.consumedRows);
          pendingRemoteScrollUpRef.current =
            left > 0 ? { rows: left, at: pendingUp.at } : null;
        } else if (
          visibleRows !== probeVisibleRows ||
          overscan !== vp.overscanRows ||
          vp.lines.length > rows
        ) {
          vp = stitcher.renderViewport({
            viewportRows: visibleRows,
            wrapCols,
            chromeMode: altChromeMode,
            prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
            overscanRows: overscan,
          });
        }

        // Keep `lastVisualRowsRef` scoped to ~1 screen at live bottom so stitching history or
        // toggling a dynamic scrolled-up sticky prompt header (0 <-> 2 rows) never inflates or
        // jitters `onMeasureContentSize` snug card height on desktop.
        const bodyCount = Math.max(1, stitcher.getBodyLineCount());
        const singleScreenThreshold = Math.max(frame.height, visibleScreenLines.length, 1);
        if (bodyCount <= singleScreenThreshold && vp.isAtLiveBottom) {
          lastVisualRowsRef.current = totalStitchedVisualRows;
        } else if (lastVisualRowsRef.current <= 0) {
          lastVisualRowsRef.current = Math.max(
            frame.height,
            Math.round(totalStitchedVisualRows * (singleScreenThreshold / bodyCount)),
          );
        }

        visualRowMapRef.current = vp.visualRowMap;
        lastAltViewportRef.current = vp;
        lastAltRenderMetaRef.current = {
          frame,
          wrapCols,
          chromeMode: altChromeMode,
          visibleRows,
          overscanRows: overscan,
          rows,
          cols,
        };

        const hideTransientBottomBadge =
          remoteBottomSyncActiveRef.current ||
          (mobileBackfillActiveRef.current && !mobileBackfillStartedRemoteScrolledUpRef.current);
        const atLiveBottom = hideTransientBottomBadge ? true : vp.isAtLiveBottom;
        const unseenNow = hideTransientBottomBadge ? false : vp.hasUnseenOutput;
        setIsAtBottom((prev) => (prev === atLiveBottom ? prev : atLiveBottom));
        setHasUnseenOutput((prev) => (prev === unseenNow ? prev : unseenNow));

        if (remoteBottomSyncActiveRef.current) {
          onRemoteBottomSyncFrameRef.current?.(ingest, vp);
        }

        if (mobileBackfillActiveRef.current) {
          if (ingest.outcome === 'scrolled_up' && ingest.prependedLines > 0) {
            onMobileBackfillUpProgressRef.current?.(vp, visibleRows);
          }
        } else if (
          disableAutoShrinkRef.current &&
          !activelyScrolling &&
          !selectModeRef.current &&
          !remoteBottomSyncActiveRef.current &&
          frame.height > 0 &&
          frame.height < visibleRows &&
          vp.totalScrollableRows < visibleRows
        ) {
          maybeStartMobileBackfillRef.current?.(frame, vp, visibleRows);
        }

        const slicedOffset = overscan === 0 && vp.lines.length > rows ? vp.lines.length - rows : 0;
        const safeDisplayLines =
          slicedOffset > 0
            ? vp.lines.slice(slicedOffset)
            : vp.lines.length > rows
              ? vp.lines.slice(0, rows)
              : vp.lines;
        const cursorViewportRow1 = Math.max(1, Math.min(rows, vp.cursorViewportRow - slicedOffset + 1));
        const cursorViewportCol1 = Math.max(1, Math.min(cols, vp.cursorViewportCol + 1));
        const canDiff =
          !hasExplicitLayoutOverride &&
          term.buffer.active.baseY === 0 &&
          safeDisplayLines.length <= rows;

        const { payload, nextPainted } = buildAltScreenWritePayload(
          cols,
          rows,
          safeDisplayLines,
          cursorViewportRow1,
          cursorViewportCol1,
          vp.cursorVisible,
          lastPaintedRowsRef.current,
          canDiff,
        );

        const carriedShiftRows = pendingTransformRebaseRef.current
          ? pendingTransformRebaseRef.current.shiftRows
          : 0;

        if (payload === null) {
          // Exact visual no-op (e.g., prefetched lines stitched off-screen above frozen anchor)
          if (carriedShiftRows !== 0 && pendingTransformRebaseRef.current) {
            pendingTransformRebaseRef.current.ready = true;
            pendingTransformRebaseRef.current.nextRowsAbove = vp.edgePrefetch.rowsAboveViewport;
            pendingTransformRebaseRef.current.nextRowsBelow = vp.edgePrefetch.rowsBelowViewport;
            commitPendingTransformRebase();
          } else {
            renderedScrollBoundsRef.current = {
              rowsAbove: vp.edgePrefetch.rowsAboveViewport,
              rowsBelow: vp.edgePrefetch.rowsBelowViewport,
            };
          }
          activeSavedSelectionRef.current = null;
          if (!activelyScrolling && (hasExplicitLayoutOverride || !lastReportedSizeRef.current)) {
            scheduleMeasureAndVerify(frame, true);
          }
          return;
        }

        const writeToken = ++rebaseTokenRef.current;
        if (overscan > 0) {
          pendingTransformRebaseRef.current = {
            shiftRows: carriedShiftRows,
            ready: false,
            token: writeToken,
            nextRowsAbove: vp.edgePrefetch.rowsAboveViewport,
            nextRowsBelow: vp.edgePrefetch.rowsBelowViewport,
          };
        } else {
          pendingTransformRebaseRef.current = null;
          renderedScrollBoundsRef.current = {
            rowsAbove: vp.edgePrefetch.rowsAboveViewport,
            rowsBelow: vp.edgePrefetch.rowsBelowViewport,
          };
        }

        lastPaintedRowsRef.current = nextPainted;
        const displayTotalLines = vp.lines.length;
        pendingWritesRef.current += 1;
        term.write(payload, () => {
          pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
          if (disposedRef.current || termRef.current !== term) return;
          ignoreScrollUntilRef.current = performance.now() + 80;
          if (pendingTransformRebaseRef.current?.token === writeToken) {
            pendingTransformRebaseRef.current.ready = true;
            if (renderObservedForTokenRef.current >= writeToken) {
              commitPendingTransformRebase();
            } else {
              scheduleRebaseFallbackCommit(writeToken);
            }
          }
          const hostElToggle = containerRef.current;
          const baseY = term.buffer.active.baseY;
          if (hostElToggle) {
            hostElToggle.classList.toggle('am-xterm-host-no-vscroll', baseY === 0);
          }
          if (baseY > 0) {
            // Unexpected wrap pushed scrollback — force clean full paint next time
            lastPaintedRowsRef.current = null;
            const clampedOffset = Math.max(0, Math.min(baseY, altLocalViewportOffsetRef.current));
            altLocalViewportOffsetRef.current = clampedOffset;
            term.scrollToLine(Math.max(0, baseY - clampedOffset));
          } else {
            altLocalViewportOffsetRef.current = 0;
            term.scrollToBottom();
            resetMobileContainerScroll();
          }
          if (pendingWritesRef.current === 0 && activeSavedSelectionRef.current) {
            const saved = activeSavedSelectionRef.current;
            activeSavedSelectionRef.current = null;
            if (
              saved.mutationSeq === selectionMutationSeqRef.current &&
              !selectModeRef.current &&
              !clipboardCtrlRef.current?.isPointerSelecting()
            ) {
              const restored = computeRestoredSelectionRange(
                saved.pos,
                saved.cols,
                saved.totalLines,
                saved.anchorRowText,
                saved.anchorOffset,
                term.buffer.active,
                term.cols,
                displayTotalLines,
              );
              if (restored) {
                term.select(restored.startCol, restored.startRow, restored.length);
              } else {
                term.clearSelection();
              }
            }
          }
          const scrollingNow =
            isTouchDraggingRef.current ||
            isMomentumActiveRef.current ||
            performance.now() < activeScrollUntilRef.current;
          if (!scrollingNow || hasExplicitLayoutOverride) {
            scheduleMeasureAndVerify(frame, true);
          }
        });
        return;
      }

      // Normal-buffer path (exited or not in alt-screen): cleanly reset alt-screen stitcher state
      if (
        stitcherRef.current.getBodyLineCount() > 0 ||
        lastAltViewportRef.current !== null ||
        activeOverscanRowsRef.current > 0
      ) {
        stitcherRef.current.reset();
        lastAltViewportRef.current = null;
        lastAltRenderMetaRef.current = null;
        activeOverscanRowsRef.current = 0;
        resetOverscanTransform();
      }
      lastPaintedRowsRef.current = null;
      pendingRemoteScrollUpRef.current = null;

      // Preserve user's scrollback viewportY if renderFrameToXterm runs while scrolled up
      const savedNormalScroll = !stickToBottomRef.current
        ? { viewportY: term.buffer.active.viewportY }
        : null;

      const rawAllLines =
        historyLines.length > 0
          ? [...historyLines, ...visibleScreenLines]
          : visibleScreenLines;
      const cursorAbsLine =
        historyLines.length +
        Math.max(0, Math.min(frame.cursorY, Math.max(0, visibleScreenLines.length - 1)));

      let renderLines = rawAllLines;
      let totalLines = Math.max(1, rawAllLines.length);
      let cursorVisualRow = cursorAbsLine;
      let cursorVisualCol = frame.cursorX;

      if (wrapCols !== null) {
        const adapted = adaptAnsiLinesToCols(rawAllLines, wrapCols, cursorAbsLine, frame.cursorX, {
          sourceWidth: frame.width,
        });
        renderLines = adapted.lines;
        totalLines = adapted.totalVisualRows;
        cursorVisualRow = adapted.cursorVisualRow;
        cursorVisualCol = adapted.cursorVisualCol;
        visualRowMapRef.current = adapted.visualRowMap;
        lastVisualRowsRef.current = adapted.totalVisualRows;
        activeWrapColsRef.current = wrapCols;
        setActiveWrapCols((prev) => (prev === wrapCols ? prev : wrapCols));
        applyFontAndResize(
          term,
          fit,
          frame,
          nextFontSize,
          nextLineHeight,
          effectiveRowCount,
          wrapCols,
          adapted.totalVisualRows,
        );
      } else {
        visualRowMapRef.current = null;
        lastVisualRowsRef.current = rawAllLines.length;
        activeWrapColsRef.current = null;
        setActiveWrapCols((prev) => (prev === null ? prev : null));
        applyFontAndResize(term, fit, frame, nextFontSize, nextLineHeight, effectiveRowCount);
      }

      const rows = term.rows;
      const displayLines = renderLines;
      const displayTotalLines = totalLines;
      const cursorViewportRow0 = cursorVisualRow - (totalLines > rows ? totalLines - rows : 0);
      const cursorVisibleInViewport = frame.cursorVisible;

      const cursorViewportRow = Math.max(1, Math.min(rows, cursorViewportRow0 + 1));
      const cursorViewportCol = Math.max(1, Math.min(term.cols, cursorVisualCol + 1));

      // Synchronized atomic draw (DEC mode 2026) — eliminates flicker completely in xterm.js 5.5
      const body = displayLines.join('\x1b[0m\r\n');
      const cursorSeq = `\x1b[${cursorViewportRow};${cursorViewportCol}H${cursorVisibleInViewport ? '\x1b[?25h' : '\x1b[?25l'}`;
      const payload = `\x1b[?2026h\x1b[?25l\x1b[0m\x1b[3J\x1b[2J\x1b[H${body}\x1b[0m${cursorSeq}\x1b[?2026l`;

      pendingWritesRef.current += 1;
      term.write(payload, () => {
        pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
        if (disposedRef.current || termRef.current !== term) return;
        ignoreScrollUntilRef.current = performance.now() + 80;
        containerRef.current?.classList.remove('am-xterm-host-no-vscroll');
        if (stickToBottomRef.current) {
          term.scrollToBottom();
        } else if (savedNormalScroll) {
          const newBaseY = term.buffer.active.baseY;
          term.scrollToLine(Math.max(0, Math.min(newBaseY, savedNormalScroll.viewportY)));
        }
        if (pendingWritesRef.current === 0 && activeSavedSelectionRef.current) {
          const saved = activeSavedSelectionRef.current;
          activeSavedSelectionRef.current = null;
          if (
            saved.mutationSeq === selectionMutationSeqRef.current &&
            !selectModeRef.current &&
            !clipboardCtrlRef.current?.isPointerSelecting()
          ) {
            const restored = computeRestoredSelectionRange(
              saved.pos,
              saved.cols,
              saved.totalLines,
              saved.anchorRowText,
              saved.anchorOffset,
              term.buffer.active,
              term.cols,
              displayTotalLines,
            );
            if (restored) {
              term.select(restored.startCol, restored.startRow, restored.length);
            } else {
              term.clearSelection();
            }
          }
        }
        const scrollingNow =
          isTouchDraggingRef.current ||
          isMomentumActiveRef.current ||
          performance.now() < activeScrollUntilRef.current;
        if (!scrollingNow || hasExplicitLayoutOverride) {
          scheduleMeasureAndVerify(frame, true);
        }
      });
    },
    [
      applyFontAndResize,
      cancelScheduledAltSliceDraw,
      commitPendingTransformRebase,
      resetOverscanTransform,
      scheduleMeasureAndVerify,
      scheduleRebaseFallbackCommit,
    ],
  );
  renderFrameToXtermRef.current = renderFrameToXterm;

  const paintStitchedAltViewport = useCallback(
    (rebaseShiftRows: number = 0) => {
      cancelScheduledAltSliceDraw();
      const term = termRef.current;
      const meta = lastAltRenderMetaRef.current;
      const vp = lastAltViewportRef.current;
      if (
        disposedRef.current ||
        !term ||
        !meta ||
        !vp ||
        !lastFrameRef.current?.alternateOn ||
        meta.rows !== term.rows ||
        meta.cols !== term.cols
      ) {
        return;
      }

      if (pendingWritesRef.current > 0 && rebaseShiftRows === 0) {
        // Wait one RAF instead of piling up queued writes behind xterm's async parser
        if (altSliceDrawRafRef.current === null) {
          altSliceDrawRafRef.current = window.requestAnimationFrame(() => {
            altSliceDrawRafRef.current = null;
            paintStitchedAltViewport(0);
          });
        }
        return;
      }

      visualRowMapRef.current = vp.visualRowMap;
      const rows = Math.max(1, term.rows);
      const cols = Math.max(1, term.cols);
      const overscan = meta.overscanRows;
      const slicedOffset = overscan === 0 && vp.lines.length > rows ? vp.lines.length - rows : 0;
      const safeDisplayLines =
        slicedOffset > 0
          ? vp.lines.slice(slicedOffset)
          : vp.lines.length > rows
            ? vp.lines.slice(0, rows)
            : vp.lines;
      const cursorViewportRow1 = Math.max(1, Math.min(rows, vp.cursorViewportRow - slicedOffset + 1));
      const cursorViewportCol1 = Math.max(1, Math.min(cols, vp.cursorViewportCol + 1));
      const canDiff = term.buffer.active.baseY === 0 && safeDisplayLines.length <= rows;

      const { payload, nextPainted } = buildAltScreenWritePayload(
        cols,
        rows,
        safeDisplayLines,
        cursorViewportRow1,
        cursorViewportCol1,
        vp.cursorVisible,
        lastPaintedRowsRef.current,
        canDiff,
      );
      if (payload === null) {
        if (overscan > 0) {
          if (rebaseShiftRows !== 0) {
            const tok = ++rebaseTokenRef.current;
            const carried =
              (pendingTransformRebaseRef.current?.shiftRows ?? 0) + rebaseShiftRows;
            pendingTransformRebaseRef.current = {
              shiftRows: carried,
              ready: true,
              token: tok,
              nextRowsAbove: vp.edgePrefetch.rowsAboveViewport,
              nextRowsBelow: vp.edgePrefetch.rowsBelowViewport,
            };
            commitPendingTransformRebase();
          } else {
            renderedScrollBoundsRef.current = {
              rowsAbove: vp.edgePrefetch.rowsAboveViewport,
              rowsBelow: vp.edgePrefetch.rowsBelowViewport,
            };
          }
        }
        return;
      }

      const writeToken = ++rebaseTokenRef.current;
      if (overscan > 0) {
        const carried =
          (pendingTransformRebaseRef.current?.shiftRows ?? 0) + rebaseShiftRows;
        pendingTransformRebaseRef.current = {
          shiftRows: carried,
          ready: false,
          token: writeToken,
          nextRowsAbove: vp.edgePrefetch.rowsAboveViewport,
          nextRowsBelow: vp.edgePrefetch.rowsBelowViewport,
        };
      }

      lastPaintedRowsRef.current = nextPainted;
      pendingWritesRef.current += 1;
      term.write(payload, () => {
        pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
        if (disposedRef.current || termRef.current !== term) return;
        ignoreScrollUntilRef.current = performance.now() + 60;
        if (pendingTransformRebaseRef.current?.token === writeToken) {
          pendingTransformRebaseRef.current.ready = true;
          if (renderObservedForTokenRef.current >= writeToken) {
            commitPendingTransformRebase();
          } else {
            scheduleRebaseFallbackCommit(writeToken);
          }
        }
        const baseY = term.buffer.active.baseY;
        containerRef.current?.classList.toggle('am-xterm-host-no-vscroll', baseY === 0);
        if (baseY === 0) {
          altLocalViewportOffsetRef.current = 0;
          term.scrollToBottom();
        } else {
          lastPaintedRowsRef.current = null;
          term.scrollToBottom();
        }
      });
    },
    [cancelScheduledAltSliceDraw, commitPendingTransformRebase, scheduleRebaseFallbackCommit],
  );

  const schedulePaintStitchedAltViewport = useCallback(() => {
    if (altSliceDrawRafRef.current !== null) return;
    altSliceDrawRafRef.current = window.requestAnimationFrame(() => {
      altSliceDrawRafRef.current = null;
      paintStitchedAltViewport(0);
    });
  }, [paintStitchedAltViewport]);

  const scrollStitchedAltByRows = useCallback(
    (deltaRows: number): AltScrollStepResult | null => {
      const term = termRef.current;
      const meta = lastAltRenderMetaRef.current;
      if (
        disposedRef.current ||
        !term ||
        !meta ||
        !lastFrameRef.current?.alternateOn ||
        meta.rows !== term.rows ||
        meta.cols !== term.cols
      ) {
        return null;
      }
      activeScrollUntilRef.current = performance.now() + 250;
      const prevTopChromeRows = lastAltViewportRef.current?.topChromeRows;
      const step = stitcherRef.current.scrollByVisualRows(deltaRows, {
        viewportRows: meta.visibleRows,
        wrapCols: meta.wrapCols,
        chromeMode: meta.chromeMode,
        prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
        overscanRows: meta.overscanRows,
      });
      lastAltViewportRef.current = step.viewport;
      visualRowMapRef.current = step.viewport.visualRowMap;
      if (step.consumedRows !== 0 || step.viewport.topChromeRows !== prevTopChromeRows) {
        const atLiveBottom = remoteBottomSyncActiveRef.current
          ? true
          : step.viewport.isAtLiveBottom;
        const unseenNow = remoteBottomSyncActiveRef.current
          ? false
          : step.viewport.hasUnseenOutput;
        setIsAtBottom((prev) => (prev === atLiveBottom ? prev : atLiveBottom));
        setHasUnseenOutput((prev) => (prev === unseenNow ? prev : unseenNow));
        if (meta.overscanRows > 0) {
          paintStitchedAltViewport(0);
        } else {
          schedulePaintStitchedAltViewport();
        }
      }
      return step;
    },
    [paintStitchedAltViewport, schedulePaintStitchedAltViewport],
  );
  const scrollStitchedAltByRowsRef = useRef(scrollStitchedAltByRows);
  scrollStitchedAltByRowsRef.current = scrollStitchedAltByRows;

  const handleScrollToBottom = useCallback(() => {
    const term = termRef.current;
    cancelScheduledAltSliceDraw();
    cancelAllMomentumRef.current?.();
    cancelMobileBackfillRef.current?.();
    cancelPendingRemoteWheelRef.current?.();
    resetScrollControlStateRef.current?.();
    inFlightRemoteWheelRef.current = null;
    pendingRemoteScrollUpRef.current = null;
    altLocalViewportOffsetRef.current = 0;
    stickToBottomRef.current = true;
    setIsAtBottom(true);
    setHasUnseenOutput(false);

    const frame = lastFrameRef.current;
    if (frame?.alternateOn) {
      const stitcher = stitcherRef.current;
      const wasRemoteScrolledUp = stitcher.isRemoteScrolledUp();
      const wasLocalScrolled = !stitcher.isAtLocalBottom() || Math.abs(subRowPxRef.current) > 0.5;
      const snap = stitcher.getSnapshot();
      const totalBelow = Math.max(
        stitcher.getLinesBelowRemoteWindow() + snap.evictedNewerCount,
        stitcher.getRemoteDownScrollCount(),
      );

      resetOverscanTransform();
      stitcher.scrollToBottom();
      if (pendingFrameRef.current) {
        const pending = pendingFrameRef.current;
        pendingFrameRef.current = null;
        renderFrameToXterm(pending);
      } else if (
        wasLocalScrolled &&
        term &&
        lastAltRenderMetaRef.current &&
        lastAltRenderMetaRef.current.rows === term.rows &&
        lastAltRenderMetaRef.current.cols === term.cols
      ) {
        const meta = lastAltRenderMetaRef.current;
        const vp = stitcher.renderViewport({
          viewportRows: meta.visibleRows,
          wrapCols: meta.wrapCols,
          chromeMode: meta.chromeMode,
          prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
          overscanRows: meta.overscanRows,
        });
        lastAltViewportRef.current = vp;
        visualRowMapRef.current = vp.visualRowMap;
        renderedScrollBoundsRef.current = {
          rowsAbove: vp.edgePrefetch.rowsAboveViewport,
          rowsBelow: vp.edgePrefetch.rowsBelowViewport,
        };
        paintStitchedAltViewport(0);
      } else if (wasLocalScrolled) {
        renderFrameToXterm(frame);
      }

      if (wasRemoteScrolledUp) {
        if (syncRemoteToBottomRef.current) {
          syncRemoteToBottomRef.current(totalBelow);
        } else {
          stitcher.markRemoteAtBottom();
        }
      }
      return;
    }

    if (pendingFrameRef.current) {
      const pending = pendingFrameRef.current;
      pendingFrameRef.current = null;
      renderFrameToXterm(pending);
    } else {
      term?.scrollToBottom();
    }
  }, [cancelScheduledAltSliceDraw, paintStitchedAltViewport, renderFrameToXterm, resetOverscanTransform]);

  const handleManualRefresh = useCallback(() => {
    cancelScheduledAltSliceDraw();
    cancelAllMomentumRef.current?.();
    cancelRemoteBottomSyncRef.current?.();
    cancelPendingRemoteWheelRef.current?.();
    resetScrollControlStateRef.current?.();
    mobileBackfillCompletedKeyRef.current = null;
    inFlightRemoteWheelRef.current = null;
    stitcherRef.current.reset();
    lastAltViewportRef.current = null;
    lastAltRenderMetaRef.current = null;
    lastPaintedRowsRef.current = null;
    pendingRemoteScrollUpRef.current = null;
    pendingFrameRef.current = null;
    lastRemoteScrolledDownRevealAtRef.current = -Infinity;
    liveBottomDownProbeCountRef.current = 0;
    lastLiveBottomDownProbeAtRef.current = -Infinity;
    resetOverscanTransform();
    altLocalViewportOffsetRef.current = 0;
    stickToBottomRef.current = true;
    setIsAtBottom(true);
    setHasUnseenOutput(false);

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'refresh' } satisfies ClientPaneTermMessage));
      } catch {
        forceReconnectRef.current?.();
      }
    } else {
      forceReconnectRef.current?.();
    }
  }, [cancelScheduledAltSliceDraw, resetOverscanTransform]);

  const handleForceReconnect = useCallback(() => {
    forceReconnectRef.current?.();
  }, []);

  useEffect(() => {
    const hostEl = containerRef.current;
    if (!hostEl) return;

    if (deferConnect) {
      setStatus('connecting');
      setErrorMessage(null);
      lastFrameRef.current = null;
      pendingFrameRef.current = null;
      return;
    }

    let disposed = false;
    disposedRef.current = false;
    focusedOnceRef.current = false;
    pendingWritesRef.current = 0;
    ignoreScrollUntilRef.current = 0;
    lastReportedWidthRef.current = null;
    lastReportedSizeRef.current = null;
    verifyPassCountRef.current = 0;
    prevMobileFitRowsRef.current = 0;
    maxFailedMobileLhRef.current = null;
    lastFitContextRef.current = null;
    lockedMaxFontRef.current = null;
    lockedWrapColsRef.current = null;
    lockedMaxDesktopRowsRef.current = null;
    visualRowMapRef.current = null;
    lastVisualRowsRef.current = 0;
    activeWrapColsRef.current = null;
    activeSavedSelectionRef.current = null;
    selectionMutationSeqRef.current += 1;
    setActiveWrapCols(null);
    lockedMobileFitRef.current = null;
    stitcherRef.current.reset();
    lastAltViewportRef.current = null;
    lastAltRenderMetaRef.current = null;
    lastPaintedRowsRef.current = null;
    inFlightRemoteWheelRef.current = null;
    pendingRemoteScrollUpRef.current = null;
    visibleAltRowsRef.current = 30;
    activeOverscanRowsRef.current = 0;
    subRowPxRef.current = 0;
    pendingRebaseOverflowPxRef.current = 0;
    renderObservedForTokenRef.current = 0;
    renderedScrollBoundsRef.current = { rowsAbove: 0, rowsBelow: 0 };
    pendingTransformRebaseRef.current = null;
    if (rebaseFallbackRafRef.current !== null) {
      window.cancelAnimationFrame(rebaseFallbackRafRef.current);
      rebaseFallbackRafRef.current = null;
    }
    isTouchDraggingRef.current = false;
    isMomentumActiveRef.current = false;
    activeScrollUntilRef.current = 0;
    remoteBottomSyncActiveRef.current = false;
    lastRemoteScrolledDownRevealAtRef.current = -Infinity;
    liveBottomDownProbeCountRef.current = 0;
    lastLiveBottomDownProbeAtRef.current = -Infinity;
    cancelScheduledAltSliceDraw();
    if (verifyRafRef.current !== null) {
      window.cancelAnimationFrame(verifyRafRef.current);
      verifyRafRef.current = null;
    }

    const targetInitFont = fontAutoFitRef.current
      ? defaultFontSizeRef.current
      : fontSizeRef.current;
    const initialFontSize = !shouldAutoFitWidthRef.current
      ? targetInitFont
      : computeAutoFitFontSize(
          pane.width || 100,
          targetInitFont,
          hostEl.clientWidth,
          cellRatioRef.current,
        );
    appliedFontSizeRef.current = initialFontSize;
    setEffectiveFontSize(initialFontSize);
    setPaneDims({
      width: pane.width || 100,
      height: pane.height || 30,
    });

    setStatus('connecting');
    setErrorMessage(null);
    historyLinesRef.current = [];
    lastFrameRef.current = null;
    pendingFrameRef.current = null;
    stickToBottomRef.current = true;
    altLocalViewportOffsetRef.current = 0;
    prevZoomedRef.current = pane.windowZoomed;
    setIsAtBottom(true);
    setHasUnseenOutput(false);

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      cursorWidth: 2,
      fontSize: initialFontSize,
      lineHeight: 1.22,
      fontWeight: '400',
      fontWeightBold: '600',
      letterSpacing: 0,
      fontFamily: TERMINAL_FONT_FAMILY,
      theme: getXtermTheme(terminalTheme),
      scrollback: 5000,
      macOptionIsMeta: true,
      allowProposedApi: false,
      convertEol: false,
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);

    let imeBridge: TerminalImePunctuationBridge | null = null;
    let clipboardCtrl: TerminalClipboardController | null = null;

    term.attachCustomKeyEventHandler((ev) => {
      // Allow browser native tab-switching shortcuts (Alt+1..9) to pass through untouched
      if (
        ev.altKey &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.shiftKey &&
        (/^[1-9]$/.test(ev.key) || /^Digit[1-9]$/.test(ev.code))
      ) {
        return false;
      }
      if (
        handleTerminalZoomKeyEvent(ev, onChangeFontSizeRef.current, defaultFontSizeRef.current, {
          getBaseFontSize: () => appliedFontSizeRef.current || fontSizeRef.current,
          onReset: () => {
            if (onResetFontAutoFitRef.current) {
              onResetFontAutoFitRef.current();
            } else {
              onChangeFontSizeRef.current(defaultFontSizeRef.current);
            }
          },
        })
      ) {
        return false;
      }
      if (clipboardCtrl && !clipboardCtrl.handleCustomKeyEvent(ev)) {
        return false;
      }
      if (imeBridge && !imeBridge.handleCustomKeyEvent(ev)) {
        return false;
      }
      return true;
    });

    term.open(hostEl);
    // On mobile touch devices with the WeChat bottom composer, lock xterm's hidden helper
    // textarea against accidental focus/IME popups so tapping the upper terminal never summons
    // the system keyboard or triggers browser focus-scroll inside `.xterm`.
    const syncXtermTextareaMobileLock = () => {
      const ta = term.textarea;
      if (!ta) return;
      if (mobileComposerOnlyRef.current) {
        ta.setAttribute('inputmode', 'none');
        ta.readOnly = true;
        ta.tabIndex = -1;
        ta.setAttribute('aria-hidden', 'true');
        if (document.activeElement === ta) {
          ta.blur();
        }
      } else {
        ta.removeAttribute('inputmode');
        ta.readOnly = false;
        ta.tabIndex = 0;
        ta.removeAttribute('aria-hidden');
      }
    };
    syncXtermTextareaMobileLock();
    const onXtermTextareaFocus = () => {
      if (!mobileComposerOnlyRef.current) return;
      try {
        term.textarea?.blur();
      } catch {
        // ignore
      }
      resetMobileContainerScroll();
    };
    term.textarea?.addEventListener('focus', onXtermTextareaFocus);
    // Mark xterm.js coreService.isCursorInitialized = true without focusing the textarea,
    // so unfocused mobile panes immediately display the inferred INSERT/NORMAL/REPLACE cursor
    // without unexpectedly popping up the soft keyboard.
    term.write('\x1b[?1049h\x1b[?1049l');
    try {
      fitAddon.fit();
    } catch {
      // Ignore initial measure timing
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    const params = new URLSearchParams({
      paneKey: pane.key,
      historyLines: '400',
      protocol: '2',
    });
    const wsUrl = buildWsUrl(`/ws/pane-term?${params.toString()}`);

    const snapToBottomForInput = () => {
      cancelScheduledAltSliceDraw();
      cancelAllMomentumRef.current?.();
      cancelRemoteBottomSyncRef.current?.();
      cancelPendingRemoteWheelRef.current?.();
      resetScrollControlStateRef.current?.();
      inFlightRemoteWheelRef.current = null;
      pendingRemoteScrollUpRef.current = null;
      const frame = lastFrameRef.current;
      const stitcher = stitcherRef.current;
      const wasLocalAltScrolled = Boolean(
        frame?.alternateOn && (!stitcher.isAtLocalBottom() || Math.abs(subRowPxRef.current) > 0.5),
      );
      altLocalViewportOffsetRef.current = 0;
      if (frame?.alternateOn) {
        // Only snap the local stitched viewport when the user actually scrolled locally
        // away from the composer. Never call `markRemoteAtBottom()` on keystrokes: typing
        // into an alt-screen TUI composer (e.g. `agy`) does not scroll remote history back
        // to live bottom, so falsely clearing `remoteScrolledUp` would wipe cached lines,
        // flicker `topChromeRows` (2 -> 0 -> 2), and bounce the ↓ button on every character.
        if (pendingFrameRef.current) {
          if (wasLocalAltScrolled) {
            resetOverscanTransform();
            stitcher.scrollToBottom();
          }
          const pending = pendingFrameRef.current;
          pendingFrameRef.current = null;
          renderFrameToXterm(pending);
        } else if (wasLocalAltScrolled) {
          resetOverscanTransform();
          stitcher.scrollToBottom();
          const meta = lastAltRenderMetaRef.current;
          if (meta && meta.rows === term.rows && meta.cols === term.cols) {
            const vp = stitcher.renderViewport({
              viewportRows: meta.visibleRows,
              wrapCols: meta.wrapCols,
              chromeMode: meta.chromeMode,
              prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
              overscanRows: meta.overscanRows,
            });
            lastAltViewportRef.current = vp;
            visualRowMapRef.current = vp.visualRowMap;
            renderedScrollBoundsRef.current = {
              rowsAbove: vp.edgePrefetch.rowsAboveViewport,
              rowsBelow: vp.edgePrefetch.rowsBelowViewport,
            };
            const atLive = vp.isAtLiveBottom;
            const unseen = vp.hasUnseenOutput;
            setIsAtBottom((prev) => (prev === atLive ? prev : atLive));
            setHasUnseenOutput((prev) => (prev === unseen ? prev : unseen));
            paintStitchedAltViewport(0);
          } else {
            renderFrameToXterm(frame);
          }
        }
        if (term.buffer.active.viewportY !== term.buffer.active.baseY) {
          term.scrollToBottom();
        }
        stickToBottomRef.current = true;
        return;
      }
      if (term.buffer.active.viewportY !== term.buffer.active.baseY) {
        term.scrollToBottom();
      }
      if (!stickToBottomRef.current) {
        stickToBottomRef.current = true;
        setIsAtBottom(true);
        setHasUnseenOutput(false);
      }
    };

    const sendInput = (
      data: string,
      options?: { snapToBottom?: boolean; fastScroll?: boolean },
    ) => {
      const activeWs = wsRef.current;
      if (!data || !activeWs || activeWs.readyState !== WebSocket.OPEN) return;
      const shouldSnap = options?.snapToBottom !== false;
      // Direct desktop terminal typing snaps cleanly back to live bottom view
      if (shouldSnap) {
        selectionMutationSeqRef.current += 1;
        activeSavedSelectionRef.current = null;
        snapToBottomForInput();
      }
      try {
        const msg: ClientPaneTermMessage = options?.fastScroll
          ? { type: 'input', data, fastScroll: true }
          : { type: 'input', data };
        activeWs.send(JSON.stringify(msg));
      } catch {
        // Ignore transient error
      }
    };
    sendRawInputRef.current = (data: string, options?: { snapToBottom?: boolean }) =>
      sendInput(data, options);

    const dispatchKeyboardInput = (rawData: string) => {
      if (!rawData) return;
      const activeMods = modifiersRef.current;
      if (hasActiveModifiers(activeMods)) {
        const applied = applyModifiersToData(rawData, activeMods);
        if (applied.consumed) {
          resetModifiersRef.current();
          sendInput(applied.data);
          return;
        }
      }
      if (shouldUseAtomicPaste(rawData)) {
        sendPaste(rawData);
      } else {
        sendInput(rawData);
      }
    };

    const sendPaste = (rawText: string, options?: { snapToBottom?: boolean }) => {
      const activeWs = wsRef.current;
      if (!rawText || !activeWs || activeWs.readyState !== WebSocket.OPEN) return;
      const data = sanitizePasteText(rawText);
      if (!data) return;
      if (options?.snapToBottom !== false) {
        snapToBottomForInput();
      }
      try {
        activeWs.send(JSON.stringify({ type: 'paste', data } satisfies ClientPaneTermMessage));
      } catch {
        // Ignore transient error
      }
    };
    sendPasteRef.current = sendPaste;

    const handlePasteImage = (blob: Blob) => {
      void pasteImageToPane(
        { key: pane.key, hostId: pane.hostId },
        blob,
        () => sendInput('\x16'),
        showClipboardHud,
      );
    };

    const handleRawCtrlVFallback = () => {
      if (pane.hostId === 'local') {
        sendInput('\x16');
      }
    };

    clipboardCtrl = attachTerminalClipboardController(hostEl, term, {
      onSendInput: (data) => sendInput(data),
      onPaste: (text) => sendPaste(text),
      onPasteImage: handlePasteImage,
      onRawCtrlVFallback: handleRawCtrlVFallback,
      onFeedback: showClipboardHud,
      getVisualRowMap: () => visualRowMapRef.current,
      shouldFocusOnPointerSelect: () => !mobileComposerOnlyRef.current,
      onSelectionMutated: () => {
        selectionMutationSeqRef.current += 1;
        activeSavedSelectionRef.current = null;
      },
      onPointerSelectEnd: () => {
        if (
          pendingFrameRef.current &&
          (pendingFrameRef.current.alternateOn || stickToBottomRef.current)
        ) {
          const deferred = pendingFrameRef.current;
          pendingFrameRef.current = null;
          renderFrameToXterm(deferred);
        }
      },
    });
    clipboardCtrlRef.current = clipboardCtrl;
    const detachPasteInterceptors = attachTerminalPasteInterceptors(
      hostEl,
      term,
      (text) => {
        clipboardCtrl?.markDomPasteHandled();
        sendPaste(text);
      },
      {
        onPasteImage: (file) => {
          clipboardCtrl?.markDomPasteHandled();
          handlePasteImage(file);
        },
        onEmptyDomPaste: () => {
          clipboardCtrl?.handleEmptyDomPaste();
        },
      },
    );
    imeBridge = attachTerminalImePunctuationBridge(hostEl, term, (text) => {
      dispatchKeyboardInput(text);
    });
    imeBridgeRef.current = imeBridge;

    const clientPointToPaneCell = (
      clientX: number,
      clientY: number,
      frame: PaneTerminalFrame,
      options?: { clampToScreen?: boolean },
    ): { col: number; row: number } | null => {
      const screenEl = hostEl.querySelector('.xterm-screen') ?? hostEl;
      const rect = screenEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;

      if (!options?.clampToScreen) {
        if (
          clientX < rect.left ||
          clientX > rect.right ||
          clientY < rect.top ||
          clientY > rect.bottom
        ) {
          return null;
        }
      }

      const cellW = rect.width / Math.max(1, term.cols);
      const cellH = rect.height / Math.max(1, term.rows);
      const col0 = Math.floor((clientX - rect.left) / Math.max(1, cellW));
      const visualRow0 = Math.floor((clientY - rect.top) / Math.max(1, cellH));
      const clampedVisualRow0 = Math.max(0, Math.min(term.rows - 1, visualRow0));

      const absBufferLine = term.buffer.active.viewportY + clampedVisualRow0;
      const screenStartLine = frame.alternateOn ? 0 : historyLinesRef.current.length;
      const rowMap = visualRowMapRef.current;
      let paneRow0: number;
      let mappedCol0 = col0;
      if (rowMap && rowMap.length > 0) {
        const entry =
          resolveVisualRowMappingAtBufferRow(term.buffer.active, absBufferLine, rowMap) ??
          rowMap[Math.max(0, Math.min(rowMap.length - 1, absBufferLine))];
        const resolved = resolveVisualCellToLogical(entry, col0);
        paneRow0 = resolved.logicalLine - screenStartLine;
        mappedCol0 = resolved.logicalCol;
      } else {
        paneRow0 = absBufferLine - screenStartLine;
      }

      if (!options?.clampToScreen) {
        if (mappedCol0 < 0 || mappedCol0 >= frame.width || paneRow0 < 0 || paneRow0 >= frame.height) {
          return null;
        }
      }

      return {
        col: Math.max(1, Math.min(frame.width, mappedCol0 + 1)),
        row: Math.max(1, Math.min(frame.height, paneRow0 + 1)),
      };
    };

    const emitRemoteClick = (
      clientX: number,
      clientY: number,
      frame: PaneTerminalFrame,
    ): boolean => {
      if (!frame.mouseEnabled) return false;
      const cell = clientPointToPaneCell(clientX, clientY, frame);
      if (!cell) return false;

      let seq: string;
      if (frame.mouseSgr) {
        seq = `\x1b[<0;${cell.col};${cell.row}M\x1b[<0;${cell.col};${cell.row}m`;
      } else if (cell.col <= 223 && cell.row <= 223) {
        const cx = String.fromCharCode(32 + cell.col);
        const cy = String.fromCharCode(32 + cell.row);
        seq = `\x1b[M ${cx}${cy}\x1b[M#${cx}${cy}`;
      } else {
        return false;
      }
      sendInput(seq, { snapToBottom: false });
      return true;
    };

    emitRemoteClickRef.current = (clientX: number, clientY: number) => {
      const frame = lastFrameRef.current;
      if (!frame) return false;
      return emitRemoteClick(clientX, clientY, frame);
    };

    const emitRemoteWheel = (
      dir: 'up' | 'down',
      steps: number,
      clientX: number | undefined,
      clientY: number | undefined,
      frame: PaneTerminalFrame,
      options?: { fastScroll?: boolean },
    ) => {
      if (steps <= 0) return;
      const cell =
        typeof clientX === 'number' && typeof clientY === 'number'
          ? clientPointToPaneCell(clientX, clientY, frame, { clampToScreen: true })
          : null;
      const safeColMax = Math.max(1, frame.width - 2);
      let col = cell?.col ?? Math.max(1, Math.floor(frame.width / 2));
      let row = cell?.row ?? Math.max(1, Math.floor(frame.height / 2));

      if (frame.alternateOn) {
        const bodyRange = stitcherRef.current.getRemoteBodyRowRange();
        // Always target the vertical midpoint of the remote scrollable body (`midRow1`) so
        // dynamic top sticky prompt overlays (0 <-> 2+ rows) and bottom scroll-depth/composer
        // overlays can never intercept SGR wheel packets or misfire onto the input box.
        row = Math.max(1, Math.min(frame.height, bodyRange.midRow1));
        col = Math.max(1, Math.min(safeColMax, col));
      }

      let unitSeq: string;
      if (frame.mouseEnabled) {
        if (frame.mouseSgr) {
          unitSeq = `\x1b[<${dir === 'up' ? 64 : 65};${col};${row}M`;
        } else {
          const cb = 32 + (dir === 'up' ? 64 : 65);
          const cx = 32 + Math.min(223, col);
          const cy = 32 + Math.min(223, row);
          unitSeq = `\x1b[M${String.fromCharCode(cb, cx, cy)}`;
        }
      } else {
        unitSeq = dir === 'up' ? '\x1b[A' : '\x1b[B';
      }
      sendInput(unitSeq.repeat(steps), {
        snapToBottom: false,
        ...(options?.fastScroll ? { fastScroll: true } : {}),
      });
    };

    // Coalesce bursty remote wheel steps (capped by pane body height & in-flight frame budget so
    // consecutive server captures preserve >50% overlap for lossless AltScrollStitcher alignment).
    let pendingRemoteWheel: {
      dir: 'up' | 'down';
      steps: number;
      clientX: number | undefined;
      clientY: number | undefined;
    } | null = null;
    let remoteWheelFlushTimer: number | null = null;
    let lastRemoteWheelFlushAt = 0;
    const REMOTE_WHEEL_COALESCE_MS = 50;
    const MAX_REMOTE_WHEEL_BURST = 3;

    // Shared scroll-direction & accumulator state across wheel, desktop glide, and touch
    let lastUserScrollDir: 'up' | 'down' | null = null;
    let lastDirReversalAt = -Infinity;
    let monotonicRowsInDir = 0;
    const lastEdgePrefetchAtByDir: { up: number; down: number } = {
      up: -Infinity,
      down: -Infinity,
    };
    let wheelLocalAccumPx = 0;
    let wheelRemoteAccumPx = 0;
    let lastWheelScrollAt = 0;
    let touchAccumPx = 0;
    let altSliceAccumPx = 0;
    let horizMomentumRafId: number | null = null;
    let vertMomentumRafId: number | null = null;
    let remoteMomentumTimer: number | null = null;

    // Scale remote wheel burst size to the pane's scrollable body height so tall panes (213x56)
    // preload 2-3x faster over SSH while compact split panes (e.g. 106x18) always preserve
    // >=65% frame overlap for lossless AltScrollStitcher alignment.
    const getMaxSafeRemoteWheelTicks = (vp: AltScrollViewportResult | null): number => {
      const bodyH = vp
        ? Math.max(1, vp.remoteBodyRowRange.endRow0 - vp.remoteBodyRowRange.startRow0 + 1)
        : 24;
      if (bodyH <= 16) return 1;
      if (bodyH <= 28) return 2;
      return MAX_REMOTE_WHEEL_BURST;
    };

    const getRemainingInFlightBudget = (
      dir: 'up' | 'down',
      safeMax: number,
      now: number,
    ): number => {
      const inFlight = inFlightRemoteWheelRef.current;
      if (!inFlight) return safeMax;
      if (now - inFlight.sentAt >= IN_FLIGHT_REMOTE_WHEEL_TTL_MS) {
        inFlightRemoteWheelRef.current = null;
        return safeMax;
      }
      // Opposite direction reduces net displacement rather than overshooting overlap
      if (inFlight.dir !== dir) {
        return safeMax;
      }
      return Math.max(0, safeMax - inFlight.ticks);
    };

    const cancelPendingRemoteWheel = () => {
      pendingRemoteWheel = null;
      if (remoteWheelFlushTimer !== null) {
        window.clearTimeout(remoteWheelFlushTimer);
        remoteWheelFlushTimer = null;
      }
    };
    cancelPendingRemoteWheelRef.current = cancelPendingRemoteWheel;

    const cancelOppositeRemoteWheel = (dir: 'up' | 'down') => {
      if (pendingRemoteWheel && pendingRemoteWheel.dir !== dir) {
        cancelPendingRemoteWheel();
      }
    };

    const resetScrollControlState = () => {
      lastUserScrollDir = null;
      lastDirReversalAt = -Infinity;
      monotonicRowsInDir = 0;
      lastEdgePrefetchAtByDir.up = -Infinity;
      lastEdgePrefetchAtByDir.down = -Infinity;
      wheelLocalAccumPx = 0;
      wheelRemoteAccumPx = 0;
      touchAccumPx = 0;
      altSliceAccumPx = 0;
      inFlightRemoteWheelRef.current = null;
    };
    resetScrollControlStateRef.current = resetScrollControlState;

    const flushRemoteWheel = () => {
      if (remoteWheelFlushTimer !== null) {
        window.clearTimeout(remoteWheelFlushTimer);
        remoteWheelFlushTimer = null;
      }
      const queued = pendingRemoteWheel;
      pendingRemoteWheel = null;
      if (!queued || queued.steps <= 0 || disposed) return;
      const frame = lastFrameRef.current;
      if (!frame) return;

      const now = performance.now();
      const safeMax = frame.alternateOn
        ? getMaxSafeRemoteWheelTicks(lastAltViewportRef.current)
        : MAX_REMOTE_WHEEL_BURST;
      let stepsToSend = Math.min(safeMax, queued.steps);

      if (frame.alternateOn) {
        const budget = getRemainingInFlightBudget(queued.dir, safeMax, now);
        if (budget <= 0) {
          // Already have `safeMax` unacknowledged ticks in flight in this direction for the
          // current frame window; drop excess so consecutive captures preserve >50% overlap.
          return;
        }
        stepsToSend = Math.min(stepsToSend, budget);
      }

      if (stepsToSend <= 0) return;
      lastRemoteWheelFlushAt = now;
      if (frame.alternateOn) {
        const prevInFlight = inFlightRemoteWheelRef.current;
        if (
          prevInFlight &&
          prevInFlight.dir === queued.dir &&
          now - prevInFlight.sentAt < IN_FLIGHT_REMOTE_WHEEL_TTL_MS
        ) {
          inFlightRemoteWheelRef.current = {
            dir: queued.dir,
            ticks: prevInFlight.ticks + stepsToSend,
            sentAt: now,
          };
        } else {
          inFlightRemoteWheelRef.current = {
            dir: queued.dir,
            ticks: stepsToSend,
            sentAt: now,
          };
        }
      }
      emitRemoteWheel(
        queued.dir,
        stepsToSend,
        queued.clientX,
        queued.clientY,
        frame,
      );
    };

    const queueRemoteWheel = (
      dir: 'up' | 'down',
      steps: number,
      clientX?: number,
      clientY?: number,
    ) => {
      if (steps <= 0) return;
      const frame = lastFrameRef.current;
      const safeMax = frame?.alternateOn
        ? getMaxSafeRemoteWheelTicks(lastAltViewportRef.current)
        : MAX_REMOTE_WHEEL_BURST;
      const clampedSteps = Math.min(safeMax, steps);
      if (pendingRemoteWheel && pendingRemoteWheel.dir === dir) {
        pendingRemoteWheel.steps = Math.min(
          safeMax,
          pendingRemoteWheel.steps + clampedSteps,
        );
        pendingRemoteWheel.clientX = clientX;
        pendingRemoteWheel.clientY = clientY;
      } else {
        // Direction reversed before prior timer fired: drop obsolete opposite-direction wheel
        if (pendingRemoteWheel) {
          cancelPendingRemoteWheel();
        }
        pendingRemoteWheel = { dir, steps: clampedSteps, clientX, clientY };
      }
      const elapsed = performance.now() - lastRemoteWheelFlushAt;
      if (elapsed >= REMOTE_WHEEL_COALESCE_MS) {
        flushRemoteWheel();
      } else if (remoteWheelFlushTimer === null) {
        remoteWheelFlushTimer = window.setTimeout(
          flushRemoteWheel,
          Math.max(12, REMOTE_WHEEL_COALESCE_MS - elapsed),
        );
      }
    };

    // Gate redundant downward remote wheel packets when already at live bottom
    // (`isAtLocalBottom && !remoteScrolledUp`): allow up to 2 gentle single-tick probes
    // (unlocking full speed if the pane was pre-scrolled up in tmux and reveals new lines),
    // while suppressing rapid wheel-down spam when the remote TUI is already at live bottom.
    const resolveLiveBottomRemoteDownTicks = (requestedTicks: number, now: number): number => {
      if (requestedTicks <= 0) return 0;
      if (now - lastRemoteScrolledDownRevealAtRef.current < LIVE_BOTTOM_ACTIVE_SCROLL_WINDOW_MS) {
        lastLiveBottomDownProbeAtRef.current = now;
        return requestedTicks;
      }
      const sinceLastProbe = now - lastLiveBottomDownProbeAtRef.current;
      if (
        liveBottomDownProbeCountRef.current < LIVE_BOTTOM_DOWN_PROBE_LIMIT &&
        sinceLastProbe >= LIVE_BOTTOM_DOWN_PROBE_GAP_MS
      ) {
        liveBottomDownProbeCountRef.current += 1;
        lastLiveBottomDownProbeAtRef.current = now;
        return 1;
      }
      if (sinceLastProbe >= LIVE_BOTTOM_DOWN_COOLDOWN_MS) {
        lastLiveBottomDownProbeAtRef.current = now;
        return 1;
      }
      return 0;
    };

    // Auto-backfill short unzoomed split panes (e.g. 106x18) on mobile so opening them fills
    // the full phone terminal viewport with real stitched history instead of leaving a large
    // middle blank void, then smoothly restores remote tmux back to its original scroll depth.
    let mobileBackfillTimer: number | null = null;
    let mobileBackfillPhase: 'idle' | 'up' | 'down' = 'idle';
    let mobileBackfillUpTicks = 0;
    let mobileBackfillUpSteps = 0;
    let mobileBackfillDownRemaining = 0;
    const MOBILE_BACKFILL_MAX_UP_TICKS = 10;
    const MOBILE_BACKFILL_MAX_UP_STEPS = 6;
    const MOBILE_BACKFILL_STEP_TIMEOUT_MS = 380;
    const MOBILE_BACKFILL_DOWN_CADENCE_MS = 55;

    const cancelMobileBackfill = () => {
      if (mobileBackfillTimer !== null) {
        window.clearTimeout(mobileBackfillTimer);
        mobileBackfillTimer = null;
      }
      mobileBackfillPhase = 'idle';
      mobileBackfillUpTicks = 0;
      mobileBackfillUpSteps = 0;
      mobileBackfillDownRemaining = 0;
      mobileBackfillActiveRef.current = false;
      mobileBackfillStartedRemoteScrolledUpRef.current = false;
    };
    cancelMobileBackfillRef.current = cancelMobileBackfill;

    const finishMobileBackfill = () => {
      const startedScrolledUp = mobileBackfillStartedRemoteScrolledUpRef.current;
      cancelMobileBackfill();
      if (disposed) return;
      if (!startedScrolledUp && !stitcherRef.current.isRemoteScrolledUp()) {
        stitcherRef.current.markRemoteAtBottom();
      }
      const atLive = stitcherRef.current.isAtLiveBottom();
      const unseen = stitcherRef.current.hasUnseenOutput();
      setIsAtBottom((prev) => (prev === atLive ? prev : atLive));
      setHasUnseenOutput((prev) => (prev === unseen ? prev : unseen));
    };

    const startMobileBackfillDownPhase = () => {
      if (mobileBackfillTimer !== null) {
        window.clearTimeout(mobileBackfillTimer);
        mobileBackfillTimer = null;
      }
      if (disposed || !mobileBackfillActiveRef.current) return;
      if (mobileBackfillUpTicks <= 0) {
        finishMobileBackfill();
        return;
      }
      mobileBackfillPhase = 'down';
      mobileBackfillDownRemaining = mobileBackfillUpTicks;

      const stepDown = () => {
        mobileBackfillTimer = null;
        if (disposed || !mobileBackfillActiveRef.current || mobileBackfillPhase !== 'down') return;
        const curFrame = lastFrameRef.current;
        if (!curFrame || !curFrame.alternateOn) {
          finishMobileBackfill();
          return;
        }
        if (
          !mobileBackfillStartedRemoteScrolledUpRef.current &&
          !stitcherRef.current.isRemoteScrolledUp()
        ) {
          finishMobileBackfill();
          return;
        }
        if (mobileBackfillDownRemaining <= 0) {
          mobileBackfillTimer = window.setTimeout(finishMobileBackfill, 140);
          return;
        }
        const batch = Math.min(
          getMaxSafeRemoteWheelTicks(lastAltViewportRef.current),
          mobileBackfillDownRemaining,
        );
        mobileBackfillDownRemaining -= batch;
        emitRemoteWheel('down', batch, undefined, undefined, curFrame);
        if (mobileBackfillDownRemaining > 0) {
          mobileBackfillTimer = window.setTimeout(stepDown, MOBILE_BACKFILL_DOWN_CADENCE_MS);
        } else {
          mobileBackfillTimer = window.setTimeout(finishMobileBackfill, 140);
        }
      };

      stepDown();
    };

    const dispatchMobileBackfillUpStep = () => {
      if (mobileBackfillTimer !== null) {
        window.clearTimeout(mobileBackfillTimer);
        mobileBackfillTimer = null;
      }
      if (disposed || !mobileBackfillActiveRef.current || mobileBackfillPhase !== 'up') return;
      const curFrame = lastFrameRef.current;
      const curVp = lastAltViewportRef.current;
      if (!curFrame || !curFrame.alternateOn || !curVp) {
        finishMobileBackfill();
        return;
      }
      const ticks = Math.min(
        2,
        getMaxSafeRemoteWheelTicks(curVp),
        MOBILE_BACKFILL_MAX_UP_TICKS - mobileBackfillUpTicks,
      );
      if (ticks <= 0 || mobileBackfillUpSteps >= MOBILE_BACKFILL_MAX_UP_STEPS) {
        startMobileBackfillDownPhase();
        return;
      }
      mobileBackfillUpTicks += ticks;
      mobileBackfillUpSteps += 1;
      emitRemoteWheel('up', ticks, undefined, undefined, curFrame);
      mobileBackfillTimer = window.setTimeout(() => {
        mobileBackfillTimer = null;
        if (disposed || !mobileBackfillActiveRef.current || mobileBackfillPhase !== 'up') return;
        // Remote stopped shifting upward (reached top of a genuinely short conversation)
        startMobileBackfillDownPhase();
      }, MOBILE_BACKFILL_STEP_TIMEOUT_MS);
    };

    maybeStartMobileBackfillRef.current = (frame, vp, visibleRows) => {
      if (disposed || mobileBackfillActiveRef.current) return;
      const sessionKey = `${paneKeyRef.current}|${frame.width}x${frame.height}`;
      if (mobileBackfillCompletedKeyRef.current === sessionKey) return;
      if (vp.totalScrollableRows >= visibleRows) return;
      mobileBackfillCompletedKeyRef.current = sessionKey;
      mobileBackfillActiveRef.current = true;
      mobileBackfillStartedRemoteScrolledUpRef.current = vp.remoteScrolledUp;
      mobileBackfillPhase = 'up';
      mobileBackfillUpTicks = 0;
      mobileBackfillUpSteps = 0;
      mobileBackfillDownRemaining = 0;
      mobileBackfillTimer = window.setTimeout(dispatchMobileBackfillUpStep, 45);
    };

    onMobileBackfillUpProgressRef.current = (vp, visibleRows) => {
      if (disposed || !mobileBackfillActiveRef.current || mobileBackfillPhase !== 'up') return;
      if (mobileBackfillTimer !== null) {
        window.clearTimeout(mobileBackfillTimer);
        mobileBackfillTimer = null;
      }
      if (
        vp.totalScrollableRows >= visibleRows + 2 ||
        mobileBackfillUpTicks >= MOBILE_BACKFILL_MAX_UP_TICKS ||
        mobileBackfillUpSteps >= MOBILE_BACKFILL_MAX_UP_STEPS
      ) {
        startMobileBackfillDownPhase();
        return;
      }
      mobileBackfillTimer = window.setTimeout(dispatchMobileBackfillUpStep, 45);
    };

    // Closed-loop fast sync back to live bottom when user clicks the ↓ button, even after
    // scrolling up hundreds or thousands of lines on mobile or slow SSH links.
    // Sends single-op `fastScroll` wheel-down bursts and drives each next burst from actual
    // arriving frames (`↓ N lines` badge count / downward shifts / confirmation probe) so it
    // never stops early after a fixed tick cap, server queue drop, or non-overlapping `reset`.
    const MAX_BOTTOM_SYNC_ROUNDS = 45;
    const BOTTOM_SYNC_MIN_BURST_TICKS = 12;
    const BOTTOM_SYNC_MAX_BURST_TICKS = 80;
    const BOTTOM_SYNC_CONFIRM_TICKS = 16;
    const BOTTOM_SYNC_MAX_QUIET_RETRIES = 2;
    let remoteBottomSyncTimer: number | null = null;
    let remoteBottomSyncNextStepTimer: number | null = null;
    let remoteBottomSyncPhase: 'idle' | 'descending' | 'confirming' = 'idle';
    let remoteBottomSyncRounds = 0;
    let remoteBottomSyncQuietRetries = 0;
    let remoteBottomSyncLastBurstSentAt = 0;
    let remoteBottomSyncObservedProgress = false;

    const clearRemoteBottomSyncTimers = () => {
      if (remoteBottomSyncTimer !== null) {
        window.clearTimeout(remoteBottomSyncTimer);
        remoteBottomSyncTimer = null;
      }
      if (remoteBottomSyncNextStepTimer !== null) {
        window.clearTimeout(remoteBottomSyncNextStepTimer);
        remoteBottomSyncNextStepTimer = null;
      }
    };

    const cancelRemoteBottomSync = () => {
      cancelMobileBackfill();
      remoteBottomSyncActiveRef.current = false;
      remoteBottomSyncPhase = 'idle';
      remoteBottomSyncRounds = 0;
      remoteBottomSyncQuietRetries = 0;
      remoteBottomSyncLastBurstSentAt = 0;
      remoteBottomSyncObservedProgress = false;
      clearRemoteBottomSyncTimers();
    };
    cancelRemoteBottomSyncRef.current = cancelRemoteBottomSync;

    const finishRemoteBottomSync = (confirmedAtBottom: boolean) => {
      if (disposed || !remoteBottomSyncActiveRef.current) return;
      clearRemoteBottomSyncTimers();
      remoteBottomSyncActiveRef.current = false;
      remoteBottomSyncPhase = 'idle';
      remoteBottomSyncRounds = 0;
      remoteBottomSyncQuietRetries = 0;
      remoteBottomSyncObservedProgress = false;
      if (confirmedAtBottom) {
        stitcherRef.current.markRemoteAtBottom();
      }
      stitcherRef.current.scrollToBottom();
      const atLive = stitcherRef.current.isAtLiveBottom();
      const unseen = stitcherRef.current.hasUnseenOutput();
      setIsAtBottom((prev) => (prev === atLive ? prev : atLive));
      setHasUnseenOutput((prev) => (prev === unseen ? prev : unseen));
      const meta = lastAltRenderMetaRef.current;
      if (
        lastFrameRef.current?.alternateOn &&
        meta &&
        meta.rows === term.rows &&
        meta.cols === term.cols
      ) {
        const vp = stitcherRef.current.renderViewport({
          viewportRows: meta.visibleRows,
          wrapCols: meta.wrapCols,
          chromeMode: meta.chromeMode,
          prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
          overscanRows: meta.overscanRows,
        });
        lastAltViewportRef.current = vp;
        visualRowMapRef.current = vp.visualRowMap;
        renderedScrollBoundsRef.current = {
          rowsAbove: vp.edgePrefetch.rowsAboveViewport,
          rowsBelow: vp.edgePrefetch.rowsBelowViewport,
        };
        paintStitchedAltViewport(0);
      }
    };

    const computeFastDownBatchTicks = (linesEstimate: number): number =>
      Math.max(
        BOTTOM_SYNC_MIN_BURST_TICKS,
        Math.min(
          BOTTOM_SYNC_MAX_BURST_TICKS,
          Math.ceil(Math.max(1, linesEstimate) / 2.2) + 8,
        ),
      );

    const dispatchBottomSyncBurst = (
      ticks: number,
      phase: 'descending' | 'confirming',
    ) => {
      clearRemoteBottomSyncTimers();
      if (disposed || !remoteBottomSyncActiveRef.current) return;
      const curFrame = lastFrameRef.current;
      if (!curFrame || !curFrame.alternateOn) {
        finishRemoteBottomSync(true);
        return;
      }
      if (remoteBottomSyncRounds >= MAX_BOTTOM_SYNC_ROUNDS) {
        const badgeBelow = lastAltViewportRef.current?.remoteDownScrollCount ?? 0;
        finishRemoteBottomSync(badgeBelow === 0);
        return;
      }

      remoteBottomSyncPhase = phase;
      remoteBottomSyncRounds += 1;
      remoteBottomSyncLastBurstSentAt = performance.now();
      emitRemoteWheel('down', ticks, undefined, undefined, curFrame, { fastScroll: true });

      const isRemoteHost = pane.hostId !== 'local';
      const quietWaitMs =
        phase === 'confirming'
          ? isRemoteHost
            ? 460
            : 300
          : isRemoteHost
            ? 950
            : 620;

      remoteBottomSyncTimer = window.setTimeout(() => {
        remoteBottomSyncTimer = null;
        if (disposed || !remoteBottomSyncActiveRef.current) return;
        const badgeBelow = lastAltViewportRef.current?.remoteDownScrollCount ?? 0;
        if (badgeBelow > 0) {
          if (remoteBottomSyncQuietRetries < BOTTOM_SYNC_MAX_QUIET_RETRIES) {
            remoteBottomSyncQuietRetries += 1;
            dispatchBottomSyncBurst(computeFastDownBatchTicks(badgeBelow), 'descending');
            return;
          }
          // Still visibly scrolled up: stop without falsely clearing `remoteScrolledUp`
          finishRemoteBottomSync(false);
          return;
        }
        // Server suppressed duplicate frame after wheel-down burst -> proven at physical bottom
        finishRemoteBottomSync(true);
      }, quietWaitMs);
    };

    onRemoteBottomSyncFrameRef.current = (ingest, vp) => {
      if (disposed || !remoteBottomSyncActiveRef.current) return;
      const badgeBelow = vp.remoteDownScrollCount;
      const snap = stitcherRef.current.getSnapshot();
      const knownBelow =
        stitcherRef.current.getLinesBelowRemoteWindow() + snap.evictedNewerCount;
      const elapsedSinceBurst = performance.now() - remoteBottomSyncLastBurstSentAt;
      const movedDown = ingest.outcome === 'scrolled_down' || ingest.outcome === 'reset';

      // Ignore spinner/clock-only ticks landing right before our just-sent burst executes in tmux
      if (!movedDown && badgeBelow === 0 && knownBelow === 0 && elapsedSinceBurst < 45) {
        return;
      }

      clearRemoteBottomSyncTimers();
      remoteBottomSyncQuietRetries = 0;
      if (movedDown) {
        remoteBottomSyncObservedProgress = true;
      }

      if (remoteBottomSyncRounds >= MAX_BOTTOM_SYNC_ROUNDS) {
        finishRemoteBottomSync(badgeBelow === 0 && knownBelow === 0);
        return;
      }

      if (badgeBelow > 0 || knownBelow > 0) {
        const nextTicks = computeFastDownBatchTicks(Math.max(badgeBelow, knownBelow));
        remoteBottomSyncNextStepTimer = window.setTimeout(() => {
          remoteBottomSyncNextStepTimer = null;
          dispatchBottomSyncBurst(nextTicks, 'descending');
        }, 18);
        return;
      }

      if (movedDown) {
        // If our confirmation probe STILL moved the screen down (e.g. non-badge TUI like Claude),
        // resume full-speed descent; otherwise run one confirmation probe to prove we hit bottom.
        const nextPhase: 'descending' | 'confirming' =
          remoteBottomSyncPhase === 'confirming' ? 'descending' : 'confirming';
        const nextTicks =
          nextPhase === 'descending' ? BOTTOM_SYNC_MAX_BURST_TICKS : BOTTOM_SYNC_CONFIRM_TICKS;
        remoteBottomSyncNextStepTimer = window.setTimeout(() => {
          remoteBottomSyncNextStepTimer = null;
          dispatchBottomSyncBurst(nextTicks, nextPhase);
        }, 18);
        return;
      }

      if (
        remoteBottomSyncPhase === 'confirming' ||
        remoteBottomSyncObservedProgress ||
        elapsedSinceBurst >= 45
      ) {
        finishRemoteBottomSync(true);
      }
    };

    const syncRemoteToBottom = (totalBelowLines: number) => {
      cancelRemoteBottomSync();
      const frame = lastFrameRef.current;
      if (disposed || !frame || !frame.alternateOn) {
        stitcherRef.current.markRemoteAtBottom();
        return;
      }
      remoteBottomSyncActiveRef.current = true;
      const initialEst = Math.max(
        totalBelowLines,
        stitcherRef.current.getRemoteDownScrollCount(),
      );
      const initialTicks =
        initialEst > 0 ? computeFastDownBatchTicks(initialEst) : BOTTOM_SYNC_CONFIRM_TICKS;
      dispatchBottomSyncBurst(initialTicks, initialEst > 0 ? 'descending' : 'confirming');
    };
    syncRemoteToBottomRef.current = syncRemoteToBottom;

    // Proactive edge prefetch: start prefetching ~36 rows ahead of the cached edge with
    // per-direction cooldown, direction-reversal hysteresis, and in-flight frame budgeting so
    // monotonic scrolling stays smooth while rapid alternating UP/DOWN scrolls never thrash
    // remote `agy` or overshoot >50% frame overlap.
    const maybeTriggerEdgePrefetch = (
      dir: 'up' | 'down',
      clientX?: number,
      clientY?: number,
      vpOverride?: AltScrollViewportResult | null,
    ) => {
      const frame = lastFrameRef.current;
      const vp = vpOverride ?? lastAltViewportRef.current;
      if (!frame || !frame.alternateOn || !vp) return;
      const prefDir = getEdgePrefetchDirection(vp, dir, ALT_PREFETCH_THRESHOLD_ROWS);
      if (prefDir !== dir) return;

      const remaining =
        dir === 'up' ? vp.edgePrefetch.rowsAboveViewport : vp.edgePrefetch.rowsBelowViewport;
      const now = performance.now();

      // Suppress speculative prefetch right after a direction reversal while plenty of cached
      // rows remain locally, avoiding unnecessary remote wheel bursts during UP/DOWN oscillation.
      if (
        remaining > ALT_URGENT_EDGE_ROWS &&
        now - lastDirReversalAt < ALT_REVERSAL_PREFETCH_GRACE_MS &&
        monotonicRowsInDir < ALT_REVERSAL_MIN_MONOTONIC_ROWS
      ) {
        return;
      }

      if (now - lastEdgePrefetchAtByDir[dir] < ALT_EDGE_PREFETCH_COOLDOWN_MS) {
        return;
      }

      const safeMax = getMaxSafeRemoteWheelTicks(vp);
      const budget = getRemainingInFlightBudget(dir, safeMax, now);
      if (budget <= 0) {
        return;
      }

      lastEdgePrefetchAtByDir[dir] = now;
      const desiredTicks =
        remaining <= 12 ? safeMax : remaining <= 24 ? Math.min(2, safeMax) : 1;
      const ticks = Math.min(desiredTicks, budget);
      if (ticks > 0) {
        queueRemoteWheel(dir, ticks, clientX, clientY);
      }
    };

    const triggerOverscanRebaseIfNeeded = (
      dir: 'up' | 'down',
      clientX?: number,
      clientY?: number,
    ) => {
      const overscan = activeOverscanRowsRef.current;
      const meta = lastAltRenderMetaRef.current;
      if (overscan <= 0 || !meta || pendingTransformRebaseRef.current) return;
      const cellH = Math.max(8, actualCellHeightPxRef.current);
      const curSub = subRowPxRef.current;
      const bounds = renderedScrollBoundsRef.current;
      const maxUpPx = Math.min(overscan, bounds.rowsAbove) * cellH;
      const minDownPx = -Math.min(overscan, bounds.rowsBelow) * cellH;
      const rebaseTriggerPx = cellH * 2.0;
      const atCushionLimit =
        (curSub > 0 && curSub >= maxUpPx - 0.5 && bounds.rowsAbove > overscan) ||
        (curSub < 0 && curSub <= minDownPx + 0.5 && bounds.rowsBelow > overscan);
      if (Math.abs(curSub) < rebaseTriggerPx && !atCushionLimit) return;
      const wantedShift = Math.trunc(curSub / cellH);
      if (wantedShift === 0) return;

      const step = stitcherRef.current.scrollByVisualRows(wantedShift, {
        viewportRows: meta.visibleRows,
        wrapCols: meta.wrapCols,
        chromeMode: meta.chromeMode,
        prefetchThresholdRows: ALT_PREFETCH_THRESHOLD_ROWS,
        overscanRows: overscan,
      });
      if (step.consumedRows !== 0) {
        lastAltViewportRef.current = step.viewport;
        visualRowMapRef.current = step.viewport.visualRowMap;
        const atLiveBottom = remoteBottomSyncActiveRef.current
          ? true
          : step.viewport.isAtLiveBottom;
        const unseenNow = remoteBottomSyncActiveRef.current
          ? false
          : step.viewport.hasUnseenOutput;
        setIsAtBottom((prev) => (prev === atLiveBottom ? prev : atLiveBottom));
        setHasUnseenOutput((prev) => (prev === unseenNow ? prev : unseenNow));
        paintStitchedAltViewport(step.consumedRows);
        maybeTriggerEdgePrefetch(dir, clientX, clientY, step.viewport);
      }
    };

    // Sub-pixel 120Hz GPU compositor scroll inside the 10-row overscan cushion:
    // Every 1px of finger motion translates `.xterm-screen` by 1px with 0ms lag & 0 DOM writes,
    // rebasing cleanly in the background inside `term.onRender` with 0.0px twitch.
    const scrollAltPixels = (
      deltaPx: number,
      clientX?: number,
      clientY?: number,
    ): {
      consumedPx: number;
      remainingPx: number;
      viewport: AltScrollViewportResult | null;
      waitingForRebase: boolean;
    } => {
      const overscan = activeOverscanRowsRef.current;
      const meta = lastAltRenderMetaRef.current;
      const vpNow = lastAltViewportRef.current;
      if (overscan <= 0 || !meta || !vpNow) {
        return { consumedPx: 0, remainingPx: deltaPx, viewport: vpNow, waitingForRebase: false };
      }

      const cellH = Math.max(8, actualCellHeightPxRef.current);
      const bounds = renderedScrollBoundsRef.current;
      const maxUpPx = Math.min(overscan, bounds.rowsAbove) * cellH;
      const minDownPx = -Math.min(overscan, bounds.rowsBelow) * cellH;

      if (pendingRebaseOverflowPxRef.current * deltaPx < 0) {
        pendingRebaseOverflowPxRef.current = 0;
      }

      const prevSub = subRowPxRef.current;
      const nextSub = Math.max(minDownPx, Math.min(maxUpPx, prevSub + deltaPx));
      const consumedPx = nextSub - prevSub;
      const remainingPx = deltaPx - consumedPx;
      subRowPxRef.current = nextSub;

      const dir: 'up' | 'down' = deltaPx > 0 ? 'up' : 'down';
      if (consumedPx !== 0) {
        if (lastUserScrollDir === dir) {
          monotonicRowsInDir += Math.abs(consumedPx) / cellH;
        }
        applySubRowTransform();
      }

      triggerOverscanRebaseIfNeeded(dir, clientX, clientY);
      maybeTriggerEdgePrefetch(dir, clientX, clientY, lastAltViewportRef.current);

      const latestVp = lastAltViewportRef.current ?? vpNow;
      if (nextSub > cellH * 1.1 && latestVp.isAtLiveBottom) {
        setIsAtBottom((prev) => (prev ? false : prev));
      } else if (
        nextSub <= 1 &&
        latestVp.isAtLiveBottom &&
        !remoteBottomSyncActiveRef.current
      ) {
        setIsAtBottom((prev) => (prev ? prev : true));
      }

      const hasMoreLocalBeyondCushion =
        (deltaPx > 0 && bounds.rowsAbove > overscan) ||
        (deltaPx < 0 && bounds.rowsBelow > overscan);
      const waitingForRebase =
        Math.abs(remainingPx) > 0.5 &&
        Boolean(pendingTransformRebaseRef.current) &&
        hasMoreLocalBeyondCushion;

      if (waitingForRebase) {
        // Bank overflow pixels while the rebase finishes instead of discarding them on fast flicks
        const maxBank = cellH * 4;
        pendingRebaseOverflowPxRef.current = Math.max(
          -maxBank,
          Math.min(maxBank, pendingRebaseOverflowPxRef.current + remainingPx),
        );
      }

      return {
        consumedPx,
        remainingPx: waitingForRebase ? 0 : remainingPx,
        viewport: latestVp,
        waitingForRebase,
      };
    };

    onAfterRebaseCommitRef.current = () => {
      if (disposed || activeOverscanRowsRef.current <= 0) return;
      const banked = pendingRebaseOverflowPxRef.current;
      if (Math.abs(banked) >= 0.5) {
        pendingRebaseOverflowPxRef.current = 0;
        scrollAltPixels(banked);
        return;
      }
      const curSub = subRowPxRef.current;
      if (Math.abs(curSub) >= Math.max(8, actualCellHeightPxRef.current) * 2.0) {
        triggerOverscanRebaseIfNeeded(curSub > 0 ? 'up' : 'down');
      }
    };

    const recordPendingRemoteScrollUp = (wantedVisualRows: number) => {
      const now = performance.now();
      const prev = pendingRemoteScrollUpRef.current;
      const base = prev && now - prev.at < PENDING_REMOTE_SCROLL_UP_TTL_MS ? prev.rows : 0;
      pendingRemoteScrollUpRef.current = {
        rows: Math.min(12, base + Math.max(1, Math.trunc(wantedVisualRows))),
        at: now,
      };
    };

    // Smooth RAF pacing for Desktop multi-row mouse-wheel detents so a 4-row wheel click
    // glides across 2-3 frames instead of jumping abruptly.
    let desktopWheelCarryRows = 0;
    let desktopWheelRafId: number | null = null;
    let desktopWheelLastPt: { x: number; y: number } | null = null;
    const cancelDesktopWheelGlide = () => {
      desktopWheelCarryRows = 0;
      if (desktopWheelRafId !== null) {
        window.cancelAnimationFrame(desktopWheelRafId);
        desktopWheelRafId = null;
      }
    };

    // Atomically cancel any stale opposite-direction glide, queued remote wheel timers,
    // accumulator carry-over, banked overscan overflow, and momentum on direction reversal.
    const onUserScrollDirection = (dir: 'up' | 'down', now: number) => {
      if (dir === 'up') {
        cancelRemoteBottomSync();
      } else {
        pendingRemoteScrollUpRef.current = null;
      }
      cancelOppositeRemoteWheel(dir);
      if (lastUserScrollDir !== null && lastUserScrollDir !== dir) {
        lastDirReversalAt = now;
        monotonicRowsInDir = 0;
        cancelDesktopWheelGlide();
        wheelLocalAccumPx = 0;
        wheelRemoteAccumPx = 0;
        touchAccumPx = 0;
        altSliceAccumPx = 0;
        pendingRebaseOverflowPxRef.current = 0;
        if (vertMomentumRafId !== null || remoteMomentumTimer !== null) {
          cancelAllMomentumRef.current?.();
        }
      }
      lastUserScrollDir = dir;
    };

    const pumpDesktopWheelGlide = () => {
      desktopWheelRafId = null;
      if (disposed || desktopWheelCarryRows === 0 || !lastFrameRef.current?.alternateOn) {
        desktopWheelCarryRows = 0;
        return;
      }
      const sign = Math.sign(desktopWheelCarryRows);
      const abs = Math.abs(desktopWheelCarryRows);
      const stepRows = sign * Math.max(1, Math.ceil(abs / 2));
      desktopWheelCarryRows -= stepRows;
      const res = scrollStitchedAltByRowsRef.current(stepRows);
      if (res) {
        const dir: 'up' | 'down' = stepRows > 0 ? 'up' : 'down';
        if (dir === 'down') {
          pendingRemoteScrollUpRef.current = null;
        }
        if (res.consumedRows !== 0 && lastUserScrollDir === dir) {
          monotonicRowsInDir += Math.abs(res.consumedRows);
        }
        maybeTriggerEdgePrefetch(dir, desktopWheelLastPt?.x, desktopWheelLastPt?.y, res.viewport);
        if (res.remainingRows !== 0) {
          desktopWheelCarryRows = 0;
          return;
        }
      } else {
        desktopWheelCarryRows = 0;
        return;
      }
      if (desktopWheelCarryRows !== 0) {
        desktopWheelRafId = window.requestAnimationFrame(pumpDesktopWheelGlide);
      }
    };

    let lastWheelZoomAt = 0;

    const onWheel = (ev: WheelEvent) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        ev.stopPropagation();
        const now = performance.now();
        if (now - lastWheelZoomAt < 45) return;
        lastWheelZoomAt = now;
        if (ev.deltaY < 0) {
          const base = appliedFontSizeRef.current || fontSizeRef.current;
          onChangeFontSizeRef.current(clampTerminalFontSize(base + 1, defaultFontSizeRef.current));
        } else if (ev.deltaY > 0) {
          const base = appliedFontSizeRef.current || fontSizeRef.current;
          onChangeFontSizeRef.current(clampTerminalFontSize(base - 1, defaultFontSizeRef.current));
        }
        return;
      }

      const frame = lastFrameRef.current;
      if (!frame || (!frame.mouseEnabled && !frame.alternateOn)) {
        // Normal screen buffer: let xterm.js scroll native scrollback cleanly, and immediately
        // unstick on explicit upward wheel (never gated behind ignoreScrollUntilRef) so active
        // live output never yanks the user back to bottom!
        if (ev.deltaY !== 0) {
          activeScrollUntilRef.current = performance.now() + 250;
          if (ev.deltaY < 0 && term.buffer.active.baseY > 0) {
            stickToBottomRef.current = false;
            setIsAtBottom((prev) => (prev ? false : prev));
          }
        }
        return;
      }

      if (ev.deltaY === 0) return;
      ev.preventDefault();
      ev.stopPropagation();

      const now = performance.now();
      activeScrollUntilRef.current = now + 250;
      const dir: 'up' | 'down' = ev.deltaY < 0 ? 'up' : 'down';
      if (vertMomentumRafId !== null) {
        window.cancelAnimationFrame(vertMomentumRafId);
        vertMomentumRafId = null;
      }
      if (remoteMomentumTimer !== null) {
        window.clearTimeout(remoteMomentumTimer);
        remoteMomentumTimer = null;
      }
      isMomentumActiveRef.current = horizMomentumRafId !== null;
      onUserScrollDirection(dir, now);

      const deltaPx =
        ev.deltaMode === 1
          ? ev.deltaY * 34
          : ev.deltaMode === 2
            ? ev.deltaY * 240
            : ev.deltaY;

      if (wheelLocalAccumPx * deltaPx < 0 || now - lastWheelScrollAt > 260) {
        wheelLocalAccumPx = 0;
      }
      if (wheelRemoteAccumPx * deltaPx < 0 || now - lastWheelScrollAt > 260) {
        wheelRemoteAccumPx = 0;
      }

      if (frame.alternateOn) {
        if (desktopWheelCarryRows !== 0 && Math.sign(desktopWheelCarryRows) !== (dir === 'up' ? 1 : -1)) {
          cancelDesktopWheelGlide();
        }
        desktopWheelLastPt = { x: ev.clientX, y: ev.clientY };

        wheelLocalAccumPx += deltaPx;
        let wantedLocalRows = Math.min(
          6,
          Math.floor(Math.abs(wheelLocalAccumPx) / DESKTOP_LOCAL_ROW_PX),
        );
        if (wantedLocalRows > 0) {
          wheelLocalAccumPx -= Math.sign(wheelLocalAccumPx) * wantedLocalRows * DESKTOP_LOCAL_ROW_PX;
        } else if (Math.abs(deltaPx) >= 14 && now - lastWheelScrollAt > 120) {
          wantedLocalRows = 1;
          wheelLocalAccumPx = 0;
        }

        let consumedLocally = 0;
        let hitBoundary = true;
        let latestVp = lastAltViewportRef.current;

        if (wantedLocalRows > 0) {
          const signedWanted = dir === 'up' ? wantedLocalRows : -wantedLocalRows;
          const availInDir = latestVp
            ? dir === 'up'
              ? latestVp.edgePrefetch.rowsAboveViewport
              : latestVp.edgePrefetch.rowsBelowViewport
            : 0;
          if (wantedLocalRows >= 3 && availInDir >= wantedLocalRows + Math.abs(desktopWheelCarryRows)) {
            const firstStep = dir === 'up' ? 2 : -2;
            const step = scrollStitchedAltByRowsRef.current(firstStep);
            if (step) {
              consumedLocally = Math.abs(step.consumedRows);
              hitBoundary = step.remainingRows !== 0;
              latestVp = step.viewport;
              lastWheelScrollAt = now;
              if (consumedLocally > 0) {
                monotonicRowsInDir += consumedLocally;
              }
              maybeTriggerEdgePrefetch(dir, ev.clientX, ev.clientY, step.viewport);
              const rest = signedWanted - firstStep;
              if (rest !== 0 && !hitBoundary) {
                desktopWheelCarryRows = Math.max(-12, Math.min(12, desktopWheelCarryRows + rest));
                if (desktopWheelRafId === null) {
                  desktopWheelRafId = window.requestAnimationFrame(pumpDesktopWheelGlide);
                }
              }
            }
          } else {
            cancelDesktopWheelGlide();
            const step = scrollStitchedAltByRowsRef.current(signedWanted);
            if (step) {
              consumedLocally = Math.abs(step.consumedRows);
              hitBoundary = step.remainingRows !== 0;
              latestVp = step.viewport;
              if (consumedLocally > 0) {
                lastWheelScrollAt = now;
                monotonicRowsInDir += consumedLocally;
                // Only fire proactive edge prefetch when we did NOT hit the boundary;
                // boundary crossings already forward the exact remote wheel remainder below.
                if (!hitBoundary) {
                  maybeTriggerEdgePrefetch(dir, ev.clientX, ev.clientY, step.viewport);
                }
              }
            }
          }
        } else if (latestVp) {
          const canScrollLocally =
            dir === 'up'
              ? latestVp.edgePrefetch.rowsAboveViewport > 0
              : latestVp.edgePrefetch.rowsBelowViewport > 0;
          if (canScrollLocally) {
            wheelRemoteAccumPx = 0;
            return;
          }
        }

        if (!hitBoundary) {
          pendingRemoteScrollUpRef.current = null;
          wheelRemoteAccumPx = 0;
          return;
        }

        const remoteDeltaPx =
          consumedLocally > 0 && wantedLocalRows > 0
            ? Math.sign(deltaPx) *
              Math.max(
                DESKTOP_LOCAL_ROW_PX,
                Math.abs(deltaPx) * ((wantedLocalRows - consumedLocally) / wantedLocalRows),
              )
            : deltaPx;

        const maxSafeTicks = getMaxSafeRemoteWheelTicks(latestVp);
        wheelRemoteAccumPx += remoteDeltaPx;
        let remoteTicks = Math.min(
          Math.min(2, maxSafeTicks),
          Math.floor(Math.abs(wheelRemoteAccumPx) / DESKTOP_REMOTE_WHEEL_PX),
        );
        if (remoteTicks > 0) {
          wheelRemoteAccumPx -=
            Math.sign(wheelRemoteAccumPx) * remoteTicks * DESKTOP_REMOTE_WHEEL_PX;
        } else if (
          consumedLocally === 0 &&
          Math.abs(deltaPx) >= 48 &&
          now - lastWheelScrollAt > 140
        ) {
          remoteTicks = 1;
          wheelRemoteAccumPx = 0;
        }

        if (remoteTicks > 0) {
          if (dir === 'down' && latestVp?.isAtLocalBottom && !latestVp.remoteScrolledUp) {
            remoteTicks = resolveLiveBottomRemoteDownTicks(remoteTicks, now);
            if (remoteTicks <= 0) {
              wheelRemoteAccumPx = 0;
              return;
            }
          }
          lastWheelScrollAt = now;
          if (dir === 'up') {
            recordPendingRemoteScrollUp(Math.max(3, wantedLocalRows || 3));
          }
          queueRemoteWheel(dir, remoteTicks, ev.clientX, ev.clientY);
        } else if (consumedLocally > 0 && latestVp) {
          // Crossed into the local edge with partial remainder below one full wheel detent:
          // prefetch cleanly via guarded edge prefetch without waiting for a dead extra click.
          maybeTriggerEdgePrefetch(dir, ev.clientX, ev.clientY, latestVp);
        }
        return;
      }

      // Non-alt-screen mouse-enabled pane: calibrated coalesced remote wheel (1 detent = 1 tick)
      wheelRemoteAccumPx += deltaPx;
      let remoteTicks = Math.min(
        2,
        Math.floor(Math.abs(wheelRemoteAccumPx) / DESKTOP_REMOTE_WHEEL_PX),
      );
      if (remoteTicks > 0) {
        wheelRemoteAccumPx -=
          Math.sign(wheelRemoteAccumPx) * remoteTicks * DESKTOP_REMOTE_WHEEL_PX;
      } else if (Math.abs(deltaPx) >= 48 && now - lastWheelScrollAt > 140) {
        remoteTicks = 1;
        wheelRemoteAccumPx = 0;
      }
      if (remoteTicks > 0) {
        lastWheelScrollAt = now;
        queueRemoteWheel(dir, remoteTicks, ev.clientX, ev.clientY);
      }
    };
    hostEl.addEventListener('wheel', onWheel, { passive: false, capture: true });

    // Register 2-finger pinch-to-zoom FIRST in capture phase so 2-finger moves take priority
    const detachPinchZoom = attachTerminalPinchZoom(hostEl, {
      getFontSize: () => appliedFontSizeRef.current || fontSizeRef.current,
      getDefaultFontSize: () => defaultFontSizeRef.current,
      onChangeFontSize: (next) => onChangeFontSizeRef.current(next),
      onPinchStateChange: (active, nextSize) => {
        lastTouchGestureAtRef.current = performance.now();
        if (pinchHudTimerRef.current !== null) {
          window.clearTimeout(pinchHudTimerRef.current);
          pinchHudTimerRef.current = null;
        }
        setPinchHudSize(nextSize);
        if (!active) {
          pinchHudTimerRef.current = window.setTimeout(() => {
            pinchHudTimerRef.current = null;
            setPinchHudSize(null);
          }, 650);
        }
      },
    });

    // Direct in-place touch selection: explicitly enabled only via the "选字" keybar toggle
    let touchSelectCtrl: TerminalTouchSelectionController | null = attachTerminalTouchSelection(
      hostEl,
      term,
      {
        isSelectMode: () => selectModeRef.current,
        onSelectionChange: (endpoints, enterMode) => {
          applySelectionEndpointsRef.current(endpoints, enterMode);
        },
        onGestureActive: () => {
          lastTouchGestureAtRef.current = performance.now();
        },
      },
    );

    const viewportEl = hostEl.querySelector('.xterm-viewport') as HTMLElement | null;

    // Unified capture-phase single-finger touch controller (1:1 horizontal pan + 1:1 vertical scroll
    // + smooth RAF momentum + coalesced remote TUI wheel):
    // Runs BEFORE xterm.js's built-in bubble listener on `.xterm`, which otherwise swallows
    // touchmove events whenever dy===0 or scrollHeight>clientHeight.
    let touchStartX: number | null = null;
    let touchStartY: number | null = null;
    let touchStartAt = 0;
    let touchHadMultiTouch = false;
    let touchLastX: number | null = null;
    let touchLastY: number | null = null;
    let touchLastMoveAt = 0;
    let touchVelocityX = 0;
    let touchVelocityY = 0;
    let touchSamplesY: Array<{ y: number; t: number }> = [];
    let touchAxis: 'none' | 'x' | 'y' = 'none';
    let lastTouchScrollMode: 'none' | 'alt_slice' | 'local' | 'remote' = 'none';
    const TOUCH_REMOTE_STEP_PX = 38;
    const TOUCH_LOCK_THRESHOLD_PX = 5;
    let cleanupDetachedTouchGuard: (() => void) | null = null;
    const detachTouchTargetGuard = () => {
      if (cleanupDetachedTouchGuard) {
        cleanupDetachedTouchGuard();
        cleanupDetachedTouchGuard = null;
      }
    };

    const recordTouchSampleY = (y: number, now: number) => {
      touchSamplesY.push({ y, t: now });
      const cutoff = now - 110;
      while (touchSamplesY.length > 8 || (touchSamplesY.length > 2 && touchSamplesY[0].t < cutoff)) {
        touchSamplesY.shift();
      }
    };

    const computeFlingVelocityY = (now: number): number => {
      if (touchSamplesY.length < 2) return 0;
      const latest = touchSamplesY[touchSamplesY.length - 1];
      if (now - latest.t > 95) return 0;
      let oldest = touchSamplesY[0];
      for (let i = touchSamplesY.length - 2; i >= 0; i--) {
        oldest = touchSamplesY[i];
        if (latest.t - oldest.t >= 55) break;
      }
      const dt = latest.t - oldest.t;
      if (dt < 8) return touchVelocityY;
      return (latest.y - oldest.y) / dt;
    };

    const onHostScroll = () => {
      if (selectModeRef.current) {
        syncSelectionHudRef.current();
      }
    };
    hostEl.addEventListener('scroll', onHostScroll, { passive: true });

    // Dispatch remote terminal clicks from mousedown -> mouseup rather than DOM `click`:
    // xterm.js DomRenderer replaces <span> children on the cursor/prompt row synchronously on
    // focus/refresh during mousedown, which detaches the mousedown target and causes browsers
    // to suppress the synthetic DOM `click` event right on the input box.
    const onMouseDown = (ev: MouseEvent) => {
      if (mobileComposerOnlyRef.current) {
        mouseDownPointRef.current = null;
        // Stop propagation in capture phase BEFORE xterm.js's bubble mousedown listener on
        // `.xterm-screen` runs `e.preventDefault(); this.focus()`, which would steal focus into
        // `.xterm-helper-textarea`, summon the mobile soft keyboard, and prevent dismissing the
        // WeChat composer keyboard when tapping the upper terminal.
        ev.stopPropagation();
        return;
      }
      if (
        ev.button === 0 &&
        ev.detail <= 1 &&
        !ev.shiftKey &&
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey &&
        !selectModeRef.current
      ) {
        mouseDownPointRef.current = { x: ev.clientX, y: ev.clientY, at: performance.now() };
      } else {
        mouseDownPointRef.current = null;
      }
    };
    const onMouseUp = (ev: MouseEvent) => {
      const downPt = mouseDownPointRef.current;
      mouseDownPointRef.current = null;
      if (disposed || !downPt || ev.button !== 0 || selectModeRef.current || mobileComposerOnlyRef.current) {
        return;
      }
      const now = performance.now();
      if (
        now - lastTouchGestureAtRef.current < 260 ||
        now - lastTapClickHandledAtRef.current < 500
      ) {
        return;
      }
      if (ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) {
        return;
      }
      if (now - downPt.at > 800 || Math.hypot(ev.clientX - downPt.x, ev.clientY - downPt.y) >= 5) {
        return;
      }
      if (term.hasSelection()) {
        return;
      }
      const ta = term.textarea;
      if (ta && document.activeElement !== ta) {
        try {
          ta.focus({ preventScroll: true });
        } catch {
          term.focus();
        }
      }
      emitRemoteClickRef.current?.(ev.clientX, ev.clientY);
    };
    hostEl.addEventListener('mousedown', onMouseDown, { passive: true, capture: true });
    window.addEventListener('mouseup', onMouseUp, { passive: true });

    const flushDeferredNormalFrameIfAtBottom = () => {
      if (
        disposed ||
        selectModeRef.current ||
        clipboardCtrl?.isPointerSelecting() ||
        isTouchDraggingRef.current ||
        isMomentumActiveRef.current
      ) {
        return;
      }
      const curFrame = lastFrameRef.current;
      if (!curFrame || curFrame.alternateOn) return;
      const buf = term.buffer.active;
      const nearBottom = buf.baseY - buf.viewportY <= 2;
      stickToBottomRef.current = nearBottom;
      setIsAtBottom((prev) => (prev === nearBottom ? prev : nearBottom));
      if (nearBottom && pendingFrameRef.current) {
        const pending = pendingFrameRef.current;
        pendingFrameRef.current = null;
        setHasUnseenOutput(false);
        renderFrameToXterm(pending);
      }
    };

    const syncMomentumFlag = () => {
      isMomentumActiveRef.current =
        horizMomentumRafId !== null || vertMomentumRafId !== null || remoteMomentumTimer !== null;
    };

    const cancelAllMomentum = () => {
      if (horizMomentumRafId !== null) {
        window.cancelAnimationFrame(horizMomentumRafId);
        horizMomentumRafId = null;
      }
      if (vertMomentumRafId !== null) {
        window.cancelAnimationFrame(vertMomentumRafId);
        vertMomentumRafId = null;
      }
      if (remoteMomentumTimer !== null) {
        window.clearTimeout(remoteMomentumTimer);
        remoteMomentumTimer = null;
      }
      cancelDesktopWheelGlide();
      pendingRebaseOverflowPxRef.current = 0;
      isMomentumActiveRef.current = false;
    };
    cancelAllMomentumRef.current = cancelAllMomentum;

    const syncLocalViewportOffsetFromScrollTop = (nextTop: number, maxTop: number) => {
      const frame = lastFrameRef.current;
      if (!frame?.alternateOn) return;
      const baseY = term.buffer.active.baseY;
      if (baseY <= 0 || maxTop <= 0) {
        altLocalViewportOffsetRef.current = 0;
        return;
      }
      const ratioFromBottom = Math.max(0, Math.min(1, (maxTop - nextTop) / maxTop));
      altLocalViewportOffsetRef.current = Math.round(ratioFromBottom * baseY);
    };

    const startHorizontalMomentum = (initialVelocityPxPerMs: number) => {
      if (horizMomentumRafId !== null) {
        window.cancelAnimationFrame(horizMomentumRafId);
        horizMomentumRafId = null;
      }
      let velocity = Math.max(-3.5, Math.min(3.5, initialVelocityPxPerMs));
      if (Math.abs(velocity) < 0.12) {
        syncMomentumFlag();
        return;
      }
      let prevTime = performance.now();
      const step = (now: number) => {
        if (disposed) {
          horizMomentumRafId = null;
          syncMomentumFlag();
          return;
        }
        activeScrollUntilRef.current = now + 250;
        const dt = Math.min(32, Math.max(4, now - prevTime));
        prevTime = now;
        const maxScrollLeft = Math.max(0, hostEl.scrollWidth - hostEl.clientWidth);
        if (maxScrollLeft <= 0) {
          horizMomentumRafId = null;
          syncMomentumFlag();
          return;
        }
        const prevLeft = hostEl.scrollLeft;
        const nextLeft = Math.max(0, Math.min(maxScrollLeft, prevLeft - velocity * dt));
        hostEl.scrollLeft = nextLeft;
        velocity *= Math.pow(0.92, dt / 16.67);
        if (Math.abs(velocity) < 0.03 || Math.abs(nextLeft - prevLeft) < 0.1) {
          horizMomentumRafId = null;
          syncMomentumFlag();
          return;
        }
        horizMomentumRafId = window.requestAnimationFrame(step);
      };
      horizMomentumRafId = window.requestAnimationFrame(step);
      syncMomentumFlag();
    };

    const startVerticalLocalMomentum = (initialVelocityPxPerMs: number) => {
      if (!viewportEl) return;
      if (vertMomentumRafId !== null) {
        window.cancelAnimationFrame(vertMomentumRafId);
        vertMomentumRafId = null;
      }
      let velocity = Math.max(-3.8, Math.min(3.8, initialVelocityPxPerMs));
      if (Math.abs(velocity) < 0.12) {
        syncMomentumFlag();
        flushDeferredNormalFrameIfAtBottom();
        return;
      }
      let prevTime = performance.now();
      const step = (now: number) => {
        if (disposed || !viewportEl) {
          vertMomentumRafId = null;
          syncMomentumFlag();
          return;
        }
        activeScrollUntilRef.current = now + 250;
        const dt = Math.min(32, Math.max(4, now - prevTime));
        prevTime = now;
        const maxTop = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
        if (maxTop <= 0) {
          vertMomentumRafId = null;
          syncMomentumFlag();
          flushDeferredNormalFrameIfAtBottom();
          return;
        }
        const prevTop = viewportEl.scrollTop;
        const nextTop = Math.max(0, Math.min(maxTop, prevTop - velocity * dt));
        viewportEl.scrollTop = nextTop;
        syncLocalViewportOffsetFromScrollTop(nextTop, maxTop);
        velocity *= Math.pow(0.955, dt / 16.67);
        if (Math.abs(velocity) < 0.025 || Math.abs(nextTop - prevTop) < 0.08) {
          vertMomentumRafId = null;
          syncMomentumFlag();
          flushDeferredNormalFrameIfAtBottom();
          return;
        }
        vertMomentumRafId = window.requestAnimationFrame(step);
      };
      vertMomentumRafId = window.requestAnimationFrame(step);
      syncMomentumFlag();
    };

    const startRemoteWheelMomentum = (
      initialVelocityPxPerMs: number,
      clientX?: number,
      clientY?: number,
    ) => {
      if (remoteMomentumTimer !== null) {
        window.clearTimeout(remoteMomentumTimer);
        remoteMomentumTimer = null;
      }
      const speed = Math.abs(initialVelocityPxPerMs);
      if (speed < 0.45) {
        syncMomentumFlag();
        return;
      }
      const dir: 'up' | 'down' = initialVelocityPxPerMs > 0 ? 'up' : 'down';
      if (dir === 'up') {
        cancelRemoteBottomSync();
      } else {
        pendingRemoteScrollUpRef.current = null;
      }
      cancelOppositeRemoteWheel(dir);
      // Gentle damped single-tick pulses (replaces blind [5,3,2] overshoot) so consecutive
      // server captures preserve >50% overlap for lossless AltScrollStitcher stitching.
      const pulses = speed > 1.6 ? [1, 1, 1] : speed > 0.9 ? [1, 1] : [1];
      let idx = 0;
      const tick = () => {
        if (disposed || idx >= pulses.length) {
          remoteMomentumTimer = null;
          syncMomentumFlag();
          return;
        }
        const frame = lastFrameRef.current;
        if (!frame || (!frame.mouseEnabled && !frame.alternateOn)) {
          remoteMomentumTimer = null;
          syncMomentumFlag();
          return;
        }
        // Only fire when truly at edge without cached rows in `dir`
        if (frame.alternateOn) {
          const vp = lastAltViewportRef.current;
          if (vp) {
            if (dir === 'down' && vp.isAtLocalBottom && !vp.remoteScrolledUp) {
              remoteMomentumTimer = null;
              syncMomentumFlag();
              return;
            }
            const cachedRowsInDir =
              dir === 'up'
                ? vp.edgePrefetch.rowsAboveViewport
                : vp.edgePrefetch.rowsBelowViewport;
            if (cachedRowsInDir > ALT_PREFETCH_THRESHOLD_ROWS) {
              remoteMomentumTimer = null;
              syncMomentumFlag();
              return;
            }
          }
        }
        activeScrollUntilRef.current = performance.now() + 250;
        if (dir === 'up') {
          recordPendingRemoteScrollUp(3);
        }
        queueRemoteWheel(dir, pulses[idx], clientX, clientY);
        idx += 1;
        if (idx < pulses.length) {
          remoteMomentumTimer = window.setTimeout(tick, 105);
        } else {
          remoteMomentumTimer = null;
          syncMomentumFlag();
        }
      };
      remoteMomentumTimer = window.setTimeout(tick, 80);
      syncMomentumFlag();
    };

    const startAltSliceMomentum = (
      initialVelocityPxPerMs: number,
      clientX?: number,
      clientY?: number,
    ) => {
      if (vertMomentumRafId !== null) {
        window.cancelAnimationFrame(vertMomentumRafId);
        vertMomentumRafId = null;
      }
      let velocity = Math.max(-4.2, Math.min(4.2, initialVelocityPxPerMs));
      if (Math.abs(velocity) < 0.1) {
        syncMomentumFlag();
        return;
      }
      let prevTime = performance.now();
      let carryPx = 0;
      const step = (now: number) => {
        if (disposed || !lastFrameRef.current?.alternateOn) {
          vertMomentumRafId = null;
          syncMomentumFlag();
          return;
        }
        activeScrollUntilRef.current = now + 250;
        const dt = Math.min(32, Math.max(4, now - prevTime));
        prevTime = now;
        const dir: 'up' | 'down' = velocity > 0 ? 'up' : 'down';
        if (dir === 'down') {
          pendingRemoteScrollUpRef.current = null;
        }
        cancelOppositeRemoteWheel(dir);

        if (activeOverscanRowsRef.current > 0) {
          // Native webpage-like 120Hz sub-pixel GPU momentum inside the 6-row overscan cushion
          const pxStep = velocity * dt;
          const res = scrollAltPixels(pxStep, clientX, clientY);
          if (Math.abs(res.consumedPx) < 0.05 && !res.waitingForRebase) {
            vertMomentumRafId = null;
            syncMomentumFlag();
            if (res.viewport && (dir === 'up' || res.viewport.remoteScrolledUp)) {
              if (dir === 'up' && Math.abs(velocity) >= 0.32) {
                recordPendingRemoteScrollUp(2);
              }
              maybeTriggerEdgePrefetch(dir, clientX, clientY, res.viewport);
              if (Math.abs(velocity) >= 0.45) {
                startRemoteWheelMomentum(velocity * 0.7, clientX, clientY);
              }
            }
            return;
          }
          // Silky iOS/Chrome exponential deceleration (0.955/frame) gliding smoothly to rest
          velocity *= Math.pow(0.955, dt / 16.67);
          if (Math.abs(velocity) < 0.025) {
            vertMomentumRafId = null;
            syncMomentumFlag();
            return;
          }
          vertMomentumRafId = window.requestAnimationFrame(step);
          return;
        }

        const rowStepPx = Math.max(
          12,
          (appliedFontSizeRef.current || 12) *
            charHeightRatioRef.current *
            (appliedLineHeightRef.current || DEFAULT_LINE_HEIGHT),
        );
        carryPx += velocity * dt;
        const deltaRows = Math.trunc(carryPx / rowStepPx);
        if (deltaRows !== 0) {
          const res = scrollStitchedAltByRowsRef.current(deltaRows);
          if (!res) {
            vertMomentumRafId = null;
            syncMomentumFlag();
            return;
          }
          carryPx -= res.consumedRows * rowStepPx;
          if (res.consumedRows !== 0 && lastUserScrollDir === dir) {
            monotonicRowsInDir += Math.abs(res.consumedRows);
          }
          maybeTriggerEdgePrefetch(dir, clientX, clientY, res.viewport);
          if (res.consumedRows === 0) {
            vertMomentumRafId = null;
            syncMomentumFlag();
            if (dir === 'up' || res.viewport.remoteScrolledUp) {
              if (dir === 'up' && Math.abs(velocity) >= 0.35) {
                recordPendingRemoteScrollUp(2);
              }
              maybeTriggerEdgePrefetch(dir, clientX, clientY, res.viewport);
              if (Math.abs(velocity) >= 0.45) {
                startRemoteWheelMomentum(velocity * 0.7, clientX, clientY);
              }
            }
            return;
          }
        }
        velocity *= Math.pow(0.945, dt / 16.67);
        if (Math.abs(velocity) < 0.03) {
          vertMomentumRafId = null;
          syncMomentumFlag();
          return;
        }
        vertMomentumRafId = window.requestAnimationFrame(step);
      };
      vertMomentumRafId = window.requestAnimationFrame(step);
      syncMomentumFlag();
    };

    const onTouchStart = (ev: TouchEvent) => {
      detachTouchTargetGuard();
      if (selectModeRef.current || touchSelectCtrl?.isDraggingSelection()) {
        touchStartX = null;
        touchStartY = null;
        isTouchDraggingRef.current = false;
        return;
      }
      cancelAllMomentum();
      cancelRemoteBottomSync();
      cancelPendingRemoteWheel();
      if (ev.touches.length !== 1) {
        touchHadMultiTouch = true;
        touchStartX = null;
        touchStartY = null;
        touchLastX = null;
        touchLastY = null;
        touchAxis = 'none';
        touchVelocityX = 0;
        touchVelocityY = 0;
        touchSamplesY = [];
        touchAccumPx = 0;
        altSliceAccumPx = 0;
        lastTouchScrollMode = 'none';
        isTouchDraggingRef.current = false;
        return;
      }
      touchHadMultiTouch = false;
      touchStartX = ev.touches[0].clientX;
      touchStartY = ev.touches[0].clientY;
      touchStartAt = performance.now();
      touchLastX = touchStartX;
      touchLastY = touchStartY;
      touchLastMoveAt = touchStartAt;
      touchVelocityX = 0;
      touchVelocityY = 0;
      touchSamplesY = [{ y: touchStartY, t: touchStartAt }];
      touchAxis = 'none';
      touchAccumPx = 0;
      altSliceAccumPx = 0;
      lastTouchScrollMode = 'none';

      // Defense-in-depth for tablets/touchscreens where a transient xterm.js <span> may still
      // receive touchstart: if DomRenderer detaches that node mid-swipe, W3C Touch Events fire
      // touchmove/touchend ONLY on the detached node, never reaching hostEl. Forward them seamlessly.
      const startTarget = ev.target;
      if (startTarget instanceof Node && startTarget !== hostEl) {
        const onDetachedMove = (e: Event) => {
          if (!startTarget.isConnected) {
            onTouchMove(e as TouchEvent);
          }
        };
        const onDetachedEnd = (e: Event) => {
          const wasDetached = !startTarget.isConnected;
          if ((e as TouchEvent).touches.length === 0) {
            detachTouchTargetGuard();
          }
          if (wasDetached) {
            onTouchEnd(e as TouchEvent);
          }
        };
        startTarget.addEventListener('touchmove', onDetachedMove, { passive: false });
        startTarget.addEventListener('touchend', onDetachedEnd, { passive: true });
        startTarget.addEventListener('touchcancel', onDetachedEnd, { passive: true });
        cleanupDetachedTouchGuard = () => {
          startTarget.removeEventListener('touchmove', onDetachedMove);
          startTarget.removeEventListener('touchend', onDetachedEnd);
          startTarget.removeEventListener('touchcancel', onDetachedEnd);
        };
      }
    };

    const onTouchMove = (ev: TouchEvent) => {
      if (selectModeRef.current || touchSelectCtrl?.isDraggingSelection()) {
        return;
      }
      if (
        ev.touches.length !== 1 ||
        touchStartX === null ||
        touchStartY === null ||
        touchLastX === null ||
        touchLastY === null
      ) {
        return;
      }
      const touch = ev.touches[0];
      const now = performance.now();

      let justLocked = false;

      if (touchAxis === 'none') {
        const totalDx = Math.abs(touch.clientX - touchStartX);
        const totalDy = Math.abs(touch.clientY - touchStartY);
        if (Math.max(totalDx, totalDy) < TOUCH_LOCK_THRESHOLD_PX) {
          // Prevent xterm.js from prematurely cancelling or scrolling before gesture axis locks
          ev.stopPropagation();
          return;
        }
        touchAxis = totalDx > totalDy * 1.1 ? 'x' : 'y';
        justLocked = true;
        isTouchDraggingRef.current = true;
      }

      if (touchAxis === 'x') {
        const dx = justLocked ? touch.clientX - touchStartX : touch.clientX - touchLastX;
        const dt = Math.max(1, now - (justLocked ? touchStartAt : touchLastMoveAt));
        touchLastX = touch.clientX;
        touchLastY = touch.clientY;
        touchLastMoveAt = now;
        if (dx === 0) {
          touchVelocityX *= Math.pow(0.5, dt / 25);
          if (Math.abs(touchVelocityX) < 0.05) touchVelocityX = 0;
          ev.stopPropagation();
          return;
        }

        const maxScrollLeft = Math.max(0, hostEl.scrollWidth - hostEl.clientWidth);
        if (maxScrollLeft <= 1) return;

        // If already at far-left edge and swiping right, let OS back-swipe gesture work naturally
        if (hostEl.scrollLeft <= 0 && dx > 0) {
          return;
        }

        activeScrollUntilRef.current = now + 250;
        const instVel = dx / dt;
        touchVelocityX = justLocked ? instVel : touchVelocityX * 0.4 + instVel * 0.6;
        hostEl.scrollLeft = Math.max(0, Math.min(maxScrollLeft, hostEl.scrollLeft - dx));
        if (ev.cancelable) ev.preventDefault();
        ev.stopPropagation();
        return;
      }

      // touchAxis === 'y': apply full initial delta on lock so there is zero deadzone lag
      const dy = justLocked ? touch.clientY - touchStartY : touch.clientY - touchLastY;
      const dt = Math.max(1, now - (justLocked ? touchStartAt : touchLastMoveAt));
      touchLastX = touch.clientX;
      touchLastY = touch.clientY;
      touchLastMoveAt = now;
      if (dy === 0) {
        // Decay velocity cleanly on finger pause so lifting after a brief hold never flings
        touchVelocityY *= Math.pow(0.5, dt / 25);
        if (Math.abs(touchVelocityY) < 0.05) {
          touchVelocityY = 0;
        }
        ev.stopPropagation();
        return;
      }

      activeScrollUntilRef.current = now + 250;
      recordTouchSampleY(touch.clientY, now);
      const instVelY = dy / dt;
      touchVelocityY = justLocked ? instVelY : touchVelocityY * 0.35 + instVelY * 0.65;

      ev.stopPropagation();
      if (ev.cancelable) ev.preventDefault();

      let remainingDy = dy;
      const frame = lastFrameRef.current;
      const dragDir: 'up' | 'down' = remainingDy > 0 ? 'up' : 'down';
      onUserScrollDirection(dragDir, now);

      // 1a) Alt-screen stitched buffer scrolling FIRST:
      // - On mobile ('inline' + 6-row overscan), track finger 1:1 at 120Hz via pure GPU translate3d
      //   with zero DOM writes per pixel and atomic background rebase in `term.onRender`.
      // - Fallback (no overscan): row-stepped stitched scrolling.
      if (frame?.alternateOn) {
        if (activeOverscanRowsRef.current > 0) {
          const pxRes = scrollAltPixels(remainingDy, touch.clientX, touch.clientY);
          if (Math.abs(pxRes.consumedPx) > 0.05 || pxRes.waitingForRebase) {
            lastTouchScrollMode = 'alt_slice';
            if (Math.abs(pxRes.remainingPx) < 0.5) {
              pendingRemoteScrollUpRef.current = null;
              touchAccumPx = 0;
              return;
            }
            remainingDy = pxRes.remainingPx;
          }
        } else {
          const curVp = lastAltViewportRef.current;
          const hasLocalRange = Boolean(curVp && curVp.maxTopVisualRow > 0);
          if (hasLocalRange) {
            const rowStepPx = Math.max(
              12,
              (appliedFontSizeRef.current || 12) *
                charHeightRatioRef.current *
                (appliedLineHeightRef.current || DEFAULT_LINE_HEIGHT),
            );
            if (altSliceAccumPx * remainingDy < 0) {
              altSliceAccumPx = 0;
            }
            altSliceAccumPx += remainingDy;
            const wantedRows = Math.trunc(altSliceAccumPx / rowStepPx);
            if (wantedRows !== 0) {
              const step = scrollStitchedAltByRowsRef.current(wantedRows);
              if (step && step.consumedRows !== 0) {
                altSliceAccumPx -= step.consumedRows * rowStepPx;
                monotonicRowsInDir += Math.abs(step.consumedRows);
                lastTouchScrollMode = 'alt_slice';
                if (step.remainingRows === 0) {
                  pendingRemoteScrollUpRef.current = null;
                  touchAccumPx = 0;
                  maybeTriggerEdgePrefetch(dragDir, touch.clientX, touch.clientY, step.viewport);
                  return;
                }
                remainingDy = altSliceAccumPx;
                altSliceAccumPx = 0;
              } else {
                remainingDy = altSliceAccumPx;
                altSliceAccumPx = 0;
              }
            } else if (curVp) {
              const canScrollLocally =
                dragDir === 'up'
                  ? curVp.edgePrefetch.rowsAboveViewport > 0
                  : curVp.edgePrefetch.rowsBelowViewport > 0;
              if (canScrollLocally) {
                lastTouchScrollMode = 'alt_slice';
                touchAccumPx = 0;
                return;
              }
              remainingDy = altSliceAccumPx;
              altSliceAccumPx = 0;
            }
          }
        }
      }

      // 1b) Pixel-smooth 1:1 local viewport scrolling (normal scrollback)
      if (!frame?.alternateOn && viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight + 1) {
        const maxTop = viewportEl.scrollHeight - viewportEl.clientHeight;
        const curTop = viewportEl.scrollTop;
        const canScrollLocal =
          (remainingDy > 0 && curTop > 0.5) || (remainingDy < 0 && curTop < maxTop - 0.5);
        if (canScrollLocal) {
          if (remainingDy > 0) {
            // Immediately unstick on explicit upward touch drag (never gated behind ignoreScrollUntilRef)
            stickToBottomRef.current = false;
            setIsAtBottom((prev) => (prev ? false : prev));
          }
          const desiredTop = curTop - remainingDy;
          const clampedTop = Math.max(0, Math.min(maxTop, desiredTop));
          const consumedDy = curTop - clampedTop;
          viewportEl.scrollTop = clampedTop;
          syncLocalViewportOffsetFromScrollTop(clampedTop, maxTop);
          remainingDy -= consumedDy;
          lastTouchScrollMode = 'local';
          if (Math.abs(remainingDy) < 1) {
            return;
          }
        }
      }

      // 2) At local top/bottom edge of mouse/alt-screen TUI: forward calibrated coalesced remote wheel
      if (frame && (frame.mouseEnabled || frame.alternateOn)) {
        lastTouchScrollMode = 'remote';
        if (touchAccumPx * remainingDy < 0) touchAccumPx = 0;
        touchAccumPx += remainingDy;
        const maxSafeSteps = frame.alternateOn
          ? getMaxSafeRemoteWheelTicks(lastAltViewportRef.current)
          : MAX_REMOTE_WHEEL_BURST;
        const steps = Math.min(
          maxSafeSteps,
          Math.floor(Math.abs(touchAccumPx) / TOUCH_REMOTE_STEP_PX),
        );
        if (steps > 0) {
          touchAccumPx -= Math.sign(touchAccumPx) * steps * TOUCH_REMOTE_STEP_PX;
          const remoteDir: 'up' | 'down' = remainingDy > 0 ? 'up' : 'down';
          let sendSteps = steps;
          if (
            frame.alternateOn &&
            remoteDir === 'down' &&
            lastAltViewportRef.current?.isAtLocalBottom &&
            !lastAltViewportRef.current.remoteScrolledUp
          ) {
            sendSteps = resolveLiveBottomRemoteDownTicks(sendSteps, now);
            if (sendSteps <= 0) {
              touchAccumPx = 0;
              return;
            }
          }
          if (remoteDir === 'up') {
            recordPendingRemoteScrollUp(sendSteps * 3);
          }
          queueRemoteWheel(remoteDir, sendSteps, touch.clientX, touch.clientY);
        }
      }
    };

    const onTouchEnd = (ev: TouchEvent) => {
      isTouchDraggingRef.current = false;
      if (selectModeRef.current || touchSelectCtrl?.isDraggingSelection()) {
        touchStartX = null;
        touchStartY = null;
        touchLastX = null;
        touchLastY = null;
        touchAxis = 'none';
        return;
      }
      const now = performance.now();
      const endTouch = ev.changedTouches.length > 0 ? ev.changedTouches[0] : null;
      const didGesture = touchAxis !== 'none';
      if (didGesture) {
        lastTouchGestureAtRef.current = now;
      } else if (
        ev.type === 'touchend' &&
        !touchHadMultiTouch &&
        !touchSelectCtrl?.wasRecentlyTriggered() &&
        ev.touches.length === 0 &&
        endTouch &&
        touchStartX !== null &&
        touchStartY !== null &&
        now - touchStartAt < 450
      ) {
        const moveDist = Math.hypot(endTouch.clientX - touchStartX, endTouch.clientY - touchStartY);
        if (moveDist < 12) {
          lastTapClickHandledAtRef.current = now;
          // If the mobile WeChat composer is currently focused (soft keyboard open), tapping the
          // upper terminal cleanly dismisses the keyboard without firing a stray remote TUI click.
          if (mobileComposerOnlyRef.current) {
            const activeEl = document.activeElement as HTMLElement | null;
            const isComposerActive =
              composerFocusedRef.current ||
              Boolean(activeEl?.getAttribute?.('data-mobile-composer-input'));
            if (isComposerActive) {
              try {
                activeEl?.blur();
              } catch {
                // ignore
              }
            } else {
              const frame = lastFrameRef.current;
              if (frame && frame.mouseEnabled) {
                emitRemoteClick(endTouch.clientX, endTouch.clientY, frame);
              }
            }
          } else {
            const frame = lastFrameRef.current;
            if (frame && frame.mouseEnabled) {
              emitRemoteClick(endTouch.clientX, endTouch.clientY, frame);
            }
          }
        }
      }

      let startedVerticalMomentum = false;
      if (touchAxis === 'x') {
        if (now - touchLastMoveAt < 90 && Math.abs(touchVelocityX) > 0.12) {
          startHorizontalMomentum(touchVelocityX);
        }
      } else if (touchAxis === 'y') {
        flushRemoteWheel();
        const flingVelY = computeFlingVelocityY(now);
        if (Math.abs(flingVelY) > 0.1) {
          if (lastTouchScrollMode === 'alt_slice') {
            startAltSliceMomentum(flingVelY, endTouch?.clientX, endTouch?.clientY);
            startedVerticalMomentum = vertMomentumRafId !== null;
          } else if (lastTouchScrollMode === 'local') {
            startVerticalLocalMomentum(flingVelY);
            startedVerticalMomentum = vertMomentumRafId !== null;
          } else if (lastTouchScrollMode === 'remote' && Math.abs(flingVelY) >= 0.45 && endTouch) {
            startRemoteWheelMomentum(flingVelY, endTouch.clientX, endTouch.clientY);
            startedVerticalMomentum = remoteMomentumTimer !== null;
          }
        }
      }

      if (!startedVerticalMomentum) {
        flushDeferredNormalFrameIfAtBottom();
      }

      if (ev.touches.length === 0) {
        touchHadMultiTouch = false;
        detachTouchTargetGuard();
      }
      touchStartX = null;
      touchStartY = null;
      touchLastX = null;
      touchLastY = null;
      touchVelocityX = 0;
      touchVelocityY = 0;
      touchSamplesY = [];
      touchAxis = 'none';
      touchAccumPx = 0;
      altSliceAccumPx = 0;
      lastTouchScrollMode = 'none';
    };

    hostEl.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    hostEl.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    hostEl.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    hostEl.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });

    const handleScrollCheck = () => {
      if (selectModeRef.current) {
        syncSelectionHudRef.current();
      }
      if (disposed || pendingWritesRef.current > 0 || performance.now() < ignoreScrollUntilRef.current) {
        return;
      }
      const buf = term.buffer.active;
      if (lastFrameRef.current?.alternateOn) {
        // Alt-screen frames stay live continuously; reflect stitcher live-bottom & unseen state
        altLocalViewportOffsetRef.current = Math.max(0, buf.baseY - buf.viewportY);
        stickToBottomRef.current = true;
        const atBottomNow = remoteBottomSyncActiveRef.current
          ? true
          : stitcherRef.current.isAtLiveBottom();
        const unseenNow = remoteBottomSyncActiveRef.current
          ? false
          : stitcherRef.current.hasUnseenOutput();
        setIsAtBottom((prev) => (prev === atBottomNow ? prev : atBottomNow));
        setHasUnseenOutput((prev) => (prev === unseenNow ? prev : unseenNow));
        return;
      }
      const nearBottom = buf.baseY - buf.viewportY <= 2;
      stickToBottomRef.current = nearBottom;
      setIsAtBottom((prev) => (prev === nearBottom ? prev : nearBottom));
      // Defer pendingFrame flush while touch drag or momentum is actively running so a 400-line
      // rewrite never blocks or jumps mid-fling.
      if (
        nearBottom &&
        pendingFrameRef.current &&
        !isTouchDraggingRef.current &&
        !isMomentumActiveRef.current
      ) {
        const pending = pendingFrameRef.current;
        pendingFrameRef.current = null;
        setHasUnseenOutput(false);
        renderFrameToXterm(pending);
      }
    };

    const dataDisp = term.onData((data) => {
      selectionMutationSeqRef.current += 1;
      activeSavedSelectionRef.current = null;
      if (data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~')) {
        sendPaste(data.slice(6, -6));
      } else {
        dispatchKeyboardInput(data);
      }
    });
    const binDisp = term.onBinary((data) => sendInput(data));
    const scrollDisp = term.onScroll(handleScrollCheck);
    const renderDisp = term.onRender(() => {
      renderObservedForTokenRef.current = rebaseTokenRef.current;
      if (activeOverscanRowsRef.current > 0 && term.rows > 0) {
        const screenElNow = hostEl.querySelector('.xterm-screen') as HTMLElement | null;
        if (screenElNow) {
          const measuredH = screenElNow.getBoundingClientRect().height / term.rows;
          const estCellH = Math.max(
            6,
            (appliedFontSizeRef.current || fontSizeRef.current) *
              charHeightRatioRef.current *
              (appliedLineHeightRef.current || DEFAULT_LINE_HEIGHT),
          );
          if (
            measuredH >= 4 &&
            measuredH <= 48 &&
            Math.abs(measuredH - estCellH) <= estCellH * 0.45 &&
            Math.abs(measuredH - actualCellHeightPxRef.current) >= 0.05
          ) {
            actualCellHeightPxRef.current = measuredH;
            applySubRowTransform();
          }
        }
      }
      commitPendingTransformRebase();
      // Desktop self-healing guard: if a paused renderer unpauses, DPR changes, or late font
      // metrics push the bottom-most row past `hostEl.bottom`, trigger one verification pass
      // immediately even when no new WebSocket frame arrives.
      if (
        !disposed &&
        !disableAutoShrinkRef.current &&
        pendingWritesRef.current === 0 &&
        !selectModeRef.current &&
        verifyRafRef.current === null &&
        verifyPassCountRef.current < MAX_VERIFY_PASSES &&
        lastFrameRef.current?.alternateOn
      ) {
        const lastRowEl = hostEl.querySelector('.xterm-rows > div:last-child') as HTMLElement | null;
        if (lastRowEl) {
          const hostBottom = hostEl.getBoundingClientRect().bottom;
          if (hostBottom > 0 && lastRowEl.getBoundingClientRect().bottom > hostBottom + 0.5) {
            scheduleMeasureAndVerify(lastFrameRef.current, true);
          }
        }
      }
    });
    const selectionDisp = term.onSelectionChange(() => {
      if (selectModeRef.current) {
        syncSelectionHudRef.current();
        return;
      }
      if (
        !disposed &&
        !term.hasSelection() &&
        !clipboardCtrl?.isPointerSelecting() &&
        pendingFrameRef.current &&
        stickToBottomRef.current
      ) {
        const deferred = pendingFrameRef.current;
        pendingFrameRef.current = null;
        renderFrameToXterm(deferred);
      }
    });

    // Also detect user wheel scroll on xterm viewport reliably
    viewportEl?.addEventListener('scroll', handleScrollCheck, { passive: true });

    // Auto-reconnecting WebSocket lifecycle (keeps xterm.js canvas & scroll state intact across brief drops/app switches)
    let reconnectTimer: number | null = null;
    let heartbeatTimer: number | null = null;
    let livenessTimer: number | null = null;
    let attemptCount = 0;
    let permanentClose = false;
    let hadConnectedOnce = false;
    let termState: PaneTermState | null = null;
    let termSeq = 0;

    const applyIncomingFrame = (
      frame: PaneTerminalFrame,
      historyChanged: boolean,
      historyLinesOverride?: string[],
    ) => {
      const prevFrame = lastFrameRef.current;
      const dimsOrModeChanged =
        prevFrame !== null &&
        (prevFrame.width !== frame.width ||
          prevFrame.height !== frame.height ||
          prevFrame.alternateOn !== frame.alternateOn);

      hadConnectedOnce = true;
      attemptCount = 0;
      setReconnectAttempt(0);
      setStatus('ready');
      setErrorMessage(null);
      setPaneDims({ width: frame.width, height: frame.height });
      if (historyLinesOverride) {
        historyLinesRef.current = historyLinesOverride;
      } else if (historyChanged) {
        historyLinesRef.current = splitCaptureLines(frame.historyAnsi);
      }
      lastFrameRef.current = frame;

      if (dimsOrModeChanged) {
        mobileBackfillCompletedKeyRef.current = null;
        cancelScheduledAltSliceDraw();
        cancelAllMomentum();
        cancelRemoteBottomSync();
        cancelPendingRemoteWheel();
        resetScrollControlState();
        stitcherRef.current.reset();
        lastAltViewportRef.current = null;
        lastAltRenderMetaRef.current = null;
        lastPaintedRowsRef.current = null;
        pendingRemoteScrollUpRef.current = null;
        lastRemoteScrolledDownRevealAtRef.current = -Infinity;
        liveBottomDownProbeCountRef.current = 0;
        lastLiveBottomDownProbeAtRef.current = -Infinity;
        altLocalViewportOffsetRef.current = 0;
        stickToBottomRef.current = true;
        setIsAtBottom(true);
        setHasUnseenOutput(false);
      }

      if (clipboardCtrl?.isPointerSelecting() || selectModeRef.current) {
        pendingFrameRef.current = frame;
      } else if (frame.alternateOn) {
        pendingFrameRef.current = null;
        stickToBottomRef.current = true;
        renderFrameToXterm(frame);
      } else if (
        stickToBottomRef.current &&
        !isTouchDraggingRef.current &&
        !isMomentumActiveRef.current
      ) {
        pendingFrameRef.current = null;
        setHasUnseenOutput(false);
        renderFrameToXterm(frame);
      } else {
        pendingFrameRef.current = frame;
        if (!stickToBottomRef.current) {
          setHasUnseenOutput(true);
        }
      }

      // Auto-focus terminal once on desktop so user can type immediately without stealing input focus
      if (!focusedOnceRef.current) {
        focusedOnceRef.current = true;
        const activeTag = document.activeElement?.tagName?.toLowerCase();
        const isTouch =
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(pointer: coarse)').matches;
        if (
          !disableAutoShrinkRef.current &&
          !isTouch &&
          activeTag !== 'input' &&
          activeTag !== 'textarea' &&
          activeTag !== 'select'
        ) {
          term.focus();
        }
      }
    };

    const clearSocketTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (heartbeatTimer !== null) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (livenessTimer !== null) {
        window.clearTimeout(livenessTimer);
        livenessTimer = null;
      }
    };

    const clearLivenessWatch = () => {
      if (livenessTimer !== null) {
        window.clearTimeout(livenessTimer);
        livenessTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || permanentClose) return;
      if (reconnectTimer !== null) return;
      const delayMs =
        RECONNECT_DELAYS_MS[Math.min(attemptCount, RECONNECT_DELAYS_MS.length - 1)];
      attemptCount += 1;
      setReconnectAttempt(attemptCount);
      setStatus('reconnecting');
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connectSocket();
      }, delayMs);
    };

    const probeLiveness = (ws: WebSocket, timeoutMs = HEARTBEAT_TIMEOUT_MS) => {
      if (disposed || wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: 'ping' } satisfies ClientPaneTermMessage));
      } catch {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      clearLivenessWatch();
      livenessTimer = window.setTimeout(() => {
        livenessTimer = null;
        if (!disposed && wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
          // Stale mobile half-open socket after app backgrounding — close & auto-reconnect cleanly
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, timeoutMs);
    };

    const connectSocket = (manual = false) => {
      if (disposed) return;
      if (manual) {
        permanentClose = false;
        attemptCount = 0;
        setReconnectAttempt(0);
      }
      if (permanentClose) return;

      clearSocketTimers();
      const prevWs = wsRef.current;
      if (prevWs && (prevWs.readyState === WebSocket.OPEN || prevWs.readyState === WebSocket.CONNECTING)) {
        wsRef.current = null;
        try {
          prevWs.close();
        } catch {
          // ignore
        }
      }

      setStatus(hadConnectedOnce ? 'reconnecting' : 'connecting');
      if (manual) setErrorMessage(null);

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        attemptCount = 0;
        setReconnectAttempt(0);
        setErrorMessage(null);
        termState = null;
        termSeq = 0;
        if (typeof document !== 'undefined' && document.hidden) {
          try {
            ws.send(JSON.stringify({ type: 'pause' } satisfies ClientPaneTermMessage));
          } catch {
            // ignore
          }
        }
        heartbeatTimer = window.setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          probeLiveness(ws);
        }, HEARTBEAT_INTERVAL_MS);
      };

      ws.onmessage = (evt) => {
        if (disposed || wsRef.current !== ws) return;
        clearLivenessWatch();
        let msg: ServerPaneTermMessage;
        try {
          msg = JSON.parse(String(evt.data)) as ServerPaneTermMessage;
        } catch {
          return;
        }

        if (msg.type === 'pong') {
          return;
        }

        if (msg.type === 'frame') {
          const nextState = createPaneTermStateFromFrame(msg.frame);
          if (!msg.historyChanged && termState) {
            nextState.historyLines = termState.historyLines;
          }
          termState = nextState;
          termSeq = msg.seq ?? 0;
          applyIncomingFrame(msg.frame, msg.historyChanged, msg.historyChanged ? nextState.historyLines : undefined);
        } else if (msg.type === 'frame_delta') {
          if (!termState) {
            try {
              ws.send(JSON.stringify({ type: 'refresh' } satisfies ClientPaneTermMessage));
            } catch {
              // ignore
            }
            return;
          }
          const applied = applyPaneTermDelta(termState, termSeq, msg.delta);
          if (!applied.ok) {
            try {
              ws.send(JSON.stringify({ type: 'refresh' } satisfies ClientPaneTermMessage));
            } catch {
              // ignore
            }
            return;
          }
          termState = applied.state;
          termSeq = applied.seq;
          applyIncomingFrame(
            applied.frame,
            applied.historyChanged,
            applied.historyChanged ? applied.state.historyLines : undefined,
          );
        } else if (msg.type === 'error') {
          setErrorMessage(msg.message || tGlobal('term.streamError'));
          if (!hadConnectedOnce) {
            setStatus('error');
          }
        } else if (msg.type === 'closed') {
          permanentClose = true;
          clearSocketTimers();
          setStatus('closed');
          setErrorMessage(msg.reason || tGlobal('term.paneClosed'));
        }
      };

      ws.onerror = () => {
        if (disposed || wsRef.current !== ws) return;
        setErrorMessage((prev) => prev || tGlobal('term.streamReconnectingMsg'));
      };

      ws.onclose = (ev) => {
        if (disposed || wsRef.current !== ws) return;
        clearSocketTimers();
        wsRef.current = null;
        if (permanentClose || ev.code === 4400 || ev.code === 4401 || ev.code === 4404) {
          permanentClose = true;
          setStatus('closed');
          setErrorMessage((prev) => prev || (ev.code === 4401 ? tGlobal('term.authExpired') : tGlobal('term.streamClosed')));
          return;
        }
        scheduleReconnect();
      };
    };

    forceReconnectRef.current = () => connectSocket(true);

    // Pause polling when backgrounded (0 wire bytes) and resume incrementally on wake/focus
    const onWakeOrOnline = () => {
      if (disposed || permanentClose) return;
      const activeWs = wsRef.current;
      if (document.visibilityState && document.visibilityState !== 'visible') {
        if (activeWs && activeWs.readyState === WebSocket.OPEN) {
          try {
            activeWs.send(JSON.stringify({ type: 'pause' } satisfies ClientPaneTermMessage));
          } catch {
            // ignore
          }
        }
        return;
      }
      if (!activeWs || activeWs.readyState === WebSocket.CLOSED || activeWs.readyState === WebSocket.CLOSING) {
        attemptCount = 0;
        connectSocket(false);
      } else if (activeWs.readyState === WebSocket.OPEN) {
        try {
          activeWs.send(JSON.stringify({ type: 'resume' } satisfies ClientPaneTermMessage));
        } catch {
          connectSocket(false);
          return;
        }
        probeLiveness(activeWs, 3200);
      }
    };

    document.addEventListener('visibilitychange', onWakeOrOnline);
    window.addEventListener('online', onWakeOrOnline);
    window.addEventListener('focus', onWakeOrOnline);
    window.addEventListener('pageshow', onWakeOrOnline);

    connectSocket(false);

    let resizeTimer: number | null = null;
    const scheduleHostResync = () => {
      if (disposed) return;
      // Ignore browser scrollTop clamping events triggered synchronously by container height resize
      // (e.g. toggling fullscreen or opening/closing mobile keyboard) so user scroll position stays intact.
      ignoreScrollUntilRef.current = performance.now() + 220;
      resetMobileContainerScroll();
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (disposed) return;
        resetMobileContainerScroll();
        if (selectModeRef.current || clipboardCtrl?.isPointerSelecting()) {
          if (lastFrameRef.current) {
            pendingFrameRef.current = lastFrameRef.current;
          }
          syncSelectionHudRef.current();
          return;
        }
        const frame = lastFrameRef.current;
        if (frame && (frame.alternateOn || stickToBottomRef.current)) {
          verifyPassCountRef.current = 0;
          lockedWrapColsRef.current = null;
          lastPaintedRowsRef.current = null;
          renderFrameToXterm(frame);
        } else if (frame) {
          verifyPassCountRef.current = 0;
          prevMobileFitRowsRef.current = 0;
          lockedMaxFontRef.current = null;
          lockedWrapColsRef.current = null;
          lockedMaxDesktopRowsRef.current = null;
          const targetResizeFont = fontAutoFitRef.current
            ? defaultFontSizeRef.current
            : fontSizeRef.current;
          const nextFontSize = !shouldAutoFitWidthRef.current
            ? targetResizeFont
            : computeAutoFitFontSize(
                frame.width,
                targetResizeFont,
                hostEl.clientWidth,
                cellRatioRef.current,
                !frame.alternateOn,
              );
          const nextLineHeight =
            disableAutoShrinkRef.current && hostEl.clientHeight >= 120
              ? computeMobileExactViewportLineHeight(
                  nextFontSize,
                  hostEl.clientHeight,
                  charHeightRatioRef.current,
                )
              : DEFAULT_LINE_HEIGHT;
          const shouldResizeWrap =
            (!disableAutoShrinkRef.current && !shouldAutoFitWidthRef.current) ||
            (disableAutoShrinkRef.current && mobileWrapRef.current);
          const resizeWrapCols =
            shouldResizeWrap && hostEl.clientWidth > 0
              ? computeViewportFitCols(
                  hostEl.clientWidth,
                  nextFontSize,
                  cellRatioRef.current,
                  disableAutoShrinkRef.current,
                  !frame.alternateOn,
                )
              : null;
          applyFontAndResize(
            term,
            fitAddon,
            frame,
            nextFontSize,
            nextLineHeight,
            undefined,
            resizeWrapCols !== null && resizeWrapCols < frame.width ? resizeWrapCols : null,
          );
          scheduleMeasureAndVerify(frame, true);
        } else {
          try {
            fitAddon.fit();
          } catch {
            // ignore
          }
        }
      }, 70);
    };
    const ro = new ResizeObserver(scheduleHostResync);
    ro.observe(hostEl);
    const fontSet = typeof document !== 'undefined' ? document.fonts : null;
    const onFontsLoaded = () => {
      if (!disposed && lastFrameRef.current) {
        lockedWrapColsRef.current = null;
        verifyPassCountRef.current = 0;
        scheduleHostResync();
      }
    };
    fontSet?.addEventListener?.('loadingdone', onFontsLoaded);
    if (fontSet && fontSet.status !== 'loaded') {
      void fontSet.ready.then(onFontsLoaded);
    }
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const onVisualViewportSync = () => {
      if (disposed || !disableAutoShrinkRef.current) return;
      resetMobileContainerScroll();
      const prevCtx = lastFitContextRef.current;
      if (
        !prevCtx ||
        Math.abs(prevCtx.hostHeight - hostEl.clientHeight) >= 4 ||
        Math.abs(prevCtx.hostWidth - hostEl.clientWidth) >= 4
      ) {
        scheduleHostResync();
      }
    };
    vv?.addEventListener('resize', onVisualViewportSync);

    return () => {
      disposed = true;
      disposedRef.current = true;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      if (verifyRafRef.current !== null) {
        window.cancelAnimationFrame(verifyRafRef.current);
        verifyRafRef.current = null;
      }
      if (altSliceDrawRafRef.current !== null) {
        window.cancelAnimationFrame(altSliceDrawRafRef.current);
        altSliceDrawRafRef.current = null;
      }
      if (pinchHudTimerRef.current !== null) {
        window.clearTimeout(pinchHudTimerRef.current);
        pinchHudTimerRef.current = null;
      }
      if (clipboardHudTimerRef.current !== null) {
        window.clearTimeout(clipboardHudTimerRef.current);
        clipboardHudTimerRef.current = null;
      }
      if (remoteWheelFlushTimer !== null) {
        window.clearTimeout(remoteWheelFlushTimer);
        remoteWheelFlushTimer = null;
      }
      setPinchHudSize(null);
      setClipboardHudLabel(null);
      cancelAllMomentum();
      cancelRemoteBottomSync();
      cancelPendingRemoteWheel();
      clearSocketTimers();
      emitRemoteClickRef.current = null;
      sendRawInputRef.current = null;
      sendPasteRef.current = null;
      forceReconnectRef.current = null;
      syncRemoteToBottomRef.current = null;
      onRemoteBottomSyncFrameRef.current = null;
      cancelRemoteBottomSyncRef.current = null;
      cancelMobileBackfillRef.current = null;
      maybeStartMobileBackfillRef.current = null;
      onMobileBackfillUpProgressRef.current = null;
      cancelAllMomentumRef.current = null;
      cancelPendingRemoteWheelRef.current = null;
      resetScrollControlStateRef.current = null;
      inFlightRemoteWheelRef.current = null;
      stitcherRef.current.reset();
      lastAltViewportRef.current = null;
      lastAltRenderMetaRef.current = null;
      lastPaintedRowsRef.current = null;
      pendingRemoteScrollUpRef.current = null;
      isTouchDraggingRef.current = false;
      isMomentumActiveRef.current = false;
      ro.disconnect();
      fontSet?.removeEventListener?.('loadingdone', onFontsLoaded);
      vv?.removeEventListener('resize', onVisualViewportSync);
      term.textarea?.removeEventListener('focus', onXtermTextareaFocus);
      clipboardCtrl?.dispose();
      clipboardCtrlRef.current = null;
      activeSavedSelectionRef.current = null;
      clipboardCtrl = null;
      imeBridge?.dispose();
      imeBridgeRef.current = null;
      imeBridge = null;
      detachPasteInterceptors();
      touchSelectCtrl?.dispose();
      touchSelectCtrl = null;
      detachPinchZoom();
      document.removeEventListener('visibilitychange', onWakeOrOnline);
      window.removeEventListener('online', onWakeOrOnline);
      window.removeEventListener('focus', onWakeOrOnline);
      window.removeEventListener('pageshow', onWakeOrOnline);
      hostEl.removeEventListener('scroll', onHostScroll);
      hostEl.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUp);
      hostEl.removeEventListener('wheel', onWheel, true);
      hostEl.removeEventListener('touchstart', onTouchStart, true);
      hostEl.removeEventListener('touchmove', onTouchMove, true);
      hostEl.removeEventListener('touchend', onTouchEnd, true);
      hostEl.removeEventListener('touchcancel', onTouchEnd, true);
      detachTouchTargetGuard();
      viewportEl?.removeEventListener('scroll', handleScrollCheck);
      dataDisp.dispose();
      binDisp.dispose();
      scrollDisp.dispose();
      renderDisp.dispose();
      selectionDisp.dispose();
      onAfterRebaseCommitRef.current = null;
      if (rebaseFallbackRafRef.current !== null) {
        window.cancelAnimationFrame(rebaseFallbackRafRef.current);
        rebaseFallbackRafRef.current = null;
      }
      pendingTransformRebaseRef.current = null;
      activeOverscanRowsRef.current = 0;
      subRowPxRef.current = 0;
      const activeWs = wsRef.current;
      wsRef.current = null;
      if (activeWs && (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)) {
        try {
          activeWs.close();
        } catch {
          // ignore
        }
      }
      fitRef.current = null;
      termRef.current = null;
      term.dispose();
    };
    // Theme & fontSize are live-synced in separate effects below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.key, deferConnect, renderFrameToXterm]);

  // Live-sync Dark/Light terminal palette cleanly
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = getXtermTheme(terminalTheme);
  }, [terminalTheme]);

  // Keep `.xterm-helper-textarea` mobile IME lock synchronized if viewport/pointer mode changes
  useEffect(() => {
    const ta = termRef.current?.textarea;
    if (!ta) return;
    if (isMobileTouchComposerMode) {
      ta.setAttribute('inputmode', 'none');
      ta.readOnly = true;
      ta.tabIndex = -1;
      ta.setAttribute('aria-hidden', 'true');
      if (document.activeElement === ta) {
        ta.blur();
      }
    } else {
      ta.removeAttribute('inputmode');
      ta.readOnly = false;
      ta.tabIndex = 0;
      ta.removeAttribute('aria-hidden');
    }
  }, [isMobileTouchComposerMode]);

  // Reset alt-screen stitcher & refresh frame cleanly when tmux zoom state toggles
  useEffect(() => {
    if (prevZoomedRef.current === pane.windowZoomed) return;
    prevZoomedRef.current = pane.windowZoomed;
    cancelScheduledAltSliceDraw();
    cancelAllMomentumRef.current?.();
    cancelRemoteBottomSyncRef.current?.();
    cancelPendingRemoteWheelRef.current?.();
    resetScrollControlStateRef.current?.();
    mobileBackfillCompletedKeyRef.current = null;
    inFlightRemoteWheelRef.current = null;
    stitcherRef.current.reset();
    lastAltViewportRef.current = null;
    lastAltRenderMetaRef.current = null;
    lastPaintedRowsRef.current = null;
    pendingRemoteScrollUpRef.current = null;
    lastRemoteScrolledDownRevealAtRef.current = -Infinity;
    liveBottomDownProbeCountRef.current = 0;
    lastLiveBottomDownProbeAtRef.current = -Infinity;
    resetOverscanTransform();
    altLocalViewportOffsetRef.current = 0;
    stickToBottomRef.current = true;
    setIsAtBottom(true);
    setHasUnseenOutput(false);
    const timer = window.setTimeout(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'refresh' } satisfies ClientPaneTermMessage));
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [pane.windowZoomed, cancelScheduledAltSliceDraw, resetOverscanTransform]);

  // Trigger immediate frame refresh when external single-pane window widen state changes
  const prevWidenedRef = useRef(isWindowWidened);
  useEffect(() => {
    if (prevWidenedRef.current === isWindowWidened) return;
    prevWidenedRef.current = isWindowWidened;
    cancelScheduledAltSliceDraw();
    cancelAllMomentumRef.current?.();
    cancelRemoteBottomSyncRef.current?.();
    cancelPendingRemoteWheelRef.current?.();
    resetScrollControlStateRef.current?.();
    mobileBackfillCompletedKeyRef.current = null;
    inFlightRemoteWheelRef.current = null;
    stitcherRef.current.reset();
    lastAltViewportRef.current = null;
    lastAltRenderMetaRef.current = null;
    lastPaintedRowsRef.current = null;
    pendingRemoteScrollUpRef.current = null;
    lastRemoteScrolledDownRevealAtRef.current = -Infinity;
    liveBottomDownProbeCountRef.current = 0;
    lastLiveBottomDownProbeAtRef.current = -Infinity;
    resetOverscanTransform();
    altLocalViewportOffsetRef.current = 0;
    stickToBottomRef.current = true;
    setIsAtBottom(true);
    setHasUnseenOutput(false);
    const timer = window.setTimeout(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'refresh' } satisfies ClientPaneTermMessage));
      }
    }, 90);
    return () => window.clearTimeout(timer);
  }, [isWindowWidened, cancelScheduledAltSliceDraw, resetOverscanTransform]);

  // Live-sync font size + re-apply downward-only auto-fit & re-render current frame cleanly
  useEffect(() => {
    const term = termRef.current;
    const hostEl = containerRef.current;
    if (!term || !hostEl) return;
    lastReportedWidthRef.current = null;
    lastReportedSizeRef.current = null;
    lastPaintedRowsRef.current = null;
    verifyPassCountRef.current = 0;
    prevMobileFitRowsRef.current = 0;
    maxFailedMobileLhRef.current = null;
    lockedMaxFontRef.current = null;
    lockedWrapColsRef.current = null;
    lockedMaxDesktopRowsRef.current = null;
    lockedMobileFitRef.current = null;
    if (disableAutoShrink && hostEl.scrollLeft !== 0) {
      hostEl.scrollLeft = 0;
    }

    const targetSyncFont = fontAutoFit ? defaultFontSize : fontSize;
    if (selectModeRef.current) {
      term.options.fontSize = targetSyncFont;
      appliedFontSizeRef.current = targetSyncFont;
      setEffectiveFontSize(targetSyncFont);
      if (lastFrameRef.current) {
        pendingFrameRef.current = lastFrameRef.current;
      }
      window.requestAnimationFrame(() => {
        syncSelectionHudRef.current();
      });
      return;
    }
    const frame = lastFrameRef.current;
    if (frame && (frame.alternateOn || stickToBottomRef.current)) {
      renderFrameToXterm(frame);
    } else if (frame) {
      const nextFontSize = !shouldAutoFitWidth
        ? targetSyncFont
        : computeAutoFitFontSize(
            frame.width,
            targetSyncFont,
            hostEl.clientWidth,
            cellRatioRef.current,
            !frame.alternateOn,
          );
      const shouldSyncWrap =
        (!disableAutoShrink && !shouldAutoFitWidth) || (disableAutoShrink && mobileWrap);
      const syncWrapCols =
        shouldSyncWrap && hostEl.clientWidth > 0
          ? computeViewportFitCols(
              hostEl.clientWidth,
              nextFontSize,
              cellRatioRef.current,
              disableAutoShrink,
              !frame.alternateOn,
            )
          : null;
      applyFontAndResize(
        term,
        fitRef.current,
        frame,
        nextFontSize,
        DEFAULT_LINE_HEIGHT,
        undefined,
        syncWrapCols !== null && syncWrapCols < frame.width ? syncWrapCols : null,
      );
      scheduleMeasureAndVerify(frame, true);
    } else {
      const nextFontSize = !shouldAutoFitWidth
        ? targetSyncFont
        : computeAutoFitFontSize(
            paneDims.width || 100,
            targetSyncFont,
            hostEl.clientWidth,
            cellRatioRef.current,
          );
      term.options.fontSize = nextFontSize;
      appliedFontSizeRef.current = nextFontSize;
      setEffectiveFontSize(nextFontSize);
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontSize, fontAutoFit, shouldAutoFitWidth, disableAutoShrink, mobileWrap, applyFontAndResize, renderFrameToXterm, scheduleMeasureAndVerify]);

  // Ensure crisp re-fit when toggling fullscreen (especially across mobile Safari/Android viewport bars)
  useEffect(() => {
    const prevFullscreen = prevIsFullscreenRef.current;
    prevIsFullscreenRef.current = isFullscreen;
    if (prevFullscreen !== isFullscreen) {
      lockedMobileFitRef.current = null;
      lockedMaxDesktopRowsRef.current = null;
      lastPaintedRowsRef.current = null;
      verifyPassCountRef.current = 0;
      prevMobileFitRowsRef.current = 0;
      maxFailedMobileLhRef.current = null;
      lastFitContextRef.current = null;
    }
    ignoreScrollUntilRef.current = performance.now() + 200;
    const timer = window.setTimeout(() => {
      const term = termRef.current;
      const hostEl = containerRef.current;
      if (!term || !hostEl || disposedRef.current) return;
      const frame = lastFrameRef.current;
      if (frame && (frame.alternateOn || stickToBottomRef.current)) {
        renderFrameToXterm(frame);
      } else if (frame) {
        const targetFsFont = fontAutoFitRef.current
          ? defaultFontSizeRef.current
          : fontSizeRef.current;
        const nextFontSize = !shouldAutoFitWidthRef.current
          ? targetFsFont
          : computeAutoFitFontSize(
              frame.width,
              targetFsFont,
              hostEl.clientWidth,
              cellRatioRef.current,
              !frame.alternateOn,
            );
        const shouldFsWrap =
          (!disableAutoShrinkRef.current && !shouldAutoFitWidthRef.current) ||
          (disableAutoShrinkRef.current && mobileWrapRef.current);
        const fsWrapCols =
          shouldFsWrap && hostEl.clientWidth > 0
            ? computeViewportFitCols(
                hostEl.clientWidth,
                nextFontSize,
                cellRatioRef.current,
                disableAutoShrinkRef.current,
                !frame.alternateOn,
              )
            : null;
        applyFontAndResize(
          term,
          fitRef.current,
          frame,
          nextFontSize,
          DEFAULT_LINE_HEIGHT,
          undefined,
          fsWrapCols !== null && fsWrapCols < frame.width ? fsWrapCols : null,
        );
        scheduleMeasureAndVerify(frame, true);
      } else {
        try {
          fitRef.current?.fit();
        } catch {
          // ignore
        }
      }
      // On desktop, return keyboard focus to the terminal after toggling fullscreen so Esc / typing work immediately
      if (prevFullscreen !== isFullscreen && !disableAutoShrinkRef.current && term.textarea) {
        try {
          term.textarea.focus({ preventScroll: true });
        } catch {
          term.focus();
        }
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [isFullscreen, applyFontAndResize, renderFrameToXterm, scheduleMeasureAndVerify]);

  const isMultiPane = (pane.windowPaneCount ?? 1) > 1 || Boolean(pane.windowZoomed);
  const isThisPaneZoomed = Boolean(pane.windowZoomed && pane.active);

  return (
    <div
      onKeyDown={(e) => {
        handleTerminalZoomKeyEvent(e.nativeEvent, onChangeFontSize, defaultFontSize, {
          getBaseFontSize: () => appliedFontSizeRef.current || fontSizeRef.current,
          onReset: onResetFontAutoFit,
        });
      }}
      className={clsx(
        'relative flex min-h-0 flex-1 flex-col overflow-hidden',
        terminalTheme === 'dark' ? 'am-terminal-dark' : 'am-terminal-light',
      )}
      style={{
        backgroundColor: 'var(--term-bg)',
        color: 'var(--term-fg)',
      }}
    >
      {/* Crisp Single-Pane Terminal Toolbar */}
      <div
        ref={toolbarRef}
        className={clsx(
          'shrink-0 border-b text-[11.5px]',
          isFullscreen && 'pt-safe',
        )}
        style={{
          backgroundColor: 'var(--term-toolbar-bg)',
          borderColor: 'var(--term-border)',
          color: 'var(--term-muted)',
        }}
      >
        <div
          className={clsx(
            'flex items-center justify-between gap-1.5 px-2 sm:h-8 sm:gap-2 sm:px-3',
            isFullscreen ? 'h-8' : 'h-9',
          )}
        >
          <div className="flex min-w-0 items-center gap-2 tabular-nums sm:gap-3">
            <span className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap sm:gap-2">
              <span
                className={clsx(
                  'h-2 w-2 shrink-0 rounded-full',
                  status === 'ready'
                    ? 'bg-[var(--color-completed)]'
                    : status === 'connecting' || status === 'reconnecting'
                      ? 'bg-[var(--color-attention)] am-pulse-attention'
                      : 'bg-[var(--color-error)]',
                )}
              />
              {isFullscreen ? (
                <span
                  className="truncate font-mono-code text-[11.5px] font-semibold"
                  style={{ color: 'var(--term-fg)' }}
                  title={pane.target}
                >
                  {pane.target}
                </span>
              ) : (
                <span className="font-medium" style={{ color: 'var(--term-fg)' }}>
                  {status === 'ready' ? (
                    <>
                      <span className="hidden sm:inline">{t('term.singlePane')}</span>
                      <span className="sm:hidden">{t('term.singlePaneShort')}</span>
                    </>
                  ) : status === 'reconnecting' ? (
                    t('term.reconnecting')
                  ) : status === 'connecting' ? (
                    deferConnect ? (
                      t('term.aligning')
                    ) : (
                      t('term.syncing')
                    )
                  ) : (
                    t('term.disconnected')
                  )}
                </span>
              )}
            </span>
            <span
              className={clsx(
                'whitespace-nowrap font-mono-code opacity-80',
                isFullscreen && 'hidden sm:inline',
              )}
              title={
                activeWrapCols !== null
                  ? t('term.wrapColsTitle', {
                      w: paneDims.width,
                      h: paneDims.height,
                      cols: activeWrapCols,
                    })
                  : undefined
              }
            >
              {activeWrapCols !== null ? (
                <>
                  <span className="hidden sm:inline">
                    {paneDims.width}×{paneDims.height}
                    <span className="ml-1 font-sans text-[10.5px] opacity-85">
                      {t('term.wrapColsDesktop', { cols: activeWrapCols })}
                    </span>
                  </span>
                  <span className="font-sans text-[10.5px] sm:hidden">
                    {t('term.wrapColsMobile', { cols: activeWrapCols })}
                  </span>
                </>
              ) : (
                `${paneDims.width}×${paneDims.height}`
              )}
            </span>
            <span className="hidden truncate opacity-75 lg:inline">
              {t('term.singlePaneHint')}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {/* Optional Zoom button for multi-pane windows OR temporary widen/restore for external named-socket tmux windows */}
            {!isMobile &&
              ((isMultiPane && onToggleZoom) || (!isMultiPane && onToggleWidenWindow)) && (
                <button
                  type="button"
                  disabled={zoomBusy}
                  data-widen-window-btn={isMultiPane ? 'zoom' : 'resize'}
                  onClick={isMultiPane ? onToggleZoom : onToggleWidenWindow}
                  className={clsx(
                    'inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.96] disabled:opacity-50 disabled:active:scale-100',
                    (isMultiPane ? isThisPaneZoomed : isWindowWidened)
                      ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                      : 'border-[var(--term-border)] opacity-85 hover:opacity-100',
                  )}
                  title={
                    isMultiPane
                      ? isThisPaneZoomed
                        ? t('term.restoreSplitTitle')
                        : t('term.widenZoomTitle')
                      : isWindowWidened
                        ? t('term.restoreOriginalSizeTitle')
                        : t('term.widenWindowTitle')
                  }
                >
                  {(isMultiPane ? isThisPaneZoomed : isWindowWidened) ? (
                    <Minimize2 className="h-3 w-3" />
                  ) : (
                    <Maximize2 className="h-3 w-3" />
                  )}
                  <span className="hidden md:inline">
                    {isMultiPane
                      ? isThisPaneZoomed
                        ? t('term.restoreSplit')
                        : t('term.widenZoom')
                      : isWindowWidened
                        ? t('term.restoreOriginalSize')
                        : t('term.widenZoom')}
                  </span>
                </button>
              )}

            <TerminalThemeToggleButton
              resolvedTheme={resolvedTheme}
              keepTerminalDark={keepTerminalDark}
              onSetKeepTerminalDark={onSetKeepTerminalDark}
            />

            <TerminalZoomControls
              fontSize={fontSize}
              defaultFontSize={defaultFontSize}
              effectiveFontSize={effectiveFontSize}
              autoFitCols={paneDims.width}
              fontAutoFit={fontAutoFit}
              onChangeFontSize={onChangeFontSize}
              onResetFontAutoFit={onResetFontAutoFit}
              showResetButton={!disableAutoShrink}
            />

            {disableAutoShrink && (
              <button
                type="button"
                data-mobile-wrap-toggle="true"
                data-mobile-wrap={mobileWrap ? 'true' : 'false'}
                aria-pressed={mobileWrap}
                onClick={handleToggleMobileWrap}
                className={clsx(
                  'inline-flex h-6 cursor-pointer items-center justify-center rounded border px-1.5 font-sans text-[11px] leading-none whitespace-nowrap transition-all duration-150 active:scale-[0.95]',
                  mobileWrap
                    ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] font-semibold text-[var(--color-accent)]'
                    : 'border-[var(--term-border)] font-medium opacity-80 hover:opacity-100',
                )}
                style={mobileWrap ? undefined : { color: 'var(--term-fg)' }}
                title={
                  mobileWrap
                    ? t('term.mobileWrapOnTitle')
                    : t('term.mobileWrapOffTitle')
                }
                aria-label={mobileWrap ? t('term.mobileWrapOnAria') : t('term.mobileWrapOffAria')}
              >
                {mobileWrap ? t('term.wrap') : t('term.rawWidth')}
              </button>
            )}

            <button
              type="button"
              onClick={handleManualRefresh}
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] opacity-85 transition-all duration-150 hover:opacity-100 active:scale-[0.96]"
              title={t('term.refreshTitle')}
              aria-label={t('term.refreshAria')}
            >
              <RefreshCw className="h-3 w-3" />
              <span className="hidden sm:inline">{t('common.refresh')}</span>
            </button>

            {onToggleFullscreen && (
              <TerminalFullscreenButton
                isFullscreen={isFullscreen}
                onToggleFullscreen={onToggleFullscreen}
              />
            )}
          </div>
        </div>
      </div>

      {(status === 'error' ||
        status === 'closed' ||
        (status === 'reconnecting' && reconnectAttempt >= 3)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-error)] bg-[var(--bg-error-tint)] px-4 py-2 text-[12px]">
          <div className="flex items-center gap-2 text-[var(--color-error)]">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {status === 'reconnecting'
                ? t('term.reconnectingCount', { count: reconnectAttempt })
                : errorMessage || t('term.singlePaneDisconnected')}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleForceReconnect}
              className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-hover)]"
            >
              <RefreshCw className="h-3 w-3" />
              <span>{t('term.reconnectNow')}</span>
            </button>
            {onSwitchToWindowPty && (
              <button
                type="button"
                onClick={onSwitchToWindowPty}
                className="inline-flex h-7 items-center gap-1 rounded bg-[var(--color-accent)] px-2.5 text-[11px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)]"
              >
                <TerminalSquare className="h-3 w-3" />
                <span>{t('term.switchToFullPty')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Full spacious single-pane xterm.js viewport */}
      <div
        ref={terminalWrapperRef}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {/* Non-layout-shifting shimmer line while agent is actively running */}
        {pane.status === 'running' && (
          <div
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[2px] overflow-hidden"
            aria-hidden="true"
          >
            <div className="am-running-shimmer h-full w-2/5 bg-[var(--color-running)] opacity-75" />
          </div>
        )}

        <div
          ref={containerRef}
          onClick={() => {
            if (selectModeRef.current) {
              return;
            }
            // On mobile, typing flows through the visible WeChat-style composer above the keyboard
            // instead of xterm's invisible hidden textarea, so tapping the terminal never pops up
            // a stray soft keyboard that hides the bottom prompt.
            if (disableAutoShrinkRef.current && showMobileKeybar) {
              return;
            }
            const now = performance.now();
            // Skip focus/click immediately after a drag/scroll, touch selection, or two-finger pinch gesture.
            if (now - lastTouchGestureAtRef.current < 260) {
              return;
            }
            const term = termRef.current;
            const ta = term?.textarea;
            if (ta) {
              if (document.activeElement !== ta) {
                try {
                  ta.focus({ preventScroll: true });
                } catch {
                  term?.focus();
                }
              }
            } else {
              term?.focus();
            }
          }}
          className={clsx(
            'am-xterm-host min-h-0 flex-1',
            isMobileAutoWrap ? 'overflow-hidden' : 'overflow-x-auto overflow-y-hidden',
            disableAutoShrink && 'am-xterm-host-mobile am-xterm-host-js-touch',
            isMobileAutoWrap && 'am-xterm-host-mobile-wrap',
            selectMode && 'am-xterm-host-selecting',
          )}
        />

        {/* Direct In-Place Mobile Selection HUD (floating pill + teardrop drag handles over live xterm) */}
        <MobileTerminalSelectionHud
          active={selectMode}
          selectedCount={selectedCharCount}
          handles={selectionHandles}
          onDragHandle={handleDragSelectionHandle}
          onDragHandleEnd={handleDragSelectionHandleEnd}
          onCopy={handleCopyInPlaceSelection}
          onSelectLine={handleSelectInPlaceLine}
          onClose={() => exitSelectMode()}
        />

        <TerminalPinchZoomBadge fontSize={pinchHudSize} />
        <TerminalClipboardBadge label={pinchHudSize === null ? clipboardHudLabel : null} />

        {/* Floating compact "Back to bottom" icon button when user scrolls up into history */}
        <AnimatePresence>
          {!isAtBottom && !selectMode && (
            <motion.button
              type="button"
              initial={{ opacity: 0, y: 10, scale: 0.92 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.92 }}
              whileTap={{ scale: 0.92 }}
              transition={{ duration: 0.16, ease: 'easeOut' }}
              onClick={handleScrollToBottom}
              title={hasUnseenOutput ? t('term.newOutputScrollBottom') : t('term.scrollBottom')}
              aria-label={hasUnseenOutput ? t('term.newOutputScrollBottom') : t('term.scrollBottom')}
              className={clsx(
                'absolute right-3.5 bottom-3.5 z-10 inline-flex h-[34px] w-[34px] items-center justify-center rounded-full border bg-[var(--bg-elevated)]/90 text-[var(--text-primary)] backdrop-blur-sm transition-colors hover:border-[var(--color-accent)] hover:bg-[var(--bg-elevated)] hover:text-[var(--color-accent)]',
                hasUnseenOutput
                  ? 'border-[var(--border-accent)]'
                  : 'border-[var(--border-hover)]',
              )}
              style={{ boxShadow: 'var(--shadow-floating)' }}
            >
              <ArrowDown className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
              {hasUnseenOutput && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 right-0 h-2.5 w-2.5 rounded-full bg-[var(--color-accent)] ring-2 ring-[var(--bg-elevated)]"
                />
              )}
            </motion.button>
          )}
        </AnimatePresence>
      </div>

      {showMobileKeybar && (
        <MobileTerminalKeybar
          paneKey={pane.key}
          agentKind={pane.agentKind}
          agyVariant={pane.agyVariant}
          modifiers={modifiers}
          onToggleModifier={handleToggleModifier}
          onSendSequence={(seq) => sendRawInputRef.current?.(seq, { snapToBottom: false })}
          onSendText={handleSendComposerText}
          onComposerFocusChange={handleComposerFocusChange}
          onSpecialKey={handleSpecialKey}
          selectMode={selectMode}
          onToggleSelectMode={handleToggleSelectMode}
          onUploadImages={handleUploadImages}
          uploadingImage={uploadingImage}
          className={clsx('am-mobile-keybar-shell', isFullscreen && 'pb-safe')}
        />
      )}
    </div>
  );
}

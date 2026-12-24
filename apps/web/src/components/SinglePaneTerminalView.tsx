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
  adaptAnsiLinesToCols,
  applyPaneTermDelta,
  computeRestoredSelectionRange,
  createPaneTermStateFromFrame,
  inferTerminalCursorStyle,
  resolveVisualRowMappingAtBufferRow,
  sanitizePasteText,
  shouldUseAtomicPaste,
  sliceAltScreenViewportRows,
  trimMobileTuiFooterLines,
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
const DESKTOP_VERTICAL_CHROME_PX = 24; // 20px .xterm vertical padding + 4px subpixel safety cushion
const MOBILE_MIN_LINE_HEIGHT = 1.0;
const MOBILE_MAX_LINE_HEIGHT = 1.32;
const MOBILE_VERTICAL_FIT_MIN_FONT = 6;
const MOBILE_VERTICAL_FIT_MIN_HOST_HEIGHT = 180;
const DEFAULT_CHAR_HEIGHT_RATIO = 1.18;
const MIN_CHAR_HEIGHT_RATIO = 1.0;
const MAX_CHAR_HEIGHT_RATIO = 1.48;
const AUTO_FIT_MIN_FONT_SIZE = 6;
const AUTO_FIT_CHROME_PX = 46; // 28px .xterm padding + 12px scrollbar + 6px crisp margin
const MOBILE_WRAP_CHROME_PX = 18; // 12-16px mobile .xterm horizontal padding + 2-6px crisp right margin
const MOBILE_VERTICAL_CHROME_PX = 4; // 4px .xterm vertical padding (2px top + 2px bottom)
const PREFERRED_CONTENT_CHROME_PX = 62;
const RIGHT_EDGE_GUARD_PX = 32;
const MOBILE_RIGHT_EDGE_GUARD_PX = 14;
const MIN_DESKTOP_WRAP_COLS = 30;
const MIN_MOBILE_WRAP_COLS = 24;
const MAX_NATIVE_ALT_VISUAL_ROWS = 600;
const MAX_VERIFY_PASSES = 4;
const MOBILE_WRAP_STORAGE_KEY = 'am-term-mobile-wrap-v1';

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

function computeMobileVerticalFit(
  frameHeight: number,
  prefFontSize: number,
  hostClientHeight: number,
  charHeightRatio: number,
): { fontSize: number; lineHeight: number } {
  if (frameHeight <= 0 || hostClientHeight <= 0) {
    return { fontSize: prefFontSize, lineHeight: DEFAULT_LINE_HEIGHT };
  }
  const availPx = Math.max(120, hostClientHeight - MOBILE_VERTICAL_CHROME_PX);
  const targetCellH = availPx / frameHeight;
  const baseLinePxAtPref = prefFontSize * charHeightRatio;

  if (baseLinePxAtPref * DEFAULT_LINE_HEIGHT <= targetCellH) {
    return { fontSize: prefFontSize, lineHeight: DEFAULT_LINE_HEIGHT };
  }

  // First tighten lineHeight while keeping the user's preferred fontSize completely intact
  const neededLh = targetCellH / Math.max(1, baseLinePxAtPref);
  if (neededLh >= MOBILE_MIN_LINE_HEIGHT) {
    const steppedLh = Math.max(
      MOBILE_MIN_LINE_HEIGHT,
      Math.min(DEFAULT_LINE_HEIGHT, Math.floor(neededLh * 100) / 100),
    );
    return { fontSize: prefFontSize, lineHeight: steppedLh };
  }

  // If even minimum lineHeight overflows vertically, gently fit fontSize down to readable floor
  const rawFont = targetCellH / Math.max(0.5, charHeightRatio * MOBILE_MIN_LINE_HEIGHT);
  const steppedFont = Math.floor(rawFont * 2) / 2;
  const clampedFont = Math.max(
    MOBILE_VERTICAL_FIT_MIN_FONT,
    Math.min(prefFontSize, steppedFont),
  );
  // Use the largest clean lineHeight that fits at clampedFont
  const bestLh = Math.max(
    MOBILE_MIN_LINE_HEIGHT,
    Math.min(
      DEFAULT_LINE_HEIGHT,
      Math.floor((targetCellH / Math.max(1, clampedFont * charHeightRatio)) * 100) / 100,
    ),
  );
  return { fontSize: clampedFont, lineHeight: bestLh };
}

const ANSI_STRIP_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

function computeAutoFitFontSize(
  frameWidth: number,
  prefFontSize: number,
  hostClientWidth: number,
  cellRatio: number,
): number {
  if (frameWidth <= 0 || hostClientWidth <= 0) return prefFontSize;
  const innerCanvasPx = Math.max(120, hostClientWidth - AUTO_FIT_CHROME_PX);
  const neededAtPref = frameWidth * prefFontSize * cellRatio;
  if (neededAtPref <= innerCanvasPx) {
    return prefFontSize;
  }
  const rawFit = (innerCanvasPx - 4) / (frameWidth * cellRatio);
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
  const widthFont = computeAutoFitFontSize(frameWidth, prefFontSize, hostClientWidth, cellRatio);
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
): number {
  if (hostClientWidth <= 0 || fontSize <= 0) return 80;
  const chromePx = isMobileLayout ? MOBILE_WRAP_CHROME_PX : AUTO_FIT_CHROME_PX;
  const minCols = isMobileLayout ? MIN_MOBILE_WRAP_COLS : MIN_DESKTOP_WRAP_COLS;
  const innerCanvasPx = Math.max(120, hostClientWidth - chromePx);
  const estCellW = Math.max(2.5, fontSize * cellRatio);
  return Math.max(minCols, Math.floor((innerCanvasPx - (isMobileLayout ? 2 : 4)) / estCellW));
}

function splitCaptureLines(ansi: string): string[] {
  if (!ansi) return [];
  const normalized = ansi.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  // capture-pane ends with a trailing newline; drop the final empty sentinel
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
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
  const fullscreenExitedAtRef = useRef<number>(-Infinity);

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
  const lastStableMobileFitRef = useRef<{
    fontSize: number;
    lineHeight: number;
    isFullscreen: boolean;
  } | null>(null);
  const lockedMobileFitRef = useRef<{
    frameHeight: number;
    hostHeight: number;
    prefFontSize: number;
    fontSize: number;
    lineHeight: number;
    isFullscreen: boolean;
  } | null>(null);
  const verifyPassCountRef = useRef<number>(0);
  const effectiveAltRowsRef = useRef<number>(pane.height || 30);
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
  const taWasFocusedAtTouchStartRef = useRef<boolean>(false);
  const maxVpHeightByModeRef = useRef<{
    normal: { orient: 'port' | 'land'; maxH: number };
    fullscreen: { orient: 'port' | 'land'; maxH: number };
  }>({
    normal: { orient: 'port', maxH: 0 },
    fullscreen: { orient: 'port', maxH: 0 },
  });
  const isMobileKeyboardLikelyOpen = useCallback((): boolean => {
    if (typeof window === 'undefined') return false;
    const curVvH = window.visualViewport?.height || window.innerHeight || 0;
    const orient: 'port' | 'land' = window.innerWidth > window.innerHeight ? 'land' : 'port';
    const isFs = isFullscreenRef.current;
    const bucket = isFs
      ? maxVpHeightByModeRef.current.fullscreen
      : maxVpHeightByModeRef.current.normal;
    // During the brief grace period after exiting fullscreen, mobile browsers may still report
    // the taller fullscreen viewport before restoring browser bars — avoid polluting normal.maxH.
    const allowGrow = isFs || performance.now() - fullscreenExitedAtRef.current >= 400;
    if (bucket.orient !== orient) {
      if (allowGrow) {
        bucket.orient = orient;
        bucket.maxH = curVvH;
      }
    } else if (allowGrow && curVvH > bucket.maxH) {
      bucket.maxH = curVvH;
    }
    return curVvH > 0 && bucket.maxH > 0 && bucket.maxH - curVvH > 120;
  }, []);
  const mouseDownPointRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const emitRemoteClickRef = useRef<((clientX: number, clientY: number) => boolean) | null>(null);
  const sendRawInputRef = useRef<((data: string) => void) | null>(null);
  const sendPasteRef = useRef<((text: string) => void) | null>(null);
  const snapToBottomRef = useRef<(() => void) | null>(null);
  const composerFocusedRef = useRef<boolean>(false);
  const composerSnapTimersRef = useRef<number[]>([]);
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
  const [isAltScreen, setIsAltScreen] = useState(false);
  const nativeAltScroll = disableAutoShrink && isAltScreen;
  const nativeAltScrollRef = useRef(nativeAltScroll);
  nativeAltScrollRef.current = nativeAltScroll;
  const nativeAltStickToBottomRef = useRef(true);
  const nativeIgnoreScrollUntilRef = useRef(0);

  // Snap mobile native-scroll container cleanly to bottom once `.am-xterm-host-native-scroll` attaches
  useEffect(() => {
    if (!nativeAltScroll) return;
    let cancelled = false;
    const snap = () => {
      if (cancelled || !containerRef.current || !nativeAltStickToBottomRef.current) return;
      const el = containerRef.current;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxTop > 0 && Math.abs(el.scrollTop - maxTop) > 1) {
        nativeIgnoreScrollUntilRef.current = performance.now() + 140;
        el.scrollTop = maxTop;
      }
    };
    const r1 = window.requestAnimationFrame(() => {
      snap();
      window.requestAnimationFrame(snap);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(r1);
    };
  }, [nativeAltScroll, pane.key]);

  useEffect(() => {
    return () => {
      for (const id of composerSnapTimersRef.current) {
        window.clearTimeout(id);
      }
      composerSnapTimersRef.current = [];
    };
  }, []);

  const handleSendComposerText = useCallback((text: string, submit: boolean) => {
    if (selectModeRef.current) {
      selectModeRef.current = false;
      setSelectMode(false);
      setSelectionHandles(null);
      setSelectedCharCount(0);
    }
    snapToBottomRef.current?.();
    if (text.length > 0) {
      sendPasteRef.current?.(text);
      if (submit) {
        const timerId = window.setTimeout(() => {
          sendRawInputRef.current?.('\r');
          snapToBottomRef.current?.();
        }, 60);
        composerSnapTimersRef.current.push(timerId);
      }
    } else if (submit) {
      sendRawInputRef.current?.('\r');
    }
  }, []);

  const handleComposerFocusChange = useCallback((focused: boolean) => {
    composerFocusedRef.current = focused;
    for (const id of composerSnapTimersRef.current) {
      window.clearTimeout(id);
    }
    composerSnapTimersRef.current = [];
    if (!focused) return;
    const snapNow = () => {
      nativeAltStickToBottomRef.current = true;
      snapToBottomRef.current?.();
    };
    snapNow();
    composerSnapTimersRef.current = [
      window.setTimeout(snapNow, 120),
      window.setTimeout(snapNow, 320),
    ];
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

    if (options?.refocus && term) {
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
    let targetRow = selectionEndpointsRef.current?.start.row;
    if (targetRow === undefined) {
      const hostEl = containerRef.current;
      const screenEl = hostEl?.querySelector('.xterm-screen') as HTMLElement | null;
      if (hostEl && nativeAltScrollRef.current && screenEl && screenEl.clientHeight > 0) {
        const rowH = screenEl.clientHeight / Math.max(1, term.rows);
        const midY = hostEl.scrollTop + hostEl.clientHeight * 0.5;
        targetRow = Math.max(
          0,
          Math.min(buf.length - 1, buf.viewportY + Math.floor(midY / Math.max(1, rowH))),
        );
      } else {
        targetRow = buf.baseY + buf.cursorY;
      }
    }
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
      sendRawInputRef.current?.(seq);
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
    ) => {
      const currentFontSize = term.options.fontSize ?? appliedFontSizeRef.current;
      if (Math.abs(currentFontSize - nextFontSize) >= 0.25) {
        term.options.fontSize = nextFontSize;
      }
      const currentLineHeight = term.options.lineHeight ?? appliedLineHeightRef.current;
      if (Math.abs(currentLineHeight - nextLineHeight) >= 0.015) {
        term.options.lineHeight = nextLineHeight;
      }
      const actualApplied = term.options.fontSize ?? nextFontSize;
      const actualLineHeight = term.options.lineHeight ?? nextLineHeight;
      appliedFontSizeRef.current = actualApplied;
      appliedLineHeightRef.current = actualLineHeight;
      setEffectiveFontSize((prev) =>
        Math.abs(prev - actualApplied) >= 0.05 ? actualApplied : prev,
      );

      const altRows = Math.max(5, effectiveAltRows ?? frame.height ?? 5);
      const wrapMode =
        typeof overrideCols === 'number' && overrideCols >= 20 && overrideCols < frame.width;
      const visualAltRows = wrapMode
        ? Math.min(MAX_NATIVE_ALT_VISUAL_ROWS, Math.max(altRows, overrideTotalVisualRows ?? altRows))
        : altRows;
      let targetCols = wrapMode ? overrideCols : Math.max(40, frame.width);
      let targetRows =
        frame.alternateOn && frame.height > 0
          ? visualAltRows
          : Math.max(10, term.rows || 28);

      if (fit) {
        try {
          const proposed = fit.proposeDimensions();
          if (proposed) {
            if (!wrapMode) {
              const hostEl = containerRef.current;
              let safeProposedCols = proposed.cols;
              if (hostEl && hostEl.clientWidth > 0) {
                const estCellW = Math.max(2.5, actualApplied * cellRatioRef.current);
                const maxSafeCols = Math.floor((hostEl.clientWidth - 36) / estCellW);
                if (maxSafeCols >= frame.width) {
                  safeProposedCols = Math.min(safeProposedCols, maxSafeCols);
                }
              }
              targetCols = Math.max(frame.width, safeProposedCols);
            }
            if (frame.alternateOn && frame.height > 0) {
              // On mobile alt-screen TUI panes, render all visual pane rows (including wrapped rows)
              // into .xterm-screen so native browser GPU scrolling replaces jerky 18px xterm jumps.
              targetRows = nativeAltScrollRef.current
                ? visualAltRows
                : Math.max(5, Math.min(proposed.rows, visualAltRows));
            } else {
              targetRows = Math.max(10, proposed.rows);
            }
          }
        } catch {
          // Container may still be measuring
        }
      }

      if (term.cols !== targetCols || term.rows !== targetRows) {
        try {
          // Suppress transient xterm onScroll events triggered by resize so altLocalViewportOffsetRef
          // and stickToBottomRef are never corrupted when toggling fullscreen or opening the keyboard.
          ignoreScrollUntilRef.current = performance.now() + 140;
          term.resize(targetCols, targetRows);
        } catch {
          // Ignore resize race
        }
      }

      // xterm.js only repositions .xterm-helper-textarea on cursor movement, not when fontSize/lineHeight shrinks.
      // Proactively keep the hidden IME textarea inside the live terminal bounds so it never protrudes below the
      // terminal or leaves the IME anchor stale after font/lineHeight shrink.
      const ta = term.textarea;
      if (ta) {
        const estCellH = Math.max(6, actualApplied * charHeightRatioRef.current * actualLineHeight);
        const estScreenH = Math.max(0, targetRows * estCellH);
        const curTop = Number.parseFloat(ta.style.top);
        const curH = Number.parseFloat(ta.style.height) || 0;
        if (Number.isFinite(curTop) && curTop + curH > estScreenH) {
          const nextH = curH > estCellH ? estCellH : Math.min(curH, estScreenH);
          const maxTop = Math.max(0, estScreenH - nextH);
          const cursorRow = Math.max(
            0,
            Math.min(Math.max(0, targetRows - 1), term.buffer.active.cursorY),
          );
          const alignedTop = Math.min(maxTop, cursorRow * estCellH);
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
    [],
  );

  const renderFrameToXtermRef = useRef<
    ((
      frame: PaneTerminalFrame,
      options?: {
        overrideFontSize?: number;
        overrideLineHeight?: number;
        overrideWrapCols?: number;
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

      const measuredCellH = term.rows > 0 && screenRect.height > 0 ? screenRect.height / term.rows : 0;
      if (measuredCellH >= 4 && measuredCellH <= 48 && appliedSize > 0 && appliedLh > 0) {
        const rawHRatio = measuredCellH / (appliedSize * appliedLh);
        charHeightRatioRef.current = Math.max(
          MIN_CHAR_HEIGHT_RATIO,
          Math.min(MAX_CHAR_HEIGHT_RATIO, rawHRatio),
        );
      }

      // Mobile alt-screen post-render vertical calibration (works in BOTH small window and fullscreen):
      // 1) Eliminates overflow if font metrics quantized slightly taller than estimated,
      // 2) Expands lineHeight (sub-pixel DPR granularity in xterm.js, up to MOBILE_MAX_LINE_HEIGHT) to eliminate empty bottom gap,
      // 3) Locks converged (fontSize, lineHeight) in lockedMobileFitRef keyed on effectiveRows so scrolling NEVER oscillates.
      const effectiveRows =
        nativeAltScrollRef.current && frame.alternateOn
          ? Math.max(5, effectiveAltRowsRef.current || frame.height)
          : frame.height;
      const targetFontSize = fontAutoFitRef.current
        ? defaultFontSizeRef.current
        : fontSizeRef.current;
      const shouldMobileVerticalFit =
        nativeAltScrollRef.current &&
        !mobileWrapRef.current &&
        fontAutoFitRef.current &&
        frame.alternateOn &&
        effectiveRows > 0 &&
        hostEl.clientHeight >= MOBILE_VERTICAL_FIT_MIN_HOST_HEIGHT &&
        !isMobileKeyboardLikelyOpen();

      if (allowOverflowNudge && shouldMobileVerticalFit) {
        const canPersistStableFit =
          isFullscreenRef.current || performance.now() - fullscreenExitedAtRef.current >= 400;
        const availScreenH = Math.max(120, hostEl.clientHeight - MOBILE_VERTICAL_CHROME_PX);
        const overflowsBottom =
          screenRect.height > availScreenH + 0.25 || hostEl.scrollHeight > hostEl.clientHeight;
        const bottomGapPx = availScreenH - screenRect.height;

        if (overflowsBottom && verifyPassCountRef.current < MAX_VERIFY_PASSES) {
          verifyPassCountRef.current += 1;
          const prevFailed = maxFailedMobileLhRef.current;
          if (!prevFailed || prevFailed.fontSize !== appliedSize || appliedLh < prevFailed.lh) {
            maxFailedMobileLhRef.current = { fontSize: appliedSize, lh: appliedLh };
          }
          const calibrated = computeMobileVerticalFit(
            effectiveRows,
            targetFontSize,
            hostEl.clientHeight,
            charHeightRatioRef.current,
          );
          let nextFont = calibrated.fontSize;
          let nextLh = calibrated.lineHeight;
          if (appliedLh > DEFAULT_LINE_HEIGHT + 0.01 && nextFont >= appliedSize - 0.05) {
            // Gently step back down if bottom-gap lineHeight expansion overshot by 1 device pixel
            const baseCellH =
              measuredCellH > 4 ? measuredCellH / appliedLh : appliedSize * charHeightRatioRef.current;
            const targetCellH = availScreenH / effectiveRows;
            const exactLh = Math.floor((targetCellH / Math.max(1, baseCellH)) * 100) / 100;
            nextFont = appliedSize;
            nextLh = Math.max(
              MOBILE_MIN_LINE_HEIGHT,
              Math.min(Math.round((appliedLh - 0.02) * 100) / 100, exactLh),
            );
          } else if (nextFont >= appliedSize - 0.05 && nextLh >= appliedLh - 0.01) {
            // Guarantee monotonic downward progress when xterm DPR quantization rounded a row up by 1px
            if (appliedLh > MOBILE_MIN_LINE_HEIGHT + 0.015) {
              nextLh = Math.max(MOBILE_MIN_LINE_HEIGHT, Math.round((appliedLh - 0.03) * 100) / 100);
            } else if (appliedSize > MOBILE_VERTICAL_FIT_MIN_FONT) {
              nextFont = Math.max(
                MOBILE_VERTICAL_FIT_MIN_FONT,
                Math.round((appliedSize - 0.5) * 2) / 2,
              );
              const targetCellH = availScreenH / effectiveRows;
              nextLh = Math.max(
                MOBILE_MIN_LINE_HEIGHT,
                Math.min(
                  DEFAULT_LINE_HEIGHT,
                  Math.floor((targetCellH / Math.max(1, nextFont * charHeightRatioRef.current)) * 100) /
                    100,
                ),
              );
            }
          }
          if (nextFont < appliedSize - 0.05 || nextLh < appliedLh - 0.015) {
            if (canPersistStableFit) {
              lastStableMobileFitRef.current = {
                fontSize: nextFont,
                lineHeight: nextLh,
                isFullscreen: isFullscreenRef.current,
              };
            }
            lockedMobileFitRef.current = {
              frameHeight: effectiveRows,
              hostHeight: hostEl.clientHeight,
              prefFontSize: targetFontSize,
              fontSize: nextFont,
              lineHeight: nextLh,
              isFullscreen: isFullscreenRef.current,
            };
            if (renderFrameToXtermRef.current) {
              renderFrameToXtermRef.current(frame, {
                overrideFontSize: nextFont,
                overrideLineHeight: nextLh,
              });
            } else {
              applyFontAndResize(term, fitRef.current, frame, nextFont, nextLh, effectiveRows);
            }
            return;
          }
        } else if (
          !overflowsBottom &&
          bottomGapPx > 14 &&
          measuredCellH > 4 &&
          verifyPassCountRef.current < MAX_VERIFY_PASSES
        ) {
          // Fill remaining bottom slack via fine lineHeight tuning (up to MOBILE_MAX_LINE_HEIGHT)
          const failedAtSize = maxFailedMobileLhRef.current;
          const lhCeiling =
            failedAtSize && Math.abs(failedAtSize.fontSize - appliedSize) < 0.05
              ? Math.min(MOBILE_MAX_LINE_HEIGHT, Math.round((failedAtSize.lh - 0.02) * 100) / 100)
              : MOBILE_MAX_LINE_HEIGHT;
          if (appliedLh < lhCeiling - 0.015) {
            const baseCellH = measuredCellH / appliedLh;
            const targetCellH = availScreenH / effectiveRows;
            const expandedLh = Math.max(
              MOBILE_MIN_LINE_HEIGHT,
              Math.min(lhCeiling, Math.floor((targetCellH / baseCellH) * 100) / 100),
            );
            if (expandedLh > appliedLh + 0.015) {
              verifyPassCountRef.current += 1;
              if (canPersistStableFit) {
                lastStableMobileFitRef.current = {
                  fontSize: appliedSize,
                  lineHeight: expandedLh,
                  isFullscreen: isFullscreenRef.current,
                };
              }
              lockedMobileFitRef.current = {
                frameHeight: effectiveRows,
                hostHeight: hostEl.clientHeight,
                prefFontSize: targetFontSize,
                fontSize: appliedSize,
                lineHeight: expandedLh,
                isFullscreen: isFullscreenRef.current,
              };
              if (renderFrameToXtermRef.current) {
                renderFrameToXtermRef.current(frame, {
                  overrideFontSize: appliedSize,
                  overrideLineHeight: expandedLh,
                });
              } else {
                applyFontAndResize(term, fitRef.current, frame, appliedSize, expandedLh, effectiveRows);
              }
              return;
            }
          }
        }

        // Converged cleanly: lock so subsequent scroll frames NEVER oscillate
        if (canPersistStableFit) {
          lastStableMobileFitRef.current = {
            fontSize: appliedSize,
            lineHeight: appliedLh,
            isFullscreen: isFullscreenRef.current,
          };
        }
        lockedMobileFitRef.current = {
          frameHeight: effectiveRows,
          hostHeight: hostEl.clientHeight,
          prefFontSize: targetFontSize,
          fontSize: appliedSize,
          lineHeight: appliedLh,
          isFullscreen: isFullscreenRef.current,
        };
      }

      // Post-render safety check: guarantee ZERO right-edge truncation
      const canNudgeLayout =
        allowOverflowNudge &&
        !selectModeRef.current &&
        !clipboardCtrlRef.current?.isPointerSelecting();
      const isMobileLayout = disableAutoShrinkRef.current;
      const isMobileWrapActive = isMobileLayout && mobileWrapRef.current;
      const rightEdgeGuardPx = isMobileLayout ? MOBILE_RIGHT_EDGE_GUARD_PX : RIGHT_EDGE_GUARD_PX;
      const rightMarginGuardPx = isMobileLayout ? 4 : 14;
      const maxAllowedScreenWidth = Math.max(120, hostEl.clientWidth - rightEdgeGuardPx);
      const renderedCols = activeWrapColsRef.current ?? frame.width;
      const contentWidthPx = renderedCols * cellW;
      const overflowsRight =
        contentWidthPx > maxAllowedScreenWidth + 0.5 ||
        (term.cols <= renderedCols && screenRect.width > maxAllowedScreenWidth + 0.5) ||
        (hostRect.width > 0 && screenRect.right > hostRect.right - rightMarginGuardPx + 0.5);
      const desktopAvailScreenH = Math.max(120, hostEl.clientHeight - DESKTOP_VERTICAL_CHROME_PX);
      const overflowsBottomDesktop =
        !isMobileLayout &&
        shouldAutoFitWidthRef.current &&
        frame.alternateOn &&
        frame.height > 0 &&
        hostEl.clientHeight >= 180 &&
        (term.buffer.active.baseY > 0 || screenRect.height > desktopAvailScreenH + 0.5);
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
      } else if (
        canNudgeLayout &&
        canWrapTighten &&
        overflowsRight &&
        term.cols > minWrapCols &&
        verifyPassCountRef.current < MAX_VERIFY_PASSES
      ) {
        // Manual desktop font / mobile phone-width wrap: NEVER shrink fontSize; tighten wrap columns instead
        verifyPassCountRef.current += 1;
        const maxFitCols = Math.max(
          minWrapCols,
          Math.floor((maxAllowedScreenWidth - 2) / Math.max(2.5, cellW)),
        );
        const nudgedCols = Math.min(maxFitCols, term.cols - 1);
        if (nudgedCols >= minWrapCols && nudgedCols < term.cols) {
          lockedWrapColsRef.current = {
            frameWidth: frame.width,
            hostWidth: hostEl.clientWidth,
            fontSize: appliedSize,
            maxCols: nudgedCols,
          };
          if (renderFrameToXtermRef.current && (frame.alternateOn || stickToBottomRef.current)) {
            renderFrameToXtermRef.current(frame, { overrideWrapCols: nudgedCols });
          } else {
            applyFontAndResize(term, fitRef.current, frame, appliedSize, appliedLh, undefined, nudgedCols);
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
      // (+6px for outer border & subpixel safety cushion so FitAddon never floors 1 row short)
      const sizeCb = onMeasureContentSizeRef.current;
      if (sizeCb && screenRect.height > 0) {
        const cellH = term.rows > 0 ? screenRect.height / term.rows : 0;
        const visualRowsForHeight =
          activeWrapColsRef.current !== null
            ? Math.max(frame.height, lastVisualRowsRef.current || frame.height)
            : frame.height;
        const fullRowsHeight =
          frame.alternateOn && visualRowsForHeight > 0 && cellH > 4
            ? visualRowsForHeight * cellH
            : screenRect.height;
        const toolbarH = toolbarRef.current?.offsetHeight ?? 33;
        const xtermEl = hostEl.querySelector('.xterm') as HTMLElement | null;
        const xtermCs = xtermEl ? window.getComputedStyle(xtermEl) : null;
        const xtermPadY = xtermCs
          ? (parseFloat(xtermCs.paddingTop) || 0) + (parseFloat(xtermCs.paddingBottom) || 0)
          : 20;
        const snugHeightPx = toolbarH + Math.ceil(fullRowsHeight) + Math.ceil(xtermPadY) + 6;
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
      },
    ) => {
      const term = termRef.current;
      const fit = fitRef.current;
      const hostEl = containerRef.current;
      if (!term) return;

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
        frame.alternateOn && nativeAltScrollRef.current && visibleScreenLines.length > 0
          ? Math.max(5, visibleScreenLines.length)
          : frame.height;
      effectiveAltRowsRef.current = effectiveRowCount;

      if (
        options?.overrideFontSize === undefined &&
        options?.overrideLineHeight === undefined &&
        options?.overrideWrapCols === undefined
      ) {
        const prevCtx = lastFitContextRef.current;
        const contextChanged =
          !prevCtx ||
          prevCtx.frameWidth !== frame.width ||
          prevCtx.frameHeight !== effectiveRowCount ||
          prevCtx.prefFontSize !== prefFontSize ||
          prevCtx.mobileWrap !== mobileWrapRef.current ||
          Math.abs(prevCtx.hostWidth - hostWidth) >= 4 ||
          Math.abs(prevCtx.hostHeight - hostHeight) >= 4;
        if (contextChanged) {
          lastFitContextRef.current = {
            frameWidth: frame.width,
            frameHeight: effectiveRowCount,
            hostWidth,
            hostHeight,
            prefFontSize,
            mobileWrap: mobileWrapRef.current,
          };
          verifyPassCountRef.current = 0;
          maxFailedMobileLhRef.current = null;
          lockedMaxFontRef.current = null;
          lockedWrapColsRef.current = null;
          lockedMobileFitRef.current = null;
        }
      }

      let nextFontSize = prefFontSize;
      let nextLineHeight = DEFAULT_LINE_HEIGHT;

      if (options?.overrideFontSize !== undefined || options?.overrideLineHeight !== undefined) {
        nextFontSize = options?.overrideFontSize ?? appliedFontSizeRef.current ?? prefFontSize;
        nextLineHeight = options?.overrideLineHeight ?? appliedLineHeightRef.current ?? DEFAULT_LINE_HEIGHT;
      } else if (disableAutoShrinkRef.current) {
        if (
          !mobileWrapRef.current &&
          nativeAltScrollRef.current &&
          fontAutoFitRef.current &&
          frame.alternateOn &&
          effectiveRowCount > 0 &&
          prefFontSize <= defaultFontSizeRef.current
        ) {
          const mLock = lockedMobileFitRef.current;
          const kbOpen = isMobileKeyboardLikelyOpen();
          if (
            mLock &&
            mLock.isFullscreen === isFullscreenRef.current &&
            mLock.frameHeight === effectiveRowCount &&
            mLock.prefFontSize === prefFontSize &&
            Math.abs(mLock.hostHeight - hostHeight) < 4
          ) {
            nextFontSize = mLock.fontSize;
            nextLineHeight = mLock.lineHeight;
          } else if (hostHeight >= MOBILE_VERTICAL_FIT_MIN_HOST_HEIGHT && !kbOpen) {
            const fitted = computeMobileVerticalFit(
              effectiveRowCount,
              prefFontSize,
              hostHeight,
              charHeightRatioRef.current,
            );
            nextFontSize = fitted.fontSize;
            nextLineHeight = fitted.lineHeight;
            if (
              isFullscreenRef.current ||
              performance.now() - fullscreenExitedAtRef.current >= 400
            ) {
              lastStableMobileFitRef.current = {
                ...fitted,
                isFullscreen: isFullscreenRef.current,
              };
            }
          } else if (
            lastStableMobileFitRef.current &&
            lastStableMobileFitRef.current.isFullscreen === isFullscreenRef.current
          ) {
            // Keep pre-keyboard fitted font & lineHeight when soft keyboard shrinks viewport
            nextFontSize = Math.min(prefFontSize, lastStableMobileFitRef.current.fontSize);
            nextLineHeight = lastStableMobileFitRef.current.lineHeight;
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
        );
        const wLock = lockedWrapColsRef.current;
        if (
          wLock &&
          wLock.frameWidth === frame.width &&
          Math.abs(wLock.fontSize - nextFontSize) < 0.05 &&
          Math.abs(wLock.hostWidth - hostWidth) < 4
        ) {
          fitCols = Math.min(fitCols, wLock.maxCols);
        }
        if (fitCols < frame.width) {
          wrapCols = fitCols;
        }
      }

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

      if (wrapCols !== null) {
        const adapted = adaptAnsiLinesToCols(rawAllLines, wrapCols, cursorAbsLine, frame.cursorX);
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

      const rows = term.rows;
      let displayLines = renderLines;
      let displayTotalLines = totalLines;
      let cursorViewportRow0 = cursorVisualRow - (totalLines > rows ? totalLines - rows : 0);

      // On desktop alt-screen TUI panes (agy/claude/codex/vim), automatically fit vertically
      // into the exact visible viewport height even at zoomed manual font sizes (12px/14px/16px+):
      // slice to a cursor-aware, bottom-anchored `rows`-line window so `baseY === 0` (zero
      // vertical scrollbar, input box + status footer always pinned cleanly at bottom, mouse
      // wheel scrolls the TUI directly in one layer, and clicks map accurately via visualRowMap).
      if (frame.alternateOn && !nativeAltScrollRef.current && totalLines > rows && rows >= 5) {
        const sliced = sliceAltScreenViewportRows(
          renderLines,
          rows,
          cursorVisualRow,
          visualRowMapRef.current,
        );
        displayLines = sliced.lines;
        displayTotalLines = sliced.lines.length;
        visualRowMapRef.current = sliced.visualRowMap;
        cursorViewportRow0 = sliced.cursorViewportRow;
      }

      const cursorViewportRow = Math.max(1, Math.min(rows, cursorViewportRow0 + 1));
      const cursorViewportCol = Math.max(1, Math.min(term.cols, cursorVisualCol + 1));

      // Synchronized atomic draw (DEC mode 2026) — eliminates flicker completely in xterm.js 5.5
      const body = displayLines.join('\x1b[0m\r\n');
      const cursorSeq = `\x1b[${cursorViewportRow};${cursorViewportCol}H${frame.cursorVisible ? '\x1b[?25h' : '\x1b[?25l'}`;
      const payload = `\x1b[?2026h\x1b[?25l\x1b[0m\x1b[3J\x1b[2J\x1b[H${body}\x1b[0m${cursorSeq}\x1b[?2026l`;

      pendingWritesRef.current += 1;
      term.write(payload, () => {
        pendingWritesRef.current = Math.max(0, pendingWritesRef.current - 1);
        if (disposedRef.current || termRef.current !== term) return;
        ignoreScrollUntilRef.current = performance.now() + 80;
        if (frame.alternateOn) {
          const hostElToggle = containerRef.current;
          if (hostElToggle) {
            // Hide phantom subpixel scrollbar on desktop alt-screen panes when all rows fit cleanly (baseY === 0)
            hostElToggle.classList.toggle(
              'am-xterm-host-no-vscroll',
              !nativeAltScrollRef.current && term.buffer.active.baseY === 0,
            );
          }
          if (nativeAltScrollRef.current) {
            altLocalViewportOffsetRef.current = 0;
            term.scrollToBottom();
            const hostElNow = containerRef.current;
            if (hostElNow) {
              clampHelperTextareaToScreen(term, hostElNow.querySelector('.xterm-screen'));
              const alignNativeScrollBottom = () => {
                if (disposedRef.current || !containerRef.current) {
                  return;
                }
                const el = containerRef.current;
                clampHelperTextareaToScreen(term, el.querySelector('.xterm-screen'));
                const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
                if (maxTop <= 2) {
                  nativeAltStickToBottomRef.current = true;
                  if (el.scrollTop !== 0) {
                    nativeIgnoreScrollUntilRef.current = performance.now() + 140;
                    el.scrollTop = 0;
                  }
                } else if (nativeAltStickToBottomRef.current && Math.abs(el.scrollTop - maxTop) > 1) {
                  nativeIgnoreScrollUntilRef.current = performance.now() + 140;
                  el.scrollTop = maxTop;
                }
              };
              window.requestAnimationFrame(() => {
                alignNativeScrollBottom();
                // Double-rAF ensures `.xterm-screen` height changes after `term.resize` are committed
                window.requestAnimationFrame(alignNativeScrollBottom);
              });
            }
          } else {
            const baseY = term.buffer.active.baseY;
            if (baseY > 0) {
              const clampedOffset = Math.max(0, Math.min(baseY, altLocalViewportOffsetRef.current));
              altLocalViewportOffsetRef.current = clampedOffset;
              term.scrollToLine(Math.max(0, baseY - clampedOffset));
            } else {
              altLocalViewportOffsetRef.current = 0;
              term.scrollToBottom();
            }
          }
        } else if (stickToBottomRef.current) {
          containerRef.current?.classList.remove('am-xterm-host-no-vscroll');
          term.scrollToBottom();
        } else {
          containerRef.current?.classList.remove('am-xterm-host-no-vscroll');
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
        scheduleMeasureAndVerify(frame, true);
      });
    },
    [applyFontAndResize, scheduleMeasureAndVerify],
  );
  renderFrameToXtermRef.current = renderFrameToXterm;

  const handleScrollToBottom = useCallback(() => {
    const term = termRef.current;
    stickToBottomRef.current = true;
    setIsAtBottom(true);
    setHasUnseenOutput(false);
    if (pendingFrameRef.current) {
      const pending = pendingFrameRef.current;
      pendingFrameRef.current = null;
      renderFrameToXterm(pending);
    } else {
      term?.scrollToBottom();
    }
  }, [renderFrameToXterm]);

  const handleManualRefresh = useCallback(() => {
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
  }, []);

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
    effectiveAltRowsRef.current = pane.height || 30;
    maxFailedMobileLhRef.current = null;
    lastFitContextRef.current = null;
    lockedMaxFontRef.current = null;
    lockedWrapColsRef.current = null;
    visualRowMapRef.current = null;
    lastVisualRowsRef.current = 0;
    activeWrapColsRef.current = null;
    activeSavedSelectionRef.current = null;
    selectionMutationSeqRef.current += 1;
    setActiveWrapCols(null);
    lockedMobileFitRef.current = null;
    lastStableMobileFitRef.current = null;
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
    nativeAltStickToBottomRef.current = true;
    setIsAltScreen(false);
    nativeAltScrollRef.current = false;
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
      altLocalViewportOffsetRef.current = 0;
      nativeAltStickToBottomRef.current = true;
      if (nativeAltScrollRef.current) {
        const maxTop = Math.max(0, hostEl.scrollHeight - hostEl.clientHeight);
        if (maxTop > 0) {
          nativeIgnoreScrollUntilRef.current = performance.now() + 140;
          hostEl.scrollTop = maxTop;
        }
      } else {
        term.scrollToBottom();
      }
      if (!stickToBottomRef.current) {
        stickToBottomRef.current = true;
        setIsAtBottom(true);
        setHasUnseenOutput(false);
      }
    };
    snapToBottomRef.current = snapToBottomForInput;

    const sendInput = (data: string, options?: { snapToBottom?: boolean }) => {
      const activeWs = wsRef.current;
      if (!data || !activeWs || activeWs.readyState !== WebSocket.OPEN) return;
      const shouldSnap = options?.snapToBottom !== false;
      // Typing snaps cleanly back to live bottom view
      if (shouldSnap) {
        selectionMutationSeqRef.current += 1;
        activeSavedSelectionRef.current = null;
        snapToBottomForInput();
      }
      try {
        activeWs.send(JSON.stringify({ type: 'input', data } satisfies ClientPaneTermMessage));
      } catch {
        // Ignore transient error
      }
    };
    sendRawInputRef.current = (data: string) => sendInput(data);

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

    const sendPaste = (rawText: string) => {
      const activeWs = wsRef.current;
      if (!rawText || !activeWs || activeWs.readyState !== WebSocket.OPEN) return;
      const data = sanitizePasteText(rawText);
      if (!data) return;
      snapToBottomForInput();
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
        paneRow0 = entry.logicalLine - screenStartLine;
        mappedCol0 = entry.colOffset + col0;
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
      clientX: number,
      clientY: number,
      frame: PaneTerminalFrame,
    ) => {
      if (steps <= 0) return;
      const cell = clientPointToPaneCell(clientX, clientY, frame, { clampToScreen: true });
      const col = cell?.col ?? 1;
      const row = cell?.row ?? 1;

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
      sendInput(unitSeq.repeat(steps), { snapToBottom: false });
    };

    const handleInteractiveScroll = (
      dir: 'up' | 'down',
      steps: number,
      clientX: number,
      clientY: number,
      frame: PaneTerminalFrame,
    ) => {
      if (steps <= 0) return;
      const buf = term.buffer.active;
      const baseY = buf.baseY;
      const curY = buf.viewportY;
      if (frame.alternateOn && baseY > 0) {
        if (dir === 'up' && curY > 0) {
          const nextY = Math.max(0, curY - Math.max(1, steps));
          ignoreScrollUntilRef.current = performance.now() + 60;
          term.scrollToLine(nextY);
          altLocalViewportOffsetRef.current = Math.max(0, baseY - nextY);
          return;
        }
        if (dir === 'down' && curY < baseY) {
          const nextY = Math.min(baseY, curY + Math.max(1, steps));
          ignoreScrollUntilRef.current = performance.now() + 60;
          term.scrollToLine(nextY);
          altLocalViewportOffsetRef.current = Math.max(0, baseY - nextY);
          return;
        }
      }
      emitRemoteWheel(dir, steps, clientX, clientY, frame);
    };

    let lastWheelZoomAt = 0;
    let wheelAccumPx = 0;
    let lastWheelScrollAt = 0;
    const WHEEL_STEP_PX = 36;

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
        // Normal screen buffer: let xterm.js scroll native scrollback cleanly
        return;
      }

      if (ev.deltaY === 0) return;
      ev.preventDefault();
      ev.stopPropagation();

      const deltaPx =
        ev.deltaMode === 1
          ? ev.deltaY * 32
          : ev.deltaMode === 2
            ? ev.deltaY * 240
            : ev.deltaY;

      const now = performance.now();
      if (wheelAccumPx * deltaPx < 0 || now - lastWheelScrollAt > 260) {
        wheelAccumPx = 0;
      }
      wheelAccumPx += deltaPx;

      let steps = Math.min(4, Math.floor(Math.abs(wheelAccumPx) / WHEEL_STEP_PX));
      if (steps > 0) {
        wheelAccumPx -= Math.sign(wheelAccumPx) * steps * WHEEL_STEP_PX;
      } else if (Math.abs(deltaPx) >= 16 && now - lastWheelScrollAt > 120) {
        steps = 1;
        wheelAccumPx = 0;
      }

      if (steps > 0) {
        lastWheelScrollAt = now;
        handleInteractiveScroll(deltaPx < 0 ? 'up' : 'down', steps, ev.clientX, ev.clientY, frame);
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
    let horizMomentumRafId: number | null = null;
    let vertMomentumRafId: number | null = null;
    let remoteMomentumTimer: number | null = null;
    let touchAxis: 'none' | 'x' | 'y' = 'none';
    let touchAccumPx = 0;
    let lastTouchScrollMode: 'none' | 'local' | 'remote' = 'none';
    let touchStartedAtTopEdge = false;
    let touchStartedAtBottomEdge = false;
    let nativeEdgeRemoteActive = false;
    let nativeScrollMoved = false;
    const TOUCH_REMOTE_STEP_PX = 18;
    const TOUCH_LOCK_THRESHOLD_PX = 5;

    // Track user vertical scroll position in native 2D GPU scroll mode so incoming frames never jump
    const onHostNativeScroll = () => {
      if (selectModeRef.current) {
        syncSelectionHudRef.current();
      }
      if (
        disposed ||
        !nativeAltScrollRef.current ||
        performance.now() < nativeIgnoreScrollUntilRef.current
      ) {
        return;
      }
      const maxTop = Math.max(0, hostEl.scrollHeight - hostEl.clientHeight);
      nativeAltStickToBottomRef.current = maxTop <= 2 || maxTop - hostEl.scrollTop <= 14;
    };
    hostEl.addEventListener('scroll', onHostNativeScroll, { passive: true });

    // Coalesce bursty remote wheel steps (avoids queueing 10+ sequential SSH round trips on one swipe)
    let pendingRemoteWheel: {
      dir: 'up' | 'down';
      steps: number;
      clientX: number;
      clientY: number;
    } | null = null;
    let remoteWheelFlushTimer: number | null = null;
    let lastRemoteWheelFlushAt = 0;
    const REMOTE_WHEEL_COALESCE_MS = 50;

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
      lastRemoteWheelFlushAt = performance.now();
      emitRemoteWheel(
        queued.dir,
        Math.min(12, queued.steps),
        queued.clientX,
        queued.clientY,
        frame,
      );
    };

    const queueRemoteWheel = (
      dir: 'up' | 'down',
      steps: number,
      clientX: number,
      clientY: number,
    ) => {
      if (steps <= 0) return;
      if (pendingRemoteWheel && pendingRemoteWheel.dir === dir) {
        pendingRemoteWheel.steps = Math.min(12, pendingRemoteWheel.steps + steps);
        pendingRemoteWheel.clientX = clientX;
        pendingRemoteWheel.clientY = clientY;
      } else {
        if (pendingRemoteWheel) {
          flushRemoteWheel();
        }
        pendingRemoteWheel = { dir, steps: Math.min(12, steps), clientX, clientY };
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

    // Dispatch remote terminal clicks from mousedown -> mouseup rather than DOM `click`:
    // xterm.js DomRenderer replaces <span> children on the cursor/prompt row synchronously on
    // focus/refresh during mousedown, which detaches the mousedown target and causes browsers
    // to suppress the synthetic DOM `click` event right on the input box.
    const onMouseDown = (ev: MouseEvent) => {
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
      if (disposed || !downPt || ev.button !== 0 || selectModeRef.current) {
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
    };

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
      if (Math.abs(velocity) < 0.12) return;
      let prevTime = performance.now();
      const step = (now: number) => {
        if (disposed) {
          horizMomentumRafId = null;
          return;
        }
        const dt = Math.min(32, Math.max(4, now - prevTime));
        prevTime = now;
        const maxScrollLeft = Math.max(0, hostEl.scrollWidth - hostEl.clientWidth);
        if (maxScrollLeft <= 0) {
          horizMomentumRafId = null;
          return;
        }
        const prevLeft = hostEl.scrollLeft;
        const nextLeft = Math.max(0, Math.min(maxScrollLeft, prevLeft - velocity * dt));
        hostEl.scrollLeft = nextLeft;
        velocity *= Math.pow(0.92, dt / 16.67);
        if (Math.abs(velocity) < 0.03 || Math.abs(nextLeft - prevLeft) < 0.1) {
          horizMomentumRafId = null;
          return;
        }
        horizMomentumRafId = window.requestAnimationFrame(step);
      };
      horizMomentumRafId = window.requestAnimationFrame(step);
    };

    const startVerticalLocalMomentum = (initialVelocityPxPerMs: number) => {
      if (!viewportEl) return;
      if (vertMomentumRafId !== null) {
        window.cancelAnimationFrame(vertMomentumRafId);
        vertMomentumRafId = null;
      }
      let velocity = Math.max(-3.8, Math.min(3.8, initialVelocityPxPerMs));
      if (Math.abs(velocity) < 0.12) return;
      let prevTime = performance.now();
      const step = (now: number) => {
        if (disposed || !viewportEl) {
          vertMomentumRafId = null;
          return;
        }
        const dt = Math.min(32, Math.max(4, now - prevTime));
        prevTime = now;
        const maxTop = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
        if (maxTop <= 0) {
          vertMomentumRafId = null;
          return;
        }
        const prevTop = viewportEl.scrollTop;
        const nextTop = Math.max(0, Math.min(maxTop, prevTop - velocity * dt));
        viewportEl.scrollTop = nextTop;
        syncLocalViewportOffsetFromScrollTop(nextTop, maxTop);
        velocity *= Math.pow(0.93, dt / 16.67);
        if (Math.abs(velocity) < 0.03 || Math.abs(nextTop - prevTop) < 0.1) {
          vertMomentumRafId = null;
          return;
        }
        vertMomentumRafId = window.requestAnimationFrame(step);
      };
      vertMomentumRafId = window.requestAnimationFrame(step);
    };

    const startRemoteWheelMomentum = (
      initialVelocityPxPerMs: number,
      clientX: number,
      clientY: number,
    ) => {
      if (remoteMomentumTimer !== null) {
        window.clearTimeout(remoteMomentumTimer);
        remoteMomentumTimer = null;
      }
      const speed = Math.abs(initialVelocityPxPerMs);
      if (speed < 0.32) return;
      const dir: 'up' | 'down' = initialVelocityPxPerMs > 0 ? 'up' : 'down';
      const pulses = speed > 1.4 ? [5, 3, 2] : speed > 0.75 ? [3, 2] : [2];
      let idx = 0;
      const tick = () => {
        if (disposed || idx >= pulses.length) {
          remoteMomentumTimer = null;
          return;
        }
        const frame = lastFrameRef.current;
        if (!frame || (!frame.mouseEnabled && !frame.alternateOn)) {
          remoteMomentumTimer = null;
          return;
        }
        emitRemoteWheel(dir, pulses[idx], clientX, clientY, frame);
        idx += 1;
        if (idx < pulses.length) {
          remoteMomentumTimer = window.setTimeout(tick, 68);
        } else {
          remoteMomentumTimer = null;
        }
      };
      remoteMomentumTimer = window.setTimeout(tick, 55);
    };

    const onTouchStart = (ev: TouchEvent) => {
      if (selectModeRef.current || touchSelectCtrl?.isDraggingSelection()) {
        touchStartX = null;
        touchStartY = null;
        return;
      }
      cancelAllMomentum();
      const curTa = term.textarea;
      taWasFocusedAtTouchStartRef.current = Boolean(curTa && document.activeElement === curTa);
      isMobileKeyboardLikelyOpen();
      if (ev.touches.length !== 1) {
        touchHadMultiTouch = true;
        touchStartX = null;
        touchStartY = null;
        touchLastX = null;
        touchLastY = null;
        touchAxis = 'none';
        touchVelocityX = 0;
        touchVelocityY = 0;
        lastTouchScrollMode = 'none';
        touchStartedAtTopEdge = false;
        touchStartedAtBottomEdge = false;
        nativeEdgeRemoteActive = false;
        nativeScrollMoved = false;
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
      touchAxis = 'none';
      touchAccumPx = 0;
      lastTouchScrollMode = 'none';
      nativeEdgeRemoteActive = false;
      nativeScrollMoved = false;

      if (nativeAltScrollRef.current) {
        const maxTop = Math.max(0, hostEl.scrollHeight - hostEl.clientHeight);
        touchStartedAtTopEdge = hostEl.scrollTop <= 1;
        touchStartedAtBottomEdge = maxTop <= 1 || hostEl.scrollTop >= maxTop - 1;
      } else {
        touchStartedAtTopEdge = false;
        touchStartedAtBottomEdge = false;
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

      // Mobile alt-screen native 2D GPU scroll path:
      // Let browser compositor drive buttery 120Hz X/Y scrolling natively inside the pane,
      // while blocking xterm.js's bubble listener via stopPropagation() and handing off cleanly
      // to single-RTT remote TUI wheel ONLY when deliberately pulling past the top/bottom edge.
      if (nativeAltScrollRef.current) {
        ev.stopPropagation();
        const totalDx = touch.clientX - touchStartX;
        const totalDy = touch.clientY - touchStartY;
        const absDx = Math.abs(totalDx);
        const absDy = Math.abs(totalDy);

        // Require >= 10px intentional vertical drag before hijacking with preventDefault(),
        // so normal thumb taps (which naturally wobble 2-8px) NEVER cancel browser click / soft keyboard!
        if (!nativeEdgeRemoteActive && !nativeScrollMoved) {
          const pullingPastTop = touchStartedAtTopEdge && totalDy >= 10 && absDy > absDx * 1.1;
          const pullingPastBottom = touchStartedAtBottomEdge && totalDy <= -10 && absDy > absDx * 1.1;
          if (pullingPastTop || pullingPastBottom) {
            const frame = lastFrameRef.current;
            if (frame && (frame.mouseEnabled || frame.alternateOn)) {
              nativeEdgeRemoteActive = true;
              touchAxis = 'y';
              // Apply the accumulated initial drag cleanly so there is zero deadzone jump
              touchAccumPx = totalDy;
              touchLastX = touch.clientX;
              touchLastY = touch.clientY;
              touchLastMoveAt = now;
              if (ev.cancelable) ev.preventDefault();
              lastTouchScrollMode = 'remote';
              const initSteps = Math.min(
                8,
                Math.floor(Math.abs(touchAccumPx) / TOUCH_REMOTE_STEP_PX),
              );
              if (initSteps > 0) {
                touchAccumPx -= Math.sign(touchAccumPx) * initSteps * TOUCH_REMOTE_STEP_PX;
                queueRemoteWheel(totalDy > 0 ? 'up' : 'down', initSteps, touch.clientX, touch.clientY);
              }
              return;
            }
          }
        }

        if (nativeEdgeRemoteActive) {
          if (ev.cancelable) ev.preventDefault();
          const dy = touch.clientY - touchLastY;
          touchLastX = touch.clientX;
          touchLastY = touch.clientY;
          touchLastMoveAt = now;
          if (dy === 0) return;
          lastTouchScrollMode = 'remote';
          if (touchAccumPx * dy < 0) touchAccumPx = 0;
          touchAccumPx += dy;
          const steps = Math.min(8, Math.floor(Math.abs(touchAccumPx) / TOUCH_REMOTE_STEP_PX));
          if (steps > 0) {
            touchAccumPx -= Math.sign(touchAccumPx) * steps * TOUCH_REMOTE_STEP_PX;
            queueRemoteWheel(dy > 0 ? 'up' : 'down', steps, touch.clientX, touch.clientY);
          }
          return;
        }

        // Native GPU scroll owns both axes inside the pane; only mark moved beyond tap-wobble tolerance
        if (Math.hypot(totalDx, totalDy) >= 12) {
          nativeScrollMoved = true;
        }
        touchLastX = touch.clientX;
        touchLastY = touch.clientY;
        touchLastMoveAt = now;
        return;
      }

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
      }

      if (touchAxis === 'x') {
        const dx = justLocked ? touch.clientX - touchStartX : touch.clientX - touchLastX;
        const dt = Math.max(1, now - (justLocked ? touchStartAt : touchLastMoveAt));
        touchLastX = touch.clientX;
        touchLastY = touch.clientY;
        touchLastMoveAt = now;

        const maxScrollLeft = Math.max(0, hostEl.scrollWidth - hostEl.clientWidth);
        if (maxScrollLeft <= 1) return;

        // If already at far-left edge and swiping right, let OS back-swipe gesture work naturally
        if (hostEl.scrollLeft <= 0 && dx > 0) {
          return;
        }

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
        ev.stopPropagation();
        return;
      }

      const instVelY = dy / dt;
      touchVelocityY = justLocked ? instVelY : touchVelocityY * 0.35 + instVelY * 0.65;

      ev.stopPropagation();
      if (ev.cancelable) ev.preventDefault();

      // 1) Pixel-smooth 1:1 local viewport scrolling FIRST (normal scrollback)
      let remainingDy = dy;
      if (viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight + 1) {
        const maxTop = viewportEl.scrollHeight - viewportEl.clientHeight;
        const curTop = viewportEl.scrollTop;
        const canScrollLocal =
          (dy > 0 && curTop > 0.5) || (dy < 0 && curTop < maxTop - 0.5);
        if (canScrollLocal) {
          const desiredTop = curTop - dy;
          const clampedTop = Math.max(0, Math.min(maxTop, desiredTop));
          const consumedDy = curTop - clampedTop;
          viewportEl.scrollTop = clampedTop;
          syncLocalViewportOffsetFromScrollTop(clampedTop, maxTop);
          remainingDy = dy - consumedDy;
          lastTouchScrollMode = 'local';
          if (Math.abs(remainingDy) < 1) {
            return;
          }
        }
      }

      // 2) At local top/bottom edge of mouse/alt-screen TUI: forward steady coalesced remote wheel
      const frame = lastFrameRef.current;
      if (frame && (frame.mouseEnabled || frame.alternateOn)) {
        lastTouchScrollMode = 'remote';
        if (touchAccumPx * remainingDy < 0) touchAccumPx = 0;
        touchAccumPx += remainingDy;
        const steps = Math.min(8, Math.floor(Math.abs(touchAccumPx) / TOUCH_REMOTE_STEP_PX));
        if (steps > 0) {
          touchAccumPx -= Math.sign(touchAccumPx) * steps * TOUCH_REMOTE_STEP_PX;
          queueRemoteWheel(remainingDy > 0 ? 'up' : 'down', steps, touch.clientX, touch.clientY);
        }
      }
    };

    const onTouchEnd = (ev: TouchEvent) => {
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
      const didGesture = touchAxis !== 'none' || nativeEdgeRemoteActive || nativeScrollMoved;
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
          const frame = lastFrameRef.current;
          if (frame && frame.mouseEnabled) {
            emitRemoteClick(endTouch.clientX, endTouch.clientY, frame);
          }
        }
      }

      if (nativeEdgeRemoteActive) {
        flushRemoteWheel();
      } else if (!nativeAltScrollRef.current) {
        if (touchAxis === 'x') {
          if (now - touchLastMoveAt < 90 && Math.abs(touchVelocityX) > 0.12) {
            startHorizontalMomentum(touchVelocityX);
          }
        } else if (touchAxis === 'y') {
          flushRemoteWheel();
          if (now - touchLastMoveAt < 95 && lastTouchScrollMode === 'local' && Math.abs(touchVelocityY) > 0.12) {
            startVerticalLocalMomentum(touchVelocityY);
          }
        }
      }

      if (ev.touches.length === 0) {
        touchHadMultiTouch = false;
      }
      touchStartX = null;
      touchStartY = null;
      touchLastX = null;
      touchLastY = null;
      touchVelocityX = 0;
      touchVelocityY = 0;
      touchAxis = 'none';
      touchAccumPx = 0;
      lastTouchScrollMode = 'none';
      touchStartedAtTopEdge = false;
      touchStartedAtBottomEdge = false;
      nativeEdgeRemoteActive = false;
      nativeScrollMoved = false;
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
        // Alt-screen frames stay live continuously; never show spurious "Back to bottom" pill or defer frames
        altLocalViewportOffsetRef.current = Math.max(0, buf.baseY - buf.viewportY);
        stickToBottomRef.current = true;
        setIsAtBottom(true);
        setHasUnseenOutput(false);
        return;
      }
      const nearBottom = buf.baseY - buf.viewportY <= 2;
      stickToBottomRef.current = nearBottom;
      setIsAtBottom(nearBottom);
      if (nearBottom && pendingFrameRef.current) {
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
      const heightOrModeChanged =
        prevFrame !== null &&
        (prevFrame.height !== frame.height || prevFrame.alternateOn !== frame.alternateOn);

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

      const nextAlt = Boolean(frame.alternateOn);
      nativeAltScrollRef.current = disableAutoShrinkRef.current && nextAlt;
      setIsAltScreen((prev) => (prev === nextAlt ? prev : nextAlt));

      if (heightOrModeChanged) {
        altLocalViewportOffsetRef.current = 0;
        nativeAltStickToBottomRef.current = true;
        stickToBottomRef.current = true;
        setIsAtBottom(true);
        setHasUnseenOutput(false);
      }

      if (clipboardCtrl?.isPointerSelecting() || selectModeRef.current) {
        pendingFrameRef.current = frame;
      } else if (frame.alternateOn) {
        pendingFrameRef.current = null;
        stickToBottomRef.current = true;
        setIsAtBottom(true);
        setHasUnseenOutput(false);
        renderFrameToXterm(frame);
      } else if (stickToBottomRef.current) {
        pendingFrameRef.current = null;
        setHasUnseenOutput(false);
        renderFrameToXterm(frame);
      } else {
        pendingFrameRef.current = frame;
        setHasUnseenOutput(true);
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
    const ro = new ResizeObserver(() => {
      if (disposed) return;
      // Ignore browser scrollTop clamping events triggered synchronously by container height resize
      // (e.g. toggling fullscreen or opening/closing mobile keyboard) before debounced refit runs.
      ignoreScrollUntilRef.current = performance.now() + 220;
      nativeIgnoreScrollUntilRef.current = performance.now() + 220;
      if (composerFocusedRef.current && nativeAltScrollRef.current) {
        nativeAltStickToBottomRef.current = true;
        const maxTop = Math.max(0, hostEl.scrollHeight - hostEl.clientHeight);
        if (maxTop > 0) {
          hostEl.scrollTop = maxTop;
        }
      }
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (disposed) return;
        if (selectModeRef.current || clipboardCtrl?.isPointerSelecting()) {
          if (lastFrameRef.current) {
            pendingFrameRef.current = lastFrameRef.current;
          }
          syncSelectionHudRef.current();
          return;
        }
        const frame = lastFrameRef.current;
        if (frame && (frame.alternateOn || stickToBottomRef.current)) {
          renderFrameToXterm(frame);
        } else if (frame) {
          verifyPassCountRef.current = 0;
          lockedMaxFontRef.current = null;
          lockedWrapColsRef.current = null;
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
              );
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
                )
              : null;
          applyFontAndResize(
            term,
            fitAddon,
            frame,
            nextFontSize,
            DEFAULT_LINE_HEIGHT,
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
    });
    ro.observe(hostEl);

    return () => {
      disposed = true;
      disposedRef.current = true;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      if (verifyRafRef.current !== null) {
        window.cancelAnimationFrame(verifyRafRef.current);
        verifyRafRef.current = null;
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
      clearSocketTimers();
      emitRemoteClickRef.current = null;
      sendRawInputRef.current = null;
      sendPasteRef.current = null;
      snapToBottomRef.current = null;
      forceReconnectRef.current = null;
      ro.disconnect();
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
      hostEl.removeEventListener('scroll', onHostNativeScroll);
      hostEl.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUp);
      hostEl.removeEventListener('wheel', onWheel, true);
      hostEl.removeEventListener('touchstart', onTouchStart, true);
      hostEl.removeEventListener('touchmove', onTouchMove, true);
      hostEl.removeEventListener('touchend', onTouchEnd, true);
      hostEl.removeEventListener('touchcancel', onTouchEnd, true);
      viewportEl?.removeEventListener('scroll', handleScrollCheck);
      dataDisp.dispose();
      binDisp.dispose();
      scrollDisp.dispose();
      selectionDisp.dispose();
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

  // Reset alt-screen local viewport offset & refresh frame cleanly when tmux zoom state toggles
  useEffect(() => {
    if (prevZoomedRef.current === pane.windowZoomed) return;
    prevZoomedRef.current = pane.windowZoomed;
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
  }, [pane.windowZoomed]);

  // Trigger immediate frame refresh when external single-pane window widen state changes
  const prevWidenedRef = useRef(isWindowWidened);
  useEffect(() => {
    if (prevWidenedRef.current === isWindowWidened) return;
    prevWidenedRef.current = isWindowWidened;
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
  }, [isWindowWidened]);

  // Live-sync font size + re-apply downward-only auto-fit & re-render current frame cleanly
  useEffect(() => {
    const term = termRef.current;
    const hostEl = containerRef.current;
    if (!term || !hostEl) return;
    lastReportedWidthRef.current = null;
    lastReportedSizeRef.current = null;
    verifyPassCountRef.current = 0;
    maxFailedMobileLhRef.current = null;
    lockedMaxFontRef.current = null;
    lockedWrapColsRef.current = null;
    lockedMobileFitRef.current = null;
    if (disableAutoShrink) {
      nativeAltStickToBottomRef.current = true;
      if (hostEl.scrollLeft !== 0) {
        hostEl.scrollLeft = 0;
      }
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
      if (prevFullscreen && !isFullscreen) {
        fullscreenExitedAtRef.current = performance.now();
      } else if (isFullscreen) {
        maxVpHeightByModeRef.current.fullscreen = { orient: 'port', maxH: 0 };
      }
      lastStableMobileFitRef.current = null;
      lockedMobileFitRef.current = null;
      verifyPassCountRef.current = 0;
      maxFailedMobileLhRef.current = null;
      lastFitContextRef.current = null;
    }
    ignoreScrollUntilRef.current = performance.now() + 200;
    nativeIgnoreScrollUntilRef.current = performance.now() + 200;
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
            'flex items-center justify-between gap-1.5 px-2 sm:h-8 sm:gap-2 sm:px-3.5',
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
            nativeAltScroll
              ? 'am-xterm-host-native-scroll'
              : clsx(
                  isMobileAutoWrap ? 'overflow-hidden' : 'overflow-x-auto overflow-y-hidden',
                  disableAutoShrink && 'am-xterm-host-mobile am-xterm-host-js-touch',
                ),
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

        {/* Floating "Back to bottom" pill when user scrolls up into history */}
        <AnimatePresence>
          {!isAtBottom && !selectMode && (
            <motion.button
              type="button"
              initial={{ opacity: 0, y: 10, scale: 0.94 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.94 }}
              transition={{ duration: 0.16, ease: 'easeOut' }}
              onClick={handleScrollToBottom}
              className="absolute right-5 bottom-4 z-10 inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--border-hover)] bg-[var(--bg-elevated)] px-3.5 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--color-accent)]"
              style={{ boxShadow: 'var(--shadow-floating)' }}
            >
              <ArrowDown className="h-3.5 w-3.5" />
              <span>{hasUnseenOutput ? t('term.newOutputScrollBottom') : t('term.scrollBottom')}</span>
            </motion.button>
          )}
        </AnimatePresence>
      </div>

      {showMobileKeybar && (
        <MobileTerminalKeybar
          paneKey={pane.key}
          modifiers={modifiers}
          onToggleModifier={handleToggleModifier}
          onSendSequence={(seq) => sendRawInputRef.current?.(seq)}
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

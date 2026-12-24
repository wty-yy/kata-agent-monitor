import { useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import {
  AlertCircle,
  Maximize2,
  Minimize2,
  Radio,
  RotateCcw,
} from 'lucide-react';
import {
  sanitizePasteText,
  shouldUseAtomicPaste,
  type ClientPtyMessage,
  type PaneInfo,
  type ServerPtyMessage,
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
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useI18n } from '../hooks/useI18n';
import { tGlobal } from '../i18n';
import { MobileTerminalKeybar } from './MobileTerminalKeybar';
import { MobileTerminalSelectionHud } from './MobileTerminalSelectionHud';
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

export type { TerminalFontSize };

interface InteractiveTerminalViewProps {
  pane: PaneInfo;
  terminalTheme: TerminalThemeMode;
  resolvedTheme: 'dark' | 'light';
  keepTerminalDark: boolean;
  onSetKeepTerminalDark: (keep: boolean) => void;
  fontSize: TerminalFontSize;
  fontAutoFit?: boolean;
  onChangeFontSize: TerminalFontSizeSetter;
  onResetFontAutoFit?: () => void;
  onSwitchToLive: () => void;
  onToggleZoom?: () => void;
  zoomBusy?: boolean;
  isMobile?: boolean;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}

type PtyConnectionStatus = 'connecting' | 'ready' | 'reconnecting' | 'exited' | 'error';

const PTY_RECONNECT_DELAYS_MS = [800, 1600, 3000, 5000, 8000];
const PTY_HEARTBEAT_INTERVAL_MS = 15000;
const PTY_HEARTBEAT_TIMEOUT_MS = 4500;

export function InteractiveTerminalView({
  pane,
  terminalTheme,
  resolvedTheme,
  keepTerminalDark,
  onSetKeepTerminalDark,
  fontSize,
  fontAutoFit = true,
  onChangeFontSize,
  onResetFontAutoFit,
  onSwitchToLive,
  onToggleZoom,
  zoomBusy = false,
  isMobile = false,
  isFullscreen = false,
  onToggleFullscreen,
}: InteractiveTerminalViewProps) {
  const { t } = useI18n();
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const isNarrowViewport = useMediaQuery('(max-width: 900px)');
  const showMobileKeybar = isMobile || isCoarsePointer || isNarrowViewport;
  const terminalWrapperRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const onChangeFontSizeRef = useRef(onChangeFontSize);
  onChangeFontSizeRef.current = onChangeFontSize;
  const onResetFontAutoFitRef = useRef(onResetFontAutoFit);
  onResetFontAutoFitRef.current = onResetFontAutoFit;
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const defaultFontSize = getDefaultTerminalFontSize(isMobile);
  const defaultFontSizeRef = useRef(defaultFontSize);
  defaultFontSizeRef.current = defaultFontSize;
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
      ).finally(() => {
        uploadingImageRef.current = false;
        setUploadingImage(false);
      });
    },
    [pane.key, pane.hostId, showClipboardHud],
  );
  const lastTouchGestureAtRef = useRef<number>(0);
  const taWasFocusedAtTouchStartRef = useRef<boolean>(false);
  const maxVpHeightRef = useRef<{ orient: 'port' | 'land'; maxH: number }>({
    orient: 'port',
    maxH: 0,
  });

  const [status, setStatus] = useState<PtyConnectionStatus>('connecting');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ cols: number; rows: number }>({
    cols: pane.width || 110,
    rows: pane.height || 34,
  });
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const sendRawInputRef = useRef<((data: string) => void) | null>(null);
  const imeBridgeRef = useRef<TerminalImePunctuationBridge | null>(null);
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
      if (!selectModeRef.current) {
        focusTerminalKeepingKeyboard();
      }
    },
    [focusTerminalKeepingKeyboard],
  );

  // Direct in-place xterm.js touch selection (explicitly enabled only via the "选字" keybar toggle)
  const [selectMode, setSelectMode] = useState(false);
  const selectModeRef = useRef(false);
  selectModeRef.current = selectMode;
  const selectionEndpointsRef = useRef<XtermSelectionEndpoints | null>(null);
  const handleDragStateRef = useRef<SelectionHandleDragState | null>(null);
  const [selectionHandles, setSelectionHandles] = useState<SelectionHandlePixels | null>(null);
  const [selectedCharCount, setSelectedCharCount] = useState(0);
  const pendingPtyOutputRef = useRef<string[]>([]);
  const pendingPtyBytesRef = useRef<number>(0);
  const pendingPtyRefitRef = useRef<boolean>(false);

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
    const selText = term.getSelection();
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

    // Flush any live PTY output buffered while selecting
    if (term && pendingPtyOutputRef.current.length > 0) {
      const buffered = pendingPtyOutputRef.current.join('');
      pendingPtyOutputRef.current = [];
      pendingPtyBytesRef.current = 0;
      if (buffered) {
        term.write(buffered);
      }
    }
    if (pendingPtyRefitRef.current) {
      pendingPtyRefitRef.current = false;
      const fit = fitRef.current;
      if (term && fit) {
        try {
          fit.fit();
          const cols = Math.max(20, term.cols);
          const rows = Math.max(8, term.rows);
          setDimensions({ cols, rows });
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'resize', cols, rows } satisfies ClientPtyMessage));
          }
        } catch {
          // ignore
        }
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
    const text = term?.getSelection() ?? '';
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
    const endpoints = selectLogicalLineAtBufferRow(term, targetRow);
    if (endpoints) {
      applySelectionEndpoints(endpoints, true);
    }
  }, [applySelectionEndpoints]);

  useEffect(() => {
    selectModeRef.current = false;
    selectionEndpointsRef.current = null;
    handleDragStateRef.current = null;
    pendingPtyOutputRef.current = [];
    pendingPtyBytesRef.current = 0;
    pendingPtyRefitRef.current = false;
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
      const appCursor = Boolean(termRef.current?.modes.applicationCursorKeysMode);
      const seq = encodeSpecialKey(key, activeMods, appCursor);
      if (hasActiveModifiers(activeMods)) {
        resetModifiersRef.current();
      }
      imeBridgeRef.current?.resetTextarea();
      sendRawInputRef.current?.(seq);
      focusTerminalKeepingKeyboard();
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

  const handleReconnect = useCallback(() => {
    forceReconnectRef.current?.();
  }, []);

  // Initialize crisp xterm.js instance + PTY WebSocket
  useEffect(() => {
    const hostEl = containerRef.current;
    if (!hostEl) return;

    setStatus('connecting');
    setStatusMessage(null);

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      cursorWidth: 2,
      fontSize,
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

    // Terminal-only font zoom (Ctrl +/-/0) + Kitty copy-on-select + Cut/Copy/Paste shortcuts
    term.attachCustomKeyEventHandler((ev) => {
      if (
        handleTerminalZoomKeyEvent(ev, onChangeFontSizeRef.current, defaultFontSizeRef.current, {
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

    let lastWheelZoomAt = 0;
    const onWheelZoom = (ev: WheelEvent) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      ev.stopPropagation();
      const now = performance.now();
      if (now - lastWheelZoomAt < 45) return;
      lastWheelZoomAt = now;
      if (ev.deltaY < 0) {
        onChangeFontSizeRef.current((prev) => clampTerminalFontSize(prev + 1));
      } else if (ev.deltaY > 0) {
        onChangeFontSizeRef.current((prev) => clampTerminalFontSize(prev - 1));
      }
    };
    const onTouchStartFocusTrack = () => {
      const curTa = term.textarea;
      taWasFocusedAtTouchStartRef.current = Boolean(curTa && document.activeElement === curTa);
      const curVvH = window.visualViewport?.height || window.innerHeight || 0;
      const orient: 'port' | 'land' = window.innerWidth > window.innerHeight ? 'land' : 'port';
      if (maxVpHeightRef.current.orient !== orient) {
        maxVpHeightRef.current = { orient, maxH: curVvH };
      } else if (curVvH > maxVpHeightRef.current.maxH) {
        maxVpHeightRef.current.maxH = curVvH;
      }
    };
    hostEl.addEventListener('touchstart', onTouchStartFocusTrack, { passive: true, capture: true });

    hostEl.addEventListener('wheel', onWheelZoom, { passive: false });

    const detachPinchZoom = attachTerminalPinchZoom(hostEl, {
      getFontSize: () => fontSizeRef.current,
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

    term.open(hostEl);
    try {
      fitAddon.fit();
    } catch {
      // container might still be measuring
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    let disposed = false;
    const initialCols = Math.max(20, term.cols || 100);
    const initialRows = Math.max(8, term.rows || 32);
    setDimensions({ cols: initialCols, rows: initialRows });

    const sendPty = (msg: ClientPtyMessage) => {
      const activeWs = wsRef.current;
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        try {
          activeWs.send(JSON.stringify(msg));
        } catch {
          // ignore
        }
      }
    };
    sendRawInputRef.current = (data: string) => sendPty({ type: 'input', data });

    const sendPtyPaste = (rawText: string) => {
      const clean = sanitizePasteText(rawText).replace(/\r\n|\n/g, '\r');
      if (!clean) return;
      const payload = term.modes.bracketedPasteMode
        ? `\x1b[200~${clean}\x1b[201~`
        : clean;
      sendPty({ type: 'input', data: payload });
    };

    const dispatchKeyboardInput = (rawData: string) => {
      if (!rawData) return;
      const activeMods = modifiersRef.current;
      if (hasActiveModifiers(activeMods)) {
        const applied = applyModifiersToData(rawData, activeMods);
        if (applied.consumed) {
          resetModifiersRef.current();
          sendPty({ type: 'input', data: applied.data });
          return;
        }
      }
      if (shouldUseAtomicPaste(rawData)) {
        sendPtyPaste(rawData);
      } else {
        sendPty({ type: 'input', data: rawData });
      }
    };

    const handlePasteImage = (blob: Blob) => {
      void pasteImageToPane(
        { key: pane.key, hostId: pane.hostId },
        blob,
        () => sendPty({ type: 'input', data: '\x16' }),
        showClipboardHud,
      );
    };

    const handleRawCtrlVFallback = () => {
      if (pane.hostId === 'local') {
        sendPty({ type: 'input', data: '\x16' });
      }
    };

    clipboardCtrl = attachTerminalClipboardController(hostEl, term, {
      onSendInput: (data) => sendPty({ type: 'input', data }),
      onPaste: (text) => sendPtyPaste(text),
      onPasteImage: handlePasteImage,
      onRawCtrlVFallback: handleRawCtrlVFallback,
      onFeedback: showClipboardHud,
    });
    const detachPasteInterceptors = attachTerminalPasteInterceptors(
      hostEl,
      term,
      (text) => {
        clipboardCtrl?.markDomPasteHandled();
        sendPtyPaste(text);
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

    const dataDisposable = term.onData((data) => {
      if (data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~')) {
        sendPtyPaste(data.slice(6, -6));
      } else {
        dispatchKeyboardInput(data);
      }
    });

    const binaryDisposable = term.onBinary((data) => {
      sendPty({ type: 'input', data });
    });

    const scrollDisposable = term.onScroll(() => {
      if (selectModeRef.current) {
        syncSelectionHudRef.current();
      }
    });

    const selectionDisposable = term.onSelectionChange(() => {
      if (selectModeRef.current) {
        syncSelectionHudRef.current();
      }
    });

    let reconnectTimer: number | null = null;
    let heartbeatTimer: number | null = null;
    let livenessTimer: number | null = null;
    let attemptCount = 0;
    let permanentClose = false;
    let hadConnectedOnce = false;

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
        PTY_RECONNECT_DELAYS_MS[Math.min(attemptCount, PTY_RECONNECT_DELAYS_MS.length - 1)];
      attemptCount += 1;
      setReconnectAttempt(attemptCount);
      setStatus('reconnecting');
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connectPty(false);
      }, delayMs);
    };

    const probeLiveness = (ws: WebSocket, timeoutMs = PTY_HEARTBEAT_TIMEOUT_MS) => {
      if (disposed || wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: 'ping' } satisfies ClientPtyMessage));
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
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, timeoutMs);
    };

    const connectPty = (manual = false) => {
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
      if (manual) setStatusMessage(null);

      try {
        fitAddon.fit();
      } catch {
        // ignore
      }
      const colsNow = Math.max(20, term.cols || initialCols);
      const rowsNow = Math.max(8, term.rows || initialRows);
      const params = new URLSearchParams({
        paneKey: pane.key,
        cols: String(colsNow),
        rows: String(rowsNow),
      });

      const ws = new WebSocket(buildWsUrl(`/ws/pty?${params.toString()}`));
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
        heartbeatTimer = window.setInterval(() => {
          probeLiveness(ws);
        }, PTY_HEARTBEAT_INTERVAL_MS);
      };

      ws.onmessage = (evt) => {
        if (disposed || wsRef.current !== ws) return;
        clearLivenessWatch();
        let msg: ServerPtyMessage;
        try {
          msg = JSON.parse(String(evt.data)) as ServerPtyMessage;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'pong':
            break;
          case 'ready':
            hadConnectedOnce = true;
            attemptCount = 0;
            setReconnectAttempt(0);
            setStatus('ready');
            setStatusMessage(null);
            setDimensions({ cols: msg.cols, rows: msg.rows });
            // Fit once more after ready to guarantee crisp layout match
            window.setTimeout(() => {
              if (disposed) return;
              try {
                fitAddon.fit();
                const c = Math.max(20, term.cols);
                const r = Math.max(8, term.rows);
                setDimensions({ cols: c, rows: r });
                sendPty({ type: 'resize', cols: c, rows: r });
              } catch {
                // ignore
              }
            }, 50);
            {
              const isTouch =
                typeof window !== 'undefined' &&
                typeof window.matchMedia === 'function' &&
                window.matchMedia('(pointer: coarse)').matches;
              if (!isTouch) {
                term.focus();
              }
            }
            break;
          case 'output':
            if (selectModeRef.current) {
              if (pendingPtyBytesRef.current < 512 * 1024) {
                pendingPtyOutputRef.current.push(msg.data);
                pendingPtyBytesRef.current += msg.data.length;
              }
            } else {
              term.write(msg.data);
            }
            break;
          case 'exit':
            setStatusMessage(
              msg.code !== null
                ? tGlobal('term.ptyExitedCode', { code: msg.code })
                : tGlobal('term.ptyExited'),
            );
            break;
          case 'error':
            setStatusMessage(msg.message || tGlobal('term.ptyConnectFailed'));
            if (!hadConnectedOnce) {
              setStatus('error');
            }
            break;
        }
      };

      ws.onerror = () => {
        if (disposed || wsRef.current !== ws) return;
        setStatusMessage((prev) => prev || tGlobal('term.ptyReconnectingMsg'));
      };

      ws.onclose = (ev) => {
        if (disposed || wsRef.current !== ws) return;
        clearSocketTimers();
        wsRef.current = null;
        if (permanentClose || ev.code === 4400 || ev.code === 4401 || ev.code === 4404) {
          permanentClose = true;
          setStatus('exited');
          setStatusMessage((prev) => prev || (ev.code === 4401 ? tGlobal('term.authExpired') : tGlobal('term.ptyClosed')));
          return;
        }
        scheduleReconnect();
      };
    };

    forceReconnectRef.current = () => connectPty(true);

    const onWakeOrOnline = () => {
      if (disposed || permanentClose) return;
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const activeWs = wsRef.current;
      if (!activeWs || activeWs.readyState === WebSocket.CLOSED || activeWs.readyState === WebSocket.CLOSING) {
        attemptCount = 0;
        connectPty(false);
      } else if (activeWs.readyState === WebSocket.OPEN) {
        probeLiveness(activeWs, 3200);
      }
    };

    document.addEventListener('visibilitychange', onWakeOrOnline);
    window.addEventListener('online', onWakeOrOnline);
    window.addEventListener('focus', onWakeOrOnline);
    window.addEventListener('pageshow', onWakeOrOnline);

    connectPty(false);

    let resizeTimer: number | null = null;
    const ro = new ResizeObserver(() => {
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (selectModeRef.current) {
          pendingPtyRefitRef.current = true;
          syncSelectionHudRef.current();
          return;
        }
        try {
          fitAddon.fit();
          const cols = Math.max(20, term.cols);
          const rows = Math.max(8, term.rows);
          setDimensions({ cols, rows });
          sendPty({ type: 'resize', cols, rows });
        } catch {
          // ignore if unmounted
        }
      }, 60);
    });
    ro.observe(hostEl);

    return () => {
      disposed = true;
      if (resizeTimer) window.clearTimeout(resizeTimer);
      if (pinchHudTimerRef.current !== null) {
        window.clearTimeout(pinchHudTimerRef.current);
        pinchHudTimerRef.current = null;
      }
      if (clipboardHudTimerRef.current !== null) {
        window.clearTimeout(clipboardHudTimerRef.current);
        clipboardHudTimerRef.current = null;
      }
      setPinchHudSize(null);
      setClipboardHudLabel(null);
      clearSocketTimers();
      sendRawInputRef.current = null;
      forceReconnectRef.current = null;
      ro.disconnect();
      clipboardCtrl?.dispose();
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
      hostEl.removeEventListener('touchstart', onTouchStartFocusTrack, true);
      hostEl.removeEventListener('wheel', onWheelZoom);
      dataDisposable.dispose();
      binaryDisposable.dispose();
      scrollDisposable.dispose();
      selectionDisposable.dispose();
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.key]);

  // Live-sync Dark/Light terminal theme without disconnecting PTY
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = getXtermTheme(terminalTheme);
  }, [terminalTheme]);

  // Live-sync font size + refit (debounce PTY resize message slightly during fast pinch gestures)
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    term.options.fontSize = fontSize;
    if (selectModeRef.current) {
      pendingPtyRefitRef.current = true;
      window.requestAnimationFrame(() => {
        syncSelectionHudRef.current();
      });
      return;
    }
    try {
      fit.fit();
      const cols = Math.max(20, term.cols);
      const rows = Math.max(8, term.rows);
      setDimensions({ cols, rows });
      const timer = window.setTimeout(() => {
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols, rows } satisfies ClientPtyMessage));
        }
      }, 70);
      return () => window.clearTimeout(timer);
    } catch {
      // ignore
    }
  }, [fontSize]);

  // Refit PTY cleanly when toggling fullscreen
  const prevIsFullscreenRef = useRef(isFullscreen);
  useEffect(() => {
    const toggled = prevIsFullscreenRef.current !== isFullscreen;
    prevIsFullscreenRef.current = isFullscreen;
    const timer = window.setTimeout(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term || !fit) return;
      try {
        fit.fit();
        const cols = Math.max(20, term.cols);
        const rows = Math.max(8, term.rows);
        setDimensions({ cols, rows });
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols, rows } satisfies ClientPtyMessage));
        }
      } catch {
        // ignore
      }
      if (toggled && !isMobile && term.textarea) {
        try {
          term.textarea.focus({ preventScroll: true });
        } catch {
          term.focus();
        }
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [isFullscreen, isMobile]);

  const isMultiPane = (pane.windowPaneCount ?? 1) > 1 || Boolean(pane.windowZoomed);

  return (
    <div
      onKeyDown={(e) => {
        handleTerminalZoomKeyEvent(e.nativeEvent, onChangeFontSize, defaultFontSize, {
          onReset: onResetFontAutoFit,
        });
      }}
      className={clsx(
        'relative flex min-h-0 flex-1 flex-col overflow-hidden',
        isFullscreen && 'pb-safe',
        terminalTheme === 'dark' ? 'am-terminal-dark' : 'am-terminal-light',
      )}
      style={{
        backgroundColor: 'var(--term-bg)',
        color: 'var(--term-fg)',
      }}
    >
      {/* Crisp Terminal Sub-bar */}
      <div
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
        <div className="flex h-9 items-center justify-between gap-1.5 px-2 sm:h-8 sm:gap-2 sm:px-3.5">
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
                      <span className="hidden sm:inline">{t('term.fullPtyConnected')}</span>
                      <span className="sm:hidden">{t('term.fullPtyShort')}</span>
                    </>
                  ) : status === 'reconnecting' ? (
                    t('term.reconnecting')
                  ) : status === 'connecting' ? (
                    t('term.connecting')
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
            >
              {dimensions.cols}×{dimensions.rows}
            </span>
            <span className="hidden truncate opacity-75 lg:inline">
              {t('term.fullPtyHint')}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {/* Multi-pane single-pane Zoom button (desktop) */}
            {!isMobile && isMultiPane && onToggleZoom && (
              <button
                type="button"
                disabled={zoomBusy}
                onClick={onToggleZoom}
                className={clsx(
                  'inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium whitespace-nowrap disabled:opacity-50',
                  pane.windowZoomed
                    ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                    : 'border-[var(--term-border)] opacity-85 hover:opacity-100',
                )}
                title={
                  pane.windowZoomed
                    ? t('term.ptyRestoreSplitTitle')
                    : t('term.ptyZoomTitle', { count: pane.windowPaneCount ?? 1 })
                }
              >
                {pane.windowZoomed ? (
                  <Minimize2 className="h-3 w-3" />
                ) : (
                  <Maximize2 className="h-3 w-3" />
                )}
                <span className="hidden md:inline">
                  {pane.windowZoomed ? t('term.restoreSplit') : t('term.singlePaneZoom')}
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
              fontAutoFit={fontAutoFit}
              onChangeFontSize={onChangeFontSize}
              onResetFontAutoFit={onResetFontAutoFit}
              resetLabel={t('term.resetDefaultLabel')}
            />

            <button
              type="button"
              onClick={handleReconnect}
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] opacity-85 hover:opacity-100"
              title={t('term.reconnectPtyTitle')}
              aria-label={t('term.reconnectPtyTitle')}
            >
              <RotateCcw className="h-3 w-3" />
              <span className="hidden sm:inline">{t('term.reconnect')}</span>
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

      {/* Subtle disconnect/error banner */}
      {(status === 'exited' ||
        status === 'error' ||
        (status === 'reconnecting' && reconnectAttempt >= 3)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-error)] bg-[var(--bg-error-tint)] px-4 py-2 text-[12px]">
          <div className="flex items-center gap-2 text-[var(--color-error)]">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {status === 'reconnecting'
                ? t('term.ptyReconnectingCount', { count: reconnectAttempt })
                : statusMessage || t('term.ptyDisconnected')}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleReconnect}
              className="inline-flex h-7 items-center gap-1 rounded border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-hover)]"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t('term.reconnectNow')}</span>
            </button>
            <button
              type="button"
              onClick={onSwitchToLive}
              className="inline-flex h-7 items-center gap-1 rounded bg-[var(--color-accent)] px-2.5 text-[11px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)]"
            >
              <Radio className="h-3 w-3" />
              <span>{t('term.backToSinglePane')}</span>
            </button>
          </div>
        </div>
      )}

      {/* Full spacious xterm.js canvas */}
      <div
        ref={terminalWrapperRef}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div
          ref={containerRef}
          onClick={() => {
            if (selectModeRef.current) {
              return;
            }
            if (performance.now() - lastTouchGestureAtRef.current < 260) {
              return;
            }
            const term = termRef.current;
            const ta = term?.textarea;
            if (ta) {
              const curVvH = window.visualViewport?.height || window.innerHeight || 0;
              const orient: 'port' | 'land' =
                window.innerWidth > window.innerHeight ? 'land' : 'port';
              if (maxVpHeightRef.current.orient !== orient) {
                maxVpHeightRef.current = { orient, maxH: curVvH };
              } else if (curVvH > maxVpHeightRef.current.maxH) {
                maxVpHeightRef.current.maxH = curVvH;
              }
              const kbLikelyOpen =
                curVvH > 0 && maxVpHeightRef.current.maxH - curVvH > 120;
              const wasAlreadyFocused = taWasFocusedAtTouchStartRef.current;
              taWasFocusedAtTouchStartRef.current = false;

              if (isMobile && wasAlreadyFocused && document.activeElement === ta) {
                if (!kbLikelyOpen) {
                  ta.blur();
                  try {
                    ta.focus({ preventScroll: true });
                  } catch {
                    term?.focus();
                  }
                }
              } else if (document.activeElement !== ta) {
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
            'am-xterm-host min-h-0 flex-1 overflow-hidden',
            isMobile && 'am-xterm-host-mobile',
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
      </div>

      {showMobileKeybar && (
        <MobileTerminalKeybar
          modifiers={modifiers}
          onToggleModifier={handleToggleModifier}
          onSpecialKey={handleSpecialKey}
          selectMode={selectMode}
          onToggleSelectMode={handleToggleSelectMode}
          onUploadImages={handleUploadImages}
          uploadingImage={uploadingImage}
          className="am-mobile-keybar-shell"
        />
      )}
    </div>
  );
}

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AppWindow,
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  CircleDot,
  Clock,
  Copy,
  Edit3,
  Folder,
  LayoutGrid,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  Radio,
  Sparkles,
  Terminal,
  TerminalSquare,
  Trash2,
  X,
} from 'lucide-react';
import {
  DEFAULT_CONVERSATION_RETENTION_DAYS,
  isAntigravityAppPaneId,
  isPersistentConversationSource,
  type PaneInfo,
  type SwitchAgyResponse,
} from '@agent-monitor/shared';
import type { TerminalThemeMode } from '../utils/ansi';
import { api } from '../utils/api';
import {
  createInitialAutoZoomRecoveryState,
  evaluateAutoZoomRecovery,
  paneZoomController,
  type AutoZoomRecoveryState,
} from '../utils/pane-zoom-controller';
import {
  AWAY_RETURN_AUTO_READ_GRACE_MS,
  evaluateAutoMarkReadDecision,
  userActivityTracker,
  useUserRecentlyActive,
} from '../utils/user-activity';
import {
  formatRelativeTime,
  getGoalModeLabel,
  getPaneDisplayTitle,
  isSwitchableAgyPane,
  shortenPath,
} from '../utils/format';
import { localizeHostName, localizeServerText } from '../i18n';
import { useI18n } from '../hooks/useI18n';
import { AgentBadge, GoalChecklistView, StatusLamp } from './StatusPrimitives';
import { AgyAccountSwitcher } from './AgyAccountSwitcher';
import {
  SinglePaneTerminalView,
  type SinglePaneContentSize,
} from './SinglePaneTerminalView';
import { InteractiveTerminalView } from './InteractiveTerminalView';
import { FeishuConversationView } from './FeishuConversationView';
import { StandaloneConversationView } from './StandaloneConversationView';
import {
  clampTerminalFontSize,
  getDefaultTerminalFontSize,
  getTerminalFontAutoFitStorageKey,
  getTerminalFontStorageKey,
  readStoredTerminalFontAutoFit,
  readStoredTerminalFontSize,
  type TerminalFontSize,
  type TerminalFontSizeSetter,
} from './TerminalToolbarControls';
import { ConfirmDialog } from './ConfirmDialog';

const SIDE_READER_STORAGE_KEY = 'am-side-reader-collapsed-v1';
const SIDE_READER_WIDTH_STORAGE_KEY = 'am-side-reader-width-v1';
const AUTO_ZOOM_ON_OPEN_STORAGE_KEY = 'am-auto-zoom-on-open-v1';
const MIN_SIDE_READER_PX = 340;
const SIDE_GAP_PX = 10;
const SIDE_SPLITTER_PX = 12;

function readStoredAutoZoomOnOpen(): boolean {
  try {
    return localStorage.getItem(AUTO_ZOOM_ON_OPEN_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

function readStoredSideReaderCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDE_READER_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function readStoredSideReaderWidth(): number | null {
  try {
    const raw = localStorage.getItem(SIDE_READER_WIDTH_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= MIN_SIDE_READER_PX) {
        return Math.round(parsed);
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function writeStoredSideReaderWidth(width: number | null): void {
  try {
    if (width === null) {
      localStorage.removeItem(SIDE_READER_WIDTH_STORAGE_KEY);
    } else {
      localStorage.setItem(SIDE_READER_WIDTH_STORAGE_KEY, String(Math.round(width)));
    }
  } catch {
    // ignore
  }
}

const REPLY_REMARK_PLUGINS = [remarkGfm];

const ReplyMarkdownTable: NonNullable<Components['table']> = ({ children, ...props }) => (
  <div className="my-2.5 w-full overflow-x-auto rounded-md border border-[var(--border-subtle)]">
    <table {...props}>{children}</table>
  </div>
);

const ReplyMarkdownLink: NonNullable<Components['a']> = ({ href, children, ...props }) =>
  href && /^https?:\/\//i.test(href) ? (
    <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
      {children}
    </a>
  ) : (
    <span className="font-mono-code text-[12px] text-[var(--color-cyan)]">{children}</span>
  );

const REPLY_MARKDOWN_COMPONENTS: Components = {
  table: ReplyMarkdownTable,
  a: ReplyMarkdownLink,
};

const ReplyMarkdownBody = memo(function ReplyMarkdownBody({
  format,
  body,
}: {
  format: 'markdown' | 'plain' | string;
  body: string;
}) {
  if (format === 'markdown') {
    return (
      <div className="am-markdown">
        <ReactMarkdown
          remarkPlugins={REPLY_REMARK_PLUGINS}
          components={REPLY_MARKDOWN_COMPONENTS}
        >
          {body}
        </ReactMarkdown>
      </div>
    );
  }
  return (
    <pre className="m-0 whitespace-pre-wrap break-words font-mono-code text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
      {body}
    </pre>
  );
});

interface PaneWorkspaceProps {
  pane: PaneInfo;
  autoMarkReadDelayMs: number;
  conversationRetentionDays?: number;
  holdUnread?: boolean;
  resolvedTheme: 'dark' | 'light';
  keepTerminalDark: boolean;
  terminalTheme: TerminalThemeMode;
  onSetKeepTerminalDark: (keep: boolean) => void;
  onSetRead: (paneKey: string, unread: boolean) => void;
  onSetPin: (paneKey: string, pinned: boolean) => void;
  onSetArchived?: (paneKey: string, archived: boolean) => void;
  onUpdateAlias: (paneKey: string, customAlias: string | null) => void;
  onKillPane: (paneKey: string) => Promise<void>;
  onRefreshCapture: (paneKey: string) => void;
  onErrorToast: (msg: string) => void;
  onNotify?: (kind: 'info' | 'error', title: string, preview?: string) => void;
  onAgySwitched?: (result: SwitchAgyResponse) => void;
  onBackToOverview?: () => void;
  siblingPanes?: PaneInfo[];
  localSessionNames?: string[];
  onSelectPane?: (paneKey: string) => void;
  isMobile: boolean;
  onBackMobile?: () => void;
}

export function PaneWorkspace({
  pane,
  autoMarkReadDelayMs,
  conversationRetentionDays = DEFAULT_CONVERSATION_RETENTION_DAYS,
  holdUnread = false,
  resolvedTheme,
  keepTerminalDark,
  terminalTheme,
  onSetKeepTerminalDark,
  onSetRead,
  onSetPin,
  onSetArchived,
  onUpdateAlias,
  onKillPane,
  onErrorToast,
  onNotify,
  onAgySwitched,
  onBackToOverview,
  siblingPanes,
  localSessionNames = [],
  onSelectPane,
  isMobile,
  onBackMobile,
}: PaneWorkspaceProps) {
  const { locale, t } = useI18n();
  const isFeishu = pane.sourceKind === 'feishu';
  const isKitty = pane.sourceKind === 'kitty';
  const isStandalone = pane.sourceKind === 'standalone';
  const paneKeySuffix = pane.key.includes('::')
    ? pane.key.split('::').slice(1).join('::')
    : pane.key;
  const isAntigravityApp =
    pane.sourceKind === 'antigravity_app' ||
    isAntigravityAppPaneId(pane.paneId) ||
    isAntigravityAppPaneId(paneKeySuffix) ||
    pane.sessionName === 'antigravity-app';
  const isTmux = !isFeishu && !isKitty && !isStandalone && !isAntigravityApp;
  const isExternalTmuxSocket = isTmux && Boolean(pane.tmuxSocket);
  const canSwitchAgy = isSwitchableAgyPane(pane);
  const handleNotify = useCallback(
    (kind: 'info' | 'error', title: string, preview?: string) => {
      if (onNotify) {
        onNotify(kind, title, preview);
      } else if (kind === 'error') {
        onErrorToast(preview ? `${title}: ${preview}` : title);
      }
    },
    [onErrorToast, onNotify],
  );
  const canWidenExternalWindow = isExternalTmuxSocket && (pane.windowPaneCount ?? 1) <= 1;
  const isConversationView = isFeishu || isStandalone || isAntigravityApp;
  const isPersistentSource =
    isPersistentConversationSource(pane.sourceKind) || isFeishu || isAntigravityApp;
  const isLivePane =
    pane.status === 'running' ||
    pane.status === 'needs_attention' ||
    pane.status === 'monitoring' ||
    Boolean(pane.goalProgress?.active);
  // Default to Single-Pane interactive xterm.js (shows ONLY this pane, never sibling splits or resize side effects!)
  // Secondary 'window' mode attaches full tmux window PTY when desired (default-socket tmux panes only;
  // external named sockets such as Training Pulse stay in zero-interference single-pane mode).
  const [mode, setMode] = useState<'pane' | 'window'>('pane');
  const effectiveMode: 'pane' | 'window' =
    isKitty || isExternalTmuxSocket || isMobile ? 'pane' : mode;

  useEffect(() => {
    if ((isKitty || isExternalTmuxSocket || isMobile) && mode !== 'pane') {
      setMode('pane');
    }
  }, [isExternalTmuxSocket, isKitty, isMobile, mode]);
  const [fontSize, setFontSizeState] = useState<TerminalFontSize>(() =>
    readStoredTerminalFontSize(isMobile),
  );
  const [fontAutoFit, setFontAutoFitState] = useState<boolean>(() =>
    readStoredTerminalFontAutoFit(isMobile),
  );
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenViewport, setFullscreenViewport] = useState<{
    top: number;
    height: number;
  } | null>(null);
  const enteredNativeFullscreenRef = useRef(false);
  // Default Latest Reply & Goal Checklist collapsed so the full terminal claims ~80% vertical space cleanly
  const [replyOpen, setReplyOpen] = useState(false);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [copiedReply, setCopiedReply] = useState(false);
  const [lazyFullReply, setLazyFullReply] = useState<{ cacheKey: string; fullText: string } | null>(
    null,
  );
  const [zoomBusy, setZoomBusy] = useState(false);
  const [sideReaderCollapsed, setSideReaderCollapsed] = useState<boolean>(
    readStoredSideReaderCollapsed,
  );
  const [customSideReaderWidthPx, setCustomSideReaderWidthPx] = useState<number | null>(
    readStoredSideReaderWidth,
  );
  const [resizingSideReader, setResizingSideReader] = useState(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [wellSize, setWellSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const wellSizeRef = useRef(wellSize);
  wellSizeRef.current = wellSize;
  const [measuredSize, setMeasuredSize] = useState<SinglePaneContentSize | null>(null);
  const wellRef = useRef<HTMLDivElement | null>(null);

  // Inline custom alias editing
  const [editingAlias, setEditingAlias] = useState(false);
  const [aliasDraft, setAliasDraft] = useState('');
  const aliasInputRef = useRef<HTMLInputElement | null>(null);

  // Auto-mark-read countdown state (strictly gated on visible + focused window AND recent user activity)
  const [autoReadSecondsLeft, setAutoReadSecondsLeft] = useState<number | null>(null);
  const [isPageActive, setIsPageActive] = useState<boolean>(() =>
    typeof document === 'undefined'
      ? true
      : !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus()),
  );
  const isUserRecentlyActive = useUserRecentlyActive();
  const holdUnreadPaneRef = useRef<string | null>(null);
  const unreadArrivedWhileAwayRef = useRef<string | null>(null);
  const onSetReadRef = useRef(onSetRead);
  onSetReadRef.current = onSetRead;

  // Kill confirmation dialog
  const [killConfirmOpen, setKillConfirmOpen] = useState(false);
  const [killing, setKilling] = useState(false);

  // Default-on auto-zoom & external auto-widen tracking via module-level window-serialized controller
  // (prevents out-of-order leave-unzoom vs enter-zoom races across pane switches & remounts)
  const zoomOwnerIdRef = useRef<number | null>(null);
  if (zoomOwnerIdRef.current === null) {
    zoomOwnerIdRef.current = paneZoomController.allocateOwnerId();
  }
  const zoomOwnerId = zoomOwnerIdRef.current;

  const manualUnzoomedKeyRef = useRef<string | null>(null);
  const [manualUnzoomedKey, setManualUnzoomedKey] = useState<string | null>(null);
  const [zoomReadyPaneKey, setZoomReadyPaneKey] = useState<string | null>(null);
  const [zoomVerifyTick, setZoomVerifyTick] = useState(0);
  const zoomRecoveryRef = useRef<AutoZoomRecoveryState>(
    createInitialAutoZoomRecoveryState(pane.key),
  );
  const prevObservedZoomPaneRef = useRef<string>(pane.key);
  const prevObservedZoomedRef = useRef<boolean>(Boolean(pane.windowZoomed && pane.active));
  const lastHandledZoomResumeSeqRef = useRef<number>(0);

  const manualUnwidenedKeyRef = useRef<string | null>(null);
  const [manualUnwidenedKey, setManualUnwidenedKey] = useState<string | null>(null);
  const [widenedExternalPaneKey, setWidenedExternalPaneKey] = useState<string | null>(() =>
    paneZoomController.getWidenedRecord(pane.key) ? pane.key : null,
  );
  const [widenReadyPaneKey, setWidenReadyPaneKey] = useState<string | null>(null);
  const [widenVerifyTick, setWidenVerifyTick] = useState(0);
  const widenRecoveryRef = useRef<{
    paneKey: string;
    attempts: number;
    lastAttemptAt: number;
    lastConfirmedAt: number;
  }>({ paneKey: pane.key, attempts: 0, lastAttemptAt: 0, lastConfirmedAt: 0 });
  const lastHandledWidenResumeSeqRef = useRef<number>(0);

  const [isDocumentVisible, setIsDocumentVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.hidden,
  );
  const isDocumentVisibleRef = useRef<boolean>(isDocumentVisible);
  isDocumentVisibleRef.current = isDocumentVisible;
  const [resumeSeq, setResumeSeq] = useState(0);

  const isMountedRef = useRef(true);
  const targetWindowKey = `${pane.hostId}::${pane.windowId}`;
  const isThisPaneZoomed = Boolean(pane.windowZoomed && pane.active);
  const autoZoomEnabled = readStoredAutoZoomOnOpen();
  const isMultiPaneTmux = isTmux && !isExternalTmuxSocket && (pane.windowPaneCount ?? 1) > 1;
  const isAutoZoomEligible =
    isMultiPaneTmux && !isMobile && effectiveMode === 'pane' && autoZoomEnabled;
  const isExternalWidenEligible =
    canWidenExternalWindow && !isMobile && effectiveMode === 'pane' && autoZoomEnabled;

  const currentPaneMetaRef = useRef({
    key: pane.key,
    windowKey: targetWindowKey,
    windowPaneCount: pane.windowPaneCount ?? 1,
    windowZoomed: Boolean(pane.windowZoomed),
    active: Boolean(pane.active),
    width: pane.width,
    height: pane.height,
    isTmux: isTmux && !isExternalTmuxSocket,
    canWidenExternalWindow,
    isMobile,
    fontAutoFit,
    fontSize,
  });
  currentPaneMetaRef.current = {
    key: pane.key,
    windowKey: targetWindowKey,
    windowPaneCount: pane.windowPaneCount ?? 1,
    windowZoomed: Boolean(pane.windowZoomed),
    active: Boolean(pane.active),
    width: pane.width,
    height: pane.height,
    isTmux: isTmux && !isExternalTmuxSocket,
    canWidenExternalWindow,
    isMobile,
    fontAutoFit,
    fontSize,
  };

  const computeExternalWidenTarget = useCallback((): { cols: number; rows: number } => {
    const meta = currentPaneMetaRef.current;
    const prefFont = meta.fontAutoFit
      ? getDefaultTerminalFontSize(meta.isMobile)
      : meta.fontSize;

    let measuredW = 0;
    let measuredH = 0;
    const el = wellRef.current;
    if (el && el.clientWidth > 0 && el.clientHeight > 0) {
      const cs = window.getComputedStyle(el);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      measuredW = Math.round(Math.max(0, el.clientWidth - padX));
      measuredH = Math.round(Math.max(0, el.clientHeight - padY));
    }

    const wellW = measuredW || wellSizeRef.current.width;
    const wellH = measuredH || wellSizeRef.current.height;
    const availW = Math.max(760, wellW || window.innerWidth - 360);
    const availH = Math.max(460, wellH || window.innerHeight - 140);
    const cols = Math.max(
      100,
      Math.min(220, Math.floor((availW - 20) / Math.max(5.5, prefFont * 0.62))),
    );
    const rows = Math.max(
      28,
      Math.min(64, Math.floor((availH - 46) / Math.max(12, prefFont * 1.18 * 1.22))),
    );
    return { cols, rows };
  }, []);

  useEffect(() => {
    setFontSizeState(readStoredTerminalFontSize(isMobile));
    setFontAutoFitState(readStoredTerminalFontAutoFit(isMobile));
  }, [isMobile]);

  const setFontSize: TerminalFontSizeSetter = useCallback(
    (next) => {
      const defaultSize = getDefaultTerminalFontSize(isMobile);
      const storageKey = getTerminalFontStorageKey(isMobile);
      const autoFitKey = getTerminalFontAutoFitStorageKey(isMobile);
      setFontAutoFitState(false);
      try {
        localStorage.setItem(autoFitKey, '0');
      } catch {
        // ignore
      }
      setFontSizeState((prev) => {
        const resolved = clampTerminalFontSize(
          typeof next === 'function' ? next(prev) : next,
          defaultSize,
        );
        try {
          localStorage.setItem(storageKey, String(resolved));
        } catch {
          // ignore
        }
        return resolved;
      });
    },
    [isMobile],
  );

  const resetFontAutoFit = useCallback(() => {
    const defaultSize = getDefaultTerminalFontSize(isMobile);
    const storageKey = getTerminalFontStorageKey(isMobile);
    const autoFitKey = getTerminalFontAutoFitStorageKey(isMobile);
    setFontAutoFitState(true);
    setFontSizeState(defaultSize);
    try {
      localStorage.setItem(autoFitKey, '1');
      localStorage.setItem(storageKey, String(defaultSize));
    } catch {
      // ignore
    }
  }, [isMobile]);

  // Reset per-pane transient UI when switching panes (keep user's preferred terminal mode!)
  useEffect(() => {
    setEditingAlias(false);
    setKillConfirmOpen(false);
    holdUnreadPaneRef.current = null;
    unreadArrivedWhileAwayRef.current = null;
    setReplyOpen(false);
    setGoalExpanded(false);
    setMeasuredSize(null);
    setZoomReadyPaneKey(null);
    setWidenReadyPaneKey(null);
    setWidenedExternalPaneKey(paneZoomController.getWidenedRecord(pane.key) ? pane.key : null);
  }, [pane.key]);

  // Track whether the browser tab is visible / focused so:
  // - background/unfocused tabs never silently auto-mark completed panes read
  // - returning to a tab (`visibilitychange` -> visible, `pageshow`, or window `focus`) can
  //   cleanly verify & restore auto-zoom / auto-widen if tmux lost zoom while away.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    let wasHidden = document.hidden;
    let wasBlurred = typeof document.hasFocus === 'function' ? !document.hasFocus() : false;
    const syncPageActive = () => {
      const visible = !document.hidden;
      setIsDocumentVisible(visible);
      setIsPageActive(visible && (typeof document.hasFocus !== 'function' || document.hasFocus()));
    };
    const onVisibilityChange = () => {
      const visible = !document.hidden;
      syncPageActive();
      if (visible && wasHidden) {
        setResumeSeq((n) => n + 1);
      }
      wasHidden = document.hidden;
    };
    const onWindowBlur = () => {
      wasBlurred = true;
      syncPageActive();
    };
    const onWindowFocus = () => {
      syncPageActive();
      if (!document.hidden && wasBlurred) {
        setResumeSeq((n) => n + 1);
      }
      wasBlurred = false;
    };
    const onPageShow = () => {
      wasHidden = document.hidden;
      wasBlurred = false;
      syncPageActive();
      if (!document.hidden) {
        setResumeSeq((n) => n + 1);
      }
    };
    syncPageActive();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  // Measure terminal well inner width & height so narrow split panes dock the Markdown reader cleanly
  // and short alt-screen TUI panes hug their exact row height with zero bottom void
  useEffect(() => {
    const el = wellRef.current;
    if (!el || isMobile) {
      setWellSize({ width: 0, height: 0 });
      return;
    }
    const updateSize = (nextW: number, nextH: number) => {
      const rw = Math.round(nextW);
      const rh = Math.round(nextH);
      setWellSize((prev) =>
        Math.abs(prev.width - rw) >= 2 || Math.abs(prev.height - rh) >= 2
          ? { width: rw, height: rh }
          : prev,
      );
    };
    const cs = window.getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    updateSize(Math.max(0, el.clientWidth - padX), Math.max(0, el.clientHeight - padY));

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateSize(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isMobile, isConversationView]);

  const setSideReaderCollapsedPersisted = useCallback((collapsed: boolean) => {
    setSideReaderCollapsed(collapsed);
    try {
      localStorage.setItem(SIDE_READER_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {
      // ignore
    }
  }, []);

  const toggleSideReader = useCallback(() => {
    setSideReaderCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDE_READER_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const onPageHide = () => {
      void paneZoomController.releaseOwner({ ownerId: zoomOwnerId, keepalive: true });
      if (isMountedRef.current) {
        setWidenedExternalPaneKey(null);
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      isMountedRef.current = false;
      window.removeEventListener('pagehide', onPageHide);
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      void paneZoomController.releaseOwner({ ownerId: zoomOwnerId, keepalive: false });
    };
  }, [zoomOwnerId]);

  // Auto-widen single-pane external named-socket tmux windows (e.g. Training Pulse 78x21) on desktop open
  // via the serialized per-pane controller so leave-restore never races with enter-widen.
  useEffect(() => {
    const targetPaneKey = pane.key;

    if (manualUnwidenedKeyRef.current && manualUnwidenedKeyRef.current !== targetPaneKey) {
      manualUnwidenedKeyRef.current = null;
      setManualUnwidenedKey(null);
    }

    widenRecoveryRef.current = {
      paneKey: targetPaneKey,
      attempts: 0,
      lastAttemptAt: 0,
      lastConfirmedAt: 0,
    };

    if (manualUnwidenedKeyRef.current === targetPaneKey) {
      setWidenReadyPaneKey(targetPaneKey);
      return;
    }

    if (!isExternalWidenEligible) {
      const activeWidened = paneZoomController.getOwnerActiveWidenPane(zoomOwnerId);
      if (activeWidened && (activeWidened !== targetPaneKey || isMobile || !canWidenExternalWindow || !autoZoomEnabled)) {
        void paneZoomController.releaseOwnerWiden({ ownerId: zoomOwnerId, keepalive: false });
        setWidenedExternalPaneKey(null);
      }
      setWidenReadyPaneKey(targetPaneKey);
      return;
    }

    if (!isDocumentVisibleRef.current) {
      const activeWidened = paneZoomController.getOwnerActiveWidenPane(zoomOwnerId);
      if (activeWidened && activeWidened !== targetPaneKey) {
        void paneZoomController.releaseOwnerWiden({ ownerId: zoomOwnerId, keepalive: false });
      }
      setWidenReadyPaneKey(targetPaneKey);
      return;
    }

    const { cols: targetCols, rows: targetRows } = computeExternalWidenTarget();
    const { width: currentWidth, height: currentHeight } = currentPaneMetaRef.current;
    widenRecoveryRef.current.lastAttemptAt = Date.now();

    let cancelled = false;
    void paneZoomController
      .ensureExternalWiden({
        ownerId: zoomOwnerId,
        paneKey: targetPaneKey,
        targetCols,
        targetRows,
        currentWidth,
        currentHeight,
      })
      .then((res) => {
        if (cancelled || !isMountedRef.current || currentPaneMetaRef.current.key !== targetPaneKey) {
          return;
        }
        if (res.status === 'superseded') return;
        if (res.status === 'widened' && res.record) {
          widenRecoveryRef.current.lastConfirmedAt = Date.now();
          widenRecoveryRef.current.attempts = 0;
          setMeasuredSize(null);
          setWidenedExternalPaneKey(targetPaneKey);
        }
        setWidenReadyPaneKey(targetPaneKey);
        setWidenVerifyTick((n) => n + 1);
      });

    return () => {
      cancelled = true;
    };
  }, [
    pane.key,
    isExternalWidenEligible,
    isMobile,
    canWidenExternalWindow,
    autoZoomEnabled,
    computeExternalWidenTarget,
    zoomOwnerId,
  ]);

  // Recover external auto-widen after `pagehide -> pageshow`, tab return, or external window shrink
  useEffect(() => {
    const targetPaneKey = pane.key;
    const resumeTriggered = lastHandledWidenResumeSeqRef.current !== resumeSeq;
    if (resumeTriggered) {
      lastHandledWidenResumeSeqRef.current = resumeSeq;
      if (widenRecoveryRef.current.paneKey === targetPaneKey) {
        widenRecoveryRef.current.attempts = 0;
      }
    }

    if (
      !isExternalWidenEligible ||
      manualUnwidenedKey === targetPaneKey ||
      !isDocumentVisible
    ) {
      return;
    }

    const restoredByPageHide = paneZoomController.consumePageHideRestoredWiden(targetPaneKey);
    const existingRecord = paneZoomController.getWidenedRecord(targetPaneKey);
    const rec =
      widenRecoveryRef.current.paneKey === targetPaneKey
        ? widenRecoveryRef.current
        : { paneKey: targetPaneKey, attempts: 0, lastAttemptAt: 0, lastConfirmedAt: 0 };
    widenRecoveryRef.current = rec;

    if (paneZoomController.hasPendingWidenTransition(targetPaneKey)) {
      return;
    }

    const now = Date.now();
    const shrunkExternally = Boolean(
      existingRecord &&
        rec.lastConfirmedAt > 0 &&
        now - rec.lastConfirmedAt >= 2500 &&
        pane.width > 0 &&
        pane.height > 0 &&
        pane.width <= existingRecord.origCols + 2 &&
        pane.height <= existingRecord.origRows + 2 &&
        (pane.width < existingRecord.widenedCols - 4 ||
          pane.height < existingRecord.widenedRows - 2),
    );
    const neverAttemptedVisible = !existingRecord && rec.lastAttemptAt === 0;
    const needsRecover = restoredByPageHide || shrunkExternally || neverAttemptedVisible;

    if (!needsRecover || rec.attempts >= 3) {
      return;
    }

    const cooldownMs = rec.attempts === 0 ? 0 : 1500 * rec.attempts;
    const delayMs = Math.max(0, cooldownMs - (now - rec.lastAttemptAt));
    let cancelled = false;

    const triggerRecover = () => {
      if (cancelled || !isMountedRef.current || currentPaneMetaRef.current.key !== targetPaneKey) {
        return;
      }
      if (manualUnwidenedKeyRef.current === targetPaneKey || !isDocumentVisibleRef.current) {
        return;
      }
      if (shrunkExternally) {
        paneZoomController.clearWidenedRecordIfMatches(targetPaneKey);
      }
      rec.attempts += 1;
      rec.lastAttemptAt = Date.now();
      const { cols: targetCols, rows: targetRows } = computeExternalWidenTarget();
      void paneZoomController
        .ensureExternalWiden({
          ownerId: zoomOwnerId,
          paneKey: targetPaneKey,
          targetCols,
          targetRows,
          currentWidth: currentPaneMetaRef.current.width,
          currentHeight: currentPaneMetaRef.current.height,
          force: restoredByPageHide || shrunkExternally,
        })
        .then((res) => {
          if (cancelled || !isMountedRef.current || currentPaneMetaRef.current.key !== targetPaneKey) {
            return;
          }
          if (res.status === 'widened' && res.record) {
            rec.lastConfirmedAt = Date.now();
            rec.attempts = 0;
            setMeasuredSize(null);
            setWidenedExternalPaneKey(targetPaneKey);
          }
          setWidenReadyPaneKey(targetPaneKey);
          setWidenVerifyTick((n) => n + 1);
        });
    };

    if (delayMs <= 0) {
      triggerRecover();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(triggerRecover, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    pane.key,
    pane.width,
    pane.height,
    isExternalWidenEligible,
    manualUnwidenedKey,
    isDocumentVisible,
    resumeSeq,
    widenVerifyTick,
    computeExternalWidenTarget,
    zoomOwnerId,
  ]);

  // Auto-zoom multi-pane tmux windows on open by default (persisted in `am-auto-zoom-on-open-v1`, default true).
  // Strictly serialized per tmux window via `paneZoomController`:
  // - Same-window switches (`1.2 -> 1.1 -> 1.2`) transition directly without firing `zoom(false)`
  // - Cross-window / unmount restores serialize strictly ahead of any subsequent re-entry `zoom(true)`
  // - Never runs on mobile or when user explicitly clicked `缩小` for this pane
  useEffect(() => {
    const targetPaneKey = pane.key;

    if (manualUnzoomedKeyRef.current && manualUnzoomedKeyRef.current !== targetPaneKey) {
      manualUnzoomedKeyRef.current = null;
      setManualUnzoomedKey(null);
    }

    zoomRecoveryRef.current = createInitialAutoZoomRecoveryState(targetPaneKey);

    if (manualUnzoomedKeyRef.current === targetPaneKey) {
      setZoomReadyPaneKey(targetPaneKey);
      return;
    }

    if (!isAutoZoomEligible) {
      const activeWin = paneZoomController.getOwnerActiveWindow(zoomOwnerId);
      if (
        activeWin &&
        (activeWin !== targetWindowKey || isMobile || !isMultiPaneTmux || !autoZoomEnabled)
      ) {
        void paneZoomController.releaseOwnerZoom({ ownerId: zoomOwnerId, keepalive: false });
      }
      setZoomReadyPaneKey(targetPaneKey);
      return;
    }

    if (!isDocumentVisibleRef.current) {
      const activeWin = paneZoomController.getOwnerActiveWindow(zoomOwnerId);
      if (activeWin && activeWin !== targetWindowKey) {
        void paneZoomController.releaseOwnerZoom({ ownerId: zoomOwnerId, keepalive: false });
      }
      setZoomReadyPaneKey(targetPaneKey);
      return;
    }

    zoomRecoveryRef.current.lastAttemptAt = Date.now();

    let cancelled = false;
    void paneZoomController
      .ensureAutoZoom({
        ownerId: zoomOwnerId,
        paneKey: targetPaneKey,
        windowKey: targetWindowKey,
      })
      .then((res) => {
        if (cancelled || !isMountedRef.current || currentPaneMetaRef.current.key !== targetPaneKey) {
          return;
        }
        if (res.status === 'superseded') return;
        if (res.status === 'zoomed') {
          zoomRecoveryRef.current.lastZoomConfirmedAt = Date.now();
          zoomRecoveryRef.current.attempts = 0;
          zoomRecoveryRef.current.exhausted = false;
        } else if (res.status === 'unzoomed') {
          zoomRecoveryRef.current.exhausted = true;
        } else if (res.status === 'error') {
          zoomRecoveryRef.current.attempts = Math.max(1, zoomRecoveryRef.current.attempts);
          zoomRecoveryRef.current.lastAttemptAt = Date.now();
        }
        setZoomReadyPaneKey(targetPaneKey);
        setZoomVerifyTick((n) => n + 1);
      });

    return () => {
      cancelled = true;
    };
  }, [
    pane.key,
    targetWindowKey,
    isAutoZoomEligible,
    isMobile,
    isMultiPaneTmux,
    autoZoomEnabled,
    zoomOwnerId,
  ]);

  // Recover lost auto-zoom while the pane is open and visible:
  // handles stale `windowZoomed: true` snapshots settling to `false`, `pagehide -> pageshow`,
  // tab `visibilitychange` / window `focus` after external/other-tab unzoom, and transient SSH failures.
  // Never fights explicit manual `缩小` clicks (`manualUnzoomedKey === pane.key`) or hidden tabs.
  useEffect(() => {
    const targetPaneKey = pane.key;

    let droppedFromZoomed = false;
    if (prevObservedZoomPaneRef.current !== targetPaneKey) {
      prevObservedZoomPaneRef.current = targetPaneKey;
      prevObservedZoomedRef.current = isThisPaneZoomed;
    } else {
      droppedFromZoomed = prevObservedZoomedRef.current && !isThisPaneZoomed;
      prevObservedZoomedRef.current = isThisPaneZoomed;
    }

    const resumeTriggered = lastHandledZoomResumeSeqRef.current !== resumeSeq;
    if (resumeTriggered) {
      lastHandledZoomResumeSeqRef.current = resumeSeq;
    }

    const restoredByPageHide =
      isAutoZoomEligible && manualUnzoomedKey !== targetPaneKey && isDocumentVisible
        ? paneZoomController.consumePageHideRestoredZoom(targetWindowKey)
        : false;

    const decision = evaluateAutoZoomRecovery({
      now: Date.now(),
      paneKey: targetPaneKey,
      isAutoZoomEligible,
      isThisPaneZoomed,
      isManuallyUnzoomed: manualUnzoomedKey === targetPaneKey,
      isDocumentVisible,
      isWindowBusy: paneZoomController.hasPendingZoomTransition(targetWindowKey),
      restoredByPageHide,
      resumeTriggered,
      droppedFromZoomed,
      state: zoomRecoveryRef.current,
    });
    zoomRecoveryRef.current = decision.nextState;

    if (decision.action === 'none') {
      return;
    }

    let cancelled = false;
    const executeRecovery = () => {
      if (cancelled || !isMountedRef.current || currentPaneMetaRef.current.key !== targetPaneKey) {
        return;
      }
      if (manualUnzoomedKeyRef.current === targetPaneKey || !isDocumentVisibleRef.current) {
        return;
      }
      if (paneZoomController.hasPendingZoomTransition(targetWindowKey)) {
        return;
      }
      zoomRecoveryRef.current.attempts += 1;
      zoomRecoveryRef.current.lastAttemptAt = Date.now();

      void paneZoomController
        .ensureAutoZoom({
          ownerId: zoomOwnerId,
          paneKey: targetPaneKey,
          windowKey: targetWindowKey,
        })
        .then((res) => {
          if (cancelled || !isMountedRef.current || currentPaneMetaRef.current.key !== targetPaneKey) {
            return;
          }
          if (res.status === 'superseded') return;
          if (res.status === 'zoomed') {
            zoomRecoveryRef.current.lastZoomConfirmedAt = Date.now();
          } else if (res.status === 'unzoomed') {
            zoomRecoveryRef.current.exhausted = true;
          }
          setZoomReadyPaneKey(targetPaneKey);
          setZoomVerifyTick((n) => n + 1);
        });
    };

    if (decision.action === 'zoom_now') {
      executeRecovery();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(executeRecovery, decision.delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    pane.key,
    targetWindowKey,
    isAutoZoomEligible,
    isThisPaneZoomed,
    manualUnzoomedKey,
    isDocumentVisible,
    resumeSeq,
    zoomVerifyTick,
    zoomOwnerId,
  ]);

  useEffect(() => {
    if (editingAlias) {
      aliasInputRef.current?.focus();
      aliasInputRef.current?.select();
    }
  }, [editingAlias]);

  // Auto-Mark-Read ONLY while viewing an unread pane in a visible & focused window with
  // recent real user interaction (<=30s). Never let an unattended desktop tab silently clear
  // `unread` globally and wipe completed panes from `待看` on phone/other tabs!
  // If a completion arrived while the user was hidden, unfocused, or idle (>30s), keep it
  // unread until they actually interact again, then run a visible 2.5s grace countdown.
  useEffect(() => {
    const recentlyActiveNow = isUserRecentlyActive && userActivityTracker.isRecentlyActive();
    const decision = evaluateAutoMarkReadDecision({
      paneUnread: pane.unread,
      holdUnread: holdUnread || holdUnreadPaneRef.current === pane.key,
      isPageActive,
      isUserRecentlyActive: recentlyActiveNow,
      arrivedWhileAway: unreadArrivedWhileAwayRef.current === pane.key,
      autoMarkReadDelayMs,
      awayReturnGraceMs: AWAY_RETURN_AUTO_READ_GRACE_MS,
    });

    if (decision.markArrivedWhileAway) {
      unreadArrivedWhileAwayRef.current = pane.key;
    } else if (!pane.unread && unreadArrivedWhileAwayRef.current === pane.key) {
      unreadArrivedWhileAwayRef.current = null;
    }

    if (decision.action === 'noop' || decision.action === 'defer_away') {
      setAutoReadSecondsLeft(null);
      return;
    }

    if (decision.action === 'mark_now') {
      setAutoReadSecondsLeft(null);
      onSetReadRef.current(pane.key, false);
      return;
    }

    const effectiveDelayMs = decision.delayMs;
    const totalSec = Math.max(1, Math.ceil(effectiveDelayMs / 1000));
    setAutoReadSecondsLeft(totalSec);

    const startTime = Date.now();
    const tick = window.setInterval(() => {
      const elapsed = Date.now() - startTime;
      const remainingMs = effectiveDelayMs - elapsed;
      if (remainingMs <= 0) {
        window.clearInterval(tick);
        setAutoReadSecondsLeft(null);
        if (unreadArrivedWhileAwayRef.current === pane.key) {
          unreadArrivedWhileAwayRef.current = null;
        }
        if (holdUnreadPaneRef.current !== pane.key) {
          onSetReadRef.current(pane.key, false);
        }
      } else {
        setAutoReadSecondsLeft(Math.ceil(remainingMs / 1000));
      }
    }, 250);

    return () => {
      window.clearInterval(tick);
      setAutoReadSecondsLeft(null);
    };
  }, [pane.key, pane.unread, autoMarkReadDelayMs, holdUnread, isPageActive, isUserRecentlyActive]);

  const cancelAutoMarkRead = useCallback(() => {
    holdUnreadPaneRef.current = pane.key;
    setAutoReadSecondsLeft(null);
  }, [pane.key]);

  const exitNativeFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      try {
        const res = doc.exitFullscreen ? doc.exitFullscreen() : doc.webkitExitFullscreen?.();
        if (res && typeof (res as Promise<void>).catch === 'function') {
          (res as Promise<void>).catch(() => {});
        }
      } catch {
        // ignore unsupported browser errors
      }
    }
    enteredNativeFullscreenRef.current = false;
  }, []);

  const toggleFullscreen = useCallback(() => {
    setIsFullscreen((prev) => {
      const next = !prev;
      if (next) {
        // Only request the browser's native Fullscreen API on pure-touch mobile devices (to hide
        // the mobile address bar). On desktop / hardware-keyboard devices, browsers forcibly bind
        // Esc to exit native fullscreen — breaking Vim / agy / claude Esc workflows — whereas our
        // CSS viewport fullscreen already fills 100% of the window and lets Esc reach the terminal.
        const isPureTouchMobile =
          isMobile &&
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(pointer: coarse)').matches &&
          !window.matchMedia('(any-pointer: fine)').matches;
        if (isPureTouchMobile && typeof document !== 'undefined') {
          const el = document.documentElement as HTMLElement & {
            webkitRequestFullscreen?: () => Promise<void> | void;
          };
          try {
            const req = el.requestFullscreen
              ? el.requestFullscreen()
              : el.webkitRequestFullscreen?.();
            if (req && typeof (req as Promise<void>).then === 'function') {
              (req as Promise<void>)
                .then(() => {
                  enteredNativeFullscreenRef.current = true;
                })
                .catch(() => {
                  // CSS immersive fullscreen stays active when native API is unavailable (e.g. iOS Safari)
                  enteredNativeFullscreenRef.current = false;
                });
            }
          } catch {
            enteredNativeFullscreenRef.current = false;
          }
        }
      } else {
        exitNativeFullscreen();
      }
      return next;
    });
  }, [exitNativeFullscreen, isMobile]);

  // Sync state when user exits native browser fullscreen via Back gesture or Esc
  useEffect(() => {
    const onFsChange = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      const nativeActive = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      if (nativeActive) {
        enteredNativeFullscreenRef.current = true;
      } else if (enteredNativeFullscreenRef.current) {
        enteredNativeFullscreenRef.current = false;
        setIsFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  useEffect(() => {
    return () => {
      exitNativeFullscreen();
    };
  }, [exitNativeFullscreen]);

  // Keep fullscreen terminal dynamically fitted above the mobile soft keyboard via visualViewport
  useEffect(() => {
    if (!isFullscreen || typeof window === 'undefined' || !window.visualViewport) {
      setFullscreenViewport(null);
      return;
    }
    const vv = window.visualViewport;
    const syncViewport = () => {
      const nextTop = Math.max(0, Math.round(vv.offsetTop));
      const nextHeight = Math.max(180, Math.round(vv.height));
      setFullscreenViewport((prev) =>
        prev && prev.top === nextTop && prev.height === nextHeight
          ? prev
          : { top: nextTop, height: nextHeight },
      );
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
    };
  }, [isFullscreen]);

  const handleToggleRead = useCallback(() => {
    if (!pane.unread) {
      holdUnreadPaneRef.current = pane.key;
      setAutoReadSecondsLeft(null);
      onSetRead(pane.key, true);
    } else {
      holdUnreadPaneRef.current = null;
      setAutoReadSecondsLeft(null);
      onSetRead(pane.key, false);
    }
  }, [onSetRead, pane.key, pane.unread]);

  const handleToggleZoom = useCallback(async () => {
    const winKey = `${pane.hostId}::${pane.windowId}`;
    const targetPaneKey = pane.key;
    const isCurrentlyZoomedHere = Boolean(pane.windowZoomed && pane.active);
    const nextZoomed = !isCurrentlyZoomedHere;
    setZoomBusy(true);
    try {
      if (!nextZoomed) {
        manualUnzoomedKeyRef.current = targetPaneKey;
        setManualUnzoomedKey(targetPaneKey);
        try {
          await paneZoomController.manualUnzoom({
            ownerId: zoomOwnerId,
            paneKey: targetPaneKey,
            windowKey: winKey,
          });
        } catch (unzoomErr) {
          if (isMountedRef.current && currentPaneMetaRef.current.key === targetPaneKey) {
            if (manualUnzoomedKeyRef.current === targetPaneKey) {
              manualUnzoomedKeyRef.current = null;
              setManualUnzoomedKey(null);
            }
          }
          throw unzoomErr;
        }
      } else {
        if (manualUnzoomedKeyRef.current === targetPaneKey) {
          manualUnzoomedKeyRef.current = null;
          setManualUnzoomedKey(null);
        }
        const res = await paneZoomController.manualZoom({
          ownerId: zoomOwnerId,
          paneKey: targetPaneKey,
          windowKey: winKey,
          trackAutoRestore: readStoredAutoZoomOnOpen(),
        });
        if (isMountedRef.current && currentPaneMetaRef.current.key === targetPaneKey) {
          if (res.zoomed) {
            zoomRecoveryRef.current.lastZoomConfirmedAt = Date.now();
            zoomRecoveryRef.current.attempts = 0;
            zoomRecoveryRef.current.exhausted = false;
          }
          setZoomReadyPaneKey(targetPaneKey);
          setZoomVerifyTick((n) => n + 1);
        }
      }
    } catch (err) {
      onErrorToast(err instanceof Error ? err.message : t('workspace.toggleZoomFailed'));
    } finally {
      if (isMountedRef.current) {
        setZoomBusy(false);
      }
    }
  }, [onErrorToast, pane.active, pane.hostId, pane.key, pane.windowId, pane.windowZoomed, t, zoomOwnerId]);

  const isExternalWindowWidened = widenedExternalPaneKey === pane.key;

  const handleToggleWidenExternalWindow = useCallback(async () => {
    const targetPaneKey = pane.key;
    const currentlyWidened = Boolean(paneZoomController.getWidenedRecord(targetPaneKey));
    setZoomBusy(true);
    try {
      if (currentlyWidened) {
        manualUnwidenedKeyRef.current = targetPaneKey;
        setManualUnwidenedKey(targetPaneKey);
        setWidenedExternalPaneKey(null);
      } else if (manualUnwidenedKeyRef.current === targetPaneKey) {
        manualUnwidenedKeyRef.current = null;
        setManualUnwidenedKey(null);
      }

      const res = await paneZoomController.manualToggleExternalWiden({
        ownerId: zoomOwnerId,
        paneKey: targetPaneKey,
        computeTarget: computeExternalWidenTarget,
      });

      if (isMountedRef.current && currentPaneMetaRef.current.key === targetPaneKey) {
        if (res.widened && res.record) {
          widenRecoveryRef.current.lastConfirmedAt = Date.now();
          widenRecoveryRef.current.attempts = 0;
          setMeasuredSize(null);
          setWidenedExternalPaneKey(targetPaneKey);
          setWidenReadyPaneKey(targetPaneKey);
        } else {
          setWidenedExternalPaneKey(null);
        }
        setWidenVerifyTick((n) => n + 1);
      }
    } catch (err) {
      if (isMountedRef.current && currentPaneMetaRef.current.key === targetPaneKey) {
        if (currentlyWidened) {
          setWidenedExternalPaneKey(
            paneZoomController.getWidenedRecord(targetPaneKey) ? targetPaneKey : null,
          );
          if (manualUnwidenedKeyRef.current === targetPaneKey) {
            manualUnwidenedKeyRef.current = null;
            setManualUnwidenedKey(null);
          }
        }
      }
      onErrorToast(err instanceof Error ? err.message : t('workspace.toggleZoomFailed'));
    } finally {
      if (isMountedRef.current) {
        setZoomBusy(false);
      }
    }
  }, [computeExternalWidenTarget, onErrorToast, pane.key, t, zoomOwnerId]);

  const defaultDisplayTitle = getPaneDisplayTitle({ ...pane, customAlias: null }, locale).trim();

  const startEditAlias = () => {
    setAliasDraft(pane.customAlias?.trim() || displayTitle);
    setEditingAlias(true);
  };

  const commitAlias = () => {
    setEditingAlias(false);
    const trimmed = aliasDraft.trim();
    const next =
      trimmed.length === 0 || trimmed === defaultDisplayTitle ? null : trimmed;
    if (next !== (pane.customAlias ?? null)) {
      onUpdateAlias(pane.key, next);
    }
  };

  const replyCacheKey = pane.latestReply
    ? `${pane.key}:${pane.latestReply.capturedAt}:${pane.latestReply.preview.length}`
    : null;
  const resolvedLazyFullText =
    replyCacheKey && lazyFullReply?.cacheKey === replyCacheKey ? lazyFullReply.fullText : '';

  const handleCopyReply = async () => {
    let content =
      pane.latestReply?.fullText || resolvedLazyFullText || pane.latestReply?.preview || '';
    if (pane.latestReply?.hasFullText && !pane.latestReply.fullText && !resolvedLazyFullText) {
      try {
        const res = await api.getPaneReply(pane.key);
        const fetched = res.latestReply?.fullText || '';
        if (fetched && replyCacheKey) {
          setLazyFullReply({ cacheKey: replyCacheKey, fullText: fetched });
          content = fetched;
        }
      } catch {
        // Fallback cleanly to preview if reply fetch fails
      }
    }
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedReply(true);
      window.setTimeout(() => setCopiedReply(false), 1600);
    } catch {
      // ignore
    }
  };

  const handleConfirmKill = async () => {
    setKilling(true);
    try {
      await onKillPane(pane.key);
      setKillConfirmOpen(false);
    } catch (err) {
      onErrorToast(err instanceof Error ? err.message : t('workspace.killPaneFailed'));
    } finally {
      setKilling(false);
    }
  };

  const displayTitle = getPaneDisplayTitle(pane, locale);
  const localizedHostName = localizeHostName(pane.hostName, pane.hostId === 'local', locale);
  const replyBody =
    pane.latestReply?.fullText || resolvedLazyFullText || pane.latestReply?.preview || '';
  const hasReply = Boolean(pane.latestReply && replyBody);
  const goalProgress = pane.goalProgress ?? null;
  const hasGoalInfo = Boolean(goalProgress && (goalProgress.active || goalProgress.totalSteps > 0));

  const wellWidth = wellSize.width;
  const wellHeight = wellSize.height;

  // Suppress intermediate narrow/short layout while auto-zoom or external auto-widen is preparing
  // so we jump straight into the expanded terminal without a visible "small -> stretch wide/tall" flash!
  const willAutoZoom = isAutoZoomEligible && manualUnzoomedKey !== pane.key;
  const willAutoWidenExternal = isExternalWidenEligible && manualUnwidenedKey !== pane.key;
  const isPreparingZoom =
    willAutoZoom &&
    isDocumentVisible &&
    zoomReadyPaneKey !== pane.key &&
    (!isThisPaneZoomed || paneZoomController.hasPendingZoomTransition(targetWindowKey));
  const isPreparingExternalWiden =
    willAutoWidenExternal &&
    isDocumentVisible &&
    widenReadyPaneKey !== pane.key &&
    (!isExternalWindowWidened || paneZoomController.hasPendingWidenTransition(pane.key));
  const isPreparingLayout = isPreparingZoom || isPreparingExternalWiden;
  const awaitingExpandedFrame =
    (willAutoZoom ||
      (willAutoWidenExternal && (isPreparingExternalWiden || isExternalWindowWidened))) &&
    measuredSize === null;

  // Snug alt-screen height so short TUI panes (e.g. 29 rows in 4-pane splits) hug their exact rows
  // with zero dead black void below `-- INSERT --`
  const isSnugAltScreen =
    !isConversationView &&
    !isFullscreen &&
    !isMobile &&
    !isPreparingLayout &&
    !awaitingExpandedFrame &&
    effectiveMode === 'pane' &&
    Boolean(measuredSize?.alternateOn) &&
    wellHeight > 0 &&
    measuredSize !== null &&
    measuredSize.heightPx < wellHeight - 28;
  const terminalSnugHeightPx = isSnugAltScreen && measuredSize ? measuredSize.heightPx : null;
  const verticalSlackPx =
    terminalSnugHeightPx !== null ? Math.max(0, wellHeight - terminalSnugHeightPx - SIDE_GAP_PX) : 0;

  const showBottomGoalCard =
    isSnugAltScreen && hasGoalInfo && Boolean(goalProgress) && verticalSlackPx >= 110;
  const showBottomSiblingCard =
    isSnugAltScreen &&
    Boolean(siblingPanes && siblingPanes.length > 1 && onSelectPane) &&
    verticalSlackPx >= 56;
  const showBottomDock = showBottomGoalCard || showBottomSiblingCard;

  // Adaptive right-side companion reader when single-pane terminal leaves genuine >= 340px right slack
  // Auto-fit default NEVER clamps terminalDockedWidthPx below contentTermWidthPx (prevents squeezing/clipping);
  // optional user drag override in `am-side-reader-width-v1` respects minimum terminal width & MIN_SIDE_READER_PX.
  const effectivePrefFontSize = fontAutoFit ? getDefaultTerminalFontSize(isMobile) : fontSize;
  const estimatedTermWidthPx =
    Math.ceil(Math.max(40, pane.width || 100) * effectivePrefFontSize * 0.63) + 24;
  const contentTermWidthPx = measuredSize?.widthPx ?? estimatedTermWidthPx;
  const hasSideReaderContent = hasReply || (hasGoalInfo && !showBottomGoalCard);
  const availableSlackPx = wellWidth > 0 ? wellWidth - contentTermWidthPx - SIDE_SPLITTER_PX : 0;
  const canDockSideReader =
    !isConversationView &&
    !isFullscreen &&
    !isMobile &&
    !isPreparingLayout &&
    !awaitingExpandedFrame &&
    effectiveMode === 'pane' &&
    hasSideReaderContent &&
    availableSlackPx >= MIN_SIDE_READER_PX;
  const showSideReader = canDockSideReader && !sideReaderCollapsed;

  // Lazily fetch full Markdown reply text ONLY when the reader drawer/panel is actually visible
  const needsLazyFullReply = Boolean(
    pane.latestReply?.hasFullText &&
      !pane.latestReply.fullText &&
      replyCacheKey &&
      lazyFullReply?.cacheKey !== replyCacheKey &&
      (showSideReader || replyOpen),
  );

  useEffect(() => {
    if (!needsLazyFullReply || !replyCacheKey) return;
    let cancelled = false;
    api
      .getPaneReply(pane.key)
      .then((res) => {
        if (cancelled) return;
        const fetched = res.latestReply?.fullText || '';
        if (fetched) {
          setLazyFullReply({ cacheKey: replyCacheKey, fullText: fetched });
        }
      })
      .catch(() => {
        // Keep preview visible on transient error
      });
    return () => {
      cancelled = true;
    };
  }, [needsLazyFullReply, pane.key, replyCacheKey]);

  const minResizableTermWidthPx = Math.min(
    contentTermWidthPx,
    Math.max(420, Math.round(contentTermWidthPx * 0.65)),
  );
  const maxSideReaderWidthPx = Math.max(
    MIN_SIDE_READER_PX,
    wellWidth - SIDE_SPLITTER_PX - minResizableTermWidthPx,
  );
  const terminalDockedWidthPx = showSideReader
    ? customSideReaderWidthPx !== null
      ? Math.max(
          minResizableTermWidthPx,
          wellWidth -
            SIDE_SPLITTER_PX -
            Math.max(MIN_SIDE_READER_PX, Math.min(maxSideReaderWidthPx, customSideReaderWidthPx)),
        )
      : contentTermWidthPx
    : null;

  const handleStartResizeSideReader = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!showSideReader || wellWidth <= 0) return;
      e.preventDefault();
      dragCleanupRef.current?.();

      const startX = e.clientX;
      const startLeftWidth = terminalDockedWidthPx ?? contentTermWidthPx;
      const startRightWidth = Math.max(
        MIN_SIDE_READER_PX,
        wellWidth - SIDE_SPLITTER_PX - startLeftWidth,
      );
      let latestReaderWidth = startRightWidth;
      let didDrag = false;

      setResizingSideReader(true);
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onMouseMove = (ev: MouseEvent) => {
        const deltaX = ev.clientX - startX;
        if (!didDrag && Math.abs(deltaX) < 2) return;
        didDrag = true;
        const clamped = Math.round(
          Math.max(MIN_SIDE_READER_PX, Math.min(maxSideReaderWidthPx, startRightWidth - deltaX)),
        );
        latestReaderWidth = clamped;
        setCustomSideReaderWidthPx(clamped);
      };

      const finishDrag = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', finishDrag);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        setResizingSideReader(false);
        if (didDrag) {
          writeStoredSideReaderWidth(latestReaderWidth);
        }
        dragCleanupRef.current = null;
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', finishDrag);
      dragCleanupRef.current = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', finishDrag);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        setResizingSideReader(false);
      };
    },
    [contentTermWidthPx, maxSideReaderWidthPx, showSideReader, terminalDockedWidthPx, wellWidth],
  );

  const handleResetSideReaderWidth = useCallback(() => {
    setCustomSideReaderWidthPx(null);
    writeStoredSideReaderWidth(null);
  }, []);

  const mobileMetaLabel = isFeishu
    ? `${t('common.feishuTag')}·${pane.target.replace(/^feishu:/, '')}`
    : isAntigravityApp
      ? pane.antigravityAppMeta?.projectName
        ? `App·${pane.antigravityAppMeta.projectName}`
        : t('common.antigravityTag')
      : isKitty
        ? pane.kittyMeta
          ? `Kitty#${pane.kittyMeta.windowId}`
          : t('common.kittyTag')
        : isStandalone
          ? pane.standaloneMeta?.terminalLabel || t('common.standaloneTag')
          : `${localizedHostName}·${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`;

  const mobileMetaTooltip = isFeishu
    ? `${localizedHostName} / ${t('common.feishuAgent')} · ${pane.target}`
    : isAntigravityApp
      ? `${localizedHostName} / ${t('common.antigravityApp')}${pane.antigravityAppMeta?.projectName ? ` · ${pane.antigravityAppMeta.projectName}` : ''}`
      : isKitty
        ? pane.kittyMeta?.tabTitle
          ? `${localizedHostName} / ${t('workspace.kittyTabWindow', {
              tab: pane.kittyMeta.tabTitle,
              win: pane.kittyMeta.windowId,
            })}`
          : `${localizedHostName} / ${pane.target}`
        : isStandalone
          ? `${localizedHostName} / ${pane.standaloneMeta?.terminalLabel || t('common.standaloneTag')} · ${t('workspace.standalonePid', { pid: pane.standaloneMeta?.pid ?? pane.pid })}`
          : `${localizedHostName} / ${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`;

  return (
    <main
      className={clsx(
        'flex min-h-0 flex-1 flex-col overflow-hidden',
        isMobile ? 'bg-[var(--bg-surface-1)]' : 'am-panel',
      )}
    >
      {/* Distinct Framed Header Strip: Ultra-compact single row on mobile; spacious split header on desktop */}
      {isMobile ? (
        <div
          data-mobile-pane-header="true"
          className="shrink-0 border-b border-[var(--border-panel)] bg-[var(--bg-header-strip)] px-2 py-1.5"
        >
          <div className="flex items-center justify-between gap-1.5">
            {/* Left: Back + Status Dot + Compressed Title & Host/Target on 1 single row */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {onBackMobile && (
                <button
                  type="button"
                  onClick={onBackMobile}
                  className="group flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.95]"
                  aria-label={t('workspace.backList')}
                >
                  <ArrowLeft className="h-4 w-4 transition-transform duration-150 group-hover:-translate-x-0.5" />
                </button>
              )}

              {editingAlias ? (
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  <input
                    ref={aliasInputRef}
                    type="text"
                    value={aliasDraft}
                    onChange={(e) => setAliasDraft(e.target.value)}
                    onBlur={commitAlias}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitAlias();
                      } else if (e.key === 'Escape') {
                        setEditingAlias(false);
                      }
                    }}
                    placeholder={t('workspace.aliasPlaceholder')}
                    className="h-7 min-w-0 flex-1 rounded border border-[var(--color-accent)] bg-[var(--bg-surface-1)] px-2 text-[12.5px] font-medium text-[var(--text-primary)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={commitAlias}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-[var(--bg-accent-tint)] text-[var(--color-accent)]"
                    aria-label={t('workspace.saveAlias')}
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setEditingAlias(false)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                    aria-label={t('workspace.cancelEdit')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <StatusLamp
                    status={pane.status}
                    unread={pane.unread}
                    monitoringReplyUnread={pane.monitoringReplyUnread}
                    compact
                  />
                  <button
                    type="button"
                    onClick={startEditAlias}
                    className="group flex min-w-0 items-center gap-1 rounded py-0.5 text-left hover:bg-[var(--bg-hover)]"
                    title={t('workspace.editAliasTitle')}
                  >
                    <h1 className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                      {displayTitle}
                    </h1>
                  </button>
                  <span
                    data-mobile-pane-meta="true"
                    className="max-w-[96px] shrink-0 truncate rounded bg-[var(--bg-surface-2)]/85 px-1.5 py-[1px] font-mono-code text-[10px] font-medium text-[var(--text-secondary)] tabular-nums"
                    title={mobileMetaTooltip}
                  >
                    {mobileMetaLabel}
                  </span>
                  {canSwitchAgy && (
                    <AgyAccountSwitcher
                      pane={pane}
                      compact
                      onSwitched={onAgySwitched}
                      onNotify={handleNotify}
                    />
                  )}
                </div>
              )}
            </div>

            {/* Right: Compact 4-icon action cluster on the exact same top row */}
            {!editingAlias && (
              <div className="flex shrink-0 items-center gap-1">
                {!isConversationView && hasReply && (
                  <button
                    type="button"
                    data-mobile-latest-reply="true"
                    onClick={() => setReplyOpen((v) => !v)}
                    className={clsx(
                      'inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-150 active:scale-[0.95]',
                      replyOpen
                        ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                        : pane.unread
                          ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                          : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                    )}
                    title={replyOpen ? t('workspace.replyCollapseTitle') : t('workspace.replyExpandTitle')}
                    aria-label={replyOpen ? t('workspace.replyCollapseTitle') : t('workspace.replyExpandTitle')}
                    aria-expanded={replyOpen}
                  >
                    <ArrowDownToLine
                      className={clsx(
                        'h-3.5 w-3.5 transition-transform duration-150',
                        replyOpen && 'rotate-180',
                      )}
                      strokeWidth={1.9}
                    />
                  </button>
                )}

                {/* Mark Read / Unread */}
                <button
                  type="button"
                  onClick={handleToggleRead}
                  className={clsx(
                    'inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-150 active:scale-[0.95]',
                    pane.unread
                      ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                      : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                  )}
                  title={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                  aria-label={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
                >
                  {pane.unread ? <Check className="h-3.5 w-3.5" /> : <CircleDot className="h-3 w-3" />}
                </button>

                {/* Pin */}
                <button
                  type="button"
                  onClick={() => onSetPin(pane.key, !pane.pinned)}
                  className={clsx(
                    'inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-150 active:scale-[0.95]',
                    pane.pinned
                      ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                      : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                  )}
                  title={pane.pinned ? t('queue.unpin') : t('workspace.pinTitle')}
                  aria-label={pane.pinned ? t('queue.unpin') : t('workspace.pinTitle')}
                >
                  <Pin className="h-3.5 w-3.5" />
                </button>

                {/* Close / Kill Pane (tmux & Kitty) OR Archive / Restore (persistent sources) */}
                {!isConversationView ? (
                  <button
                    type="button"
                    onClick={() => setKillConfirmOpen(true)}
                    data-kill-pane-trigger="true"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] transition-all duration-150 hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)] active:scale-[0.95]"
                    title={isKitty ? t('workspace.killKittyTitle') : t('workspace.killTitle')}
                    aria-label={isKitty ? t('workspace.killKittyTitle') : t('workspace.killTitle')}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  isPersistentSource &&
                  onSetArchived && (
                    <button
                      type="button"
                      disabled={!pane.archived && isLivePane}
                      onClick={() => onSetArchived(pane.key, !pane.archived)}
                      data-archive-pane-trigger="true"
                      className={clsx(
                        'inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-150 active:scale-[0.95] disabled:opacity-40',
                        pane.archived
                          ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                          : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                      )}
                      title={
                        pane.archived
                          ? t('archive.restoreAction')
                          : isLivePane
                            ? t('archive.cannotArchiveLive')
                            : t('archive.archiveAction')
                      }
                      aria-label={
                        pane.archived ? t('archive.restoreAction') : t('archive.archiveAction')
                      }
                    >
                      {pane.archived ? (
                        <ArchiveRestore className="h-3.5 w-3.5" />
                      ) : (
                        <Archive className="h-3.5 w-3.5" />
                      )}
                    </button>
                  )
                )}
              </div>
            )}
          </div>

          {autoReadSecondsLeft !== null && pane.unread && (
            <div className="mt-1 flex justify-end">
              <button
                type="button"
                onClick={cancelAutoMarkRead}
                className="inline-flex h-5 items-center gap-1 rounded border border-[var(--border-completed)] bg-[var(--bg-completed-tint)] px-2 text-[10.5px] font-medium whitespace-nowrap text-[var(--color-completed)] tabular-nums hover:opacity-90"
                title={t('workspace.autoReadTitle')}
              >
                <span>{t('workspace.autoReadCountdown', { seconds: autoReadSecondsLeft })}</span>
                <span className="opacity-65">·</span>
                <span className="underline underline-offset-2">{t('workspace.keepUnread')}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          data-desktop-pane-header="true"
          className="@container shrink-0 border-b border-[var(--border-panel)] bg-[var(--bg-header-strip)] px-3 py-1.5"
        >
          <div className="flex h-7 items-center justify-between gap-2">
            {/* Left: Single-row compact Back + Title + Status + Context Metadata */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              {onBackToOverview && (
                <button
                  type="button"
                  onClick={() => {
                    void paneZoomController.releaseOwner({
                      ownerId: zoomOwnerId,
                      keepalive: false,
                    });
                    onBackToOverview();
                  }}
                  data-back-to-overview="true"
                  className="group flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] hover:shadow-xs active:scale-[0.95]"
                  title={t('workspace.backOverview')}
                  aria-label={t('workspace.backOverview')}
                >
                  <ArrowLeft
                    className="h-3.5 w-3.5 transition-transform duration-150 group-hover:-translate-x-0.5"
                    strokeWidth={1.9}
                  />
                </button>
              )}

              {editingAlias ? (
                <div className="flex min-w-0 items-center gap-1">
                  <input
                    ref={aliasInputRef}
                    type="text"
                    value={aliasDraft}
                    onChange={(e) => setAliasDraft(e.target.value)}
                    onBlur={commitAlias}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitAlias();
                      } else if (e.key === 'Escape') {
                        setEditingAlias(false);
                      }
                    }}
                    placeholder={t('workspace.aliasPlaceholder')}
                    className="h-7 w-60 max-w-[40vw] rounded border border-[var(--color-accent)] bg-[var(--bg-surface-1)] px-2 text-[12.5px] font-medium text-[var(--text-primary)] focus:outline-none"
                  />
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={commitAlias}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-[var(--bg-accent-tint)] text-[var(--color-accent)]"
                    aria-label={t('workspace.saveAlias')}
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setEditingAlias(false)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                    aria-label={t('workspace.cancelEdit')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={startEditAlias}
                  className="group flex min-w-[72px] shrink items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-[var(--bg-hover)]"
                  title={`${displayTitle} · ${t('workspace.editAliasTitle')}`}
                >
                  <h1 className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                    {displayTitle}
                  </h1>
                  <Edit3 className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-55 transition-opacity group-hover:opacity-100" />
                </button>
              )}

              <span className="shrink-0">
                <StatusLamp
                  status={pane.status}
                  unread={pane.unread}
                  monitoringReplyUnread={pane.monitoringReplyUnread}
                  showLabel
                  compact
                />
              </span>

              {autoReadSecondsLeft !== null && pane.unread && (
                <button
                  type="button"
                  onClick={cancelAutoMarkRead}
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded border border-[var(--border-completed)] bg-[var(--bg-completed-tint)] px-1.5 text-[10.5px] font-medium whitespace-nowrap text-[var(--color-completed)] tabular-nums hover:opacity-90"
                  title={t('workspace.autoReadTitle')}
                >
                  <span>{t('workspace.autoReadCountdown', { seconds: autoReadSecondsLeft })}</span>
                  <span className="opacity-65">·</span>
                  <span className="underline underline-offset-2">{t('workspace.keepUnread')}</span>
                </button>
              )}

              {!editingAlias && (
                <>
                  <span
                    className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--border-subtle)]"
                    aria-hidden="true"
                  />

                  <span
                    className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--text-muted)] tabular-nums"
                    title={
                      pane.currentPath
                        ? `${mobileMetaTooltip} · ${pane.currentPath}`
                        : mobileMetaTooltip
                    }
                  >
                    <span className="font-medium text-[var(--text-secondary)]">
                      {localizedHostName}
                    </span>
                    <span className="opacity-60">/</span>
                    {isFeishu ? (
                      <>
                        <span className="rounded border border-[var(--border-accent)]/40 bg-[var(--bg-accent-tint)] px-1.5 py-0.5 text-[10px] leading-none font-semibold text-[var(--color-accent)]">
                          {t('common.feishuAgent')}
                        </span>
                        <span className="max-w-[130px] truncate font-mono-code font-medium text-[var(--text-secondary)] @[1280px]:max-w-[200px]">
                          {pane.target}
                        </span>
                      </>
                    ) : isAntigravityApp ? (
                      <>
                        <span
                          data-agy-app-header-badge="true"
                          className="inline-flex items-center gap-1 rounded border border-[var(--border-monitoring)]/45 bg-[var(--bg-monitoring-tint)]/80 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-[var(--color-monitoring)]"
                        >
                          <Sparkles className="h-2.5 w-2.5 shrink-0" />
                          <span>{t('common.antigravityApp')}</span>
                          {pane.antigravityAppMeta?.isOpenInApp && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-[var(--color-completed)]"
                              title={t('agyApp.openInApp')}
                            />
                          )}
                        </span>
                        {pane.antigravityAppMeta?.projectName && (
                          <span className="max-w-[140px] truncate font-mono-code font-medium text-[var(--text-secondary)] @[1280px]:max-w-[220px]">
                            {pane.antigravityAppMeta.projectName}
                          </span>
                        )}
                      </>
                    ) : isKitty ? (
                      <>
                        <span
                          data-kitty-header-badge="true"
                          className="inline-flex items-center gap-1 rounded border border-[var(--border-running)]/45 bg-[var(--bg-running-tint)]/80 px-1.5 py-0.5 text-[10px] leading-none font-semibold text-[var(--color-cyan)]"
                        >
                          <Terminal className="h-2.5 w-2.5 shrink-0" />
                          <span>{t('common.kittyTag')}</span>
                        </span>
                        <span className="max-w-[140px] truncate font-mono-code font-medium text-[var(--text-secondary)] @[1280px]:max-w-[240px]">
                          {pane.kittyMeta?.tabTitle
                            ? t('workspace.kittyTabWindow', {
                                tab: pane.kittyMeta.tabTitle,
                                win: pane.kittyMeta.windowId,
                              })
                            : pane.kittyMeta
                              ? t('workspace.kittyWindowOnly', { win: pane.kittyMeta.windowId })
                              : pane.target}
                        </span>
                      </>
                    ) : isStandalone ? (
                      <>
                        <span
                          data-standalone-header-badge="true"
                          className="inline-flex items-center gap-1 rounded border border-[var(--border-hover)]/75 bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] leading-none font-semibold text-[var(--text-primary)]"
                        >
                          <AppWindow className="h-2.5 w-2.5 shrink-0 text-[var(--color-accent)]" />
                          <span>{pane.standaloneMeta?.terminalLabel || t('common.standaloneTag')}</span>
                        </span>
                        <span className="font-mono-code font-medium text-[var(--text-secondary)]">
                          {t('workspace.standalonePid', { pid: pane.standaloneMeta?.pid ?? pane.pid })}
                          {pane.standaloneMeta?.tty ? ` · ${pane.standaloneMeta.tty}` : ''}
                        </span>
                      </>
                    ) : (
                      <>
                        {pane.tmuxSocket && (
                          <span
                            data-tmux-socket-header-badge="true"
                            className="rounded border border-[var(--border-running)]/40 bg-[var(--bg-running-tint)]/70 px-1.5 py-0.5 font-mono-code text-[10px] leading-none font-semibold text-[var(--color-cyan)]"
                            title={`tmux -L ${pane.tmuxSocket}`}
                          >
                            {pane.tmuxSocket === pane.sessionName
                              ? 'tmux -L'
                              : `-L ${pane.tmuxSocket}`}
                          </span>
                        )}
                        <span className="font-mono-code font-medium text-[var(--text-secondary)]">
                          {pane.sessionName}:{pane.windowIndex}.{pane.paneIndex}
                        </span>
                      </>
                    )}
                  </span>

                  {canSwitchAgy ? (
                    <AgyAccountSwitcher
                      pane={pane}
                      onSwitched={onAgySwitched}
                      onNotify={handleNotify}
                    />
                  ) : (
                    <AgentBadge
                      kind={pane.agentKind}
                      isAgent={pane.isAgent}
                      agyVariant={pane.agyVariant}
                    />
                  )}

                  {isTmux && (pane.windowPaneCount ?? 1) > 1 && (
                    <span className="hidden shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--text-muted)] tabular-nums @[880px]:inline-flex">
                      {t('workspace.splitsCount', { count: pane.windowPaneCount ?? 1 })}
                    </span>
                  )}

                  {pane.currentPath && (
                    <span
                      className="hidden min-w-0 max-w-[220px] shrink-[4] items-center gap-1 truncate font-mono-code text-[11px] text-[var(--text-muted)] @[1040px]:inline-flex @[1320px]:max-w-[300px]"
                      title={pane.currentPath}
                    >
                      <Folder className="h-3 w-3 shrink-0 opacity-70" />
                      <span className="truncate">{shortenPath(pane.currentPath)}</span>
                    </span>
                  )}
                </>
              )}
            </div>

            {/* Right Action Cluster (compact single-row h-7 controls) */}
            <div className="flex shrink-0 items-center gap-1.5">
              {/* Dual Mode Switch: Single-Pane xterm.js (Default) vs Full-Window PTY (default-socket tmux panes only) */}
              {isTmux && !isExternalTmuxSocket && (
                <div
                  className="flex h-7 items-center rounded-lg border border-[var(--border-panel)] bg-[var(--bg-inset)] p-0.5"
                  role="group"
                  aria-label={t('workspace.modeGroupAria')}
                >
                  <button
                    type="button"
                    onClick={() => setMode('pane')}
                    className={clsx(
                      'relative inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.97]',
                      effectiveMode === 'pane'
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
                    )}
                    title={t('workspace.modePaneTitle')}
                  >
                    {effectiveMode === 'pane' && (
                      <motion.span
                        layoutId="am-pane-mode-pill"
                        transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                        className="absolute inset-0 rounded-md bg-[var(--bg-surface-1)] shadow-xs"
                      />
                    )}
                    <span className="relative z-10 inline-flex items-center gap-1">
                      <TerminalSquare className="h-3.5 w-3.5" />
                      <span>{t('workspace.modePane')}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('window')}
                    className={clsx(
                      'relative inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.97]',
                      effectiveMode === 'window'
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
                    )}
                    title={t('workspace.modeWindowTitle')}
                  >
                    {effectiveMode === 'window' && (
                      <motion.span
                        layoutId="am-pane-mode-pill"
                        transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                        className="absolute inset-0 rounded-md bg-[var(--bg-surface-1)] shadow-xs"
                      />
                    )}
                    <span className="relative z-10 inline-flex items-center gap-1">
                      <Radio className="h-3.5 w-3.5" />
                      <span>{t('workspace.modeWindow')}</span>
                    </span>
                  </button>
                </div>
              )}

              {/* Adaptive Companion Split Toggle (narrow panes) vs Top Latest Reply Drawer Toggle (tmux & Kitty panes) */}
              {!isConversationView &&
                (canDockSideReader ? (
                  <button
                    type="button"
                    onClick={toggleSideReader}
                    data-toggle-side-reader="true"
                    className={clsx(
                      'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 hover:shadow-xs active:scale-[0.96]',
                      showSideReader
                        ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                        : pane.unread
                          ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                          : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                    )}
                    title={
                      showSideReader
                        ? t('workspace.sideReaderCollapseTitle')
                        : t('workspace.sideReaderExpandTitle')
                    }
                  >
                    {showSideReader ? (
                      <PanelRightClose className="h-3.5 w-3.5" strokeWidth={1.8} />
                    ) : (
                      <PanelRightOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
                    )}
                    <span className="hidden @[760px]:inline">
                      {showSideReader ? t('workspace.sideReaderCollapse') : t('workspace.sideReaderExpand')}
                    </span>
                  </button>
                ) : (
                  hasReply && (
                    <button
                      type="button"
                      onClick={() => setReplyOpen((v) => !v)}
                      className={clsx(
                        'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 hover:shadow-xs active:scale-[0.96]',
                        replyOpen
                          ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                          : pane.unread
                            ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                            : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                      )}
                      title={replyOpen ? t('workspace.replyCollapseTitle') : t('workspace.replyExpandTitle')}
                    >
                      <Sparkles className="h-3.5 w-3.5" strokeWidth={1.8} />
                      <span className="hidden @[760px]:inline">{t('workspace.latestReply')}</span>
                    </button>
                  )
                ))}

              {/* Mark Read / Unread */}
              <button
                type="button"
                onClick={handleToggleRead}
                className={clsx(
                  'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 hover:shadow-xs active:scale-[0.96]',
                  pane.unread
                    ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                    : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                )}
                title={pane.unread ? t('queue.markRead') : t('queue.markUnread')}
              >
                {pane.unread ? <Check className="h-3.5 w-3.5" /> : <CircleDot className="h-3 w-3" />}
                <span className="hidden @[840px]:inline">
                  {pane.unread ? t('workspace.markReadShort') : t('workspace.markUnreadShort')}
                </span>
              </button>

              {/* Pin */}
              <button
                type="button"
                onClick={() => onSetPin(pane.key, !pane.pinned)}
                className={clsx(
                  'inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-150 hover:shadow-xs active:scale-[0.96]',
                  pane.pinned
                    ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                    : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                )}
                title={pane.pinned ? t('queue.unpin') : t('workspace.pinTitle')}
                aria-label={pane.pinned ? t('queue.unpin') : t('workspace.pinTitle')}
              >
                <Pin className="h-3.5 w-3.5" />
              </button>

              {/* Close / Kill Pane (tmux & Kitty) OR Archive / Restore (persistent sources) */}
              {!isConversationView ? (
                <button
                  type="button"
                  onClick={() => setKillConfirmOpen(true)}
                  data-kill-pane-trigger="true"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] transition-all duration-150 hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)] hover:text-[var(--color-error)] active:scale-[0.96]"
                  title={isKitty ? t('workspace.killKittyTitle') : t('workspace.killTitle')}
                  aria-label={isKitty ? t('workspace.killKittyTitle') : t('workspace.killTitle')}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              ) : (
                isPersistentSource &&
                onSetArchived && (
                  <button
                    type="button"
                    disabled={!pane.archived && isLivePane}
                    onClick={() => onSetArchived(pane.key, !pane.archived)}
                    data-archive-pane-trigger="true"
                    className={clsx(
                      'inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-150 hover:shadow-xs active:scale-[0.96] disabled:opacity-40',
                      pane.archived
                        ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                        : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                    )}
                    title={
                      pane.archived
                        ? t('archive.restoreAction')
                        : isLivePane
                          ? t('archive.cannotArchiveLive')
                          : t('archive.archiveAction')
                    }
                    aria-label={
                      pane.archived ? t('archive.restoreAction') : t('archive.archiveAction')
                    }
                  >
                    {pane.archived ? (
                      <ArchiveRestore className="h-3.5 w-3.5" />
                    ) : (
                      <Archive className="h-3.5 w-3.5" />
                    )}
                  </button>
                )
              )}
            </div>
          </div>
        </div>
      )}

      {/* Slim Archived Conversation Banner (when viewing an archived persistent chat) */}
      {pane.archived && (
        <div
          data-archived-banner="true"
          className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/80 px-3 py-1.5 sm:px-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
            <div className="flex min-w-0 items-center gap-2 text-[var(--text-secondary)]">
              <Archive className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span className="min-w-0 leading-snug">
                {pane.archiveReason === 'stale'
                  ? conversationRetentionDays > 0
                    ? t('archive.bannerStale', { days: conversationRetentionDays })
                    : t('archive.bannerStaleGeneric')
                  : t('archive.bannerManual')}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {onSetArchived && (
                <button
                  type="button"
                  data-archived-banner-restore="true"
                  onClick={() => onSetArchived(pane.key, false)}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-accent)] bg-[var(--bg-accent-tint)] px-2 text-[11px] font-medium text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)]"
                >
                  <ArchiveRestore className="h-3 w-3" />
                  <span>{t('archive.restoreAction')}</span>
                </button>
              )}
              <button
                type="button"
                data-archived-banner-pin="true"
                onClick={() => onSetPin(pane.key, true)}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]"
              >
                <Pin className="h-3 w-3" />
                <span>{t('archive.pinAction')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Live Slim Goal / Supervisory Progress Ribbon (hidden for Feishu/Standalone & when already rendered in dock/side reader) */}
      {!isConversationView &&
        !showSideReader &&
        !showBottomGoalCard &&
        hasGoalInfo &&
        goalProgress &&
        (goalProgress.active || goalProgress.totalSteps > 0 || goalExpanded) && (
        <div className="shrink-0 border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)]">
          <button
            type="button"
            onClick={() => setGoalExpanded((v) => !v)}
            className="flex min-h-[36px] w-full items-center justify-between gap-3 bg-[var(--bg-monitoring-tint)]/55 px-4 py-1.5 text-left hover:bg-[var(--bg-monitoring-tint)]/80"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5 text-[12px] tabular-nums">
              <span
                className={clsx(
                  'h-2 w-2 shrink-0 rounded-full',
                  goalProgress.active
                    ? 'bg-[var(--color-monitoring)] am-pulse-attention'
                    : 'bg-[var(--color-completed)]',
                )}
              />
              <span className="shrink-0 font-semibold text-[var(--color-monitoring)]">
                {getGoalModeLabel(goalProgress.mode)}
              </span>
              <span className="truncate font-medium text-[var(--text-primary)]">
                {localizeServerText(goalProgress.phaseLabel, locale)}
              </span>
              {goalProgress.scheduleInfo && (
                <span className="hidden shrink-0 items-center gap-1 rounded border border-[var(--border-monitoring)] bg-[var(--bg-surface-1)]/80 px-1.5 py-0.5 text-[10.5px] text-[var(--color-monitoring)] sm:inline-flex">
                  <Clock className="h-3 w-3" />
                  <span>{localizeServerText(goalProgress.scheduleInfo.intervalText, locale)}</span>
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2.5 tabular-nums">
              {goalProgress.totalSteps > 0 && (
                <div className="hidden items-center gap-2 sm:flex">
                  <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--bg-inset)]">
                    <div
                      className={clsx(
                        'h-full rounded-full transition-all duration-300',
                        goalProgress.active
                          ? 'bg-[var(--color-monitoring)]'
                          : 'bg-[var(--color-completed)]',
                      )}
                      style={{
                        width: `${Math.max(goalProgress.active ? 6 : 0, Math.min(100, goalProgress.percent ?? 0))}%`,
                      }}
                    />
                  </div>
                  <span className="font-mono-code text-[11px] font-semibold text-[var(--text-primary)]">
                    {goalProgress.doneSteps}/{goalProgress.totalSteps}
                  </span>
                </div>
              )}
              {goalExpanded ? (
                <ChevronUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              )}
            </div>
          </button>

          <AnimatePresence initial={false}>
            {goalExpanded && (
              <motion.div
                key="goal-checklist-body"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.16, ease: 'easeOut' }}
                className="overflow-hidden border-t border-[var(--border-subtle)] bg-[var(--bg-surface-1)]"
              >
                <div className="max-h-56 overflow-y-auto px-4 py-3">
                  {goalProgress.goalTitle && (
                    <div className="mb-2 text-[12px] font-medium text-[var(--text-secondary)]">
                      {t('workspace.goalObjective', { title: localizeServerText(goalProgress.goalTitle, locale) })}
                    </div>
                  )}
                  <GoalChecklistView progress={goalProgress} />
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* On-demand Top Latest Reply Markdown Drawer (used when right companion panel is unavailable) */}
      <AnimatePresence initial={false}>
        {!isConversationView && !canDockSideReader && hasReply && replyOpen && pane.latestReply && (
          <motion.div
            key="latest-reply-panel"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            className="shrink-0 overflow-hidden border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)]"
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/65 px-4 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
                <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                  {t('workspace.latestReplyHeader')}
                </span>
                <span className="text-[11px] whitespace-nowrap text-[var(--text-muted)] tabular-nums">
                  {formatRelativeTime(pane.latestReply.capturedAt)}
                </span>
                {pane.latestReply.promptHint && (
                  <span className="truncate rounded bg-[var(--bg-attention-tint)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--color-attention)]">
                    {pane.latestReply.promptHint}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={handleCopyReply}
                  className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {copiedReply ? (
                    <>
                      <Check className="h-3 w-3 text-[var(--color-completed)]" />
                      <span>{t('common.copied')}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>{t('common.copy')}</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setReplyOpen(false)}
                  className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('workspace.collapseLatestReply')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="max-h-56 overflow-y-auto px-4 py-3 sm:max-h-64">
              <ReplyMarkdownBody format={pane.latestReply.format} body={replyBody} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Stage: Feishu / Standalone / Antigravity App Conversation View OR Recessed Framed Terminal Well (tmux & Kitty) */}
      {isFeishu ? (
        <FeishuConversationView
          pane={pane}
          localSessionNames={localSessionNames}
          onSelectPane={onSelectPane}
          onErrorToast={onErrorToast}
          isMobile={isMobile}
        />
      ) : isStandalone || isAntigravityApp ? (
        <StandaloneConversationView
          key={pane.key}
          pane={pane}
          onErrorToast={onErrorToast}
          isMobile={isMobile}
        />
      ) : (
      <div
        ref={wellRef}
        className="flex min-h-0 flex-1 bg-[var(--bg-inset)] p-0"
      >
        {/* Left Column Stack: Terminal Box + Optional Bottom Goal/Sibling Dock */}
        <div
          style={
            !isFullscreen && terminalDockedWidthPx !== null
              ? { width: `${terminalDockedWidthPx}px` }
              : undefined
          }
          className={clsx(
            'flex min-h-0 flex-col',
            !resizingSideReader && 'transition-[width] duration-150 ease-out',
            !isFullscreen && terminalDockedWidthPx !== null ? 'shrink-0' : 'min-w-0 flex-1',
          )}
        >
          <div
            data-terminal-box="true"
            data-fullscreen={isFullscreen ? 'true' : 'false'}
            data-snug-height={!isFullscreen && terminalSnugHeightPx !== null ? 'true' : 'false'}
            style={
              isFullscreen
                ? fullscreenViewport
                  ? {
                      top: `${fullscreenViewport.top}px`,
                      height: `${fullscreenViewport.height}px`,
                    }
                  : undefined
                : terminalSnugHeightPx !== null
                  ? { height: `${terminalSnugHeightPx}px` }
                  : undefined
            }
            className={clsx(
              'flex min-h-0 flex-col overflow-hidden',
              isFullscreen
                ? 'fixed inset-x-0 top-0 z-[45] h-[100dvh] w-screen rounded-none border-0'
                : clsx(
                    'rounded-none',
                    terminalSnugHeightPx !== null ? 'shrink-0' : 'flex-1',
                    showSideReader && 'border-r',
                    terminalSnugHeightPx !== null && 'border-b',
                    (showSideReader || terminalSnugHeightPx !== null) &&
                      (terminalTheme === 'dark'
                        ? 'border-[#2b3441]'
                        : 'border-[var(--border-panel)]'),
                  ),
            )}
          >
            {effectiveMode === 'pane' ? (
              <SinglePaneTerminalView
                pane={pane}
                terminalTheme={terminalTheme}
                resolvedTheme={resolvedTheme}
                keepTerminalDark={keepTerminalDark}
                onSetKeepTerminalDark={onSetKeepTerminalDark}
                fontSize={fontSize}
                fontAutoFit={fontAutoFit}
                onChangeFontSize={setFontSize}
                onResetFontAutoFit={resetFontAutoFit}
                onSwitchToWindowPty={
                  isTmux && !isExternalTmuxSocket ? () => setMode('window') : undefined
                }
                onToggleZoom={isTmux && !isExternalTmuxSocket ? handleToggleZoom : undefined}
                onToggleWidenWindow={
                  canWidenExternalWindow ? handleToggleWidenExternalWindow : undefined
                }
                isWindowWidened={isExternalWindowWidened}
                zoomBusy={zoomBusy || isPreparingLayout}
                deferConnect={isPreparingLayout}
                isMobile={isMobile}
                isFullscreen={isFullscreen}
                onToggleFullscreen={toggleFullscreen}
                onMeasureContentSize={setMeasuredSize}
              />
            ) : (
              <InteractiveTerminalView
                pane={pane}
                terminalTheme={terminalTheme}
                resolvedTheme={resolvedTheme}
                keepTerminalDark={keepTerminalDark}
                onSetKeepTerminalDark={onSetKeepTerminalDark}
                fontSize={fontSize}
                fontAutoFit={fontAutoFit}
                onChangeFontSize={setFontSize}
                onResetFontAutoFit={resetFontAutoFit}
                onSwitchToLive={() => setMode('pane')}
                onToggleZoom={handleToggleZoom}
                zoomBusy={zoomBusy}
                isMobile={isMobile}
                isFullscreen={isFullscreen}
                onToggleFullscreen={toggleFullscreen}
              />
            )}
          </div>

          {/* Bottom Companion Dock (fills space cleanly beneath snug alt-screen TUI panes) */}
          <AnimatePresence initial={false}>
            {showBottomDock && (
              <motion.div
                key="pane-bottom-dock"
                data-pane-bottom-dock="true"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5"
              >
                {showBottomGoalCard && goalProgress && (
                  <section
                    data-pane-bottom-goal="true"
                    className="shrink-0 overflow-hidden rounded-lg border border-[var(--border-monitoring)]/60 bg-[var(--bg-surface-1)] shadow-xs"
                  >
                    <div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-monitoring-tint)]/45 px-3.5 text-[12px] tabular-nums">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={clsx(
                            'h-2 w-2 shrink-0 rounded-full',
                            goalProgress.active
                              ? 'bg-[var(--color-monitoring)] am-pulse-attention'
                              : 'bg-[var(--color-completed)]',
                          )}
                        />
                        <span className="shrink-0 font-semibold text-[var(--color-monitoring)]">
                          {t('workspace.goalProgressLabel', { mode: getGoalModeLabel(goalProgress.mode) })}
                        </span>
                        {goalProgress.phaseLabel && (
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {localizeServerText(goalProgress.phaseLabel, locale)}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {goalProgress.scheduleInfo && (
                          <span className="hidden items-center gap-1 rounded border border-[var(--border-monitoring)] bg-[var(--bg-surface-1)]/80 px-1.5 py-0.5 text-[10.5px] text-[var(--color-monitoring)] sm:inline-flex">
                            <Clock className="h-3 w-3" />
                            <span>{localizeServerText(goalProgress.scheduleInfo.intervalText, locale)}</span>
                          </span>
                        )}
                        {goalProgress.totalSteps > 0 && (
                          <span className="font-mono-code text-[11px] font-semibold text-[var(--text-primary)]">
                            {goalProgress.doneSteps}/{goalProgress.totalSteps}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="max-h-44 overflow-y-auto px-3.5 py-2.5">
                      {goalProgress.goalTitle && (
                        <div className="mb-2 text-[12px] font-medium text-[var(--text-secondary)]">
                          {goalProgress.goalTitle}
                        </div>
                      )}
                      <GoalChecklistView progress={goalProgress} />
                    </div>
                  </section>
                )}

                {showBottomSiblingCard && siblingPanes && onSelectPane && (
                  <section
                    data-pane-sibling-switcher="true"
                    className="shrink-0 overflow-hidden rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] shadow-xs"
                  >
                    <div className="flex h-7 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-3 text-[11px]">
                      <div className="flex items-center gap-1.5 font-semibold text-[var(--text-secondary)]">
                        <LayoutGrid className="h-3 w-3 text-[var(--color-accent)]" />
                        <span>{t('workspace.siblingTitle')}</span>
                        <span className="font-mono-code font-normal text-[var(--text-muted)] tabular-nums">
                          {pane.sessionName}:{pane.windowIndex} · {t('workspace.siblingPanesCount', { count: siblingPanes.length })}
                        </span>
                      </div>
                      <span className="text-[10.5px] text-[var(--text-muted)]">{t('workspace.siblingHint')}</span>
                    </div>
                    <div
                      className={clsx(
                        'grid gap-1.5 p-2',
                        siblingPanes.length <= 2
                          ? 'grid-cols-2'
                          : verticalSlackPx < 115 || showBottomGoalCard
                            ? 'grid-cols-2 xl:grid-cols-4'
                            : 'grid-cols-2',
                      )}
                    >
                      {siblingPanes.map((sp) => {
                        const isCurrent = sp.key === pane.key;
                        const spTitle = getPaneDisplayTitle(sp);
                        return (
                          <button
                            key={sp.key}
                            type="button"
                            onClick={() => {
                              if (!isCurrent) onSelectPane(sp.key);
                            }}
                            data-sibling-pane-key={sp.key}
                            aria-current={isCurrent ? 'page' : undefined}
                            className={clsx(
                              'group flex min-w-0 items-center gap-2 rounded-md border px-2.5 py-1.5 text-left transition-all duration-150 active:scale-[0.97]',
                              isCurrent
                                ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] shadow-xs'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/55 hover:border-[var(--border-hover)] hover:bg-[var(--bg-hover)]',
                            )}
                            title={`${sp.target} · ${spTitle}`}
                          >
                            <StatusLamp
                              status={sp.status}
                              unread={sp.unread}
                              monitoringReplyUnread={sp.monitoringReplyUnread}
                              compact
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1">
                                <span
                                  className={clsx(
                                    'shrink-0 font-mono-code text-[11px] font-semibold tabular-nums',
                                    isCurrent
                                      ? 'text-[var(--color-accent)]'
                                      : 'text-[var(--text-muted)]',
                                  )}
                                >
                                  .{sp.paneIndex}
                                </span>
                                <span
                                  className={clsx(
                                    'truncate text-[11.5px] font-medium',
                                    isCurrent
                                      ? 'text-[var(--text-primary)]'
                                      : 'text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]',
                                  )}
                                >
                                  {spTitle}
                                </span>
                              </div>
                            </div>
                            <AgentBadge
                              kind={sp.agentKind}
                              isAgent={sp.isAgent}
                              agyVariant={sp.agyVariant}
                            />
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Subtle Draggable Vertical Resize Handle between Terminal & Markdown Reader */}
        {showSideReader && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('workspace.resizeSideReaderAria')}
            data-resize-side-reader="true"
            onMouseDown={handleStartResizeSideReader}
            onDoubleClick={handleResetSideReaderWidth}
            title={t('workspace.resizeSideReaderTitle')}
            className="group relative flex w-3 shrink-0 cursor-col-resize select-none items-center justify-center"
          >
            <span
              className={clsx(
                'h-full w-[2px] rounded-full transition-colors duration-150',
                resizingSideReader
                  ? 'bg-[var(--color-accent)]'
                  : 'bg-transparent group-hover:bg-[var(--color-accent)]/70',
              )}
            />
            <span
              className={clsx(
                'pointer-events-none absolute h-8 w-1 rounded-full transition-all duration-150',
                resizingSideReader
                  ? 'h-14 bg-[var(--color-accent)]'
                  : 'bg-[var(--border-hover)]/75 group-hover:h-12 group-hover:bg-[var(--color-accent)]',
              )}
            />
          </div>
        )}

        {/* Adaptive Docked Right-Side Full-Width Markdown Reply & Progress Reader */}
        <AnimatePresence initial={false}>
          {showSideReader && (
            <motion.aside
              key="pane-side-reader"
              data-pane-side-reader="true"
              initial={{ opacity: 0, x: 16 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 14 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="flex min-h-0 min-w-[340px] flex-1 flex-col overflow-hidden rounded-none border-l border-[var(--border-panel)] bg-[var(--bg-surface-1)]"
            >
              {/* Header Strip (h-8 aligns flush with Single-Pane Terminal toolbar) */}
              <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-3.5">
                <div className="flex min-w-0 items-center gap-2">
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" />
                  <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                    {hasGoalInfo && !showBottomGoalCard && !hasReply
                      ? t('workspace.readerTaskProgress')
                      : hasGoalInfo && !showBottomGoalCard
                        ? t('workspace.readerReplyProgress')
                        : t('workspace.readerFullReply')}
                  </span>
                  {pane.latestReply && (
                    <span className="text-[11px] whitespace-nowrap text-[var(--text-muted)] tabular-nums">
                      {formatRelativeTime(pane.latestReply.capturedAt)}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {hasReply && (
                    <button
                      type="button"
                      onClick={handleCopyReply}
                      className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.95]"
                      title={t('workspace.copyFullReply')}
                    >
                      {copiedReply ? (
                        <>
                          <Check className="h-3 w-3 text-[var(--color-completed)]" />
                          <span>{t('common.copied')}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          <span>{t('common.copy')}</span>
                        </>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSideReaderCollapsedPersisted(true)}
                    className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.94]"
                    title={t('workspace.collapseSideReader')}
                    aria-label={t('workspace.collapseSideReader')}
                  >
                    <PanelRightClose className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Scrollable Markdown & Goal Checklist Body */}
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
                {pane.latestReply?.promptHint && (
                  <div className="rounded-lg border border-[var(--border-attention)] bg-[var(--bg-attention-tint)] px-3 py-2 text-[12px] font-medium text-[var(--color-attention)]">
                    {pane.latestReply.promptHint}
                  </div>
                )}

                {hasGoalInfo && !showBottomGoalCard && goalProgress && (
                  <div className="rounded-lg border border-[var(--border-monitoring)]/60 bg-[var(--bg-monitoring-tint)]/35 p-3">
                    {goalProgress.goalTitle && (
                      <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                        {goalProgress.goalTitle}
                      </div>
                    )}
                    <GoalChecklistView progress={goalProgress} />
                  </div>
                )}

                {hasReply && pane.latestReply && (
                  <ReplyMarkdownBody format={pane.latestReply.format} body={replyBody} />
                )}
              </div>
            </motion.aside>
          )}
        </AnimatePresence>
      </div>
      )}

      <ConfirmDialog
        open={killConfirmOpen}
        title={isKitty ? t('workspace.killKittyDialogTitle') : t('workspace.killDialogTitle')}
        description={isKitty ? t('workspace.killKittyDialogDesc') : t('workspace.killDialogDesc')}
        detail={`${localizedHostName} · ${pane.target} (${displayTitle})`}
        requireConfirmCheckLabel={t('workspace.killDialogCheck', { target: pane.target })}
        confirmLabel={isKitty ? t('workspace.killKittyDialogConfirm') : t('workspace.killDialogConfirm')}
        cancelLabel={t('common.cancel')}
        tone="danger"
        busy={killing}
        onConfirm={handleConfirmKill}
        onCancel={() => setKillConfirmOpen(false)}
      />
    </main>
  );
}

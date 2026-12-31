import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import { Archive, ChevronLeft, ChevronRight, Loader2, Search, Terminal, Undo2, X } from 'lucide-react';
import {
  DEFAULT_CONVERSATION_RETENTION_DAYS,
  isVirtualSessionId,
  type AppSettings,
  type ArchiveStaleRequest,
  type ArchiveStaleResponse,
  type AuthStatusResponse,
  type MovePaneRequest,
  type NewTmuxTargetMode,
  type NewWindowResponse,
  type PaneInfo,
} from '@agent-monitor/shared';
import { useTheme } from './hooks/useTheme';
import { useI18n } from './hooks/useI18n';
import { useIsMobile } from './hooks/useMediaQuery';
import { clearMonitorSyncCache, useMonitorStore } from './hooks/useMonitorStore';
import { localizeHostName } from './i18n';
import { api, setUnauthorizedHandler } from './utils/api';
import { getPaneDisplayTitle, matchesPaneSearch } from './utils/format';
import {
  buildRouteUrl,
  isStoredHistoryState,
  makeStoredHistoryState,
  parseRouteFromLocation,
  routesVisuallyEqual,
  type AppRouteState,
} from './utils/navigation';
import { AuthScreen } from './components/AuthScreen';
import {
  TopBar,
  type OverviewJumpSection,
  type SelectedHostScope,
} from './components/TopBar';
import {
  ArchiveFilterPills,
  HostTreeSection,
  PriorityQueueSection,
  Sidebar,
  type ArchiveViewFilter,
} from './components/Sidebar';
import { OverviewStage } from './components/OverviewStage';
import { PaneWorkspace } from './components/PaneWorkspace';
import { MobileBottomTabs, type MobileTab } from './components/MobileBottomTabs';
import { SwipeableToastCard, ToastStack } from './components/ToastStack';
import { HostManagerModal } from './components/HostManagerModal';
import { SettingsModal } from './components/SettingsModal';
import { NewWindowModal } from './components/NewWindowModal';

const DEFAULT_SETTINGS: AppSettings = {
  webhookUrl: '',
  webhookEnabled: false,
  webhookEvents: ['needs_attention', 'completed'],
  pollIntervalMs: 2000,
  silenceThresholdMs: 4000,
  soundEnabled: true,
  browserNotificationsEnabled: false,
  autoMarkReadDelayMs: 0,
  conversationRetentionDays: DEFAULT_CONVERSATION_RETENTION_DAYS,
};

const LEFT_SIDEBAR_WIDTH_STORAGE_KEY = 'am-left-sidebar-width-v1';
const LEFT_SIDEBAR_COLLAPSED_STORAGE_KEY = 'am-left-sidebar-collapsed-v1';
const LEFT_SIDEBAR_DEFAULT_WIDTH = 348;
const LEFT_SIDEBAR_MIN_WIDTH = 240;
const LEFT_SIDEBAR_MAX_WIDTH = 520;

function clampLeftSidebarWidth(w: number): number {
  if (!Number.isFinite(w)) return LEFT_SIDEBAR_DEFAULT_WIDTH;
  return Math.min(LEFT_SIDEBAR_MAX_WIDTH, Math.max(LEFT_SIDEBAR_MIN_WIDTH, Math.round(w)));
}

function readStoredLeftSidebarWidth(): number {
  if (typeof window === 'undefined') return LEFT_SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(LEFT_SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return LEFT_SIDEBAR_DEFAULT_WIDTH;
    return clampLeftSidebarWidth(Number(raw));
  } catch {
    return LEFT_SIDEBAR_DEFAULT_WIDTH;
  }
}

function readStoredLeftSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.localStorage.getItem(LEFT_SIDEBAR_COLLAPSED_STORAGE_KEY);
    return raw === 'true' || raw === '1';
  } catch {
    return false;
  }
}

export function App() {
  const theme = useTheme();
  const { locale, t } = useI18n();
  const isMobile = useIsMobile();
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;

  // Dynamically track mobile visualViewport so the WeChat-style composer & terminal sit flush
  // directly above the OS soft keyboard across Android Chrome, iOS Safari, and PWA standalone mode.
  const [mobileViewport, setMobileViewport] = useState<{
    top: number;
    height: number;
    keyboardOpen: boolean;
  } | null>(null);
  const mobileMaxHeightRef = useRef<{ width: number; maxH: number }>({
    width: 0,
    maxH: 0,
  });

  useEffect(() => {
    if (!isMobile || typeof window === 'undefined' || !window.visualViewport) {
      setMobileViewport(null);
      return;
    }
    const vv = window.visualViewport;
    const syncViewport = () => {
      const nextTop = Math.max(0, Math.round(vv.offsetTop));
      const nextHeight = Math.max(180, Math.round(vv.height));
      const curWidth = Math.round(vv.width || window.innerWidth);
      const baseline = mobileMaxHeightRef.current;
      // Only reset the baseline max height when viewport width genuinely changes (device rotation
      // or window resize), NEVER when a tall soft keyboard shrinks portrait height below width
      // (e.g. 390x370 / 412x390), which would falsely flip orientation and re-show bottom tabs!
      if (baseline.width === 0 || Math.abs(baseline.width - curWidth) > 40) {
        mobileMaxHeightRef.current = {
          width: curWidth,
          maxH: Math.max(nextHeight, window.innerHeight),
        };
      } else if (nextHeight > baseline.maxH) {
        baseline.maxH = nextHeight;
      }
      const refMax = Math.max(mobileMaxHeightRef.current.maxH, window.innerHeight);
      const keyboardOpen = refMax - nextHeight > 110;
      if (!keyboardOpen && window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
      setMobileViewport((prev) =>
        prev &&
        prev.top === nextTop &&
        prev.height === nextHeight &&
        prev.keyboardOpen === keyboardOpen
          ? prev
          : { top: nextTop, height: nextHeight, keyboardOpen },
      );
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
    };
  }, [isMobile]);

  // Initial URL route state (supports direct links, refresh, and browser Back/Forward navigation)
  const initialRouteRef = useRef<AppRouteState | null>(null);
  if (initialRouteRef.current === null) {
    initialRouteRef.current = parseRouteFromLocation();
  }
  const initialRoute = initialRouteRef.current;

  // Auth gate state
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authLoadError, setAuthLoadError] = useState<string | null>(null);

  // Settings
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  // View / navigation state (synced with browser URL & history stack)
  const [selectedHostId, setSelectedHostId] = useState<SelectedHostScope>(initialRoute.host);
  const [selectedPaneKey, setSelectedPaneKey] = useState<string | null>(initialRoute.pane);
  const [heldUnreadPaneKey, setHeldUnreadPaneKey] = useState<string | null>(null);
  const selectedPaneKeyRef = useRef<string | null>(initialRoute.pane);
  selectedPaneKeyRef.current = selectedPaneKey;
  const lastSelectedPaneRef = useRef<string | null>(initialRoute.pane);
  const [onlyAgents, setOnlyAgents] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [archiveFilter, setArchiveFilter] = useState<ArchiveViewFilter>('active');
  const [archiveUndoToast, setArchiveUndoToast] = useState<{
    paneKey: string;
    title: string;
    nonce: number;
  } | null>(null);
  const archiveUndoTimerRef = useRef<number | null>(null);
  const [mobileTab, setMobileTab] = useState<MobileTab>(initialRoute.tab);
  const [lastMobileListTab, setLastMobileListTab] = useState<'queue' | 'tree'>(
    initialRoute.tab === 'tree' ? 'tree' : 'queue',
  );
  const [pendingOverviewJump, setPendingOverviewJump] = useState<{
    section: OverviewJumpSection;
    nonce: number;
  } | null>(null);

  // Desktop left sidebar resize & collapse state
  const [leftSidebarWidth, setLeftSidebarWidth] = useState<number>(readStoredLeftSidebarWidth);
  const [leftSidebarCollapsed, setLeftSidebarCollapsed] = useState<boolean>(
    readStoredLeftSidebarCollapsed,
  );
  const [isResizingLeftSidebar, setIsResizingLeftSidebar] = useState(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const toggleButtonDraggedRef = useRef(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(LEFT_SIDEBAR_WIDTH_STORAGE_KEY, String(leftSidebarWidth));
    } catch {
      // Ignore storage quota or private mode errors
    }
  }, [leftSidebarWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        LEFT_SIDEBAR_COLLAPSED_STORAGE_KEY,
        leftSidebarCollapsed ? 'true' : 'false',
      );
    } catch {
      // Ignore storage quota or private mode errors
    }
  }, [leftSidebarCollapsed]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      if (archiveUndoTimerRef.current !== null) {
        window.clearTimeout(archiveUndoTimerRef.current);
      }
    };
  }, []);

  const startResizeLeftSidebar = useCallback(
    (startX: number, initialWidth: number, thresholdPx = 0) => {
      resizeCleanupRef.current?.();
      let dragging = thresholdPx === 0;
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;

      const activateDrag = () => {
        dragging = true;
        setIsResizingLeftSidebar(true);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      };

      if (dragging) {
        activateDrag();
      }

      const onMove = (moveEv: PointerEvent) => {
        const dx = moveEv.clientX - startX;
        if (!dragging) {
          if (Math.abs(dx) < thresholdPx) return;
          toggleButtonDraggedRef.current = true;
          activateDrag();
        }
        setLeftSidebarWidth(clampLeftSidebarWidth(initialWidth + dx));
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        if (dragging) {
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevUserSelect;
          setIsResizingLeftSidebar(false);
        }
        resizeCleanupRef.current = null;
      };

      resizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
    },
    [],
  );

  const handleSplitterPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (leftSidebarCollapsed || e.button !== 0) return;
      if ((e.target as HTMLElement | null)?.closest('[data-toggle-left-sidebar="true"]')) {
        return;
      }
      e.preventDefault();
      startResizeLeftSidebar(e.clientX, leftSidebarWidth, 0);
    },
    [leftSidebarCollapsed, leftSidebarWidth, startResizeLeftSidebar],
  );

  const handleSplitterDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (leftSidebarCollapsed) return;
      if ((e.target as HTMLElement | null)?.closest('[data-toggle-left-sidebar="true"]')) {
        return;
      }
      setLeftSidebarWidth(LEFT_SIDEBAR_DEFAULT_WIDTH);
    },
    [leftSidebarCollapsed],
  );

  // Modals (hosts & settings are also synced to URL/history so browser Back closes them cleanly)
  const [hostModalOpen, setHostModalOpen] = useState(initialRoute.modal === 'hosts');
  const [settingsModalOpen, setSettingsModalOpen] = useState(initialRoute.modal === 'settings');
  const [newWindowTarget, setNewWindowTarget] = useState<{
    hostId: string;
    sessionName: string;
    mode: NewTmuxTargetMode;
    windowId?: string;
    windowIndex?: number;
  } | null>(null);
  const [pendingCreatedPane, setPendingCreatedPane] = useState<{
    paneKey: string;
    hostId: string;
    expiresAt: number;
  } | null>(null);

  const [paneVisitState, setPaneVisitState] = useState<{ entries: string[]; idx: number }>(() => {
    const initialEntries: string[] = [];
    try {
      const raw = sessionStorage.getItem('am-pane-visit-history-v1');
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item.trim()) {
              if (initialEntries[initialEntries.length - 1] !== item) {
                initialEntries.push(item);
              }
            }
          }
        }
      }
    } catch {
      // ignore storage errors
    }
    if (initialRoute.pane && initialEntries[initialEntries.length - 1] !== initialRoute.pane) {
      initialEntries.push(initialRoute.pane);
    }
    const trimmed = initialEntries.slice(-50);
    return { entries: trimmed, idx: trimmed.length - 1 };
  });
  const skipVisitHistoryRecordRef = useRef(false);

  const routeRef = useRef<AppRouteState>(initialRoute);
  const navIdxRef = useRef<number>(
    typeof window !== 'undefined' && isStoredHistoryState(window.history.state)
      ? window.history.state.__amIdx
      : 0,
  );
  const modalPushedAtIdxRef = useRef<number | null>(null);

  const applyRouteState = useCallback((nextRoute: AppRouteState, lastPaneOverride?: string | null) => {
    routeRef.current = nextRoute;
    if (nextRoute.pane) {
      lastSelectedPaneRef.current = nextRoute.pane;
    } else if (lastPaneOverride !== undefined) {
      lastSelectedPaneRef.current = lastPaneOverride;
    }
    setSelectedHostId(nextRoute.host);
    setSelectedPaneKey(nextRoute.pane);
    setMobileTab(nextRoute.tab);
    if (nextRoute.tab === 'queue' || nextRoute.tab === 'tree') {
      setLastMobileListTab(nextRoute.tab);
    }
    setHostModalOpen(nextRoute.modal === 'hosts');
    setSettingsModalOpen(nextRoute.modal === 'settings');
  }, []);

  const navigateRoute = useCallback(
    (patch: Partial<AppRouteState>, options?: { replace?: boolean }) => {
      const prevRoute = routeRef.current;
      const nextRoute: AppRouteState = {
        ...prevRoute,
        ...patch,
      };
      const mobile = isMobileRef.current;
      applyRouteState(nextRoute);

      if (typeof window === 'undefined') return;
      const nextUrl = buildRouteUrl(nextRoute, mobile);
      const currentUrl = `${window.location.pathname}${window.location.search}`;

      if (options?.replace) {
        const stored = makeStoredHistoryState(
          nextRoute,
          navIdxRef.current,
          lastSelectedPaneRef.current,
        );
        window.history.replaceState(stored, '', nextUrl);
        return;
      }

      if (nextUrl === currentUrl && routesVisuallyEqual(prevRoute, nextRoute, mobile)) {
        return;
      }

      const nextIdx = navIdxRef.current + 1;
      navIdxRef.current = nextIdx;
      modalPushedAtIdxRef.current =
        nextRoute.modal && nextRoute.modal !== prevRoute.modal ? nextIdx : null;
      const stored = makeStoredHistoryState(nextRoute, nextIdx, lastSelectedPaneRef.current);
      window.history.pushState(stored, '', nextUrl);
    },
    [applyRouteState],
  );

  // Stamp initial browser history entry and handle browser Back / Forward (popstate)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!isStoredHistoryState(window.history.state)) {
      const url = buildRouteUrl(routeRef.current, isMobileRef.current);
      window.history.replaceState(
        makeStoredHistoryState(routeRef.current, navIdxRef.current, lastSelectedPaneRef.current),
        '',
        url,
      );
    }

    const onPopState = (ev: PopStateEvent) => {
      const fromUrl = parseRouteFromLocation(window.location.search);
      const stored = isStoredHistoryState(ev.state) ? ev.state : null;
      if (stored) {
        navIdxRef.current = stored.__amIdx;
      }
      modalPushedAtIdxRef.current = null;
      const restoredLastPane = stored?.lastPane ?? fromUrl.pane ?? lastSelectedPaneRef.current;
      const resolvedPane =
        fromUrl.pane ??
        (isMobileRef.current && fromUrl.tab !== 'terminal' ? restoredLastPane : null);

      setHeldUnreadPaneKey(null);
      applyRouteState(
        {
          host: fromUrl.host,
          pane: resolvedPane,
          tab: fromUrl.tab,
          modal: fromUrl.modal,
        },
        restoredLastPane,
      );
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [applyRouteState]);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const checkAuth = useCallback(async () => {
    setAuthLoading(true);
    setAuthLoadError(null);
    try {
      const status = await api.getAuthStatus();
      if (status.authRequired && !status.authenticated) {
        clearMonitorSyncCache();
      }
      setAuthStatus(status);
    } catch (err) {
      setAuthLoadError(err instanceof Error ? err.message : t('app.connectError'));
    } finally {
      setAuthLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearMonitorSyncCache();
      setAuthStatus((prev) =>
        prev ? { ...prev, authenticated: false } : { authenticated: false, authRequired: true, setupRequired: false },
      );
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const isAuthenticated = Boolean(
    authStatus && (!authStatus.authRequired || authStatus.authenticated),
  );

  // Load settings after authentication
  useEffect(() => {
    if (!isAuthenticated) return;
    api
      .getSettings()
      .then((s) => setSettings({ ...DEFAULT_SETTINGS, ...s }))
      .catch(() => {
        // fallback to defaults
      });
  }, [isAuthenticated]);

  const handleSelectHost = useCallback(
    (host: SelectedHostScope) => {
      const curr = routeRef.current;
      if (isMobileRef.current && curr.tab === 'terminal' && host !== 'all' && curr.pane) {
        const paneHost = curr.pane.split('::')[0];
        const matchesNewHost = host === 'local' ? paneHost === 'local' : paneHost === host;
        if (!matchesNewHost) {
          navigateRoute({ host, tab: lastMobileListTab, modal: null });
          return;
        }
      }
      navigateRoute({ host, modal: null });
    },
    [lastMobileListTab, navigateRoute],
  );

  const handleSelectPane = useCallback(
    (paneKey: string) => {
      setHeldUnreadPaneKey(null);
      navigateRoute({
        pane: paneKey,
        tab: isMobileRef.current ? 'terminal' : routeRef.current.tab,
        modal: null,
      });
    },
    [navigateRoute],
  );

  const handleSelectOverview = useCallback(() => {
    setHeldUnreadPaneKey(null);
    navigateRoute({
      pane: null,
      tab: lastMobileListTab,
      modal: null,
    });
  }, [lastMobileListTab, navigateRoute]);

  const handleJumpOverviewSection = useCallback(
    (section: OverviewJumpSection) => {
      setHeldUnreadPaneKey(null);
      navigateRoute({
        pane: null,
        tab: lastMobileListTab,
        modal: null,
      });
      setPendingOverviewJump((prev) => ({ section, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [lastMobileListTab, navigateRoute],
  );

  const handleSelectMobileTab = useCallback(
    (tab: MobileTab) => {
      if (tab === 'terminal') {
        const targetPane = routeRef.current.pane ?? lastSelectedPaneRef.current;
        navigateRoute({ tab: 'terminal', pane: targetPane, modal: null });
      } else {
        navigateRoute({ tab, modal: null });
      }
    },
    [navigateRoute],
  );

  const handleBackMobile = useCallback(() => {
    if (typeof window !== 'undefined' && navIdxRef.current > 0) {
      window.history.back();
      return;
    }
    navigateRoute({ tab: lastMobileListTab, modal: null });
  }, [lastMobileListTab, navigateRoute]);

  const isViewingSelectedPane = Boolean(selectedPaneKey) && (!isMobile || mobileTab === 'terminal');

  const store = useMonitorStore({
    enabled: isAuthenticated,
    settings,
    selectedPaneKey,
    isViewingSelectedPane,
    heldUnreadPaneKey,
    onJumpToPane: handleSelectPane,
  });

  const {
    pushToast,
    markAllRead: storeMarkAllRead,
    focusPane,
    setPaneRead: storeSetPaneRead,
    setPanePin: storeSetPanePin,
    setPaneArchived: storeSetPaneArchived,
    archiveStalePanes: storeArchiveStalePanes,
    updatePaneAlias: storeUpdatePaneAlias,
    killPane: storeKillPane,
    refreshCapture: storeRefreshCapture,
  } = store;

  const handleSetPaneRead = useCallback(
    (paneKey: string, unread: boolean) => {
      if (unread && paneKey === selectedPaneKeyRef.current) {
        setHeldUnreadPaneKey(paneKey);
      } else if (!unread) {
        setHeldUnreadPaneKey((curr) => (curr === paneKey ? null : curr));
      }
      void storeSetPaneRead(paneKey, unread);
    },
    [storeSetPaneRead],
  );

  const handleSetPanePin = useCallback(
    (paneKey: string, pinned: boolean) => {
      if (pinned) {
        setArchiveUndoToast((curr) => {
          if (curr?.paneKey !== paneKey) return curr;
          if (archiveUndoTimerRef.current !== null) {
            window.clearTimeout(archiveUndoTimerRef.current);
            archiveUndoTimerRef.current = null;
          }
          return null;
        });
      }
      void storeSetPanePin(paneKey, pinned);
    },
    [storeSetPanePin],
  );

  const handleUpdatePaneAlias = useCallback(
    (paneKey: string, alias: string | null) => {
      void storeUpdatePaneAlias(paneKey, alias);
    },
    [storeUpdatePaneAlias],
  );

  const handleRefreshCapture = useCallback(
    (paneKey: string) => {
      void storeRefreshCapture(paneKey);
    },
    [storeRefreshCapture],
  );

  // Register active pane focus for lightweight background status tracking (no redundant capture stream)
  useEffect(() => {
    if (!isAuthenticated) return;
    focusPane(selectedPaneKey);
  }, [isAuthenticated, selectedPaneKey, focusPane]);

  const hosts = store.snapshot?.hosts ?? [];
  const trees = store.snapshot?.trees ?? [];
  const allAttentionQueue = store.snapshot?.attentionQueue ?? [];

  // Map every pane across all hosts by key (retains both active and archived panes for deep-linking)
  const paneMap = useMemo(() => {
    const map = new Map<string, PaneInfo>();
    for (const ht of trees) {
      for (const s of ht.sessions) {
        for (const w of s.windows) {
          for (const p of w.panes) {
            map.set(p.key, p);
          }
        }
      }
    }
    return map;
  }, [trees]);

  const allPanesList = useMemo(() => Array.from(paneMap.values()), [paneMap]);

  const dismissArchiveUndoToast = useCallback(() => {
    if (archiveUndoTimerRef.current !== null) {
      window.clearTimeout(archiveUndoTimerRef.current);
      archiveUndoTimerRef.current = null;
    }
    setArchiveUndoToast(null);
  }, []);

  const pauseArchiveUndoToast = useCallback(() => {
    if (archiveUndoTimerRef.current !== null) {
      window.clearTimeout(archiveUndoTimerRef.current);
      archiveUndoTimerRef.current = null;
    }
  }, []);

  const resumeArchiveUndoToast = useCallback(() => {
    if (archiveUndoTimerRef.current !== null) {
      window.clearTimeout(archiveUndoTimerRef.current);
    }
    archiveUndoTimerRef.current = window.setTimeout(() => {
      archiveUndoTimerRef.current = null;
      setArchiveUndoToast(null);
    }, 6500);
  }, []);

  const handleSetPaneArchived = useCallback(
    async (paneKey: string, archived: boolean) => {
      const targetPane = paneMap.get(paneKey);
      const title = targetPane ? getPaneDisplayTitle(targetPane, locale) : paneKey;
      const ok = await storeSetPaneArchived(paneKey, archived);
      if (!ok) return;

      if (archived) {
        if (archiveUndoTimerRef.current !== null) {
          window.clearTimeout(archiveUndoTimerRef.current);
        }
        setArchiveUndoToast({ paneKey, title, nonce: Date.now() });
        archiveUndoTimerRef.current = window.setTimeout(() => {
          archiveUndoTimerRef.current = null;
          setArchiveUndoToast(null);
        }, 6500);
      } else {
        setArchiveUndoToast((curr) => {
          if (curr?.paneKey !== paneKey) return curr;
          if (archiveUndoTimerRef.current !== null) {
            window.clearTimeout(archiveUndoTimerRef.current);
            archiveUndoTimerRef.current = null;
          }
          return null;
        });
        pushToast({
          kind: 'info',
          title: t('archive.restoredToast', { title }),
        });
      }
    },
    [locale, paneMap, pushToast, storeSetPaneArchived, t],
  );

  const handleArchiveStalePanes = useCallback(
    async (req: ArchiveStaleRequest): Promise<ArchiveStaleResponse> => {
      try {
        const res = await storeArchiveStalePanes(req);
        pushToast({
          kind: 'info',
          title:
            res.archivedCount > 0
              ? t('archive.batchArchivedToast', { count: res.archivedCount })
              : t('archive.batchArchivedNoneToast'),
        });
        return res;
      } catch (err) {
        pushToast({
          kind: 'error',
          title: t('archive.batchFailed'),
          preview: err instanceof Error ? err.message : t('common.networkError'),
        });
        throw err;
      }
    },
    [pushToast, storeArchiveStalePanes, t],
  );

  // If a newly created pane is pending snapshot arrival, jump straight into it once hydrated
  useEffect(() => {
    if (!pendingCreatedPane) return;
    if (Date.now() > pendingCreatedPane.expiresAt) {
      setPendingCreatedPane(null);
      return;
    }
    if (paneMap.has(pendingCreatedPane.paneKey)) {
      const { paneKey, hostId } = pendingCreatedPane;
      setPendingCreatedPane(null);
      let nextHost = selectedHostId;
      if (
        selectedHostId !== 'all' &&
        !(selectedHostId === 'local' && hostId === 'local') &&
        selectedHostId !== hostId
      ) {
        nextHost = 'all';
      }
      setHeldUnreadPaneKey(null);
      navigateRoute({
        host: nextHost,
        pane: paneKey,
        tab: isMobileRef.current ? 'terminal' : routeRef.current.tab,
        modal: null,
      });
      return;
    }
    const timer = window.setTimeout(() => {
      void store.requestSnapshot();
    }, 300);
    return () => window.clearTimeout(timer);
  }, [navigateRoute, paneMap, pendingCreatedPane, selectedHostId, store]);

  // If currently selected pane no longer exists in snapshot (after its host has hydrated), clear cleanly via replaceState
  useEffect(() => {
    if (!selectedPaneKey || !store.snapshot) return;
    if (paneMap.has(selectedPaneKey)) return;
    const sepIdx = selectedPaneKey.indexOf('::');
    const targetHostId = sepIdx > 0 ? selectedPaneKey.slice(0, sepIdx) : null;
    if (targetHostId) {
      const targetHost = hosts.find((h) => h.id === targetHostId);
      if (targetHost && (targetHost.connectionState === 'connecting' || targetHost.lastSeenAt === null)) {
        return;
      }
    }
    lastSelectedPaneRef.current = null;
    navigateRoute({ pane: null }, { replace: true });
  }, [hosts, navigateRoute, paneMap, selectedPaneKey, store.snapshot]);

  // Ensure selectedHostId stays valid if a remote host was deleted
  useEffect(() => {
    if (selectedHostId === 'local' || selectedHostId === 'all') return;
    if (hosts.length > 0 && !hosts.some((h) => h.id === selectedHostId)) {
      navigateRoute({ host: 'local' }, { replace: true });
    }
  }, [hosts, navigateRoute, selectedHostId]);

  // Scoped trees by selected host
  const scopedTrees = useMemo(() => {
    if (selectedHostId === 'all') return trees;
    return trees.filter((t) =>
      selectedHostId === 'local' ? t.host.isLocal || t.host.id === 'local' : t.host.id === selectedHostId,
    );
  }, [selectedHostId, trees]);

  // Scoped flat active & archived panes respecting onlyAgents & searchQuery
  const { scopedPanes, scopedArchivedPanes } = useMemo(() => {
    const active: PaneInfo[] = [];
    const archived: PaneInfo[] = [];
    for (const ht of scopedTrees) {
      for (const s of ht.sessions) {
        for (const w of s.windows) {
          for (const p of w.panes) {
            if (onlyAgents && !p.isAgent) continue;
            if (!matchesPaneSearch(p, searchQuery)) continue;
            if (p.archived) {
              archived.push(p);
            } else {
              active.push(p);
            }
          }
        }
      }
    }
    return { scopedPanes: active, scopedArchivedPanes: archived };
  }, [onlyAgents, scopedTrees, searchQuery]);

  // Scoped Recent Completed Panes (chronological stream of latest finished conversations, both unread & read)
  const scopedRecentCompletedPanes = useMemo(() => {
    const getCompletedAt = (p: PaneInfo) =>
      p.lastCompletedAt ?? p.latestReply?.capturedAt ?? p.lastActivityAt;

    return scopedPanes
      .filter(
        (p) =>
          p.status !== 'running' &&
          p.status !== 'monitoring' &&
          !p.goalProgress?.active &&
          p.status !== 'needs_attention' &&
          p.status !== 'error' &&
          (p.lastCompletedAt !== null || Boolean(p.latestReply)) &&
          getCompletedAt(p) > 0,
      )
      .sort((a, b) => {
        const diff = getCompletedAt(b) - getCompletedAt(a);
        if (diff !== 0) return diff;
        return b.lastActivityAt - a.lastActivityAt;
      })
      .slice(0, 12);
  }, [scopedPanes]);

  // Scoped Priority Queue (respects host scope, onlyAgents, searchQuery, and excludes archived)
  const scopedAttentionQueue = useMemo(() => {
    return allAttentionQueue.filter((item) => {
      const p = item.pane;
      if (p.archived) return false;
      if (selectedHostId !== 'all') {
        const matchesHost =
          selectedHostId === 'local'
            ? p.hostId === 'local' || hosts.find((h) => h.id === p.hostId)?.isLocal
            : p.hostId === selectedHostId;
        if (!matchesHost) return false;
      }
      if (onlyAgents && !p.isAgent) return false;
      if (!matchesPaneSearch(p, searchQuery)) return false;
      return true;
    });
  }, [allAttentionQueue, hosts, onlyAgents, searchQuery, selectedHostId]);

  // Tab 1 ("待看"): ONLY items requiring user's eyes right now (needs_attention, unread_completed incl. monitoringReplyUnread, pinned)
  const scopedReviewQueue = useMemo(
    () =>
      scopedAttentionQueue.filter(
        (item) =>
          item.bucket === 'needs_attention' ||
          item.bucket === 'unread_completed' ||
          item.bucket === 'pinned',
      ),
    [scopedAttentionQueue],
  );

  // Tab 2 ("运行中"): All non-archived running / monitoring / Goal / Swarm / routine schedule panes
  // Sorted stably: running (0) -> Goal/Swarm monitoring (1) -> routine schedule/cron monitoring (2),
  // then by (lastPromptAt ?? lastActivityAt) DESC (tie-break key) so cards never jump.
  const scopedActiveRunningPanes = useMemo(() => {
    const isRoutineSchedule = (p: PaneInfo): boolean => {
      const gp = p.goalProgress;
      if (!gp) return false;
      if (gp.totalSteps > 0 || gp.steps.length > 0 || gp.mode === 'goal' || gp.mode === 'swarm') {
        return false;
      }
      if (gp.mode === 'schedule') return true;
      return Boolean(gp.scheduleInfo);
    };
    const getTier = (p: PaneInfo): 0 | 1 | 2 => {
      if (p.status === 'running') return 0;
      if (isRoutineSchedule(p)) return 2;
      return 1;
    };

    return scopedPanes
      .filter(
        (p) =>
          !p.archived &&
          (p.status === 'running' || p.status === 'monitoring' || Boolean(p.goalProgress?.active)),
      )
      .sort((a, b) => {
        const tierDiff = getTier(a) - getTier(b);
        if (tierDiff !== 0) return tierDiff;
        const aTime = a.lastPromptAt ?? a.lastActivityAt;
        const bTime = b.lastPromptAt ?? b.lastActivityAt;
        if (bTime !== aTime) return bTime - aTime;
        return a.key.localeCompare(b.key);
      });
  }, [scopedPanes]);

  // Priority unread/attention items for "Next Unread" (global + scoped)
  const actionRequiredItems = useMemo(() => {
    return allAttentionQueue.filter(
      (i) =>
        !i.pane.archived &&
        (i.bucket === 'needs_attention' || i.bucket === 'unread_completed') &&
        (!onlyAgents || i.pane.isAgent),
    );
  }, [allAttentionQueue, onlyAgents]);

  const scopedActionRequiredItems = useMemo(() => {
    return scopedAttentionQueue.filter(
      (i) => i.bucket === 'needs_attention' || i.bucket === 'unread_completed',
    );
  }, [scopedAttentionQueue]);

  // Overview KPI stats for TopBar centered status strip (matches OverviewStage exact logic)
  const overviewStats = useMemo(() => {
    const isActive = (p: PaneInfo) =>
      p.status === 'running' || p.status === 'monitoring' || Boolean(p.goalProgress?.active);

    const attentionKeys = new Set<string>();
    for (const item of scopedAttentionQueue) {
      if (item.bucket === 'needs_attention') {
        attentionKeys.add(item.pane.key);
      }
    }
    for (const p of scopedPanes) {
      if (p.status === 'needs_attention') {
        attentionKeys.add(p.key);
      }
    }

    let unreadCount = 0;
    let activeCount = 0;
    let agentCount = 0;
    for (const p of scopedPanes) {
      if (p.isAgent) agentCount += 1;
      if (attentionKeys.has(p.key)) continue;
      const active = isActive(p);
      if (active) {
        activeCount += 1;
      }
      if (
        p.status !== 'running' &&
        p.status !== 'needs_attention' &&
        p.unread &&
        (!active || Boolean(p.monitoringReplyUnread))
      ) {
        unreadCount += 1;
      }
    }

    return {
      attentionCount: attentionKeys.size,
      unreadCount,
      activeCount,
      totalCount: onlyAgents ? agentCount : scopedPanes.length,
      onlyAgents,
    };
  }, [onlyAgents, scopedAttentionQueue, scopedPanes]);

  const totalUnreadAttention = actionRequiredItems.length;

  // Reflect unread/attention count & active page/pane in browser tab title (helps browser history menu too)
  useEffect(() => {
    if (!isAuthenticated) {
      document.title = t('app.title.default');
      return;
    }
    const prefix = totalUnreadAttention > 0 ? `(${totalUnreadAttention}) ` : '';
    const activePane = selectedPaneKey ? paneMap.get(selectedPaneKey) ?? null : null;
    if (hostModalOpen) {
      document.title = t('app.title.hosts', { prefix });
    } else if (settingsModalOpen) {
      document.title = t('app.title.settings', { prefix });
    } else if (activePane && (!isMobile || mobileTab === 'terminal')) {
      document.title = t('app.title.pane', {
        prefix,
        title: getPaneDisplayTitle(activePane, locale),
      });
    } else if (isMobile && mobileTab === 'tree') {
      document.title = t('app.title.tree', { prefix });
    } else {
      document.title = t('app.title.overview', { prefix });
    }
  }, [
    hostModalOpen,
    isAuthenticated,
    isMobile,
    locale,
    mobileTab,
    paneMap,
    selectedPaneKey,
    settingsModalOpen,
    t,
    totalUnreadAttention,
  ]);

  // Track visited panes chronologically for the "上一个" (previous message) button
  useEffect(() => {
    if (!selectedPaneKey) return;
    if (skipVisitHistoryRecordRef.current) {
      skipVisitHistoryRecordRef.current = false;
      return;
    }
    setPaneVisitState((prev) => {
      if (prev.idx >= 0 && prev.entries[prev.idx] === selectedPaneKey) {
        return prev;
      }
      const head = prev.idx >= 0 ? prev.entries.slice(0, prev.idx + 1) : [];
      if (head[head.length - 1] === selectedPaneKey) {
        return { entries: head, idx: head.length - 1 };
      }
      const nextEntries = [...head, selectedPaneKey].slice(-50);
      try {
        sessionStorage.setItem('am-pane-visit-history-v1', JSON.stringify(nextEntries));
      } catch {
        // ignore storage errors
      }
      return { entries: nextEntries, idx: nextEntries.length - 1 };
    });
  }, [selectedPaneKey]);

  const prevPaneTarget = useMemo<{ pane: PaneInfo; historyIdx: number | null } | null>(() => {
    // 1. Primary: walk back through visited pane history (skips closed panes & current pane)
    const { entries, idx } = paneVisitState;
    const startIdx = selectedPaneKey === null ? idx : idx - 1;
    for (let i = Math.min(startIdx, entries.length - 1); i >= 0; i--) {
      const key = entries[i];
      if (!key || key === selectedPaneKey) continue;
      const found = paneMap.get(key);
      if (found && !found.archived) {
        return { pane: found, historyIdx: i };
      }
    }

    // 2. Fallback: step backward through recently completed messages when no earlier visit exists yet
    if (scopedRecentCompletedPanes.length > 0) {
      const curIdx = selectedPaneKey
        ? scopedRecentCompletedPanes.findIndex((p) => p.key === selectedPaneKey)
        : -1;
      if (curIdx >= 0 && curIdx + 1 < scopedRecentCompletedPanes.length) {
        return { pane: scopedRecentCompletedPanes[curIdx + 1], historyIdx: null };
      }
      const firstOther = scopedRecentCompletedPanes.find((p) => p.key !== selectedPaneKey);
      if (firstOther) {
        return { pane: firstOther, historyIdx: null };
      }
    }

    return null;
  }, [paneMap, paneVisitState, scopedRecentCompletedPanes, selectedPaneKey]);

  const handleJumpPrevPane = useCallback(() => {
    if (!prevPaneTarget) return;
    const { pane: target, historyIdx } = prevPaneTarget;
    skipVisitHistoryRecordRef.current = true;
    if (historyIdx !== null) {
      setPaneVisitState((prev) => ({ ...prev, idx: historyIdx }));
    } else {
      // Prepend fallback older pane before current history position so "下一个" can step forward back
      setPaneVisitState((prev) => {
        const nextEntries = [target.key, ...prev.entries.filter((k) => k !== target.key)].slice(0, 50);
        try {
          sessionStorage.setItem('am-pane-visit-history-v1', JSON.stringify(nextEntries));
        } catch {
          // ignore storage errors
        }
        return { entries: nextEntries, idx: 0 };
      });
    }

    let nextHost = selectedHostId;
    if (
      selectedHostId !== 'all' &&
      !(selectedHostId === 'local' && target.hostId === 'local') &&
      selectedHostId !== target.hostId
    ) {
      nextHost = 'all';
    }
    setHeldUnreadPaneKey(null);
    navigateRoute({
      host: nextHost,
      pane: target.key,
      tab: isMobileRef.current ? 'terminal' : routeRef.current.tab,
      modal: null,
    });
  }, [navigateRoute, prevPaneTarget, selectedHostId]);

  const nextPaneTarget = useMemo<{
    pane: PaneInfo;
    historyIdx: number | null;
    isUnread: boolean;
  } | null>(() => {
    // 1. Priority: unread / needs-attention queue (scoped first, then global)
    const unreadPool =
      scopedActionRequiredItems.length > 0 ? scopedActionRequiredItems : actionRequiredItems;
    if (unreadPool.length > 0) {
      const nextUnread =
        unreadPool.find((item) => item.paneKey !== selectedPaneKey) ?? unreadPool[0];
      if (nextUnread) {
        return { pane: nextUnread.pane, historyIdx: null, isUnread: true };
      }
    }

    // 2. Forward visit history only (lets user step forward back to conversations left via "上一个";
    //    turns gray/disabled once there are no new unread items and no forward history left)
    const { entries, idx } = paneVisitState;
    if (selectedPaneKey !== null) {
      for (let i = Math.max(0, idx + 1); i < entries.length; i++) {
        const key = entries[i];
        if (!key || key === selectedPaneKey) continue;
        const found = paneMap.get(key);
        if (found && !found.archived) {
          return { pane: found, historyIdx: i, isUnread: false };
        }
      }
    }

    return null;
  }, [
    actionRequiredItems,
    paneMap,
    paneVisitState,
    scopedActionRequiredItems,
    selectedPaneKey,
  ]);

  const handleJumpNextUnread = useCallback(() => {
    if (!nextPaneTarget) return;
    const { pane: target, historyIdx } = nextPaneTarget;
    if (historyIdx !== null) {
      skipVisitHistoryRecordRef.current = true;
      setPaneVisitState((prev) => ({ ...prev, idx: historyIdx }));
    }

    // If jumping to a pane outside current host scope, switch scope to 'all' in one atomic history entry
    let nextHost = selectedHostId;
    if (
      selectedHostId !== 'all' &&
      !(selectedHostId === 'local' && target.hostId === 'local') &&
      selectedHostId !== target.hostId
    ) {
      nextHost = 'all';
    }
    setHeldUnreadPaneKey(null);
    navigateRoute({
      host: nextHost,
      pane: target.key,
      tab: isMobileRef.current ? 'terminal' : routeRef.current.tab,
      modal: null,
    });
  }, [navigateRoute, nextPaneTarget, selectedHostId]);

  // Global keyboard shortcuts: J -> Next Unread, / -> Search
  useEffect(() => {
    if (!isAuthenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (hostModalOpen || settingsModalOpen || newWindowTarget) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const isEditing =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        Boolean(target?.isContentEditable) ||
        Boolean(target?.closest('.xterm'));
      if (isEditing) return;

      if (e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        handleJumpNextUnread();
      } else if (e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        handleJumpPrevPane();
      } else if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleJumpNextUnread,
    handleJumpPrevPane,
    hostModalOpen,
    isAuthenticated,
    newWindowTarget,
    settingsModalOpen,
  ]);

  const handleSaveSettings = useCallback(
    async (next: AppSettings) => {
      const updated = await api.updateSettings(next);
      setSettings(updated);
      pushToast({ kind: 'info', title: t('app.settingsSaved') });
    },
    [pushToast, t],
  );

  const handleToggleSound = useCallback(async () => {
    const nextEnabled = !settings.soundEnabled;
    setSettings((prev) => ({ ...prev, soundEnabled: nextEnabled }));
    try {
      const updated = await api.updateSettings({ soundEnabled: nextEnabled });
      setSettings(updated);
    } catch {
      // revert quietly on failure
      setSettings((prev) => ({ ...prev, soundEnabled: !nextEnabled }));
    }
  }, [settings.soundEnabled]);

  const handleLogout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    lastSelectedPaneRef.current = null;
    navigateRoute({ pane: null, modal: null }, { replace: true });
    await checkAuth();
  }, [checkAuth, navigateRoute]);

  const handleMarkAllRead = useCallback(() => {
    const hostId = selectedHostId === 'all' ? undefined : selectedHostId;
    void storeMarkAllRead(hostId);
  }, [selectedHostId, storeMarkAllRead]);

  const handleOpenHostModal = useCallback(() => {
    navigateRoute({ modal: 'hosts' });
  }, [navigateRoute]);

  const handleOpenSettingsModal = useCallback(() => {
    navigateRoute({ modal: 'settings' });
  }, [navigateRoute]);

  const handleCloseHostModal = useCallback(() => {
    if (
      typeof window !== 'undefined' &&
      modalPushedAtIdxRef.current !== null &&
      modalPushedAtIdxRef.current === navIdxRef.current &&
      navIdxRef.current > 0
    ) {
      modalPushedAtIdxRef.current = null;
      window.history.back();
      return;
    }
    navigateRoute({ modal: null }, { replace: true });
  }, [navigateRoute]);

  const handleCloseSettingsModal = useCallback(() => {
    if (
      typeof window !== 'undefined' &&
      modalPushedAtIdxRef.current !== null &&
      modalPushedAtIdxRef.current === navIdxRef.current &&
      navIdxRef.current > 0
    ) {
      modalPushedAtIdxRef.current = null;
      window.history.back();
      return;
    }
    navigateRoute({ modal: null }, { replace: true });
  }, [navigateRoute]);
  const handleCloseNewWindowModal = useCallback(() => setNewWindowTarget(null), []);
  const handleOpenNewWindowModal = useCallback(
    (hostId: string, sessionName: string) =>
      setNewWindowTarget({ hostId, sessionName, mode: 'window' }),
    [],
  );
  const handleOpenNewPaneModal = useCallback(
    (hostId: string, sessionName: string, windowId: string, windowIndex: number) =>
      setNewWindowTarget({ hostId, sessionName, mode: 'pane', windowId, windowIndex }),
    [],
  );
  const handleTmuxCreated = useCallback(
    async (created: NewWindowResponse) => {
      const targetPaneKey = created.paneKey;
      const targetHostId =
        targetPaneKey && targetPaneKey.includes('::')
          ? targetPaneKey.slice(0, targetPaneKey.indexOf('::'))
          : 'local';

      await store.requestSnapshot();

      if (targetPaneKey) {
        if (paneMap.has(targetPaneKey)) {
          let nextHost = selectedHostId;
          if (
            selectedHostId !== 'all' &&
            !(selectedHostId === 'local' && targetHostId === 'local') &&
            selectedHostId !== targetHostId
          ) {
            nextHost = 'all';
          }
          setHeldUnreadPaneKey(null);
          navigateRoute({
            host: nextHost,
            pane: targetPaneKey,
            tab: isMobileRef.current ? 'terminal' : routeRef.current.tab,
            modal: null,
          });
        } else {
          setPendingCreatedPane({
            paneKey: targetPaneKey,
            hostId: targetHostId,
            expiresAt: Date.now() + 8000,
          });
        }
      }
    },
    [navigateRoute, paneMap, selectedHostId, store],
  );
  const handleModalFeedback = useCallback(
    (kind: 'info' | 'error', title: string, preview?: string) => {
      pushToast({ kind, title, preview });
    },
    [pushToast],
  );
  const handleErrorToast = useCallback(
    (msg: string) => pushToast({ kind: 'error', title: msg }),
    [pushToast],
  );

  const handleRenameSession = useCallback(
    async (hostId: string, sessionName: string, newSessionName: string) => {
      try {
        await api.renameSession({ hostId, sessionName, newSessionName });
        pushToast({
          kind: 'info',
          title: t('app.sessionRenamed', { name: newSessionName }),
        });
      } catch (err) {
        pushToast({
          kind: 'error',
          title: err instanceof Error ? err.message : t('app.sessionRenameFailed'),
        });
      }
    },
    [pushToast, t],
  );

  const handleMovePane = useCallback(
    async (req: MovePaneRequest): Promise<boolean> => {
      const sourcePane = paneMap.get(req.sourcePaneKey);
      const title = sourcePane ? getPaneDisplayTitle(sourcePane, locale) : req.sourcePaneKey;
      try {
        const res = await api.movePane(req);
        if (
          selectedPaneKeyRef.current === req.sourcePaneKey &&
          res.paneKey &&
          res.paneKey !== req.sourcePaneKey
        ) {
          navigateRoute({ pane: res.paneKey }, { replace: true });
        }
        await store.requestSnapshot();
        pushToast({
          kind: 'info',
          title: t('tree.paneMovedToast', {
            title,
            target: `${res.sessionName}:${res.windowIndex}`,
          }),
        });
        return true;
      } catch (err) {
        pushToast({
          kind: 'error',
          title: t('tree.paneMoveFailed'),
          preview: err instanceof Error ? err.message : t('common.networkError'),
        });
        return false;
      }
    },
    [locale, navigateRoute, paneMap, pushToast, store, t],
  );

  const localSessionNames = useMemo(() => {
    const localTree = trees.find((t) => t.host.isLocal || t.host.id === 'local');
    if (!localTree) return [];
    return localTree.sessions
      .filter((s) => !isVirtualSessionId(s.sessionId) && !s.tmuxSocket)
      .map((s) => s.sessionName);
  }, [trees]);

  const selectedPane = selectedPaneKey ? paneMap.get(selectedPaneKey) ?? null : null;

  const selectedSiblingPanes = useMemo(() => {
    if (!selectedPane) return [];
    const siblings: PaneInfo[] = [];
    for (const p of paneMap.values()) {
      if (p.hostId === selectedPane.hostId && p.windowId === selectedPane.windowId) {
        siblings.push(p);
      }
    }
    siblings.sort((a, b) => a.paneIndex - b.paneIndex);
    return siblings;
  }, [paneMap, selectedPane]);

  const localHostObj = hosts.find((h) => h.isLocal || h.id === 'local');
  const selectedHostObj = hosts.find((h) => h.id === selectedHostId);
  const scopeLabel =
    selectedHostId === 'all'
      ? t('common.allHostsCount', { count: hosts.length })
      : selectedHostId === 'local'
        ? localHostObj
          ? localizeHostName(localHostObj.name, true, locale)
          : t('common.local')
        : selectedHostObj
          ? localizeHostName(selectedHostObj.name, selectedHostObj.isLocal, locale)
          : t('common.local');

  const hasUnreadInScope = scopedAttentionQueue.some((i) => i.bucket === 'unread_completed');

  // Loading / Auth states
  if (authLoading) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-secondary)]">
        <div className="flex items-center gap-2.5 text-[13px]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--color-accent)]" />
          <span>{t('app.connecting')}</span>
        </div>
      </div>
    );
  }

  if (authLoadError) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center bg-[var(--bg-canvas)] px-4 text-center">
        <div className="text-[14px] font-semibold text-[var(--text-primary)]">
          {t('app.connectError')}
        </div>
        <p className="mt-1 text-[12px] text-[var(--text-secondary)]">{authLoadError}</p>
        <button
          type="button"
          onClick={() => void checkAuth()}
          className="mt-4 h-8 rounded-md bg-[var(--color-accent)] px-4 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)]"
        >
          {t('app.retryConnect')}
        </button>
      </div>
    );
  }

  if (!isAuthenticated && authStatus) {
    return (
      <AuthScreen
        setupRequired={authStatus.setupRequired}
        resolvedTheme={theme.resolvedTheme}
        onToggleTheme={theme.toggleTheme}
        onAuthenticated={() => void checkAuth()}
      />
    );
  }

  const mobileKeyboardOpen = Boolean(isMobile && mobileViewport?.keyboardOpen);
  const pinMobileViewport = Boolean(
    isMobile &&
      mobileViewport &&
      (mobileViewport.keyboardOpen ||
        mobileViewport.top > 0 ||
        Math.abs(window.innerHeight - mobileViewport.height) > 20),
  );

  return (
    <div
      style={
        pinMobileViewport && mobileViewport
          ? {
              top: `${mobileViewport.top}px`,
              height: `${mobileViewport.height}px`,
            }
          : undefined
      }
      className={clsx(
        'flex w-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]',
        pinMobileViewport ? 'fixed inset-x-0 z-10' : 'h-full',
      )}
    >
      {/* Top Bar (Desktop Command Bar / Mobile Compact Header) */}
      <TopBar
        hosts={hosts}
        selectedHostId={selectedHostId}
        onSelectHost={handleSelectHost}
        totalUnreadAttention={totalUnreadAttention}
        onlyAgents={onlyAgents}
        onToggleOnlyAgents={setOnlyAgents}
        wsState={store.wsState}
        resolvedTheme={theme.resolvedTheme}
        onToggleTheme={theme.toggleTheme}
        soundEnabled={settings.soundEnabled}
        onToggleSound={() => void handleToggleSound()}
        authRequired={Boolean(authStatus?.authRequired)}
        canJumpPrevPane={prevPaneTarget !== null}
        prevPaneLabel={prevPaneTarget ? getPaneDisplayTitle(prevPaneTarget.pane, locale) : null}
        onJumpPrevPane={handleJumpPrevPane}
        canJumpNextPane={nextPaneTarget !== null}
        nextPaneLabel={nextPaneTarget ? getPaneDisplayTitle(nextPaneTarget.pane, locale) : null}
        onJumpNextUnread={handleJumpNextUnread}
        onOpenHostManager={handleOpenHostModal}
        onOpenSettings={handleOpenSettingsModal}
        onLogout={() => void handleLogout()}
        onSelectOverview={handleSelectOverview}
        overviewStats={overviewStats}
        onJumpOverviewSection={handleJumpOverviewSection}
        isMobile={isMobile}
      />

      {/* Main Content Area: Desktop 3-Zone vs Mobile 3-Tab */}
      {isMobile ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {mobileTab === 'queue' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface-1)]">
              <div className="shrink-0 border-b border-[var(--border-subtle)] px-3 py-2">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                    strokeWidth={1.75}
                  />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('app.searchQueuePlaceholder')}
                    className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] pr-8 pl-8 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="absolute top-1/2 right-1.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--text-muted)]"
                      aria-label={t('app.clear')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <PriorityQueueSection
                  items={scopedReviewQueue}
                  activeRunningPanes={scopedActiveRunningPanes}
                  recentCompletedPanes={scopedRecentCompletedPanes}
                  selectedPaneKey={null}
                  showHostTag={selectedHostId === 'all'}
                  onSelectPane={handleSelectPane}
                  onToggleRead={handleSetPaneRead}
                  onTogglePin={handleSetPanePin}
                  onMarkAllRead={handleMarkAllRead}
                  hasUnread={hasUnreadInScope}
                />
              </div>
            </div>
          )}

          {mobileTab === 'tree' && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface-1)]">
              <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] px-3 py-2">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                    strokeWidth={1.75}
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('app.searchTreePlaceholder')}
                    className="h-8 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] pr-8 pl-8 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="absolute top-1/2 right-1.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-[var(--text-muted)]"
                      aria-label={t('app.clear')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                <ArchiveFilterPills
                  trees={scopedTrees}
                  onlyAgents={onlyAgents}
                  filter={archiveFilter}
                  onChange={setArchiveFilter}
                />
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto">
                <HostTreeSection
                  trees={scopedTrees}
                  selectedHostId={selectedHostId}
                  selectedPaneKey={selectedPaneKey}
                  onlyAgents={onlyAgents}
                  searchQuery={searchQuery}
                  archiveFilter={archiveFilter}
                  conversationRetentionDays={settings.conversationRetentionDays}
                  onSelectPane={handleSelectPane}
                  onTogglePin={handleSetPanePin}
                  onSetPaneArchived={(key, archived) => void handleSetPaneArchived(key, archived)}
                  onArchiveStale={handleArchiveStalePanes}
                  onOpenSettings={handleOpenSettingsModal}
                  onNewWindow={handleOpenNewWindowModal}
                  onNewPane={handleOpenNewPaneModal}
                  onRenameSession={handleRenameSession}
                  onMovePane={handleMovePane}
                />
              </div>
            </div>
          )}

          {mobileTab === 'terminal' &&
            (selectedPane ? (
              <PaneWorkspace
                pane={selectedPane}
                siblingPanes={selectedSiblingPanes}
                localSessionNames={localSessionNames}
                onSelectPane={handleSelectPane}
                autoMarkReadDelayMs={settings.autoMarkReadDelayMs}
                conversationRetentionDays={settings.conversationRetentionDays}
                holdUnread={heldUnreadPaneKey === selectedPane.key}
                resolvedTheme={theme.resolvedTheme}
                keepTerminalDark={theme.keepTerminalDark}
                terminalTheme={theme.terminalTheme}
                onSetKeepTerminalDark={theme.setKeepTerminalDark}
                onSetRead={handleSetPaneRead}
                onSetPin={handleSetPanePin}
                onSetArchived={(key, archived) => void handleSetPaneArchived(key, archived)}
                onUpdateAlias={handleUpdatePaneAlias}
                onKillPane={storeKillPane}
                onRefreshCapture={handleRefreshCapture}
                onErrorToast={handleErrorToast}
                onNotify={handleModalFeedback}
                onAgySwitched={store.applyPaneAgySwitch}
                isMobile
                onBackMobile={handleBackMobile}
              />
            ) : selectedPaneKey && !store.snapshot ? (
              <div className="flex flex-1 flex-col items-center justify-center bg-[var(--bg-canvas)] px-6 text-center text-[var(--text-secondary)]">
                <Loader2 className="h-5 w-5 animate-spin text-[var(--color-accent)]" />
                <div className="mt-2.5 text-[13px]">{t('app.restoringTerminal')}</div>
              </div>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center bg-[var(--bg-canvas)] px-6 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-muted)]">
                  <Terminal className="h-5 w-5" strokeWidth={1.6} />
                </div>
                <div className="mt-3 text-[14px] font-semibold text-[var(--text-primary)]">
                  {t('app.noTerminalSelected')}
                </div>
                <p className="mt-1 text-[12px] text-[var(--text-secondary)]">
                  {t('app.noTerminalSelectedHint')}
                </p>
                <div className="mt-4 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleSelectMobileTab('queue')}
                    className="h-9 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-3.5 text-[12px] font-medium text-[var(--text-primary)]"
                  >
                    {t('app.goQueue')}
                  </button>
                  {totalUnreadAttention > 0 && (
                    <button
                      type="button"
                      onClick={handleJumpNextUnread}
                      className="h-9 rounded-md bg-[var(--color-accent)] px-3.5 text-[12px] font-medium text-[var(--color-accent-fg)]"
                    >
                      {t('app.openNextUnread')}
                    </button>
                  )}
                </div>
              </div>
            ))}

          {!mobileKeyboardOpen && (
            <MobileBottomTabs
              activeTab={mobileTab}
              onSelectTab={handleSelectMobileTab}
              unreadAttentionCount={totalUnreadAttention}
              hasActivePane={Boolean(selectedPane)}
            />
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden bg-[var(--bg-canvas)] p-3">
          <AnimatePresence initial={false}>
            {!leftSidebarCollapsed && (
              <motion.div
                key="desktop-left-sidebar"
                initial={{ width: 0, opacity: 0 }}
                animate={{ width: leftSidebarWidth, opacity: 1 }}
                exit={{ width: 0, opacity: 0 }}
                transition={
                  isResizingLeftSidebar
                    ? { duration: 0 }
                    : { duration: 0.2, ease: [0.22, 1, 0.36, 1] }
                }
                className="h-full shrink-0 overflow-x-hidden"
              >
                <Sidebar
                  attentionItems={scopedReviewQueue}
                  activeRunningPanes={scopedActiveRunningPanes}
                  recentCompletedPanes={scopedRecentCompletedPanes}
                  width={leftSidebarWidth}
                  trees={scopedTrees}
                  selectedHostId={selectedHostId}
                  selectedPaneKey={selectedPaneKey}
                  onlyAgents={onlyAgents}
                  searchQuery={searchQuery}
                  onChangeSearch={setSearchQuery}
                  searchInputRef={searchInputRef}
                  archiveFilter={archiveFilter}
                  onChangeArchiveFilter={setArchiveFilter}
                  conversationRetentionDays={settings.conversationRetentionDays}
                  onSelectOverview={handleSelectOverview}
                  onSelectPane={handleSelectPane}
                  onToggleRead={handleSetPaneRead}
                  onTogglePin={handleSetPanePin}
                  onSetPaneArchived={(key, archived) => void handleSetPaneArchived(key, archived)}
                  onArchiveStale={handleArchiveStalePanes}
                  onOpenSettings={handleOpenSettingsModal}
                  onMarkAllRead={handleMarkAllRead}
                  onNewWindow={handleOpenNewWindowModal}
                  onNewPane={handleOpenNewPaneModal}
                  onRenameSession={handleRenameSession}
                  onMovePane={handleMovePane}
                  hasUnread={hasUnreadInScope}
                />
              </motion.div>
            )}
          </AnimatePresence>

          {/* Left Sidebar Resize + Collapse/Expand Splitter */}
          {leftSidebarCollapsed ? (
            <div
              data-resize-left-sidebar="true"
              className="relative mr-1.5 flex w-5 shrink-0 items-center justify-center"
            >
              <div className="pointer-events-none h-full w-px rounded-full bg-[var(--border-subtle)]/80" />
              <button
                type="button"
                data-toggle-left-sidebar="true"
                onClick={() => setLeftSidebarCollapsed(false)}
                title={t('app.expandLeftSidebar')}
                aria-label={t('app.expandLeftSidebar')}
                className="absolute top-1/2 left-1/2 z-10 flex h-10 w-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] shadow-[var(--shadow-card)] transition-all duration-150 hover:border-[var(--color-accent)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--color-accent)] active:scale-95"
              >
                <ChevronRight className="h-3 w-3" strokeWidth={2.2} />
              </button>
            </div>
          ) : (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('app.resizeLeftSidebar')}
              aria-valuenow={leftSidebarWidth}
              aria-valuemin={LEFT_SIDEBAR_MIN_WIDTH}
              aria-valuemax={LEFT_SIDEBAR_MAX_WIDTH}
              data-resize-left-sidebar="true"
              onPointerDown={handleSplitterPointerDown}
              onDoubleClick={handleSplitterDoubleClick}
              title={t('app.resizeLeftSidebarTitle')}
              className="group relative flex w-3.5 shrink-0 cursor-col-resize items-center justify-center select-none"
            >
              <div
                className={clsx(
                  'pointer-events-none h-full w-[2px] rounded-full transition-colors duration-150',
                  isResizingLeftSidebar
                    ? 'bg-[var(--color-accent)]'
                    : 'bg-[var(--border-subtle)]/75 group-hover:bg-[var(--color-accent)]/80',
                )}
              />
              <button
                type="button"
                data-toggle-left-sidebar="true"
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.stopPropagation();
                  toggleButtonDraggedRef.current = false;
                  startResizeLeftSidebar(e.clientX, leftSidebarWidth, 5);
                }}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  if (toggleButtonDraggedRef.current) {
                    toggleButtonDraggedRef.current = false;
                    return;
                  }
                  setLeftSidebarCollapsed(true);
                }}
                title={t('app.collapseLeftSidebar')}
                aria-label={t('app.collapseLeftSidebar')}
                className="absolute top-1/2 left-1/2 z-10 flex h-10 w-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] shadow-[var(--shadow-card)] transition-all duration-150 hover:border-[var(--color-accent)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--color-accent)] active:scale-95"
              >
                <ChevronLeft className="h-3 w-3" strokeWidth={2.2} />
              </button>
            </div>
          )}

          <AnimatePresence mode="wait" initial={false}>
            {selectedPane ? (
              <motion.div
                key="workspace"
                initial={{ opacity: 0, x: 10 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -8 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                className="flex min-h-0 min-w-0 flex-1"
              >
                <PaneWorkspace
                  pane={selectedPane}
                  siblingPanes={selectedSiblingPanes}
                  localSessionNames={localSessionNames}
                  onSelectPane={handleSelectPane}
                  autoMarkReadDelayMs={settings.autoMarkReadDelayMs}
                  conversationRetentionDays={settings.conversationRetentionDays}
                  holdUnread={heldUnreadPaneKey === selectedPane.key}
                  resolvedTheme={theme.resolvedTheme}
                  keepTerminalDark={theme.keepTerminalDark}
                  terminalTheme={theme.terminalTheme}
                  onSetKeepTerminalDark={theme.setKeepTerminalDark}
                  onSetRead={handleSetPaneRead}
                  onSetPin={handleSetPanePin}
                  onSetArchived={(key, archived) => void handleSetPaneArchived(key, archived)}
                  onUpdateAlias={handleUpdatePaneAlias}
                  onKillPane={storeKillPane}
                  onRefreshCapture={handleRefreshCapture}
                  onErrorToast={handleErrorToast}
                  onNotify={handleModalFeedback}
                  onAgySwitched={store.applyPaneAgySwitch}
                  onBackToOverview={handleSelectOverview}
                  isMobile={false}
                />
              </motion.div>
            ) : (
              <motion.div
                key="overview"
                initial={{ opacity: 0, x: -10 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: 8 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                className="flex min-h-0 min-w-0 flex-1"
              >
                <OverviewStage
                  scopeLabel={scopeLabel}
                  hosts={hosts}
                  panes={scopedPanes}
                  archivedPanes={scopedArchivedPanes}
                  attentionQueue={scopedAttentionQueue}
                  onlyAgents={onlyAgents}
                  onToggleOnlyAgents={setOnlyAgents}
                  onSelectPane={handleSelectPane}
                  onSetPaneArchived={(key, archived) => void handleSetPaneArchived(key, archived)}
                  onJumpNextUnread={handleJumpNextUnread}
                  onMarkAllRead={handleMarkAllRead}
                  onOpenHostManager={handleOpenHostModal}
                  jumpRequest={pendingOverviewJump}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* Slide-in Toast Stack */}
      <ToastStack
        toasts={store.toasts}
        isMobile={isMobile}
        onDismiss={store.dismissToast}
        onPauseDismiss={store.pauseToastDismiss}
        onResumeDismiss={store.resumeToastDismiss}
        onSelectPane={handleSelectPane}
      />

      {/* Archive Undo Toast */}
      <div
        className={clsx(
          'pointer-events-none fixed z-[55]',
          isMobile
            ? 'inset-x-3 top-14 mx-auto max-w-[440px]'
            : 'bottom-4 left-1/2 w-[380px] max-w-[calc(100vw-2rem)] -translate-x-1/2',
        )}
      >
        <AnimatePresence>
          {archiveUndoToast && (
            <SwipeableToastCard
              key={archiveUndoToast.nonce}
              enabled={isMobile}
              isMobile={isMobile}
              dataAttributes={{ 'data-archive-undo-toast': 'true' }}
              role="status"
              ariaLive="polite"
              onDismiss={dismissArchiveUndoToast}
              onDragStateChange={(dragging) => {
                if (dragging) {
                  pauseArchiveUndoToast();
                } else {
                  resumeArchiveUndoToast();
                }
              }}
            >
              <div className="flex items-center gap-2.5 px-3.5 py-2.5">
                <Archive className="h-4 w-4 shrink-0 text-[var(--color-accent)]" strokeWidth={1.8} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                    {t('archive.undoTitle', { title: archiveUndoToast.title })}
                  </div>
                  <div className="truncate text-[11px] text-[var(--text-muted)]">
                    {t('archive.undoHint')}
                  </div>
                </div>
                <button
                  type="button"
                  data-archive-undo-btn="true"
                  onClick={() => {
                    const key = archiveUndoToast.paneKey;
                    dismissArchiveUndoToast();
                    void handleSetPaneArchived(key, false);
                  }}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--border-accent)] bg-[var(--bg-accent-tint)] px-2.5 text-[11.5px] font-semibold text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)]"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  <span>{t('archive.undoBtn')}</span>
                </button>
                <button
                  type="button"
                  onClick={dismissArchiveUndoToast}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('toast.dismiss')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </SwipeableToastCard>
          )}
        </AnimatePresence>
      </div>

      {/* Modals */}
      <HostManagerModal
        open={hostModalOpen}
        hosts={hosts}
        onClose={handleCloseHostModal}
        onRefreshState={store.requestSnapshot}
        onFeedback={handleModalFeedback}
      />

      <SettingsModal
        open={settingsModalOpen}
        settings={settings}
        allPanes={allPanesList}
        themeMode={theme.themeMode}
        keepTerminalDark={theme.keepTerminalDark}
        onSetThemeMode={theme.setThemeMode}
        onSetKeepTerminalDark={theme.setKeepTerminalDark}
        onSaveSettings={handleSaveSettings}
        onArchiveStale={handleArchiveStalePanes}
        onClose={handleCloseSettingsModal}
      />

      <NewWindowModal
        open={Boolean(newWindowTarget)}
        hosts={hosts}
        trees={trees}
        initialHostId={newWindowTarget?.hostId ?? 'local'}
        initialSessionName={newWindowTarget?.sessionName ?? ''}
        initialMode={newWindowTarget?.mode ?? 'window'}
        initialWindowId={newWindowTarget?.windowId}
        initialWindowIndex={newWindowTarget?.windowIndex}
        onClose={handleCloseNewWindowModal}
        onCreated={handleTmuxCreated}
        onFeedback={handleModalFeedback}
      />
    </div>
  );
}
export default App;

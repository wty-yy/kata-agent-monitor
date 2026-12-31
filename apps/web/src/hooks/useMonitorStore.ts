import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applySnapshotDelta,
  isAgyAgentKind,
  materializeSnapshot,
  normalizeSnapshot,
  type AgentKind,
  type AppSettings,
  type ArchiveStaleRequest,
  type ArchiveStaleResponse,
  type ClientEventMessage,
  type HostInfo,
  type MonitorSnapshot,
  type NormalizedSnapshot,
  type PaneCaptureResponse,
  type PaneInfo,
  type ServerEventMessage,
  type SwitchAgyResponse,
} from '@agent-monitor/shared';
import { api, buildWsUrl } from '../utils/api';
import { getPaneDisplayTitle } from '../utils/format';
import { localizeHostName, localizeServerText, tGlobal } from '../i18n';
import { playAttentionChime, playCompletedChime } from '../utils/sound';
import { userActivityTracker } from '../utils/user-activity';

const WS_SYNC_CACHE_KEY = 'am-ws-sync-cache-v1';

interface CachedWsSync {
  epoch: string;
  seq: number;
  state: NormalizedSnapshot;
}

function readCachedWsSync(): CachedWsSync | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(WS_SYNC_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedWsSync>;
    if (
      parsed &&
      typeof parsed.epoch === 'string' &&
      parsed.epoch.length > 0 &&
      typeof parsed.seq === 'number' &&
      Number.isInteger(parsed.seq) &&
      parsed.seq > 0 &&
      parsed.state &&
      typeof parsed.state === 'object' &&
      Array.isArray(parsed.state.hostOrder)
    ) {
      return parsed as CachedWsSync;
    }
  } catch {
    // ignore storage / parse errors
  }
  return null;
}

function writeCachedWsSync(epoch: string | null, seq: number, state: NormalizedSnapshot | null): void {
  if (typeof window === 'undefined' || !epoch || seq <= 0 || !state) return;
  try {
    const serialized = JSON.stringify({ epoch, seq, state } satisfies CachedWsSync);
    if (serialized.length <= 1_500_000) {
      window.sessionStorage.setItem(WS_SYNC_CACHE_KEY, serialized);
    }
  } catch {
    // ignore storage quota / private-mode errors
  }
}

export function clearMonitorSyncCache(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(WS_SYNC_CACHE_KEY);
  } catch {
    // ignore
  }
}

export type WsConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface ToastNotification {
  id: string;
  kind: 'needs_attention' | 'completed' | 'info' | 'error';
  title: string;
  subtitle?: string;
  preview?: string;
  paneKey?: string;
  timestamp: number;
}

interface UseMonitorStoreOptions {
  enabled: boolean;
  settings: AppSettings;
  selectedPaneKey: string | null;
  isViewingSelectedPane?: boolean;
  heldUnreadPaneKey?: string | null;
  onJumpToPane: (paneKey: string) => void;
}

function patchPaneInSnapshot(
  prev: MonitorSnapshot | null,
  paneKey: string,
  patch: Partial<PaneInfo>,
): MonitorSnapshot | null {
  if (!prev) return prev;
  const applyPanePatch = (p: PaneInfo): PaneInfo => {
    const next: PaneInfo = { ...p, ...patch };
    if (patch.archived === true) {
      next.pinned = false;
      next.unread = false;
      if (next.status === 'completed') {
        next.status = 'idle';
        next.statusReason = null;
      }
    } else if (patch.pinned === true && next.archived) {
      next.archived = false;
      next.archiveReason = null;
      next.archivedAt = null;
    }
    if (patch.unread === false && next.status === 'completed') {
      next.status = 'idle';
      next.statusReason = null;
    }
    return next;
  };
  const trees = prev.trees.map((hostTree) => ({
    ...hostTree,
    sessions: hostTree.sessions.map((session) => ({
      ...session,
      windows: session.windows.map((win) => ({
        ...win,
        panes: win.panes.map((p) => (p.key === paneKey ? applyPanePatch(p) : p)),
      })),
    })),
  }));
  const attentionQueue = prev.attentionQueue
    .filter(
      (item) =>
        !(item.paneKey === paneKey && patch.archived === true) &&
        !(item.paneKey === paneKey && patch.unread === false && item.bucket === 'unread_completed'),
    )
    .map((item) =>
      item.paneKey === paneKey ? { ...item, pane: applyPanePatch(item.pane) } : item,
    );
  return { ...prev, trees, attentionQueue };
}

function findPaneInSnapshot(snapshot: MonitorSnapshot, paneKey: string): PaneInfo | null {
  for (const ht of snapshot.trees) {
    for (const s of ht.sessions) {
      for (const w of s.windows) {
        for (const p of w.panes) {
          if (p.key === paneKey) return p;
        }
      }
    }
  }
  return null;
}

function patchHostInSnapshot(
  prev: MonitorSnapshot | null,
  host: HostInfo,
): MonitorSnapshot | null {
  if (!prev) return prev;
  const hosts = prev.hosts.map((h) => (h.id === host.id ? host : h));
  const trees = prev.trees.map((t) => (t.host.id === host.id ? { ...t, host } : t));
  return { ...prev, hosts, trees };
}

export function useMonitorStore({
  enabled,
  settings,
  selectedPaneKey,
  isViewingSelectedPane = Boolean(selectedPaneKey),
  heldUnreadPaneKey = null,
  onJumpToPane,
}: UseMonitorStoreOptions) {
  const [snapshot, setSnapshot] = useState<MonitorSnapshot | null>(null);
  const [captures, setCaptures] = useState<Record<string, PaneCaptureResponse>>({});
  const [wsState, setWsState] = useState<WsConnectionState>('disconnected');
  const [toasts, setToasts] = useState<ToastNotification[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const wasEnabledRef = useRef<boolean>(false);
  const normalizedRef = useRef<NormalizedSnapshot | null>(null);
  const syncEpochRef = useRef<string | null>(null);
  const syncSeqRef = useRef<number>(0);
  const focusedPaneRef = useRef<string | null>(null);
  const subscribedRef = useRef<{ paneKey: string | null; lines: number }>({
    paneKey: null,
    lines: 350,
  });
  const settingsRef = useRef(settings);
  const selectedPaneKeyRef = useRef(selectedPaneKey);
  const isViewingSelectedPaneRef = useRef(isViewingSelectedPane);
  const heldUnreadPaneKeyRef = useRef(heldUnreadPaneKey);
  const onJumpToPaneRef = useRef(onJumpToPane);
  const recentEventDedupRef = useRef<Map<string, number>>(new Map());
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const deferredToastIdsRef = useRef<Set<string>>(new Set());
  const pendingReadOverridesRef = useRef<
    Map<string, { unread: boolean; lastReadAt: number | null; expiresAt: number }>
  >(new Map());
  const pendingAgyVariantOverridesRef = useRef<
    Map<string, { agyVariant: string; agentKind: AgentKind; expiresAt: number }>
  >(new Map());
  const awayUnreadPanesRef = useRef<Set<string>>(new Set());

  settingsRef.current = settings;
  selectedPaneKeyRef.current = selectedPaneKey;
  isViewingSelectedPaneRef.current = isViewingSelectedPane;
  heldUnreadPaneKeyRef.current = heldUnreadPaneKey;
  onJumpToPaneRef.current = onJumpToPane;

  useEffect(() => {
    if (selectedPaneKey) {
      awayUnreadPanesRef.current.delete(selectedPaneKey);
    }
  }, [selectedPaneKey]);

  const isDocumentActivelyFocused = useCallback((): boolean => {
    if (typeof document === 'undefined') return true;
    if (document.hidden) return false;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
    return true;
  }, []);

  const isUserActivelyPresent = useCallback((): boolean => {
    return isDocumentActivelyFocused() && userActivityTracker.isRecentlyActive();
  }, [isDocumentActivelyFocused]);

  const isActivelyViewingPane = useCallback((paneKey: string): boolean => {
    if (!paneKey) return false;
    if (!isViewingSelectedPaneRef.current) return false;
    if (selectedPaneKeyRef.current !== paneKey) return false;
    if (heldUnreadPaneKeyRef.current === paneKey) return false;
    if (!isUserActivelyPresent()) return false;
    return true;
  }, [isUserActivelyPresent]);

  const syncAutoReadToServer = useCallback((paneKey: string) => {
    const now = Date.now();
    const existing = pendingReadOverridesRef.current.get(paneKey);
    if (existing && existing.unread === false && now < existing.expiresAt) {
      return;
    }
    awayUnreadPanesRef.current.delete(paneKey);
    pendingReadOverridesRef.current.set(paneKey, {
      unread: false,
      lastReadAt: now,
      expiresAt: now + 2500,
    });
    api
      .setPaneRead(paneKey, { unread: false })
      .catch(() => {
        pendingReadOverridesRef.current.delete(paneKey);
      });
  }, []);

  const applyPendingReadOverrides = useCallback(
    (incoming: MonitorSnapshot): MonitorSnapshot => {
      const activeKey = selectedPaneKeyRef.current;
      if (activeKey) {
        const activePane = findPaneInSnapshot(incoming, activeKey);
        if (activePane?.unread) {
          if (!isUserActivelyPresent()) {
            awayUnreadPanesRef.current.add(activeKey);
          } else if (
            settingsRef.current.autoMarkReadDelayMs <= 0 &&
            isActivelyViewingPane(activeKey) &&
            !awayUnreadPanesRef.current.has(activeKey)
          ) {
            syncAutoReadToServer(activeKey);
          }
        } else {
          awayUnreadPanesRef.current.delete(activeKey);
        }
      }

      const overrides = pendingReadOverridesRef.current;
      const agyOverrides = pendingAgyVariantOverridesRef.current;
      if (overrides.size === 0 && agyOverrides.size === 0) return incoming;

      const now = Date.now();
      // Prune expired overrides or ones already reflected by the server snapshot
      const serverUnreadByKey = new Map<string, boolean>();
      const serverAgyVariantByKey = new Map<string, string | null | undefined>();
      for (const ht of incoming.trees) {
        for (const s of ht.sessions) {
          for (const w of s.windows) {
            for (const p of w.panes) {
              if (overrides.has(p.key)) {
                serverUnreadByKey.set(p.key, p.unread);
              }
              if (agyOverrides.has(p.key)) {
                serverAgyVariantByKey.set(p.key, p.agyVariant ?? p.agentKind);
              }
            }
          }
        }
      }

      for (const [key, entry] of overrides.entries()) {
        const serverVal = serverUnreadByKey.get(key);
        if (now >= entry.expiresAt || serverVal === undefined || serverVal === entry.unread) {
          overrides.delete(key);
        }
      }

      for (const [key, entry] of agyOverrides.entries()) {
        const serverVariant = serverAgyVariantByKey.get(key);
        if (now >= entry.expiresAt || serverVariant === undefined || serverVariant === entry.agyVariant) {
          agyOverrides.delete(key);
        }
      }

      if (overrides.size === 0 && agyOverrides.size === 0) return incoming;

      let result: MonitorSnapshot = incoming;
      for (const [key, entry] of overrides.entries()) {
        const patched = patchPaneInSnapshot(result, key, {
          unread: entry.unread,
          lastReadAt: entry.lastReadAt,
        });
        if (patched) result = patched;
      }
      for (const [key, entry] of agyOverrides.entries()) {
        const patched = patchPaneInSnapshot(result, key, {
          agyVariant: entry.agyVariant,
          agentKind: entry.agentKind,
        });
        if (patched) result = patched;
      }
      return result;
    },
    [isActivelyViewingPane, isUserActivelyPresent, syncAutoReadToServer],
  );

  const scheduleToastDismiss = useCallback((id: string) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      deferredToastIdsRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 7500);
    toastTimersRef.current.set(id, timer);
  }, []);

  const dismissToast = useCallback((id: string) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      toastTimersRef.current.delete(id);
    }
    deferredToastIdsRef.current.delete(id);
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pauseToastDismiss = useCallback((id: string) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      toastTimersRef.current.delete(id);
    }
  }, []);

  const resumeToastDismiss = useCallback(
    (id: string) => {
      if (deferredToastIdsRef.current.has(id)) return;
      if (!isUserActivelyPresent()) {
        deferredToastIdsRef.current.add(id);
        return;
      }
      scheduleToastDismiss(id);
    },
    [isUserActivelyPresent, scheduleToastDismiss],
  );

  const pushToast = useCallback(
    (toast: Omit<ToastNotification, 'id' | 'timestamp'>) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const next: ToastNotification = {
        ...toast,
        id,
        timestamp: Date.now(),
      };
      setToasts((prev) => {
        const merged = [next, ...prev];
        for (const dropped of merged.slice(4)) {
          const timer = toastTimersRef.current.get(dropped.id);
          if (timer !== undefined) {
            window.clearTimeout(timer);
            toastTimersRef.current.delete(dropped.id);
          }
          deferredToastIdsRef.current.delete(dropped.id);
        }
        return merged.slice(0, 4);
      });
      // Hold toast dismissal while the tab is hidden, unfocused, or idle so completion alerts
      // don't vanish before the user returns and interacts with the page.
      if (!isUserActivelyPresent()) {
        deferredToastIdsRef.current.add(id);
      } else {
        scheduleToastDismiss(id);
      }
    },
    [isUserActivelyPresent, scheduleToastDismiss],
  );

  useEffect(() => {
    userActivityTracker.ensureBrowserListeners();
    const onActiveForToasts = () => {
      if (isUserActivelyPresent() && deferredToastIdsRef.current.size > 0) {
        for (const id of deferredToastIdsRef.current) {
          scheduleToastDismiss(id);
        }
        deferredToastIdsRef.current.clear();
      }
    };
    const unsubActivity = userActivityTracker.subscribe(onActiveForToasts);
    document.addEventListener('visibilitychange', onActiveForToasts);
    window.addEventListener('focus', onActiveForToasts);
    return () => {
      unsubActivity();
      document.removeEventListener('visibilitychange', onActiveForToasts);
      window.removeEventListener('focus', onActiveForToasts);
      for (const timer of toastTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      toastTimersRef.current.clear();
      deferredToastIdsRef.current.clear();
    };
  }, [isUserActivelyPresent, scheduleToastDismiss]);

  const sendWs = useCallback((msg: ClientEventMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // ignore send errors during socket teardown
      }
    }
  }, []);

  const handlePaneEvent = useCallback(
    (event: 'completed' | 'needs_attention' | 'running' | 'removed', pane: PaneInfo) => {
      if (event !== 'completed' && event !== 'needs_attention') return;
      if (pane.archived) return;

      if (
        event === 'completed' &&
        selectedPaneKeyRef.current === pane.key &&
        !isUserActivelyPresent()
      ) {
        awayUnreadPanesRef.current.add(pane.key);
      }

      // Never nag the user with duplicate toasts/chimes or unread badges for the pane
      // they are already actively viewing in a focused window with recent user activity.
      if (isActivelyViewingPane(pane.key) && !awayUnreadPanesRef.current.has(pane.key)) {
        if (event === 'completed' && settingsRef.current.autoMarkReadDelayMs <= 0) {
          const readAt = Date.now();
          syncAutoReadToServer(pane.key);
          setSnapshot((prev) =>
            patchPaneInSnapshot(prev, pane.key, {
              unread: false,
              lastReadAt: readAt,
            }),
          );
        }
        return;
      }

      const dedupKey = `${pane.key}:${event}`;
      const completedStampKey =
        event === 'completed' && pane.lastCompletedAt !== null
          ? `${pane.key}:completed:${pane.lastCompletedAt}`
          : null;
      const now = Date.now();
      const last = recentEventDedupRef.current.get(dedupKey) ?? 0;
      if (now - last < 3500) return;
      if (completedStampKey) {
        const lastStamp = recentEventDedupRef.current.get(completedStampKey) ?? 0;
        if (now - lastStamp < 60_000) return;
      }
      if (recentEventDedupRef.current.size > 160) {
        for (const [k, ts] of recentEventDedupRef.current.entries()) {
          if (now - ts > 60_000) recentEventDedupRef.current.delete(k);
        }
      }
      recentEventDedupRef.current.set(dedupKey, now);
      if (completedStampKey) {
        recentEventDedupRef.current.set(completedStampKey, now);
      }

      const currentSettings = settingsRef.current;
      const paneTitle = getPaneDisplayTitle(pane);
      const subtitle = `${localizeHostName(pane.hostName, pane.hostId === 'local')} · ${pane.target}`;
      const preview =
        event === 'needs_attention'
          ? localizeServerText(pane.latestReply?.promptHint || pane.statusReason || pane.latestReply?.preview) ||
            tGlobal('store.waitingAction')
          : localizeServerText(pane.latestReply?.preview) || tGlobal('store.replyCompleted');

      if (currentSettings.soundEnabled) {
        if (event === 'needs_attention') {
          playAttentionChime();
        } else {
          playCompletedChime();
        }
      }

      pushToast({
        kind: event,
        title: paneTitle,
        subtitle,
        preview,
        paneKey: pane.key,
      });

      if (
        currentSettings.browserNotificationsEnabled &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted' &&
        (!isUserActivelyPresent() || selectedPaneKeyRef.current !== pane.key)
      ) {
        try {
          const notif = new Notification(
            event === 'needs_attention'
              ? tGlobal('store.notifAttention', { title: paneTitle })
              : tGlobal('store.notifCompleted', { title: paneTitle }),
            {
              body: `${subtitle}\n${preview.slice(0, 140)}`,
              tag: `am-${pane.key}`,
              icon: '/icon.svg',
            },
          );
          notif.onclick = () => {
            window.focus();
            onJumpToPaneRef.current(pane.key);
            notif.close();
          };
        } catch {
          // ignore notification API errors
        }
      }
    },
    [isActivelyViewingPane, isUserActivelyPresent, pushToast, syncAutoReadToServer],
  );

  // Main WebSocket lifecycle with protocol v2 incremental delta sync, visibility throttling, and reconnect catch-up
  useEffect(() => {
    if (!enabled) {
      setWsState('disconnected');
      setSnapshot(null);
      setCaptures({});
      normalizedRef.current = null;
      syncEpochRef.current = null;
      syncSeqRef.current = 0;
      if (wasEnabledRef.current) {
        wasEnabledRef.current = false;
        clearMonitorSyncCache();
      }
      return;
    }
    wasEnabledRef.current = true;

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let httpFallbackTimer: number | null = null;
    let cacheWriteTimer: number | null = null;
    let receivedInitialWsState = false;
    let attempt = 0;

    // Hydrate warm-reload baseline from sessionStorage so page reloads resume via tiny `sync_ok` / `snapshot_delta`
    if (!normalizedRef.current) {
      const cached = readCachedWsSync();
      if (cached) {
        syncEpochRef.current = cached.epoch;
        syncSeqRef.current = cached.seq;
        normalizedRef.current = cached.state;
        setSnapshot((prev) => prev ?? applyPendingReadOverrides(materializeSnapshot(cached.state)));
      }
    }

    const scheduleCachePersist = () => {
      if (cacheWriteTimer !== null) return;
      cacheWriteTimer = window.setTimeout(() => {
        cacheWriteTimer = null;
        writeCachedWsSync(syncEpochRef.current, syncSeqRef.current, normalizedRef.current);
      }, 2500);
    };

    const persistCacheNow = () => {
      if (cacheWriteTimer !== null) {
        window.clearTimeout(cacheWriteTimer);
        cacheWriteTimer = null;
      }
      writeCachedWsSync(syncEpochRef.current, syncSeqRef.current, normalizedRef.current);
    };

    // Only fall back to HTTP `/api/state` if WS hasn't delivered initial `snapshot_init` within 1.2s
    // (eliminates duplicate 587 KB bootstrap fetch on every page load).
    httpFallbackTimer = window.setTimeout(() => {
      httpFallbackTimer = null;
      if (cancelled || receivedInitialWsState) return;
      api
        .getState()
        .then((data) => {
          if (!cancelled && !receivedInitialWsState) {
            normalizedRef.current = normalizeSnapshot(data);
            setSnapshot((prev) => prev ?? applyPendingReadOverrides(data));
          }
        })
        .catch(() => {
          // WS will deliver snapshot once connected
        });
    }, 1200);

    const cancelHttpFallback = () => {
      if (httpFallbackTimer !== null) {
        window.clearTimeout(httpFallbackTimer);
        httpFallbackTimer = null;
      }
    };

    const connect = () => {
      if (cancelled) return;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      setWsState('connecting');

      const params = new URLSearchParams({ protocol: '2' });
      if (syncEpochRef.current && syncSeqRef.current > 0 && normalizedRef.current) {
        params.set('epoch', syncEpochRef.current);
        params.set('sinceSeq', String(syncSeqRef.current));
      }

      const ws = new WebSocket(buildWsUrl(`/ws/events?${params.toString()}`));
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled || wsRef.current !== ws) {
          ws.close();
          return;
        }
        attempt = 0;
        setWsState('connected');

        if (focusedPaneRef.current) {
          sendWs({ type: 'focus_pane', paneKey: focusedPaneRef.current });
        }

        const sub = subscribedRef.current;
        if (sub.paneKey) {
          sendWs({ type: 'subscribe_pane', paneKey: sub.paneKey, lines: sub.lines });
        }

        if (typeof document !== 'undefined' && document.hidden) {
          sendWs({ type: 'visibility', hidden: true });
        }

        if (pingTimer) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN && (typeof document === 'undefined' || !document.hidden)) {
            ws.send(JSON.stringify({ type: 'ping' } satisfies ClientEventMessage));
          }
        }, 25000);
      };

      const isWorkingPane = (p: PaneInfo) =>
        p.status === 'running' || p.status === 'monitoring' || Boolean(p.goalProgress?.active);

      const emitCatchupEvents = (
        prevNorm: NormalizedSnapshot,
        nextNorm: NormalizedSnapshot,
        manualUnreadKeys: Set<string>,
      ) => {
        const now = Date.now();
        for (const nextPane of Object.values(nextNorm.panes)) {
          if (nextPane.archived) continue;
          const prevPane = prevNorm.panes[nextPane.key];
          if (prevPane === nextPane) continue;

          if (nextPane.status === 'needs_attention' && prevPane?.status !== 'needs_attention') {
            handlePaneEvent('needs_attention', nextPane);
            continue;
          }

          if (
            !isWorkingPane(nextPane) &&
            nextPane.unread &&
            (nextPane.status === 'completed' || nextPane.lastCompletedAt !== null)
          ) {
            if (manualUnreadKeys.has(nextPane.key)) {
              continue;
            }
            const newlyUnread = !prevPane || !prevPane.unread || isWorkingPane(prevPane);
            const completedAdvanced =
              nextPane.lastCompletedAt !== null &&
              nextPane.lastCompletedAt !== (prevPane?.lastCompletedAt ?? null);
            const isRecent =
              nextPane.lastCompletedAt !== null && now - nextPane.lastCompletedAt <= 5 * 60 * 1000;
            if ((newlyUnread || completedAdvanced) && isRecent) {
              handlePaneEvent('completed', nextPane);
            }
          }
        }
      };

      const snapshotManualUnreadKeys = () => {
        const keys = new Set<string>();
        for (const [k, entry] of pendingReadOverridesRef.current.entries()) {
          if (entry.unread === true) keys.add(k);
        }
        return keys;
      };

      ws.onmessage = (evt) => {
        if (cancelled || wsRef.current !== ws) return;
        let msg: ServerEventMessage;
        try {
          msg = JSON.parse(String(evt.data)) as ServerEventMessage;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'snapshot_init': {
            const wasConnectedBefore = receivedInitialWsState;
            const prevNorm = normalizedRef.current;
            const manualUnreadKeys = snapshotManualUnreadKeys();
            receivedInitialWsState = true;
            cancelHttpFallback();
            syncEpochRef.current = msg.epoch;
            syncSeqRef.current = msg.seq;
            normalizedRef.current = msg.state;
            setSnapshot(applyPendingReadOverrides(materializeSnapshot(msg.state)));
            if (wasConnectedBefore && prevNorm) {
              emitCatchupEvents(prevNorm, msg.state, manualUnreadKeys);
            }
            persistCacheNow();
            break;
          }
          case 'snapshot_delta': {
            receivedInitialWsState = true;
            cancelHttpFallback();
            const currentNorm = normalizedRef.current;
            if (!currentNorm || (syncEpochRef.current && msg.epoch !== syncEpochRef.current)) {
              sendWs({ type: 'resync' });
              break;
            }
            const applied = applySnapshotDelta(currentNorm, syncSeqRef.current, msg.delta);
            if (!applied.ok) {
              sendWs({
                type: 'resync',
                epoch: syncEpochRef.current ?? undefined,
                sinceSeq: syncSeqRef.current,
              });
              break;
            }
            const manualUnreadKeys = snapshotManualUnreadKeys();
            syncEpochRef.current = msg.epoch;
            syncSeqRef.current = applied.seq;
            normalizedRef.current = applied.state;
            setSnapshot(applyPendingReadOverrides(materializeSnapshot(applied.state)));
            emitCatchupEvents(currentNorm, applied.state, manualUnreadKeys);
            scheduleCachePersist();
            break;
          }
          case 'sync_ok': {
            receivedInitialWsState = true;
            cancelHttpFallback();
            syncEpochRef.current = msg.epoch;
            syncSeqRef.current = msg.seq;
            break;
          }
          case 'snapshot': {
            receivedInitialWsState = true;
            cancelHttpFallback();
            normalizedRef.current = normalizeSnapshot(msg.data);
            setSnapshot(applyPendingReadOverrides(msg.data));
            break;
          }
          case 'host_status':
            setSnapshot((prev) => patchHostInSnapshot(prev, msg.host));
            break;
          case 'pane_capture':
            setCaptures((prev) => ({
              ...prev,
              [msg.paneKey]: {
                paneKey: msg.paneKey,
                ansi: msg.ansi,
                plain: msg.plain,
                width: msg.width,
                height: msg.height,
                capturedAt: msg.capturedAt,
              },
            }));
            break;
          case 'pane_event':
            handlePaneEvent(msg.event, msg.pane);
            break;
          case 'pong':
            break;
        }
      };

      ws.onclose = () => {
        if (pingTimer) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (cancelled) return;
        setWsState('disconnected');
        attempt += 1;
        // Back off gently longer when tab is hidden so backgrounded mobile browsers don't churn
        const hiddenFactor = typeof document !== 'undefined' && document.hidden ? 2 : 1;
        const delay = Math.min(
          15000,
          Math.round(1000 * Math.pow(1.45, Math.min(attempt, 8)) * hiddenFactor),
        );
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        // onclose will trigger reconnection
      };
    };

    const onVisibilityChange = () => {
      if (cancelled) return;
      const hidden = typeof document !== 'undefined' && document.hidden;
      const ws = wsRef.current;
      if (hidden) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWs({ type: 'visibility', hidden: true });
        }
      } else {
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWs({
            type: 'visibility',
            hidden: false,
            epoch: syncEpochRef.current ?? undefined,
            sinceSeq: syncSeqRef.current,
          });
        } else if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
          attempt = 0;
          connect();
        }
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', persistCacheNow);
    connect();

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', persistCacheNow);
      if (cacheWriteTimer !== null) {
        window.clearTimeout(cacheWriteTimer);
        cacheWriteTimer = null;
      }
      cancelHttpFallback();
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (pingTimer) window.clearInterval(pingTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [applyPendingReadOverrides, enabled, handlePaneEvent, sendWs]);

  const focusPane = useCallback(
    (paneKey: string | null) => {
      focusedPaneRef.current = paneKey;
      sendWs({ type: 'focus_pane', paneKey });
    },
    [sendWs],
  );

  const subscribePane = useCallback(
    (paneKey: string | null, lines = 350) => {
      subscribedRef.current = { paneKey, lines };
      sendWs({ type: 'subscribe_pane', paneKey, lines });

      if (paneKey) {
        api
          .capturePane(paneKey, lines)
          .then((cap) => {
            setCaptures((prev) => ({ ...prev, [paneKey]: cap }));
          })
          .catch(() => {
            // WS stream will populate capture on next tick
          });
      }
    },
    [sendWs],
  );

  const refreshCapture = useCallback(async (paneKey: string, lines = 350) => {
    try {
      const cap = await api.capturePane(paneKey, lines);
      setCaptures((prev) => ({ ...prev, [paneKey]: cap }));
    } catch {
      // ignore transient errors
    }
  }, []);

  const requestSnapshot = useCallback(async () => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWs({
        type: 'resync',
        epoch: syncEpochRef.current ?? undefined,
        sinceSeq: syncSeqRef.current,
      });
      return;
    }
    try {
      const data = await api.getState();
      normalizedRef.current = normalizeSnapshot(data);
      setSnapshot(applyPendingReadOverrides(data));
    } catch {
      // ignore
    }
  }, [applyPendingReadOverrides, sendWs]);

  const setPaneRead = useCallback(
    async (paneKey: string, unread: boolean) => {
      const now = Date.now();
      const existing = pendingReadOverridesRef.current.get(paneKey);
      if (existing && existing.unread === unread && now < existing.expiresAt) {
        return;
      }
      const lastReadAt = unread ? null : now;
      if (!unread) {
        awayUnreadPanesRef.current.delete(paneKey);
      }
      pendingReadOverridesRef.current.set(paneKey, {
        unread,
        lastReadAt,
        expiresAt: now + 2500,
      });
      setSnapshot((prev) =>
        patchPaneInSnapshot(prev, paneKey, {
          unread,
          lastReadAt,
        }),
      );
      try {
        await api.setPaneRead(paneKey, { unread });
      } catch (err) {
        pendingReadOverridesRef.current.delete(paneKey);
        pushToast({
          kind: 'error',
          title: tGlobal('store.updateReadFailed'),
          preview: err instanceof Error ? err.message : tGlobal('common.networkError'),
        });
        void requestSnapshot();
      }
    },
    [pushToast, requestSnapshot],
  );

  const setPanePin = useCallback(
    async (paneKey: string, pinned: boolean) => {
      setSnapshot((prev) =>
        patchPaneInSnapshot(
          prev,
          paneKey,
          pinned ? { pinned, archived: false, archiveReason: null, archivedAt: null } : { pinned },
        ),
      );
      try {
        await api.setPanePin(paneKey, { pinned });
      } catch (err) {
        pushToast({
          kind: 'error',
          title: tGlobal('store.updatePinFailed'),
          preview: err instanceof Error ? err.message : tGlobal('common.networkError'),
        });
        void requestSnapshot();
      }
    },
    [pushToast, requestSnapshot],
  );

  const setPaneArchived = useCallback(
    async (paneKey: string, archived: boolean): Promise<boolean> => {
      const now = Date.now();
      setSnapshot((prev) =>
        patchPaneInSnapshot(
          prev,
          paneKey,
          archived
            ? {
                archived: true,
                archiveReason: 'manual',
                archivedAt: now,
                pinned: false,
                unread: false,
                lastReadAt: now,
              }
            : {
                archived: false,
                archiveReason: null,
                archivedAt: null,
              },
        ),
      );
      try {
        await api.setPaneArchived(paneKey, archived);
        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          void requestSnapshot();
        }
        return true;
      } catch (err) {
        pushToast({
          kind: 'error',
          title: tGlobal('archive.updateFailed'),
          preview: err instanceof Error ? err.message : tGlobal('common.networkError'),
        });
        void requestSnapshot();
        return false;
      }
    },
    [pushToast, requestSnapshot],
  );

  const archiveStalePanes = useCallback(
    async (req: ArchiveStaleRequest): Promise<ArchiveStaleResponse> => {
      const res = await api.archiveStalePanes(req);
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        await requestSnapshot();
      }
      return res;
    },
    [requestSnapshot],
  );

  const updatePaneAlias = useCallback(
    async (paneKey: string, customAlias: string | null) => {
      const clean = customAlias && customAlias.trim() ? customAlias.trim() : null;
      setSnapshot((prev) => patchPaneInSnapshot(prev, paneKey, { customAlias: clean }));
      try {
        await api.updatePaneMeta(paneKey, { customAlias: clean });
      } catch (err) {
        pushToast({
          kind: 'error',
          title: tGlobal('store.updateAliasFailed'),
          preview: err instanceof Error ? err.message : tGlobal('common.networkError'),
        });
        void requestSnapshot();
      }
    },
    [pushToast, requestSnapshot],
  );

  const markAllRead = useCallback(
    async (hostId?: string) => {
      try {
        await api.markAllRead(hostId ? { hostId } : {});
        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          await requestSnapshot();
        }
      } catch (err) {
        pushToast({
          kind: 'error',
          title: tGlobal('store.markAllReadFailed'),
          preview: err instanceof Error ? err.message : tGlobal('common.networkError'),
        });
      }
    },
    [pushToast, requestSnapshot],
  );

  const killPane = useCallback(
    async (paneKey: string) => {
      await api.killPane(paneKey);
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        await requestSnapshot();
      }
    },
    [requestSnapshot],
  );

  const applyPaneAgySwitch = useCallback(
    (result: SwitchAgyResponse) => {
      const nextKind: AgentKind =
        result.toVariant === 'agy' ||
        result.toVariant === 'agy2' ||
        result.toVariant === 'agy3'
          ? result.toVariant
          : 'agy';
      pendingAgyVariantOverridesRef.current.set(result.paneKey, {
        agyVariant: result.toVariant,
        agentKind: nextKind,
        expiresAt: Date.now() + 6000,
      });
      const patch: Partial<PaneInfo> = result.pane
        ? {
            ...result.pane,
            agentKind: isAgyAgentKind(result.pane.agentKind) ? nextKind : result.pane.agentKind,
            agyVariant: result.toVariant,
          }
        : {
            agentKind: nextKind,
            agyVariant: result.toVariant,
            ...(result.conversationId ? { conversationId: result.conversationId } : {}),
          };
      setSnapshot((prev) => patchPaneInSnapshot(prev, result.paneKey, patch));
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        void requestSnapshot();
      }
    },
    [requestSnapshot],
  );

  return {
    snapshot,
    captures,
    wsState,
    toasts,
    dismissToast,
    pauseToastDismiss,
    resumeToastDismiss,
    pushToast,
    focusPane,
    subscribePane,
    refreshCapture,
    requestSnapshot,
    setPaneRead,
    setPanePin,
    setPaneArchived,
    archiveStalePanes,
    updatePaneAlias,
    markAllRead,
    killPane,
    applyPaneAgySwitch,
  };
}

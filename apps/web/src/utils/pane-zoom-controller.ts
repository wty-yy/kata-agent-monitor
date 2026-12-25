import { api } from './api';

export type TmuxWindowSizeRestoreMode = 'latest' | 'largest' | 'smallest' | 'manual' | 'unset';

export interface PaneZoomApi {
  toggleZoomPane(
    paneKey: string,
    zoomed?: boolean,
    opts?: { keepalive?: boolean },
  ): Promise<{ ok: boolean; changed?: boolean; zoomed?: boolean }>;
  resizePaneWindow(
    paneKey: string,
    body: {
      cols: number;
      rows: number;
      restoreWindowSize?: TmuxWindowSizeRestoreMode;
    },
    opts?: { keepalive?: boolean },
  ): Promise<{
    ok: boolean;
    width: number;
    height: number;
    prevWidth: number;
    prevHeight: number;
    prevWindowSize: string;
  }>;
}

export interface ExternalWindowRestoreRecord {
  paneKey: string;
  origCols: number;
  origRows: number;
  origWindowSize: string;
  widenedCols: number;
  widenedRows: number;
}

export interface EnsureAutoZoomResult {
  status: 'zoomed' | 'unzoomed' | 'superseded' | 'error';
  changed: boolean;
  zoomed: boolean;
  error?: unknown;
}

export interface EnsureExternalWidenResult {
  status: 'widened' | 'already_fits' | 'superseded' | 'error';
  record: ExternalWindowRestoreRecord | null;
  error?: unknown;
}

export interface AutoZoomRecoveryState {
  paneKey: string;
  attempts: number;
  exhausted: boolean;
  lastAttemptAt: number;
  lastZoomConfirmedAt: number;
  sawZoomed: boolean;
}

export interface AutoZoomRecoveryInput {
  now: number;
  paneKey: string;
  isAutoZoomEligible: boolean;
  isThisPaneZoomed: boolean;
  isManuallyUnzoomed: boolean;
  isDocumentVisible: boolean;
  isWindowBusy: boolean;
  restoredByPageHide: boolean;
  resumeTriggered: boolean;
  droppedFromZoomed: boolean;
  state: AutoZoomRecoveryState;
  graceMs?: number;
  retryBaseCooldownMs?: number;
  maxAttempts?: number;
}

export type AutoZoomRecoveryDecision =
  | { action: 'none'; nextState: AutoZoomRecoveryState }
  | { action: 'wait'; delayMs: number; nextState: AutoZoomRecoveryState }
  | { action: 'zoom_now'; nextState: AutoZoomRecoveryState };

export const DEFAULT_AUTO_ZOOM_GRACE_MS = 2500;
export const DEFAULT_AUTO_ZOOM_RETRY_COOLDOWN_MS = 1500;
export const DEFAULT_AUTO_ZOOM_MAX_RECOVERY_ATTEMPTS = 3;

export function createInitialAutoZoomRecoveryState(paneKey: string): AutoZoomRecoveryState {
  return {
    paneKey,
    attempts: 0,
    exhausted: false,
    lastAttemptAt: 0,
    lastZoomConfirmedAt: 0,
    sawZoomed: false,
  };
}

/**
 * Pure decision state machine for recovering lost auto-zoom while a pane is open and visible:
 * - Immediately re-zooms on `pagehide -> pageshow`, tab `hidden -> visible`, or live `zoomed -> unzoomed` drop
 * - Never fights an explicit user click on `缩小` (`isManuallyUnzoomed`)
 * - Never acts while the browser tab is hidden (`!isDocumentVisible`)
 * - Waits through the post-zoom snapshot grace period before retrying, with bounded cooldown & attempt cap
 */
export function evaluateAutoZoomRecovery(
  input: AutoZoomRecoveryInput,
): AutoZoomRecoveryDecision {
  const graceMs = input.graceMs ?? DEFAULT_AUTO_ZOOM_GRACE_MS;
  const retryBaseCooldownMs = input.retryBaseCooldownMs ?? DEFAULT_AUTO_ZOOM_RETRY_COOLDOWN_MS;
  const maxAttempts = input.maxAttempts ?? DEFAULT_AUTO_ZOOM_MAX_RECOVERY_ATTEMPTS;

  const nextState: AutoZoomRecoveryState =
    input.state.paneKey === input.paneKey
      ? { ...input.state }
      : createInitialAutoZoomRecoveryState(input.paneKey);

  if (input.resumeTriggered) {
    nextState.attempts = 0;
    nextState.exhausted = false;
  }

  if (!input.isAutoZoomEligible || input.isManuallyUnzoomed || !input.isDocumentVisible) {
    return { action: 'none', nextState };
  }

  if (input.isThisPaneZoomed && !input.restoredByPageHide) {
    nextState.attempts = 0;
    nextState.exhausted = false;
    nextState.sawZoomed = true;
    return { action: 'none', nextState };
  }

  if (nextState.exhausted || nextState.attempts >= maxAttempts) {
    return { action: 'none', nextState };
  }

  if (input.isWindowBusy) {
    return { action: 'none', nextState };
  }

  const recentlyConfirmedAwaitingSnapshot =
    !input.restoredByPageHide &&
    !input.droppedFromZoomed &&
    !nextState.sawZoomed &&
    nextState.lastZoomConfirmedAt > 0 &&
    input.now - nextState.lastZoomConfirmedAt < graceMs;

  if (
    input.restoredByPageHide ||
    input.droppedFromZoomed ||
    (input.resumeTriggered && !recentlyConfirmedAwaitingSnapshot)
  ) {
    if (nextState.attempts === 0) {
      return { action: 'zoom_now', nextState };
    }
    const cooldownMs = retryBaseCooldownMs * nextState.attempts;
    const waitMs = cooldownMs - (input.now - nextState.lastAttemptAt);
    if (waitMs > 0) {
      return { action: 'wait', delayMs: waitMs, nextState };
    }
    return { action: 'zoom_now', nextState };
  }

  if (nextState.lastZoomConfirmedAt > 0) {
    const waitWindow =
      nextState.attempts === 0
        ? graceMs
        : Math.max(graceMs, retryBaseCooldownMs * (nextState.attempts + 1));
    const remainingMs = waitWindow - (input.now - nextState.lastZoomConfirmedAt);
    if (remainingMs > 0) {
      return { action: 'wait', delayMs: remainingMs, nextState };
    }
    return { action: 'zoom_now', nextState };
  }

  if (nextState.lastAttemptAt === 0) {
    return { action: 'zoom_now', nextState };
  }

  const cooldownMs = retryBaseCooldownMs * Math.max(1, nextState.attempts);
  const waitMs = cooldownMs - (input.now - nextState.lastAttemptAt);
  if (waitMs > 0) {
    return { action: 'wait', delayMs: waitMs, nextState };
  }
  return { action: 'zoom_now', nextState };
}

function normalizeRestoreWindowSize(origWindowSize: string): TmuxWindowSizeRestoreMode {
  if (
    origWindowSize === 'latest' ||
    origWindowSize === 'largest' ||
    origWindowSize === 'smallest' ||
    origWindowSize === 'manual'
  ) {
    return origWindowSize;
  }
  return 'unset';
}

export function createPaneZoomController(zoomApi: PaneZoomApi) {
  let nextOwnerId = 0;

  // ---- Multi-pane auto-zoom state (serialized strictly per tmux windowKey) ----
  const zoomQueues = new Map<string, Promise<void>>();
  const zoomInFlightCount = new Map<string, number>();
  const zoomIntentSeq = new Map<string, number>();
  const zoomWindowOwner = new Map<string, number>();
  const ownerActiveWindow = new Map<number, string>();
  const ownedAutoZoomPaneByWindow = new Map<string, string>();
  const pageHideRestoredWindows = new Set<string>();

  // ---- External single-pane auto-widen state (serialized strictly per paneKey) ----
  const widenQueues = new Map<string, Promise<void>>();
  const widenInFlightCount = new Map<string, number>();
  const widenIntentSeq = new Map<string, number>();
  const widenPaneOwner = new Map<string, number>();
  const ownerActiveWidenPane = new Map<number, string>();
  const widenedRecordByPane = new Map<string, ExternalWindowRestoreRecord>();
  const pageHideRestoredWidenPanes = new Set<string>();

  const bumpZoomIntent = (windowKey: string): number => {
    const next = (zoomIntentSeq.get(windowKey) ?? 0) + 1;
    zoomIntentSeq.set(windowKey, next);
    return next;
  };

  const bumpWidenIntent = (paneKey: string): number => {
    const next = (widenIntentSeq.get(paneKey) ?? 0) + 1;
    widenIntentSeq.set(paneKey, next);
    return next;
  };

  const enqueueZoom = <T,>(windowKey: string, task: () => Promise<T>): Promise<T> => {
    const prev = zoomQueues.get(windowKey) ?? Promise.resolve();
    zoomInFlightCount.set(windowKey, (zoomInFlightCount.get(windowKey) ?? 0) + 1);

    const run = prev
      .catch(() => {})
      .then(() => task())
      .finally(() => {
        const remaining = (zoomInFlightCount.get(windowKey) ?? 1) - 1;
        if (remaining <= 0) {
          zoomInFlightCount.delete(windowKey);
        } else {
          zoomInFlightCount.set(windowKey, remaining);
        }
      });

    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    zoomQueues.set(windowKey, tail);
    void tail.finally(() => {
      if (zoomQueues.get(windowKey) === tail) {
        zoomQueues.delete(windowKey);
      }
    });

    return run;
  };

  const enqueueWiden = <T,>(paneKey: string, task: () => Promise<T>): Promise<T> => {
    const prev = widenQueues.get(paneKey) ?? Promise.resolve();
    widenInFlightCount.set(paneKey, (widenInFlightCount.get(paneKey) ?? 0) + 1);

    const run = prev
      .catch(() => {})
      .then(() => task())
      .finally(() => {
        const remaining = (widenInFlightCount.get(paneKey) ?? 1) - 1;
        if (remaining <= 0) {
          widenInFlightCount.delete(paneKey);
        } else {
          widenInFlightCount.set(paneKey, remaining);
        }
      });

    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    widenQueues.set(paneKey, tail);
    void tail.finally(() => {
      if (widenQueues.get(paneKey) === tail) {
        widenQueues.delete(paneKey);
      }
    });

    return run;
  };

  const releaseAutoZoomWindow = (
    windowKey: string,
    opts?: { ownerId?: number; keepalive?: boolean },
  ): Promise<void> => {
    const ownerId = opts?.ownerId;
    if (ownerId !== undefined) {
      if (ownerActiveWindow.get(ownerId) === windowKey) {
        ownerActiveWindow.delete(ownerId);
      }
      const currentOwner = zoomWindowOwner.get(windowKey);
      if (currentOwner !== undefined && currentOwner !== ownerId) {
        // A newer mounted workspace already owns this tmux window — never clobber its zoom.
        return Promise.resolve();
      }
      zoomWindowOwner.delete(windowKey);
    }

    const seq = bumpZoomIntent(windowKey);

    if (opts?.keepalive) {
      const ownedPaneKey = ownedAutoZoomPaneByWindow.get(windowKey);
      if (!ownedPaneKey) return Promise.resolve();
      ownedAutoZoomPaneByWindow.delete(windowKey);
      pageHideRestoredWindows.add(windowKey);
      return zoomApi
        .toggleZoomPane(ownedPaneKey, false, { keepalive: true })
        .then(() => undefined)
        .catch(() => undefined);
    }

    return enqueueZoom(windowKey, async () => {
      // Yield one microtask so React StrictMode double-mount or same-tick pane switches
      // reclaiming this window skip any intermediate unzoom completely.
      await Promise.resolve();
      if (zoomIntentSeq.get(windowKey) !== seq) {
        return;
      }
      const ownedPaneKey = ownedAutoZoomPaneByWindow.get(windowKey);
      if (!ownedPaneKey) {
        return;
      }
      ownedAutoZoomPaneByWindow.delete(windowKey);
      await zoomApi.toggleZoomPane(ownedPaneKey, false).catch(() => {});
    });
  };

  const ensureAutoZoom = (params: {
    ownerId: number;
    paneKey: string;
    windowKey: string;
  }): Promise<EnsureAutoZoomResult> => {
    const { ownerId, paneKey, windowKey } = params;
    const prevWin = ownerActiveWindow.get(ownerId);
    if (prevWin && prevWin !== windowKey) {
      void releaseAutoZoomWindow(prevWin, { ownerId, keepalive: false });
    }
    ownerActiveWindow.set(ownerId, windowKey);
    zoomWindowOwner.set(windowKey, ownerId);
    pageHideRestoredWindows.delete(windowKey);

    const seq = bumpZoomIntent(windowKey);

    return enqueueZoom(windowKey, async (): Promise<EnsureAutoZoomResult> => {
      if (zoomIntentSeq.get(windowKey) !== seq) {
        return { status: 'superseded', changed: false, zoomed: false };
      }

      try {
        const res = await zoomApi.toggleZoomPane(paneKey, true);
        const didChange = Boolean(res?.changed);
        const isZoomed = res?.zoomed !== false;

        if (isZoomed && (ownedAutoZoomPaneByWindow.has(windowKey) || didChange)) {
          ownedAutoZoomPaneByWindow.set(windowKey, paneKey);
        } else if (!isZoomed) {
          ownedAutoZoomPaneByWindow.delete(windowKey);
        }

        if (zoomIntentSeq.get(windowKey) !== seq) {
          // Do NOT fire an out-of-band unzoom here: whatever superseded us already queued
          // its own authoritative operation directly behind us in `zoomQueues`.
          return { status: 'superseded', changed: didChange, zoomed: isZoomed };
        }

        return {
          status: isZoomed ? 'zoomed' : 'unzoomed',
          changed: didChange,
          zoomed: isZoomed,
        };
      } catch (err) {
        return {
          status: 'error',
          changed: false,
          zoomed: false,
          error: err,
        };
      }
    });
  };

  const manualUnzoom = (params: {
    ownerId: number;
    paneKey: string;
    windowKey: string;
  }): Promise<{ changed: boolean; zoomed: boolean }> => {
    const { ownerId, paneKey, windowKey } = params;
    ownerActiveWindow.set(ownerId, windowKey);
    zoomWindowOwner.set(windowKey, ownerId);
    pageHideRestoredWindows.delete(windowKey);
    const seq = bumpZoomIntent(windowKey);

    return enqueueZoom(windowKey, async () => {
      if (zoomIntentSeq.get(windowKey) !== seq) {
        return { changed: false, zoomed: false };
      }
      const prevOwned = ownedAutoZoomPaneByWindow.get(windowKey);
      ownedAutoZoomPaneByWindow.delete(windowKey);
      try {
        const res = await zoomApi.toggleZoomPane(paneKey, false);
        return { changed: Boolean(res?.changed), zoomed: Boolean(res?.zoomed) };
      } catch (err) {
        if (prevOwned && zoomIntentSeq.get(windowKey) === seq) {
          ownedAutoZoomPaneByWindow.set(windowKey, prevOwned);
        }
        throw err;
      }
    });
  };

  const manualZoom = (params: {
    ownerId: number;
    paneKey: string;
    windowKey: string;
    trackAutoRestore: boolean;
  }): Promise<{ changed: boolean; zoomed: boolean }> => {
    const { ownerId, paneKey, windowKey, trackAutoRestore } = params;
    const prevWin = ownerActiveWindow.get(ownerId);
    if (prevWin && prevWin !== windowKey) {
      void releaseAutoZoomWindow(prevWin, { ownerId, keepalive: false });
    }
    ownerActiveWindow.set(ownerId, windowKey);
    zoomWindowOwner.set(windowKey, ownerId);
    pageHideRestoredWindows.delete(windowKey);
    const seq = bumpZoomIntent(windowKey);

    return enqueueZoom(windowKey, async () => {
      if (zoomIntentSeq.get(windowKey) !== seq) {
        return { changed: false, zoomed: false };
      }
      const res = await zoomApi.toggleZoomPane(paneKey, true);
      const didChange = Boolean(res?.changed);
      const isZoomed = res?.zoomed !== false;
      if (
        trackAutoRestore &&
        isZoomed &&
        (ownedAutoZoomPaneByWindow.has(windowKey) || didChange)
      ) {
        ownedAutoZoomPaneByWindow.set(windowKey, paneKey);
      }
      return { changed: didChange, zoomed: isZoomed };
    });
  };

  const releaseExternalWiden = (
    paneKey: string,
    opts?: { ownerId?: number; keepalive?: boolean },
  ): Promise<void> => {
    const ownerId = opts?.ownerId;
    if (ownerId !== undefined) {
      if (ownerActiveWidenPane.get(ownerId) === paneKey) {
        ownerActiveWidenPane.delete(ownerId);
      }
      const currentOwner = widenPaneOwner.get(paneKey);
      if (currentOwner !== undefined && currentOwner !== ownerId) {
        return Promise.resolve();
      }
      widenPaneOwner.delete(paneKey);
    }

    const seq = bumpWidenIntent(paneKey);

    if (opts?.keepalive) {
      const existing = widenedRecordByPane.get(paneKey);
      if (!existing) return Promise.resolve();
      widenedRecordByPane.delete(paneKey);
      pageHideRestoredWidenPanes.add(paneKey);
      return zoomApi
        .resizePaneWindow(
          existing.paneKey,
          {
            cols: existing.origCols,
            rows: existing.origRows,
            restoreWindowSize: normalizeRestoreWindowSize(existing.origWindowSize),
          },
          { keepalive: true },
        )
        .then(() => undefined)
        .catch(() => undefined);
    }

    return enqueueWiden(paneKey, async () => {
      await Promise.resolve();
      if (widenIntentSeq.get(paneKey) !== seq) {
        return;
      }
      const existing = widenedRecordByPane.get(paneKey);
      if (!existing) {
        return;
      }
      widenedRecordByPane.delete(paneKey);
      await zoomApi
        .resizePaneWindow(existing.paneKey, {
          cols: existing.origCols,
          rows: existing.origRows,
          restoreWindowSize: normalizeRestoreWindowSize(existing.origWindowSize),
        })
        .catch(() => {});
    });
  };

  const ensureExternalWiden = (params: {
    ownerId: number;
    paneKey: string;
    targetCols: number;
    targetRows: number;
    currentWidth: number;
    currentHeight: number;
    force?: boolean;
  }): Promise<EnsureExternalWidenResult> => {
    const { ownerId, paneKey, targetCols, targetRows, currentWidth, currentHeight, force = false } =
      params;
    const prevPane = ownerActiveWidenPane.get(ownerId);
    if (prevPane && prevPane !== paneKey) {
      void releaseExternalWiden(prevPane, { ownerId, keepalive: false });
    }
    ownerActiveWidenPane.set(ownerId, paneKey);
    widenPaneOwner.set(paneKey, ownerId);
    pageHideRestoredWidenPanes.delete(paneKey);

    const seq = bumpWidenIntent(paneKey);

    return enqueueWiden(paneKey, async (): Promise<EnsureExternalWidenResult> => {
      if (widenIntentSeq.get(paneKey) !== seq) {
        return { status: 'superseded', record: null };
      }

      if (!force) {
        const existing = widenedRecordByPane.get(paneKey);
        if (existing) {
          return { status: 'widened', record: existing };
        }
        const alreadyFitsOrLarger =
          currentWidth > 0 &&
          currentHeight > 0 &&
          currentWidth >= targetCols &&
          currentHeight >= targetRows;
        if (alreadyFitsOrLarger) {
          return { status: 'already_fits', record: null };
        }
      }

      try {
        const res = await zoomApi.resizePaneWindow(paneKey, {
          cols: targetCols,
          rows: targetRows,
        });
        const prevRecord = widenedRecordByPane.get(paneKey);
        const record: ExternalWindowRestoreRecord = {
          paneKey,
          origCols: prevRecord?.origCols ?? res.prevWidth,
          origRows: prevRecord?.origRows ?? res.prevHeight,
          origWindowSize: prevRecord?.origWindowSize ?? res.prevWindowSize,
          widenedCols: res.width,
          widenedRows: res.height,
        };
        widenedRecordByPane.set(paneKey, record);

        if (widenIntentSeq.get(paneKey) !== seq) {
          return { status: 'superseded', record };
        }
        return { status: 'widened', record };
      } catch (err) {
        return { status: 'error', record: null, error: err };
      }
    });
  };

  const manualToggleExternalWiden = (params: {
    ownerId: number;
    paneKey: string;
    computeTarget: () => { cols: number; rows: number };
  }): Promise<{ widened: boolean; record: ExternalWindowRestoreRecord | null }> => {
    const { ownerId, paneKey, computeTarget } = params;
    const prevPane = ownerActiveWidenPane.get(ownerId);
    if (prevPane && prevPane !== paneKey) {
      void releaseExternalWiden(prevPane, { ownerId, keepalive: false });
    }
    ownerActiveWidenPane.set(ownerId, paneKey);
    widenPaneOwner.set(paneKey, ownerId);
    pageHideRestoredWidenPanes.delete(paneKey);
    const seq = bumpWidenIntent(paneKey);

    return enqueueWiden(paneKey, async () => {
      if (widenIntentSeq.get(paneKey) !== seq) {
        const existing = widenedRecordByPane.get(paneKey) ?? null;
        return { widened: Boolean(existing), record: existing };
      }

      const existing = widenedRecordByPane.get(paneKey);
      if (existing) {
        widenedRecordByPane.delete(paneKey);
        try {
          await zoomApi.resizePaneWindow(paneKey, {
            cols: existing.origCols,
            rows: existing.origRows,
            restoreWindowSize: normalizeRestoreWindowSize(existing.origWindowSize),
          });
          return { widened: false, record: null };
        } catch (err) {
          if (widenIntentSeq.get(paneKey) === seq) {
            widenedRecordByPane.set(paneKey, existing);
          }
          throw err;
        }
      }

      const { cols, rows } = computeTarget();
      const res = await zoomApi.resizePaneWindow(paneKey, { cols, rows });
      const record: ExternalWindowRestoreRecord = {
        paneKey,
        origCols: res.prevWidth,
        origRows: res.prevHeight,
        origWindowSize: res.prevWindowSize,
        widenedCols: res.width,
        widenedRows: res.height,
      };
      widenedRecordByPane.set(paneKey, record);
      return { widened: true, record };
    });
  };

  return {
    allocateOwnerId(): number {
      nextOwnerId += 1;
      return nextOwnerId;
    },

    getOwnerActiveWindow(ownerId: number): string | null {
      return ownerActiveWindow.get(ownerId) ?? null;
    },

    getOwnerActiveWidenPane(ownerId: number): string | null {
      return ownerActiveWidenPane.get(ownerId) ?? null;
    },

    hasPendingZoomTransition(windowKey: string): boolean {
      return (zoomInFlightCount.get(windowKey) ?? 0) > 0;
    },

    hasPendingWidenTransition(paneKey: string): boolean {
      return (widenInFlightCount.get(paneKey) ?? 0) > 0;
    },

    isAutoZoomOwned(windowKey: string): boolean {
      return ownedAutoZoomPaneByWindow.has(windowKey);
    },

    getWidenedRecord(paneKey: string): ExternalWindowRestoreRecord | null {
      return widenedRecordByPane.get(paneKey) ?? null;
    },

    clearWidenedRecordIfMatches(paneKey: string): void {
      widenedRecordByPane.delete(paneKey);
    },

    consumePageHideRestoredZoom(windowKey: string): boolean {
      if (!pageHideRestoredWindows.has(windowKey)) return false;
      pageHideRestoredWindows.delete(windowKey);
      return true;
    },

    consumePageHideRestoredWiden(paneKey: string): boolean {
      if (!pageHideRestoredWidenPanes.has(paneKey)) return false;
      pageHideRestoredWidenPanes.delete(paneKey);
      return true;
    },

    ensureAutoZoom,
    releaseAutoZoomWindow,
    manualUnzoom,
    manualZoom,

    ensureExternalWiden,
    releaseExternalWiden,
    manualToggleExternalWiden,

    releaseOwnerZoom(opts: { ownerId: number; keepalive?: boolean }): Promise<void> {
      const activeWin = ownerActiveWindow.get(opts.ownerId);
      if (!activeWin) return Promise.resolve();
      return releaseAutoZoomWindow(activeWin, opts);
    },

    releaseOwnerWiden(opts: { ownerId: number; keepalive?: boolean }): Promise<void> {
      const activePane = ownerActiveWidenPane.get(opts.ownerId);
      if (!activePane) return Promise.resolve();
      return releaseExternalWiden(activePane, opts);
    },

    releaseOwner(opts: { ownerId: number; keepalive?: boolean }): Promise<void> {
      const activeWin = ownerActiveWindow.get(opts.ownerId);
      const activePane = ownerActiveWidenPane.get(opts.ownerId);
      const tasks: Promise<void>[] = [];
      if (activeWin) {
        tasks.push(releaseAutoZoomWindow(activeWin, opts));
      }
      if (activePane) {
        tasks.push(releaseExternalWiden(activePane, opts));
      }
      return tasks.length > 0 ? Promise.all(tasks).then(() => undefined) : Promise.resolve();
    },

    /** Wait for all currently queued operations (helper for deterministic tests). */
    async flushAll(): Promise<void> {
      while (zoomQueues.size > 0 || widenQueues.size > 0) {
        const pending = [...zoomQueues.values(), ...widenQueues.values()];
        if (pending.length === 0) break;
        await Promise.all(pending);
      }
    },
  };
}

export type PaneZoomController = ReturnType<typeof createPaneZoomController>;

export const paneZoomController = createPaneZoomController(api);

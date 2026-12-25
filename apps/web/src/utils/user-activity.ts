import { useEffect, useState } from 'react';

/**
 * Maximum elapsed time since the last genuine user pointer/keyboard/wheel/touch
 * interaction for this browser tab to be considered actively attended.
 * Beyond this threshold, an unattended focused desktop window will NOT silently
 * auto-mark newly completed panes as read and wipe them from `待看` on phone/other tabs.
 */
export const USER_ACTIVITY_IDLE_MS = 30_000;

/**
 * Visible countdown grace once an idle/away user returns and interacts with a
 * pane that completed while they were away, so they clearly see it before clearing.
 */
export const AWAY_RETURN_AUTO_READ_GRACE_MS = 2_500;

export const POINTER_MOVE_MIN_DISTANCE_PX = 8;
export const POINTER_MOVE_THROTTLE_MS = 400;

export interface UserActivityTrackerOptions {
  idleMs?: number;
  minPointerMovePx?: number;
  pointerMoveThrottleMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface UserActivityTracker {
  recordInteraction: (nowMs?: number) => void;
  recordPointerMove: (x: number, y: number, nowMs?: number) => void;
  isRecentlyActive: (nowMs?: number) => boolean;
  getLastActivityAt: () => number;
  subscribe: (listener: () => void) => () => void;
  ensureBrowserListeners: () => void;
  resetForTests: () => void;
}

export function createUserActivityTracker(
  options: UserActivityTrackerOptions = {},
): UserActivityTracker {
  const idleMs = options.idleMs ?? USER_ACTIVITY_IDLE_MS;
  const minPointerMovePx = options.minPointerMovePx ?? POINTER_MOVE_MIN_DISTANCE_PX;
  const pointerMoveThrottleMs = options.pointerMoveThrottleMs ?? POINTER_MOVE_THROTTLE_MS;
  const getNow = options.now ?? (() => Date.now());
  const scheduleTimer =
    options.setTimer ??
    ((fn: () => void, ms: number) =>
      (typeof window !== 'undefined' ? window.setTimeout(fn, ms) : setTimeout(fn, ms)) as ReturnType<
        typeof setTimeout
      >);
  const cancelTimer =
    options.clearTimer ??
    ((id: ReturnType<typeof setTimeout>) => {
      if (typeof window !== 'undefined') {
        window.clearTimeout(id as unknown as number);
      } else {
        clearTimeout(id);
      }
    });

  // Starts at 0 (not Date.now()) so an unattended auto-reloaded/session-restored tab
  // never falsely claims active user presence until a real human interaction occurs.
  let lastActivityAt = 0;
  let activeFlag = false;
  let lastPointerPos: { x: number; y: number } | null = null;
  let lastPointerAcceptedAt = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let browserListenersAttached = false;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      cancelTimer(idleTimer);
      idleTimer = null;
    }
  };

  const armIdleTimer = () => {
    clearIdleTimer();
    idleTimer = scheduleTimer(() => {
      idleTimer = null;
      const stillActive = lastActivityAt > 0 && getNow() - lastActivityAt <= idleMs;
      if (!stillActive && activeFlag) {
        activeFlag = false;
        notify();
      }
    }, idleMs + 50);
  };

  const recordInteraction = (nowMs: number = getNow()) => {
    const wasActive = activeFlag && lastActivityAt > 0 && nowMs - lastActivityAt <= idleMs;
    lastActivityAt = nowMs;
    activeFlag = true;
    armIdleTimer();
    if (!wasActive) {
      notify();
    }
  };

  const recordPointerMove = (x: number, y: number, nowMs: number = getNow()) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (lastPointerPos === null) {
      lastPointerPos = { x, y };
      return;
    }
    const dist = Math.hypot(x - lastPointerPos.x, y - lastPointerPos.y);
    if (dist < minPointerMovePx) return;
    if (lastPointerAcceptedAt > 0 && nowMs - lastPointerAcceptedAt < pointerMoveThrottleMs) {
      return;
    }
    lastPointerPos = { x, y };
    lastPointerAcceptedAt = nowMs;
    recordInteraction(nowMs);
  };

  const isRecentlyActive = (nowMs: number = getNow()): boolean => {
    if (lastActivityAt <= 0) return false;
    const elapsed = nowMs - lastActivityAt;
    const active = elapsed >= 0 && elapsed <= idleMs;
    if (!active && activeFlag) {
      activeFlag = false;
      clearIdleTimer();
    }
    return active;
  };

  const ensureBrowserListeners = () => {
    if (browserListenersAttached || typeof window === 'undefined') return;
    browserListenersAttached = true;

    const onDirectInteraction = () => {
      recordInteraction();
    };
    const onPointerMove = (ev: PointerEvent) => {
      recordPointerMove(ev.clientX, ev.clientY);
    };
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener('pointerdown', onDirectInteraction, opts);
    window.addEventListener('keydown', onDirectInteraction, opts);
    window.addEventListener('wheel', onDirectInteraction, opts);
    window.addEventListener('touchstart', onDirectInteraction, opts);
    window.addEventListener('click', onDirectInteraction, opts);
    window.addEventListener('pointermove', onPointerMove, opts);
  };

  const subscribe = (listener: () => void): (() => void) => {
    ensureBrowserListeners();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const resetForTests = () => {
    clearIdleTimer();
    lastActivityAt = 0;
    activeFlag = false;
    lastPointerPos = null;
    lastPointerAcceptedAt = 0;
  };

  return {
    recordInteraction,
    recordPointerMove,
    isRecentlyActive,
    getLastActivityAt: () => lastActivityAt,
    subscribe,
    ensureBrowserListeners,
    resetForTests,
  };
}

export interface AutoMarkReadDecisionInput {
  paneUnread: boolean;
  holdUnread: boolean;
  isPageActive: boolean;
  isUserRecentlyActive: boolean;
  arrivedWhileAway: boolean;
  autoMarkReadDelayMs: number;
  awayReturnGraceMs?: number;
}

export type AutoMarkReadDecision =
  | { action: 'noop'; markArrivedWhileAway: boolean }
  | { action: 'defer_away'; markArrivedWhileAway: true }
  | { action: 'mark_now'; delayMs: 0; markArrivedWhileAway: false }
  | { action: 'schedule'; delayMs: number; markArrivedWhileAway: boolean };

/**
 * Pure decision function for PaneWorkspace auto-mark-read gating:
 * - Never clears `unread` when the window is hidden, blurred, OR the user has had no
 *   real pointer/keyboard/wheel/touch activity within `USER_ACTIVITY_IDLE_MS` (30s).
 * - Preserves `unread = true` across all synced devices until the user actually interacts.
 * - Applies a visible grace countdown (`awayReturnGraceMs`, default 2.5s) once an idle/away
 *   user returns and interacts, while direct sidebar/queue clicks onto an unread pane still
 *   mark read cleanly at `autoMarkReadDelayMs`.
 */
export function evaluateAutoMarkReadDecision(
  input: AutoMarkReadDecisionInput,
): AutoMarkReadDecision {
  const awayReturnGraceMs = input.awayReturnGraceMs ?? AWAY_RETURN_AUTO_READ_GRACE_MS;

  if (!input.paneUnread) {
    return { action: 'noop', markArrivedWhileAway: false };
  }
  if (input.holdUnread) {
    return { action: 'noop', markArrivedWhileAway: input.arrivedWhileAway };
  }
  if (!input.isPageActive || !input.isUserRecentlyActive) {
    return { action: 'defer_away', markArrivedWhileAway: true };
  }

  const effectiveDelayMs = input.arrivedWhileAway
    ? Math.max(input.autoMarkReadDelayMs, awayReturnGraceMs)
    : input.autoMarkReadDelayMs;

  if (effectiveDelayMs <= 0) {
    return { action: 'mark_now', delayMs: 0, markArrivedWhileAway: false };
  }

  return {
    action: 'schedule',
    delayMs: effectiveDelayMs,
    markArrivedWhileAway: input.arrivedWhileAway,
  };
}

export const userActivityTracker = createUserActivityTracker();

if (typeof window !== 'undefined') {
  userActivityTracker.ensureBrowserListeners();
}

export function useUserRecentlyActive(): boolean {
  const [recentlyActive, setRecentlyActive] = useState<boolean>(() =>
    userActivityTracker.isRecentlyActive(),
  );

  useEffect(() => {
    userActivityTracker.ensureBrowserListeners();
    setRecentlyActive(userActivityTracker.isRecentlyActive());
    return userActivityTracker.subscribe(() => {
      setRecentlyActive(userActivityTracker.isRecentlyActive());
    });
  }, []);

  return recentlyActive;
}

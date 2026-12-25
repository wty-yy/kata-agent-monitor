import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AWAY_RETURN_AUTO_READ_GRACE_MS,
  USER_ACTIVITY_IDLE_MS,
  createUserActivityTracker,
  evaluateAutoMarkReadDecision,
} from '../user-activity';

function createManualClock(initialNow = 100_000) {
  let now = initialNow;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; fireAt: number }>();

  const setTimer = (fn: () => void, ms: number) => {
    const id = nextId++;
    timers.set(id, { fn, fireAt: now + ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  };

  const advance = (ms: number) => {
    now += ms;
    for (const [id, entry] of Array.from(timers.entries())) {
      if (entry.fireAt <= now) {
        timers.delete(id);
        entry.fn();
      }
    }
  };

  return {
    now: () => now,
    setTimer,
    clearTimer,
    advance,
  };
}

test('userActivityTracker starts inactive so unattended reloads never falsely auto-mark-read', () => {
  const clock = createManualClock(50_000);
  const tracker = createUserActivityTracker({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  assert.equal(tracker.getLastActivityAt(), 0);
  assert.equal(tracker.isRecentlyActive(), false);

  const decision = evaluateAutoMarkReadDecision({
    paneUnread: true,
    holdUnread: false,
    isPageActive: true,
    isUserRecentlyActive: tracker.isRecentlyActive(),
    arrivedWhileAway: false,
    autoMarkReadDelayMs: 0,
  });
  assert.deepEqual(decision, { action: 'defer_away', markArrivedWhileAway: true });
});

test('userActivityTracker tracks active -> idle transition after 30s and ignores sub-8px pointer jitter', () => {
  const clock = createManualClock(100_000);
  const tracker = createUserActivityTracker({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  let notifications = 0;
  const unsub = tracker.subscribe(() => {
    notifications += 1;
  });

  // First pointermove establishes anchor; tiny optical/RustDesk jitter (<8px) stays idle
  tracker.recordPointerMove(200, 200);
  assert.equal(tracker.isRecentlyActive(), false);
  tracker.recordPointerMove(203, 202);
  assert.equal(tracker.isRecentlyActive(), false);
  assert.equal(notifications, 0);

  // Genuine mouse movement (>=8px) activates user presence
  clock.advance(500);
  tracker.recordPointerMove(220, 200);
  assert.equal(tracker.isRecentlyActive(), true);
  assert.equal(notifications, 1);

  // Still active at 29s
  clock.advance(USER_ACTIVITY_IDLE_MS - 1_000);
  assert.equal(tracker.isRecentlyActive(), true);

  // Transitions to idle past 30s and notifies reactive subscribers
  clock.advance(1_100);
  assert.equal(tracker.isRecentlyActive(), false);
  assert.equal(notifications, 2);

  // Direct keyboard/click interaction wakes presence back up immediately
  tracker.recordInteraction();
  assert.equal(tracker.isRecentlyActive(), true);
  assert.equal(notifications, 3);

  // Repeated interactions while already active do not spam subscriber re-renders
  clock.advance(1_000);
  tracker.recordInteraction();
  assert.equal(notifications, 3);

  unsub();
});

test('evaluateAutoMarkReadDecision preserves unread on unattended focused desktop tab and applies 2.5s grace on return', () => {
  // 1. Unattended focused desktop tab (>30s idle) when pane completes -> MUST defer (keep unread globally!)
  const whileIdle = evaluateAutoMarkReadDecision({
    paneUnread: true,
    holdUnread: false,
    isPageActive: true,
    isUserRecentlyActive: false,
    arrivedWhileAway: false,
    autoMarkReadDelayMs: 0,
  });
  assert.deepEqual(whileIdle, { action: 'defer_away', markArrivedWhileAway: true });

  // 2. User returns and moves mouse / clicks on that same pane -> visible 2.5s grace countdown before clearing
  const onReturn = evaluateAutoMarkReadDecision({
    paneUnread: true,
    holdUnread: false,
    isPageActive: true,
    isUserRecentlyActive: true,
    arrivedWhileAway: true,
    autoMarkReadDelayMs: 0,
  });
  assert.deepEqual(onReturn, {
    action: 'schedule',
    delayMs: AWAY_RETURN_AUTO_READ_GRACE_MS,
    markArrivedWhileAway: true,
  });

  // 3. Explicit user click onto an unread pane from sidebar/queue (freshly selected, recently active, not arrivedWhileAway)
  //    still marks read immediately at autoMarkReadDelayMs=0
  const directSidebarClick = evaluateAutoMarkReadDecision({
    paneUnread: true,
    holdUnread: false,
    isPageActive: true,
    isUserRecentlyActive: true,
    arrivedWhileAway: false,
    autoMarkReadDelayMs: 0,
  });
  assert.deepEqual(directSidebarClick, {
    action: 'mark_now',
    delayMs: 0,
    markArrivedWhileAway: false,
  });

  // 4. Hidden / unfocused tab NEVER marks read even if user interacted <30s ago (e.g. switched apps)
  const unfocused = evaluateAutoMarkReadDecision({
    paneUnread: true,
    holdUnread: false,
    isPageActive: false,
    isUserRecentlyActive: true,
    arrivedWhileAway: false,
    autoMarkReadDelayMs: 0,
  });
  assert.deepEqual(unfocused, { action: 'defer_away', markArrivedWhileAway: true });

  // 5. Explicit holdUnread (user clicked "Keep unread") suppresses auto-mark-read
  const held = evaluateAutoMarkReadDecision({
    paneUnread: true,
    holdUnread: true,
    isPageActive: true,
    isUserRecentlyActive: true,
    arrivedWhileAway: true,
    autoMarkReadDelayMs: 0,
  });
  assert.deepEqual(held, { action: 'noop', markArrivedWhileAway: true });
});

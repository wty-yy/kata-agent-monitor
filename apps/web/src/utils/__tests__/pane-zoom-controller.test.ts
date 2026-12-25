import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInitialAutoZoomRecoveryState,
  createPaneZoomController,
  evaluateAutoZoomRecovery,
  type PaneZoomApi,
} from '../pane-zoom-controller';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Faithful simulated multi-pane tmux server over slow/variable-latency SSH,
 * tracking exact call ordering, max concurrency per window, and real window-level zoom state.
 */
function createMockTmuxZoomHarness() {
  const paneToWindow = new Map<string, string>([
    ['hongjun::%1', 'hongjun::@1'], // holomotion:1.1
    ['hongjun::%2', 'hongjun::@1'], // holomotion:1.2
    ['hongjun::%3', 'hongjun::@1'], // holomotion:1.3
    ['hongjun::%4', 'hongjun::@1'], // holomotion:1.4
    ['local::%9', 'local::@9'], // another host/window
    ['local::%10', 'local::@9'],
  ]);

  const windowZoomState = new Map<string, { zoomed: boolean; activePane: string }>([
    ['hongjun::@1', { zoomed: false, activePane: 'hongjun::%1' }],
    ['local::@9', { zoomed: false, activePane: 'local::%9' }],
  ]);

  const externalWindowSize = new Map<
    string,
    { cols: number; rows: number; windowSize: string }
  >([['local::sock:train::%1', { cols: 78, rows: 21, windowSize: 'latest' }]]);

  const calls: Array<{
    kind: 'zoom' | 'resize';
    paneKey: string;
    zoomed?: boolean;
    cols?: number;
    rows?: number;
    restoreWindowSize?: string;
    keepalive?: boolean;
  }> = [];

  const inFlightByWindow = new Map<string, number>();
  let maxConcurrentSameWindow = 0;

  // Optional controllable gate per call index
  const pendingGates: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];
  let manualGateMode = false;

  const waitGate = async () => {
    if (!manualGateMode) return;
    const d = createDeferred<void>();
    pendingGates.push({ resolve: () => d.resolve(), reject: (e) => d.reject(e) });
    await d.promise;
  };

  const api: PaneZoomApi = {
    async toggleZoomPane(paneKey, zoomed, opts) {
      const winKey = paneToWindow.get(paneKey) ?? paneKey;
      const curInFlight = (inFlightByWindow.get(winKey) ?? 0) + 1;
      inFlightByWindow.set(winKey, curInFlight);
      maxConcurrentSameWindow = Math.max(maxConcurrentSameWindow, curInFlight);

      calls.push({ kind: 'zoom', paneKey, zoomed, keepalive: opts?.keepalive });

      try {
        await waitGate();
        const st = windowZoomState.get(winKey) ?? { zoomed: false, activePane: paneKey };
        if (zoomed === true) {
          if (st.zoomed && st.activePane === paneKey) {
            return { ok: true, changed: false, zoomed: true };
          }
          windowZoomState.set(winKey, { zoomed: true, activePane: paneKey });
          return { ok: true, changed: true, zoomed: true };
        }
        if (zoomed === false) {
          if (!st.zoomed) {
            return { ok: true, changed: false, zoomed: false };
          }
          windowZoomState.set(winKey, { zoomed: false, activePane: st.activePane });
          return { ok: true, changed: true, zoomed: false };
        }
        const next = !(st.zoomed && st.activePane === paneKey);
        windowZoomState.set(winKey, { zoomed: next, activePane: paneKey });
        return { ok: true, changed: true, zoomed: next };
      } finally {
        inFlightByWindow.set(winKey, (inFlightByWindow.get(winKey) ?? 1) - 1);
      }
    },

    async resizePaneWindow(paneKey, body, opts) {
      calls.push({
        kind: 'resize',
        paneKey,
        cols: body.cols,
        rows: body.rows,
        restoreWindowSize: body.restoreWindowSize,
        keepalive: opts?.keepalive,
      });
      await waitGate();
      const prev = externalWindowSize.get(paneKey) ?? {
        cols: 80,
        rows: 24,
        windowSize: 'latest',
      };
      externalWindowSize.set(paneKey, {
        cols: body.cols,
        rows: body.rows,
        windowSize: body.restoreWindowSize ?? 'manual',
      });
      return {
        ok: true,
        width: body.cols,
        height: body.rows,
        prevWidth: prev.cols,
        prevHeight: prev.rows,
        prevWindowSize: prev.windowSize,
      };
    },
  };

  return {
    api,
    calls,
    windowZoomState,
    externalWindowSize,
    pendingGates,
    setManualGateMode(enabled: boolean) {
      manualGateMode = enabled;
    },
    getMaxConcurrentSameWindow() {
      return maxConcurrentSameWindow;
    },
  };
}

test('same-window switch (holomotion:1.2 -> 1.1 -> 1.2) with slow async SSH never fires zoom(false) and ends zoomed on 1.2', async () => {
  const harness = createMockTmuxZoomHarness();
  harness.setManualGateMode(true);
  const ctrl = createPaneZoomController(harness.api);
  const ownerId = ctrl.allocateOwnerId();

  // 1. Open holomotion:1.2 (slow SSH zoom starts)
  const p1 = ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.calls[0], {
    kind: 'zoom',
    paneKey: 'hongjun::%2',
    zoomed: true,
    keepalive: undefined,
  });

  // 2. While 1.2 zoom is STILL in flight, switch to sibling holomotion:1.1 in the SAME window
  const p2 = ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%1',
    windowKey: 'hongjun::@1',
  });
  // 3. Before 1.1 even starts, switch straight back to holomotion:1.2!
  const p3 = ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });

  // Strict serialization: only 1 request in flight at a time for hongjun::@1
  assert.equal(harness.calls.length, 1);
  assert.equal(ctrl.hasPendingZoomTransition('hongjun::@1'), true);

  // Resolve 1.2's first zoom; 1.1 is superseded and skipped without even hitting SSH; 1.2's final zoom runs
  harness.pendingGates.shift()!.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(harness.pendingGates.length, 1);
  harness.pendingGates.shift()!.resolve();

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.status, 'superseded');
  assert.equal(r2.status, 'superseded');
  assert.equal(r3.status, 'zoomed');
  assert.equal(harness.getMaxConcurrentSameWindow(), 1);

  // CRITICAL: ZERO zoom(false) calls were ever issued during same-window switching!
  assert.equal(
    harness.calls.some((c) => c.kind === 'zoom' && c.zoomed === false),
    false,
  );
  assert.deepEqual(harness.windowZoomState.get('hongjun::@1'), {
    zoomed: true,
    activePane: 'hongjun::%2',
  });
  assert.equal(ctrl.isAutoZoomOwned('hongjun::@1'), true);
});

test('cross-window bounce (1.2 -> local -> 1.2) serializes leave-unzoom strictly before return-zoom so zoom(false) never clobbers zoom(true)', async () => {
  const harness = createMockTmuxZoomHarness();
  const ctrl = createPaneZoomController(harness.api);
  const ownerId = ctrl.allocateOwnerId();

  // First zoom holomotion:1.2 synchronously (fast)
  const initial = await ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  assert.equal(initial.status, 'zoomed');
  assert.deepEqual(harness.windowZoomState.get('hongjun::@1'), {
    zoomed: true,
    activePane: 'hongjun::%2',
  });

  // Now simulate slow SSH on hongjun
  harness.setManualGateMode(true);
  harness.calls.length = 0;

  // Leave hongjun::@1 -> switch to local::@9 (let leave unzoom actually dispatch over SSH)
  const leaveToLocal = ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'local::%9',
    windowKey: 'local::@9',
  });
  await new Promise((r) => setTimeout(r, 10));

  // Verify hongjun::@1 zoom(false) is now in flight
  const hongjunCallsBeforeReturn = harness.calls.filter((c) => c.paneKey.startsWith('hongjun::'));
  assert.equal(hongjunCallsBeforeReturn.length, 1);
  assert.equal(hongjunCallsBeforeReturn[0].zoomed, false);
  assert.equal(ctrl.hasPendingZoomTransition('hongjun::@1'), true);

  // Return to holomotion:1.2 WHILE zoom(false) is STILL in flight!
  const returnTo12 = ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });

  // Must NOT fire zoom(true) concurrently with zoom(false)!
  assert.equal(
    harness.calls.filter((c) => c.paneKey.startsWith('hongjun::')).length,
    1,
  );

  // Drain all gates in order
  while (harness.pendingGates.length > 0) {
    harness.pendingGates.shift()!.resolve();
    await new Promise((r) => setTimeout(r, 10));
  }

  const returnRes = await returnTo12;
  await leaveToLocal;
  await ctrl.flushAll();

  assert.equal(returnRes.status, 'zoomed');
  assert.equal(harness.getMaxConcurrentSameWindow(), 1);
  // Final state on hongjun::@1 MUST be zoomed on 1.2 (and local::@9 restored to unzoomed)!
  assert.deepEqual(harness.windowZoomState.get('hongjun::@1'), {
    zoomed: true,
    activePane: 'hongjun::%2',
  });
  assert.equal(harness.windowZoomState.get('local::@9')?.zoomed, false);
  assert.equal(ctrl.isAutoZoomOwned('hongjun::@1'), true);
});

test('React StrictMode / same-tick unmount->remount and stale ownerId unmount never unzoom the active window', async () => {
  const harness = createMockTmuxZoomHarness();
  const ctrl = createPaneZoomController(harness.api);

  // Simulate StrictMode double-mount with same ownerId
  const owner1 = ctrl.allocateOwnerId();
  const first = await ctrl.ensureAutoZoom({
    ownerId: owner1,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  assert.equal(first.status, 'zoomed');

  harness.calls.length = 0;
  // Unmount cleanup schedules release, then mount immediately reclaims on the same tick
  const rel = ctrl.releaseOwner({ ownerId: owner1, keepalive: false });
  const reclaim = ctrl.ensureAutoZoom({
    ownerId: owner1,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  await Promise.all([rel, reclaim]);

  assert.equal(
    harness.calls.some((c) => c.zoomed === false),
    false,
    'same-tick reclaim must coalesce and skip zoom(false)',
  );

  // Simulate AnimatePresence / breakpoint remount where a newer owner2 takes over before owner1 unmounts
  const owner2 = ctrl.allocateOwnerId();
  await ctrl.ensureAutoZoom({
    ownerId: owner2,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  harness.calls.length = 0;

  // Stale owner1 finishes exit animation and unmounts
  await ctrl.releaseOwner({ ownerId: owner1, keepalive: false });
  assert.equal(harness.calls.length, 0, 'stale owner unmount must never unzoom newer owner');
  assert.deepEqual(harness.windowZoomState.get('hongjun::@1'), {
    zoomed: true,
    activePane: 'hongjun::%2',
  });
});

test('pagehide -> pageshow sends keepalive unzoom and marks window for immediate re-zoom on resume', async () => {
  const harness = createMockTmuxZoomHarness();
  const ctrl = createPaneZoomController(harness.api);
  const ownerId = ctrl.allocateOwnerId();

  await ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  harness.calls.length = 0;

  // Browser fires pagehide (e.g. bfcache / tab discard)
  await ctrl.releaseOwner({ ownerId, keepalive: true });
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.calls[0], {
    kind: 'zoom',
    paneKey: 'hongjun::%2',
    zoomed: false,
    keepalive: true,
  });
  assert.equal(harness.windowZoomState.get('hongjun::@1')?.zoomed, false);

  // On pageshow, consumePageHideRestoredZoom reports true once -> recovery triggers immediate re-zoom
  const wasPageHideRestored = ctrl.consumePageHideRestoredZoom('hongjun::@1');
  assert.equal(wasPageHideRestored, true);
  assert.equal(ctrl.consumePageHideRestoredZoom('hongjun::@1'), false);

  const decision = evaluateAutoZoomRecovery({
    now: 1000,
    paneKey: 'hongjun::%2',
    isAutoZoomEligible: true,
    // Even if client's cached pane.windowZoomed is STILL stale true!
    isThisPaneZoomed: true,
    isManuallyUnzoomed: false,
    isDocumentVisible: true,
    isWindowBusy: false,
    restoredByPageHide: wasPageHideRestored,
    resumeTriggered: true,
    droppedFromZoomed: false,
    state: createInitialAutoZoomRecoveryState('hongjun::%2'),
  });
  assert.equal(decision.action, 'zoom_now');

  const rezoom = await ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  assert.equal(rezoom.status, 'zoomed');
  assert.deepEqual(harness.windowZoomState.get('hongjun::@1'), {
    zoomed: true,
    activePane: 'hongjun::%2',
  });
});

test('recovery state machine: stale windowZoomed:true settling to false re-zooms immediately, respects visibility, honors manual 缩小, and caps retries', () => {
  // 1. Stale windowZoomed: true settles to false while visible -> immediate zoom_now
  const confirmedState = {
    ...createInitialAutoZoomRecoveryState('hongjun::%2'),
    lastAttemptAt: 1000,
    lastZoomConfirmedAt: 1100,
    sawZoomed: true,
  };
  const dropDecision = evaluateAutoZoomRecovery({
    now: 1600,
    paneKey: 'hongjun::%2',
    isAutoZoomEligible: true,
    isThisPaneZoomed: false,
    isManuallyUnzoomed: false,
    isDocumentVisible: true,
    isWindowBusy: false,
    restoredByPageHide: false,
    resumeTriggered: false,
    droppedFromZoomed: true,
    state: confirmedState,
  });
  assert.equal(dropDecision.action, 'zoom_now');

  // 2. While browser tab is HIDDEN -> NEVER re-zooms in background
  const hiddenDecision = evaluateAutoZoomRecovery({
    now: 2000,
    paneKey: 'hongjun::%2',
    isAutoZoomEligible: true,
    isThisPaneZoomed: false,
    isManuallyUnzoomed: false,
    isDocumentVisible: false,
    isWindowBusy: false,
    restoredByPageHide: false,
    resumeTriggered: false,
    droppedFromZoomed: true,
    state: confirmedState,
  });
  assert.equal(hiddenDecision.action, 'none');

  // 3. Browser tab becomes VISIBLE again (`visibilitychange`) while unzoomed -> immediately re-zooms!
  const visibleReturnDecision = evaluateAutoZoomRecovery({
    now: 5000,
    paneKey: 'hongjun::%2',
    isAutoZoomEligible: true,
    isThisPaneZoomed: false,
    isManuallyUnzoomed: false,
    isDocumentVisible: true,
    isWindowBusy: false,
    restoredByPageHide: false,
    resumeTriggered: true,
    droppedFromZoomed: false,
    state: { ...confirmedState, attempts: 3, exhausted: true },
  });
  assert.equal(visibleReturnDecision.action, 'zoom_now');
  assert.equal(visibleReturnDecision.nextState.attempts, 0);
  assert.equal(visibleReturnDecision.nextState.exhausted, false);

  // 4. Explicit user click on 缩小 (`isManuallyUnzoomed: true`) -> NEVER fights the user!
  const manualShrinkDecision = evaluateAutoZoomRecovery({
    now: 6000,
    paneKey: 'hongjun::%2',
    isAutoZoomEligible: true,
    isThisPaneZoomed: false,
    isManuallyUnzoomed: true,
    isDocumentVisible: true,
    isWindowBusy: false,
    restoredByPageHide: true,
    resumeTriggered: true,
    droppedFromZoomed: true,
    state: confirmedState,
  });
  assert.equal(manualShrinkDecision.action, 'none');

  // 5. Waiting for initial WS snapshot after confirmed zoom -> waits for grace period instead of double-firing
  const graceDecision = evaluateAutoZoomRecovery({
    now: 1300,
    paneKey: 'hongjun::%2',
    isAutoZoomEligible: true,
    isThisPaneZoomed: false,
    isManuallyUnzoomed: false,
    isDocumentVisible: true,
    isWindowBusy: false,
    restoredByPageHide: false,
    resumeTriggered: false,
    droppedFromZoomed: false,
    state: {
      ...createInitialAutoZoomRecoveryState('hongjun::%2'),
      lastAttemptAt: 1000,
      lastZoomConfirmedAt: 1100,
      sawZoomed: false,
    },
  });
  assert.equal(graceDecision.action, 'wait');
  assert.equal(graceDecision.delayMs, 2300);

  // 6. Retry cap prevents infinite loops if tmux never stays zoomed
  const cappedDecision = evaluateAutoZoomRecovery({
    now: 99_000,
    paneKey: 'hongjun::%2',
    isAutoZoomEligible: true,
    isThisPaneZoomed: false,
    isManuallyUnzoomed: false,
    isDocumentVisible: true,
    isWindowBusy: false,
    restoredByPageHide: false,
    resumeTriggered: false,
    droppedFromZoomed: true,
    state: {
      ...confirmedState,
      attempts: 3,
      exhausted: false,
    },
  });
  assert.equal(cappedDecision.action, 'none');
});

test('manualUnzoom unzooms cleanly, clears auto-zoom ownership, and restores ownership on API failure', async () => {
  const harness = createMockTmuxZoomHarness();
  const ctrl = createPaneZoomController(harness.api);
  const ownerId = ctrl.allocateOwnerId();

  await ctrl.ensureAutoZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  assert.equal(ctrl.isAutoZoomOwned('hongjun::@1'), true);

  // Explicit user click on 缩小
  const unzoomed = await ctrl.manualUnzoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  assert.deepEqual(unzoomed, { changed: true, zoomed: false });
  assert.equal(ctrl.isAutoZoomOwned('hongjun::@1'), false);
  assert.equal(harness.windowZoomState.get('hongjun::@1')?.zoomed, false);

  // Explicit user click on 放大 re-zooms and re-tracks ownership when auto-zoom is enabled
  const rezoomed = await ctrl.manualZoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
    trackAutoRestore: true,
  });
  assert.deepEqual(rezoomed, { changed: true, zoomed: true });
  assert.equal(ctrl.isAutoZoomOwned('hongjun::@1'), true);

  // Failure during manualUnzoom preserves ownership and rethrows
  harness.setManualGateMode(true);
  const failing = ctrl.manualUnzoom({
    ownerId,
    paneKey: 'hongjun::%2',
    windowKey: 'hongjun::@1',
  });
  await new Promise((r) => setTimeout(r, 5));
  harness.pendingGates.shift()!.reject(new Error('SSH timeout'));
  await assert.rejects(failing, /SSH timeout/);
  assert.equal(ctrl.isAutoZoomOwned('hongjun::@1'), true);
});

test('external tmux auto-widen serializes leave-restore ahead of return-widen and recovers after pagehide', async () => {
  const harness = createMockTmuxZoomHarness();
  const ctrl = createPaneZoomController(harness.api);
  const ownerId = ctrl.allocateOwnerId();
  const extKey = 'local::sock:train::%1';

  // Initial widen 78x21 -> 180x48
  const w1 = await ctrl.ensureExternalWiden({
    ownerId,
    paneKey: extKey,
    targetCols: 180,
    targetRows: 48,
    currentWidth: 78,
    currentHeight: 21,
  });
  assert.equal(w1.status, 'widened');
  assert.deepEqual(harness.externalWindowSize.get(extKey), {
    cols: 180,
    rows: 48,
    windowSize: 'manual',
  });

  // Slow restore + quick return must serialize restore -> widen so final size is 180x48
  harness.setManualGateMode(true);
  const rel = ctrl.releaseExternalWiden(extKey, { ownerId, keepalive: false });
  await new Promise((r) => setTimeout(r, 10));
  const w2 = ctrl.ensureExternalWiden({
    ownerId,
    paneKey: extKey,
    targetCols: 180,
    targetRows: 48,
    currentWidth: 78,
    currentHeight: 21,
  });

  while (harness.pendingGates.length > 0) {
    harness.pendingGates.shift()!.resolve();
    await new Promise((r) => setTimeout(r, 10));
  }
  await rel;
  const w2Res = await w2;
  assert.equal(w2Res.status, 'widened');
  assert.deepEqual(harness.externalWindowSize.get(extKey), {
    cols: 180,
    rows: 48,
    windowSize: 'manual',
  });

  // pagehide restores with keepalive and marks pane for recovery on pageshow
  harness.setManualGateMode(false);
  await ctrl.releaseOwner({ ownerId, keepalive: true });
  assert.deepEqual(harness.externalWindowSize.get(extKey), {
    cols: 78,
    rows: 21,
    windowSize: 'latest',
  });
  assert.equal(ctrl.consumePageHideRestoredWiden(extKey), true);
  assert.equal(ctrl.consumePageHideRestoredWiden(extKey), false);
});

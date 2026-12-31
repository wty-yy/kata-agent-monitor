import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyToastDragLock,
  computeToastDragOpacity,
  computeToastFlyOutX,
  evaluateToastSwipeRelease,
  updateToastSwipeVelocity,
} from '../toast-swipe';

test('classifyToastDragLock keeps tiny tap jitter pending and locks clear horizontal/vertical drags', () => {
  assert.equal(classifyToastDragLock(0, 0), 'pending');
  assert.equal(classifyToastDragLock(5, 4), 'pending');
  assert.equal(classifyToastDragLock(14, 3), 'horizontal');
  assert.equal(classifyToastDragLock(-18, -5), 'horizontal');
  assert.equal(classifyToastDragLock(4, 15), 'vertical');
  assert.equal(classifyToastDragLock(10, 10), 'vertical');
});

test('evaluateToastSwipeRelease dismisses left or right when dragged past distance threshold', () => {
  assert.deepEqual(
    evaluateToastSwipeRelease({ offsetX: 110, velocityX: 40, cardWidth: 360 }),
    { dismiss: true, direction: 1 },
  );
  assert.deepEqual(
    evaluateToastSwipeRelease({ offsetX: -105, velocityX: -20, cardWidth: 360 }),
    { dismiss: true, direction: -1 },
  );
  assert.deepEqual(
    evaluateToastSwipeRelease({ offsetX: 48, velocityX: 90, cardWidth: 360 }),
    { dismiss: false, direction: 0 },
  );
});

test('evaluateToastSwipeRelease supports fast directional flicks while rejecting opposite/tiny flicks', () => {
  // Fast flick right past 24px dismisses right
  assert.deepEqual(
    evaluateToastSwipeRelease({ offsetX: 34, velocityX: 620, cardWidth: 360 }),
    { dismiss: true, direction: 1 },
  );
  // Fast flick left past 24px dismisses left
  assert.deepEqual(
    evaluateToastSwipeRelease({ offsetX: -30, velocityX: -540, cardWidth: 360 }),
    { dismiss: true, direction: -1 },
  );
  // Dragged right 45px, then user flicked back left to cancel -> must bounce back
  assert.deepEqual(
    evaluateToastSwipeRelease({ offsetX: 45, velocityX: -680, cardWidth: 360 }),
    { dismiss: false, direction: 0 },
  );
  // Tiny sub-24px jitter even with high velocity -> must not dismiss
  assert.deepEqual(
    evaluateToastSwipeRelease({ offsetX: 12, velocityX: 900, cardWidth: 360 }),
    { dismiss: false, direction: 0 },
  );
});

test('computeToastDragOpacity fades smoothly and clamps at 0.2', () => {
  assert.equal(computeToastDragOpacity(0, 360), 1);
  const mid = computeToastDragOpacity(117, 360);
  assert.ok(mid > 0.5 && mid < 0.7, `expected mid opacity around 0.6, got ${mid}`);
  assert.equal(computeToastDragOpacity(400, 360), 0.2);
  assert.equal(computeToastDragOpacity(-400, 360), 0.2);
});

test('computeToastFlyOutX clears both card width and viewport width in swipe direction', () => {
  assert.ok(computeToastFlyOutX(1, 360, 390) >= 408);
  assert.ok(computeToastFlyOutX(-1, 360, 390) <= -408);
  assert.ok(computeToastFlyOutX(1, 360, 500) >= 475);
});

test('updateToastSwipeVelocity smooths active motion and resets stale velocity after pause', () => {
  const v1 = updateToastSwipeVelocity(0, 20, 16);
  assert.equal(v1, 1250);
  const v2 = updateToastSwipeVelocity(v1, 16, 16);
  assert.ok(v2 > 1000 && v2 < 1200);
  // Pause for 120ms then tiny 1px shift -> velocity drops cleanly instead of keeping stale 1200 px/s
  const vAfterPause = updateToastSwipeVelocity(v2, 1, 120);
  assert.ok(Math.abs(vAfterPause) < 20, `expected near-zero velocity after pause, got ${vAfterPause}`);
});

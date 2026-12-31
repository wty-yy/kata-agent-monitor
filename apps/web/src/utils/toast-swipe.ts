export type ToastDragLock = 'pending' | 'horizontal' | 'vertical';

export interface ToastSwipeReleaseInput {
  offsetX: number;
  velocityX: number;
  cardWidth: number;
}

export interface ToastSwipeReleaseDecision {
  dismiss: boolean;
  direction: -1 | 1 | 0;
}

export const TOAST_SWIPE_LOCK_THRESHOLD_PX = 8;
export const TOAST_SWIPE_HORIZONTAL_RATIO = 1.15;
export const TOAST_SWIPE_VELOCITY_THRESHOLD_PX_S = 420;
export const TOAST_SWIPE_FLICK_MIN_OFFSET_PX = 24;
export const TOAST_SWIPE_STALE_SAMPLE_MS = 85;

/**
 * Classifies whether a pointer movement has locked into horizontal swipe-to-dismiss,
 * vertical scrolling/drift, or is still inside the tap dead-zone.
 */
export function classifyToastDragLock(dx: number, dy: number): ToastDragLock {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (Math.hypot(absX, absY) < TOAST_SWIPE_LOCK_THRESHOLD_PX) {
    return 'pending';
  }
  if (absX >= absY * TOAST_SWIPE_HORIZONTAL_RATIO) {
    return 'horizontal';
  }
  return 'vertical';
}

/**
 * Exponentially-smoothed horizontal pointer velocity in px/s, resetting cleanly
 * when the pointer pauses before release so slow holds never trigger a flick.
 */
export function updateToastSwipeVelocity(
  prevVelocityPxPerSec: number,
  deltaX: number,
  deltaMs: number,
): number {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
    return prevVelocityPxPerSec;
  }
  if (deltaMs > TOAST_SWIPE_STALE_SAMPLE_MS) {
    return (deltaX / deltaMs) * 1000;
  }
  const instant = (deltaX / Math.max(4, deltaMs)) * 1000;
  if (prevVelocityPxPerSec === 0) {
    return instant;
  }
  return prevVelocityPxPerSec * 0.35 + instant * 0.65;
}

/**
 * Decides whether releasing a horizontally dragged mobile toast should dismiss it
 * off-screen (left or right) or spring it back to center.
 */
export function evaluateToastSwipeRelease(
  input: ToastSwipeReleaseInput,
): ToastSwipeReleaseDecision {
  const offsetX = Number.isFinite(input.offsetX) ? input.offsetX : 0;
  const velocityX = Number.isFinite(input.velocityX) ? input.velocityX : 0;
  const safeWidth =
    Number.isFinite(input.cardWidth) && input.cardWidth > 0 ? Math.max(200, input.cardWidth) : 320;

  const absX = Math.abs(offsetX);
  const absV = Math.abs(velocityX);
  const distanceThreshold = Math.max(72, Math.min(136, safeWidth * 0.28));

  const passedDistance = absX >= distanceThreshold;
  const passedFlick =
    absV >= TOAST_SWIPE_VELOCITY_THRESHOLD_PX_S &&
    absX >= TOAST_SWIPE_FLICK_MIN_OFFSET_PX &&
    Math.sign(velocityX) === Math.sign(offsetX);

  if (!passedDistance && !passedFlick) {
    return { dismiss: false, direction: 0 };
  }

  return {
    dismiss: true,
    direction: offsetX < 0 ? -1 : 1,
  };
}

/**
 * Maps horizontal drag offset to real-time card opacity (`1.0` at rest -> `0.2` near exit).
 */
export function computeToastDragOpacity(offsetX: number, cardWidth: number): number {
  const safeWidth =
    Number.isFinite(cardWidth) && cardWidth > 0 ? Math.max(200, cardWidth) : 320;
  const fadeRange = Math.max(180, safeWidth * 0.65);
  const progress = Math.min(1, Math.abs(offsetX) / fadeRange);
  return Math.max(0.2, 1 - progress * 0.8);
}

/**
 * Computes the off-screen horizontal target coordinate (`px`) for the fly-out animation.
 */
export function computeToastFlyOutX(
  direction: -1 | 1,
  cardWidth: number,
  viewportWidth: number,
): number {
  const safeCard = Number.isFinite(cardWidth) && cardWidth > 0 ? cardWidth : 320;
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 390;
  return direction * Math.max(safeCard + 48, safeViewport * 0.95, 360);
}

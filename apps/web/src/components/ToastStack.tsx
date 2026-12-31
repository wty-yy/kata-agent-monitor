import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { AnimatePresence, animate, motion, useMotionValue } from 'framer-motion';
import { AlertCircle, ArrowRight, Bell, CheckCircle2, Info, X } from 'lucide-react';
import type { ToastNotification } from '../hooks/useMonitorStore';
import { useI18n } from '../hooks/useI18n';
import {
  classifyToastDragLock,
  computeToastDragOpacity,
  computeToastFlyOutX,
  evaluateToastSwipeRelease,
  TOAST_SWIPE_STALE_SAMPLE_MS,
  updateToastSwipeVelocity,
  type ToastDragLock,
} from '../utils/toast-swipe';

interface SwipeableToastCardProps {
  enabled: boolean;
  isMobile: boolean;
  className?: string;
  dataAttributes?: Record<string, string | undefined>;
  role?: string;
  ariaLive?: 'polite' | 'assertive' | 'off';
  onDismiss: () => void;
  onDragStateChange?: (dragging: boolean) => void;
  children: ReactNode;
}

interface SwipeGestureSession {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastTime: number;
  velocityX: number;
  cardWidth: number;
  lock: ToastDragLock;
  captured: boolean;
}

export function SwipeableToastCard({
  enabled,
  isMobile,
  className = '',
  dataAttributes,
  role,
  ariaLive,
  onDismiss,
  onDragStateChange,
  children,
}: SwipeableToastCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<SwipeGestureSession | null>(null);
  const suppressClickUntilRef = useRef(0);
  const dismissingRef = useRef(false);
  const dismissFallbackTimerRef = useRef<number | null>(null);
  const activeAnimRef = useRef<{ stop: () => void } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isDismissing, setIsDismissing] = useState(false);

  const x = useMotionValue(0);
  const dragOpacity = useMotionValue(1);

  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const onDragStateChangeRef = useRef(onDragStateChange);
  onDragStateChangeRef.current = onDragStateChange;

  useEffect(() => {
    return () => {
      activeAnimRef.current?.stop();
      if (dismissFallbackTimerRef.current !== null) {
        window.clearTimeout(dismissFallbackTimerRef.current);
      }
    };
  }, []);

  const stopActiveAnim = useCallback(() => {
    activeAnimRef.current?.stop();
    activeAnimRef.current = null;
  }, []);

  const resetPosition = useCallback(
    (notifyResume: boolean) => {
      stopActiveAnim();
      const xAnim = animate(x, 0, {
        type: 'spring',
        stiffness: 520,
        damping: 36,
      });
      const opAnim = animate(dragOpacity, 1, { duration: 0.16 });
      activeAnimRef.current = {
        stop: () => {
          xAnim.stop();
          opAnim.stop();
        },
      };
      setIsDragging(false);
      if (notifyResume) {
        onDragStateChangeRef.current?.(false);
      }
    },
    [dragOpacity, stopActiveAnim, x],
  );

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!enabled || dismissingRef.current) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      stopActiveAnim();
      const rect = cardRef.current?.getBoundingClientRect();
      gestureRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastTime: performance.now(),
        velocityX: 0,
        cardWidth: rect?.width || 320,
        lock: 'pending',
        captured: false,
      };
    },
    [enabled, stopActiveAnim],
  );

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const g = gestureRef.current;
      if (!g || g.pointerId !== e.pointerId || dismissingRef.current) return;

      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      const now = performance.now();

      if (g.lock === 'pending') {
        const nextLock = classifyToastDragLock(dx, dy);
        if (nextLock === 'pending') return;
        g.lock = nextLock;
        if (nextLock === 'vertical') {
          gestureRef.current = null;
          return;
        }
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
          g.captured = true;
        } catch {
          // Ignore synthetic/unsupported pointer capture errors
        }
        setIsDragging(true);
        onDragStateChangeRef.current?.(true);
      }

      if (g.lock !== 'horizontal') return;

      const dt = now - g.lastTime;
      g.velocityX = updateToastSwipeVelocity(g.velocityX, e.clientX - g.lastX, dt);
      g.lastX = e.clientX;
      g.lastTime = now;

      x.set(dx);
      dragOpacity.set(computeToastDragOpacity(dx, g.cardWidth));
    },
    [dragOpacity, x],
  );

  const finishGesture = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const g = gestureRef.current;
      if (!g || g.pointerId !== e.pointerId) return;
      gestureRef.current = null;

      if (g.captured) {
        try {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        } catch {
          // ignore
        }
      }

      if (g.lock !== 'horizontal') {
        return;
      }

      // Suppress the synthetic click event that browsers dispatch right after releasing a drag
      suppressClickUntilRef.current = performance.now() + 320;

      if (cancelled || dismissingRef.current) {
        resetPosition(true);
        return;
      }

      const now = performance.now();
      const offsetX = e.clientX - g.startX;
      const effectiveVelocityX =
        now - g.lastTime > TOAST_SWIPE_STALE_SAMPLE_MS ? 0 : g.velocityX;

      const decision = evaluateToastSwipeRelease({
        offsetX,
        velocityX: effectiveVelocityX,
        cardWidth: g.cardWidth,
      });

      if (!decision.dismiss || decision.direction === 0) {
        resetPosition(true);
        return;
      }

      dismissingRef.current = true;
      setIsDragging(false);
      setIsDismissing(true);
      stopActiveAnim();

      const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 390;
      const targetX = computeToastFlyOutX(decision.direction, g.cardWidth, viewportWidth);
      let completed = false;
      const triggerDismiss = () => {
        if (completed) return;
        completed = true;
        if (dismissFallbackTimerRef.current !== null) {
          window.clearTimeout(dismissFallbackTimerRef.current);
          dismissFallbackTimerRef.current = null;
        }
        onDismissRef.current();
      };

      const xAnim = animate(x, targetX, {
        duration: 0.16,
        ease: [0.2, 0.8, 0.2, 1],
        onComplete: triggerDismiss,
      });
      const opAnim = animate(dragOpacity, 0, {
        duration: 0.14,
        ease: 'easeOut',
      });
      activeAnimRef.current = {
        stop: () => {
          xAnim.stop();
          opAnim.stop();
        },
      };
      dismissFallbackTimerRef.current = window.setTimeout(triggerDismiss, 220);
    },
    [dragOpacity, resetPosition, stopActiveAnim, x],
  );

  const handleClickCapture = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    if (performance.now() < suppressClickUntilRef.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, []);

  return (
    <motion.div
      ref={cardRef}
      layout
      initial={{ opacity: 0, y: isMobile ? -12 : 16, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={
        isDismissing
          ? { opacity: 0, transition: { duration: 0.1 } }
          : { opacity: 0, x: isMobile ? 0 : 24, y: isMobile ? -8 : 0, scale: 0.96 }
      }
      transition={{ type: 'spring', stiffness: 460, damping: 34 }}
      style={{
        boxShadow: 'var(--shadow-floating)',
        x,
      }}
      className={`${isDismissing ? 'pointer-events-none' : 'pointer-events-auto'} overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)] ${
        enabled ? 'touch-pan-y select-none' : ''
      } ${isDragging ? 'cursor-grabbing' : ''} ${className}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishGesture(e, false)}
      onPointerCancel={(e) => finishGesture(e, true)}
      onClickCapture={handleClickCapture}
      role={role}
      aria-live={ariaLive}
      data-toast-swipeable={enabled ? 'true' : 'false'}
      {...dataAttributes}
    >
      <motion.div style={{ opacity: dragOpacity }}>{children}</motion.div>
    </motion.div>
  );
}

interface ToastStackProps {
  toasts: ToastNotification[];
  isMobile: boolean;
  onDismiss: (id: string) => void;
  onPauseDismiss?: (id: string) => void;
  onResumeDismiss?: (id: string) => void;
  onSelectPane: (paneKey: string) => void;
}

export function ToastStack({
  toasts,
  isMobile,
  onDismiss,
  onPauseDismiss,
  onResumeDismiss,
  onSelectPane,
}: ToastStackProps) {
  const { t } = useI18n();
  return (
    <div
      className={
        isMobile
          ? 'pointer-events-none fixed inset-x-3 top-14 z-50 mx-auto flex max-w-[440px] flex-col gap-2'
          : 'pointer-events-none fixed right-4 bottom-4 z-50 flex w-[348px] flex-col gap-2'
      }
      aria-live="polite"
    >
      <AnimatePresence initial={false}>
        {toasts.map((toast) => {
          const isAttention = toast.kind === 'needs_attention';
          const isCompleted = toast.kind === 'completed';
          const isError = toast.kind === 'error';

          const badgeText = isAttention
            ? t('toast.needs_attention')
            : isCompleted
              ? t('toast.completed')
              : isError
                ? t('toast.error')
                : t('toast.info');

          const iconColor = isAttention
            ? 'text-[var(--color-attention)]'
            : isCompleted
              ? 'text-[var(--color-completed)]'
              : isError
                ? 'text-[var(--color-error)]'
                : 'text-[var(--color-running)]';

          const Icon = isAttention
            ? Bell
            : isCompleted
              ? CheckCircle2
              : isError
                ? AlertCircle
                : Info;

          return (
            <SwipeableToastCard
              key={toast.id}
              enabled={isMobile}
              isMobile={isMobile}
              dataAttributes={{ 'data-toast-id': toast.id }}
              onDismiss={() => onDismiss(toast.id)}
              onDragStateChange={(dragging) => {
                if (dragging) {
                  onPauseDismiss?.(toast.id);
                } else {
                  onResumeDismiss?.(toast.id);
                }
              }}
            >
              <div className="flex items-start gap-2.5 p-3">
                <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconColor}`} strokeWidth={1.8} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-[11px] font-semibold ${iconColor}`}>{badgeText}</span>
                    {toast.subtitle && (
                      <span className="truncate font-mono-code text-[11px] text-[var(--text-muted)]">
                        {toast.subtitle}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[13px] font-medium text-[var(--text-primary)]">
                    {toast.title}
                  </div>
                  {toast.preview && (
                    <p className="mt-1 line-clamp-2 text-[12px] text-[var(--text-secondary)]">
                      {toast.preview}
                    </p>
                  )}
                  {toast.paneKey && (
                    <div className="mt-2 flex items-center justify-end">
                      <button
                        type="button"
                        onClick={() => {
                          onSelectPane(toast.paneKey!);
                          onDismiss(toast.id);
                        }}
                        className="inline-flex h-7 items-center gap-1 rounded bg-[var(--bg-accent-tint)] px-2.5 text-[12px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)]"
                      >
                        <span>{t('toast.view')}</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onDismiss(toast.id)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('toast.dismiss')}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </SwipeableToastCard>
          );
        })}
      </AnimatePresence>
    </div>
  );
}

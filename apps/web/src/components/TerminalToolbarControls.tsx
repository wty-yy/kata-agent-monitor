import { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Maximize, Minimize, Moon, Sun, ZoomIn, ZoomOut } from 'lucide-react';
import { useI18n } from '../hooks/useI18n';

export type TerminalFontSize = number;
export type TerminalFontSizeSetter = (
  next: TerminalFontSize | ((prev: TerminalFontSize) => TerminalFontSize),
) => void;

export const TERMINAL_FONT_STORAGE_KEY = 'am-term-font-size-v3';
export const MOBILE_TERMINAL_FONT_STORAGE_KEY = 'am-term-font-size-mobile-v1';
export const TERMINAL_FONT_AUTOFIT_STORAGE_KEY = 'am-term-font-autofit-v1';
export const MOBILE_TERMINAL_FONT_AUTOFIT_STORAGE_KEY = 'am-term-font-autofit-mobile-v1';
export const DEFAULT_TERMINAL_FONT_SIZE = 14;
export const DEFAULT_MOBILE_TERMINAL_FONT_SIZE = 12;
export const MIN_TERMINAL_FONT_SIZE = 6;
export const MAX_TERMINAL_FONT_SIZE = 28;

export function getDefaultTerminalFontSize(isMobile = false): number {
  return isMobile ? DEFAULT_MOBILE_TERMINAL_FONT_SIZE : DEFAULT_TERMINAL_FONT_SIZE;
}

export function getTerminalFontStorageKey(isMobile = false): string {
  return isMobile ? MOBILE_TERMINAL_FONT_STORAGE_KEY : TERMINAL_FONT_STORAGE_KEY;
}

export function getTerminalFontAutoFitStorageKey(isMobile = false): string {
  return isMobile ? MOBILE_TERMINAL_FONT_AUTOFIT_STORAGE_KEY : TERMINAL_FONT_AUTOFIT_STORAGE_KEY;
}

// Keep symbol-complete 1-cell monospace fallbacks (Menlo / DejaVu Sans Mono / Liberation Mono /
// Consolas / Noto Sans Mono / Courier New) strictly BEFORE CJK fonts so East-Asian-Ambiguous
// 1-cell terminal glyphs (≥, ≤, ≠, ±, ↔, ∈, arrows, math/set operators, box drawing, bullets)
// never fall into 2-cell full-width CJK glyphs and collide with the next cell in xterm.js.
export const TERMINAL_FONT_FAMILY =
  "'CaskaydiaCove Nerd Font Mono', 'CaskaydiaCove NFM', 'CaskaydiaCove Nerd Font', 'JetBrains Mono', 'Fira Code', 'Cascadia Mono', 'Cascadia Code', ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Monaco, 'DejaVu Sans Mono', 'Liberation Mono', Consolas, 'Ubuntu Mono', 'Roboto Mono', 'Droid Sans Mono', 'Noto Sans Mono', 'Courier New', 'AM Terminal Symbols', 'Noto Sans Mono CJK SC', 'Sarasa Mono SC', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', monospace";

export function clampTerminalFontSize(
  size: number,
  fallback: number = DEFAULT_TERMINAL_FONT_SIZE,
): number {
  if (!Number.isFinite(size)) return fallback;
  const stepped = Math.round(size * 2) / 2;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, stepped));
}

export function readStoredTerminalFontSize(isMobile = false): TerminalFontSize {
  const defaultSize = getDefaultTerminalFontSize(isMobile);
  const storageKey = getTerminalFontStorageKey(isMobile);
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return clampTerminalFontSize(parsed, defaultSize);
      }
    }
  } catch {
    // ignore storage errors
  }
  return defaultSize;
}

export function readStoredTerminalFontAutoFit(isMobile = false): boolean {
  const storageKey = getTerminalFontAutoFitStorageKey(isMobile);
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

export type ParsedFontSizeInput =
  | { kind: 'size'; value: number }
  | { kind: 'reset' }
  | { kind: 'invalid' };

export function parseTerminalFontSizeInput(
  raw: string,
  fallback: number = DEFAULT_TERMINAL_FONT_SIZE,
): ParsedFontSizeInput {
  const trimmed = raw.trim().replace(/\s*px$/i, '').trim();
  if (!trimmed || /^(?:auto|自动|适配|默认|reset|0)$/i.test(trimmed)) {
    return { kind: 'reset' };
  }
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return { kind: 'invalid' };
  }
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { kind: 'invalid' };
  }
  return { kind: 'size', value: clampTerminalFontSize(parsed, fallback) };
}

/**
 * Intercepts terminal-scoped zoom shortcuts (`Ctrl +`/`=`, `Ctrl -`, `Ctrl 0`)
 * and calls `preventDefault()` so the host browser page never zooms.
 * Returns `true` if the event was handled as a zoom action.
 */
export function handleTerminalZoomKeyEvent(
  ev: KeyboardEvent,
  onChangeFontSize: TerminalFontSizeSetter,
  defaultFontSize: number = DEFAULT_TERMINAL_FONT_SIZE,
  options?: {
    getBaseFontSize?: () => number;
    onReset?: () => void;
  },
): boolean {
  if (ev.type !== 'keydown') return false;
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return false;

  const isZoomIn =
    ev.key === '+' ||
    ev.key === '=' ||
    ev.code === 'Equal' ||
    ev.code === 'NumpadAdd';
  if (isZoomIn) {
    ev.preventDefault();
    ev.stopPropagation();
    const base = options?.getBaseFontSize?.();
    if (typeof base === 'number' && Number.isFinite(base)) {
      onChangeFontSize(clampTerminalFontSize(base + 1, defaultFontSize));
    } else {
      onChangeFontSize((prev) => clampTerminalFontSize(prev + 1, defaultFontSize));
    }
    return true;
  }

  const isZoomOut =
    !ev.shiftKey &&
    (ev.key === '-' || ev.code === 'Minus' || ev.code === 'NumpadSubtract');
  if (isZoomOut) {
    ev.preventDefault();
    ev.stopPropagation();
    const base = options?.getBaseFontSize?.();
    if (typeof base === 'number' && Number.isFinite(base)) {
      onChangeFontSize(clampTerminalFontSize(base - 1, defaultFontSize));
    } else {
      onChangeFontSize((prev) => clampTerminalFontSize(prev - 1, defaultFontSize));
    }
    return true;
  }

  const isReset =
    !ev.shiftKey &&
    (ev.key === '0' || ev.code === 'Digit0' || ev.code === 'Numpad0');
  if (isReset) {
    ev.preventDefault();
    ev.stopPropagation();
    if (options?.onReset) {
      options.onReset();
    } else {
      onChangeFontSize(defaultFontSize);
    }
    return true;
  }

  return false;
}

function formatFontSizeLabel(size: number): string {
  return Number.isInteger(size) ? String(size) : size.toFixed(1).replace(/\.0$/, '');
}

export function TerminalZoomControls({
  fontSize,
  defaultFontSize = DEFAULT_TERMINAL_FONT_SIZE,
  effectiveFontSize,
  autoFitCols,
  fontAutoFit = true,
  onChangeFontSize,
  onResetFontAutoFit,
  resetLabel,
  showResetButton = true,
}: {
  fontSize: TerminalFontSize;
  defaultFontSize?: number;
  effectiveFontSize?: number;
  autoFitCols?: number;
  fontAutoFit?: boolean;
  onChangeFontSize: TerminalFontSizeSetter;
  onResetFontAutoFit?: () => void;
  resetLabel?: string;
  showResetButton?: boolean;
}) {
  const { t } = useI18n();
  const resolvedResetLabel = resetLabel ?? t('term.resetFitLabel');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurCommitRef = useRef(false);

  const displayedSize =
    typeof effectiveFontSize === 'number' && Number.isFinite(effectiveFontSize)
      ? effectiveFontSize
      : fontSize;
  const isAutoShrunk =
    fontAutoFit &&
    typeof effectiveFontSize === 'number' &&
    Number.isFinite(effectiveFontSize) &&
    effectiveFontSize < defaultFontSize - 0.1;
  const isCustom = !fontAutoFit || Math.abs(fontSize - defaultFontSize) >= 0.05;
  const renderedLabel = formatFontSizeLabel(displayedSize);

  useEffect(() => {
    if (!editing) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [editing]);

  const startEditing = () => {
    skipBlurCommitRef.current = false;
    setDraft(renderedLabel);
    setEditing(true);
  };

  const commitDraft = () => {
    const parsed = parseTerminalFontSizeInput(draft, defaultFontSize);
    setEditing(false);
    if (parsed.kind === 'size') {
      onChangeFontSize(parsed.value);
    } else if (parsed.kind === 'reset') {
      if (onResetFontAutoFit) {
        onResetFontAutoFit();
      } else {
        onChangeFontSize(defaultFontSize);
      }
    }
  };

  const cancelEditing = () => {
    skipBlurCommitRef.current = true;
    setEditing(false);
  };

  const handleStep = (delta: number) => {
    if (editing) {
      skipBlurCommitRef.current = true;
      setEditing(false);
    }
    const next = clampTerminalFontSize(displayedSize + delta, defaultFontSize);
    onChangeFontSize(next);
  };

  const handleReset = () => {
    if (editing) {
      skipBlurCommitRef.current = true;
      setEditing(false);
    }
    if (onResetFontAutoFit) {
      onResetFontAutoFit();
    } else {
      onChangeFontSize(defaultFontSize);
    }
  };

  const inputTooltip = isAutoShrunk
    ? autoFitCols
      ? t('term.fontAutoShrunkTitle', {
          cols: autoFitCols,
          size: renderedLabel,
          min: MIN_TERMINAL_FONT_SIZE,
          max: MAX_TERMINAL_FONT_SIZE,
        })
      : t('term.fontAutoShrunkGenericTitle', {
          size: renderedLabel,
          min: MIN_TERMINAL_FONT_SIZE,
          max: MAX_TERMINAL_FONT_SIZE,
        })
    : t('term.fontCustomTitle', {
        size: renderedLabel,
        min: MIN_TERMINAL_FONT_SIZE,
        max: MAX_TERMINAL_FONT_SIZE,
      });

  const hasAutoFitButton = Boolean(onResetFontAutoFit) && showResetButton;

  return (
    <div
      className="flex items-center gap-0.5 rounded border p-0.5"
      style={{ borderColor: 'var(--term-border)' }}
      role="group"
      aria-label={t('term.zoomGroupAria')}
    >
      <button
        type="button"
        data-zoom-out="true"
        disabled={displayedSize <= MIN_TERMINAL_FONT_SIZE}
        onMouseDown={() => {
          if (editing) skipBlurCommitRef.current = true;
        }}
        onClick={() => handleStep(-1)}
        style={{ color: 'var(--term-fg)' }}
        className="flex h-5 w-5 cursor-pointer items-center justify-center rounded opacity-75 transition-all duration-150 hover:bg-white/10 hover:opacity-100 active:scale-[0.92] disabled:cursor-not-allowed disabled:opacity-25 disabled:hover:bg-transparent disabled:active:scale-100"
        title={t('term.zoomOutTitle')}
        aria-label={t('term.zoomOutAria')}
      >
        <ZoomOut className="h-3.5 w-3.5" />
      </button>

      {editing ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          data-font-size-input="true"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              skipBlurCommitRef.current = true;
              commitDraft();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              cancelEditing();
            } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const cur = Number.parseFloat(draft.replace(/\s*px$/i, '').trim());
              const base = Number.isFinite(cur) ? cur : displayedSize;
              const next = clampTerminalFontSize(
                base + (e.key === 'ArrowUp' ? 0.5 : -0.5),
                defaultFontSize,
              );
              setDraft(formatFontSizeLabel(next));
            }
          }}
          onKeyUp={(e) => e.stopPropagation()}
          onBlur={() => {
            if (skipBlurCommitRef.current) {
              skipBlurCommitRef.current = false;
              return;
            }
            commitDraft();
          }}
          aria-label={t('term.fontSizeInputAria')}
          placeholder={String(defaultFontSize)}
          style={{
            color: 'var(--term-fg)',
            backgroundColor: 'var(--term-bg)',
            borderColor: 'var(--color-accent)',
          }}
          className="h-5 w-[50px] rounded border px-1 text-center font-mono-code text-[11px] leading-none font-semibold tabular-nums outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={startEditing}
          data-effective-font-size={renderedLabel}
          data-auto-fit={isAutoShrunk ? 'true' : 'false'}
          data-font-size-trigger="true"
          style={
            !fontAutoFit || !hasAutoFitButton
              ? undefined
              : { color: 'var(--term-fg)' }
          }
          className={clsx(
            'inline-flex h-5 w-[50px] cursor-text items-center justify-center rounded px-1 font-mono-code text-[11px] leading-none whitespace-nowrap tabular-nums transition-all duration-150 hover:ring-1 hover:ring-[var(--border-accent)] active:scale-[0.95]',
            !fontAutoFit
              ? 'bg-[var(--bg-accent-tint)] font-semibold text-[var(--color-accent)]'
              : hasAutoFitButton
                ? 'opacity-90 hover:bg-white/10 hover:opacity-100'
                : isCustom
                  ? 'bg-[var(--bg-accent-tint)] font-semibold text-[var(--color-accent)]'
                  : 'opacity-85 hover:opacity-100',
          )}
          title={inputTooltip}
          aria-label={t('term.fontSizeTriggerAria', { size: renderedLabel })}
        >
          <span>{renderedLabel}px</span>
        </button>
      )}

      <button
        type="button"
        data-zoom-in="true"
        disabled={displayedSize >= MAX_TERMINAL_FONT_SIZE}
        onMouseDown={() => {
          if (editing) skipBlurCommitRef.current = true;
        }}
        onClick={() => handleStep(1)}
        style={{ color: 'var(--term-fg)' }}
        className="flex h-5 w-5 cursor-pointer items-center justify-center rounded opacity-75 transition-all duration-150 hover:bg-white/10 hover:opacity-100 active:scale-[0.92] disabled:cursor-not-allowed disabled:opacity-25 disabled:hover:bg-transparent disabled:active:scale-100"
        title={t('term.zoomInTitle')}
        aria-label={t('term.zoomInAria')}
      >
        <ZoomIn className="h-3.5 w-3.5" />
      </button>

      {hasAutoFitButton && (
        <button
          type="button"
          data-reset-autofit="true"
          data-autofit-active={fontAutoFit ? 'true' : 'false'}
          aria-pressed={fontAutoFit}
          onMouseDown={() => {
            if (editing) skipBlurCommitRef.current = true;
          }}
          onClick={handleReset}
          className={clsx(
            'ml-0.5 inline-flex h-5 cursor-pointer items-center justify-center rounded border px-1.5 font-sans text-[10.5px] leading-none whitespace-nowrap transition-all duration-150 active:scale-[0.95]',
            fontAutoFit
              ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] font-semibold text-[var(--color-accent)]'
              : 'border-[var(--term-border)] font-medium opacity-75 hover:bg-white/10 hover:opacity-100',
          )}
          style={fontAutoFit ? undefined : { color: 'var(--term-fg)' }}
          title={
            fontAutoFit
              ? t('term.autoFitActiveTitle', { label: resolvedResetLabel, size: defaultFontSize })
              : t('term.autoFitResetTitle', { label: resolvedResetLabel, size: defaultFontSize })
          }
          aria-label={
            fontAutoFit
              ? t('term.autoFitActiveAria', { label: resolvedResetLabel })
              : t('term.autoFitResetAria', { label: resolvedResetLabel })
          }
        >
          {resolvedResetLabel}
        </button>
      )}
    </div>
  );
}

export function TerminalThemeToggleButton({
  resolvedTheme,
  keepTerminalDark,
  onSetKeepTerminalDark,
}: {
  resolvedTheme: 'dark' | 'light';
  keepTerminalDark: boolean;
  onSetKeepTerminalDark: (keep: boolean) => void;
}) {
  const { t } = useI18n();
  if (resolvedTheme !== 'light') return null;
  return (
    <button
      type="button"
      onClick={() => onSetKeepTerminalDark(!keepTerminalDark)}
      className={clsx(
        'inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.96]',
        keepTerminalDark
          ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
          : 'border-[var(--term-border)] opacity-85 hover:opacity-100',
      )}
      title={keepTerminalDark ? t('term.darkTermTitle') : t('term.lightTermTitle')}
    >
      {keepTerminalDark ? <Moon className="h-3 w-3" /> : <Sun className="h-3 w-3" />}
      <span className="hidden sm:inline">{keepTerminalDark ? t('term.darkTerm') : t('term.lightTerm')}</span>
    </button>
  );
}

export function TerminalFullscreenButton({
  isFullscreen,
  onToggleFullscreen,
}: {
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-toggle-fullscreen="true"
      data-fullscreen={isFullscreen ? 'true' : 'false'}
      onClick={onToggleFullscreen}
      className={clsx(
        'inline-flex h-6 items-center gap-1 rounded border px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.95]',
        isFullscreen
          ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
          : 'border-[var(--term-border)] opacity-90 hover:opacity-100',
      )}
      title={isFullscreen ? t('term.exitFullscreen') : t('term.enterFullscreen')}
      aria-label={isFullscreen ? t('term.exitFullscreen') : t('term.enterFullscreen')}
    >
      {isFullscreen ? (
        <Minimize className="h-3 w-3 shrink-0" />
      ) : (
        <Maximize className="h-3 w-3 shrink-0" />
      )}
      <span>{isFullscreen ? t('term.exitShort') : t('term.fullscreenShort')}</span>
    </button>
  );
}

/**
 * Attaches smooth two-finger touch pinch-to-zoom on a terminal host element.
 * Maps pinch scale ratio to terminal fontSize with anti-jitter hysteresis and
 * prevents outer browser page zoom (including iOS Safari gesture events).
 */
export function attachTerminalPinchZoom(
  hostEl: HTMLElement,
  options: {
    getFontSize: () => number;
    getDefaultFontSize: () => number;
    onChangeFontSize: TerminalFontSizeSetter;
    onPinchStateChange?: (active: boolean, fontSize: number) => void;
  },
): () => void {
  let pinching = false;
  let startDistance = 0;
  let startFontSize = options.getFontSize();
  let lastAppliedFontSize = startFontSize;
  let lastEmitAt = 0;

  const getTouchDistance = (touches: TouchList): number => {
    if (touches.length < 2) return 0;
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  };

  const onTouchStart = (ev: TouchEvent) => {
    if (ev.touches.length === 2) {
      const dist = getTouchDistance(ev.touches);
      if (dist >= 16) {
        pinching = true;
        startDistance = dist;
        startFontSize = options.getFontSize();
        lastAppliedFontSize = startFontSize;
        lastEmitAt = 0;
        options.onPinchStateChange?.(true, lastAppliedFontSize);
        if (ev.cancelable) ev.preventDefault();
      }
    } else if (pinching && ev.touches.length !== 2) {
      pinching = false;
      options.onPinchStateChange?.(false, lastAppliedFontSize);
    }
  };

  const onTouchMove = (ev: TouchEvent) => {
    if (ev.touches.length !== 2) return;
    if (ev.cancelable) ev.preventDefault();
    ev.stopPropagation();

    const dist = getTouchDistance(ev.touches);
    if (dist < 12) return;

    if (!pinching || startDistance < 16) {
      pinching = true;
      startDistance = dist;
      startFontSize = options.getFontSize();
      lastAppliedFontSize = startFontSize;
      options.onPinchStateChange?.(true, lastAppliedFontSize);
      return;
    }

    const now = performance.now();
    if (now - lastEmitAt < 35) return;

    const scale = dist / startDistance;
    const rawTarget = startFontSize * scale;
    if (Math.abs(rawTarget - lastAppliedFontSize) >= 0.65) {
      const next = clampTerminalFontSize(Math.round(rawTarget), options.getDefaultFontSize());
      if (next !== lastAppliedFontSize) {
        lastAppliedFontSize = next;
        lastEmitAt = now;
        options.onChangeFontSize(next);
        options.onPinchStateChange?.(true, next);
      }
    }
  };

  const onTouchEnd = (ev: TouchEvent) => {
    if (pinching && ev.touches.length < 2) {
      pinching = false;
      options.onPinchStateChange?.(false, lastAppliedFontSize);
    }
  };

  // Block iOS Safari native page pinch-zoom inside the terminal viewport
  const onGesture = (ev: Event) => {
    if (ev.cancelable) ev.preventDefault();
  };

  hostEl.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
  hostEl.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
  hostEl.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
  hostEl.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });
  hostEl.addEventListener('gesturestart', onGesture, { passive: false });
  hostEl.addEventListener('gesturechange', onGesture, { passive: false });

  return () => {
    hostEl.removeEventListener('touchstart', onTouchStart, true);
    hostEl.removeEventListener('touchmove', onTouchMove, true);
    hostEl.removeEventListener('touchend', onTouchEnd, true);
    hostEl.removeEventListener('touchcancel', onTouchEnd, true);
    hostEl.removeEventListener('gesturestart', onGesture);
    hostEl.removeEventListener('gesturechange', onGesture);
  };
}

export function TerminalPinchZoomBadge({ fontSize }: { fontSize: number | null }) {
  const { t } = useI18n();
  if (fontSize === null) return null;
  return (
    <div
      data-pinch-zoom-badge="true"
      aria-live="polite"
      className="pointer-events-none absolute top-3 left-1/2 z-20 -translate-x-1/2 rounded-full border border-[var(--border-accent)] bg-[var(--bg-elevated)]/92 px-3 py-1 font-mono-code text-[12px] font-semibold text-[var(--text-primary)] tabular-nums backdrop-blur-xs"
      style={{ boxShadow: 'var(--shadow-floating)' }}
    >
      {t('term.pinchFontSize', { size: fontSize })}
    </div>
  );
}

export function TerminalClipboardBadge({ label }: { label: string | null }) {
  if (!label) return null;
  return (
    <div
      data-clipboard-badge="true"
      aria-live="polite"
      className="pointer-events-none absolute top-3 left-1/2 z-20 -translate-x-1/2 rounded-full border border-[var(--border-completed)] bg-[var(--bg-elevated)]/92 px-3 py-1 text-[11.5px] font-medium text-[var(--color-completed)] backdrop-blur-xs"
      style={{ boxShadow: 'var(--shadow-floating)' }}
    >
      {label}
    </div>
  );
}

import { useEffect, useRef } from 'react';
import type React from 'react';
import { Copy, X } from 'lucide-react';
import clsx from 'clsx';
import type { SelectionHandlePixels } from '../utils/terminal-clipboard';
import { useI18n } from '../hooks/useI18n';

export interface MobileTerminalSelectionHudProps {
  /** Whether in-place mobile selection mode is active */
  active: boolean;
  /** Number of currently selected characters in xterm */
  selectedCount: number;
  /** Start/end teardrop handle pixel coordinates relative to the terminal wrapper */
  handles: SelectionHandlePixels | null;
  /** Called while dragging the start or end teardrop handle */
  onDragHandle: (which: 'start' | 'end', clientX: number, clientY: number) => void;
  /** Called when the user releases a handle drag */
  onDragHandleEnd?: () => void;
  /** Copy current xterm selection to clipboard */
  onCopy: () => void;
  /** Select the whole logical line at the active selection/cursor row */
  onSelectLine: () => void;
  /** Clear selection and exit in-place selection mode */
  onClose: () => void;
}

interface SelectionTeardropHandleProps {
  which: 'start' | 'end';
  x: number;
  y: number;
  onDragHandle: (which: 'start' | 'end', clientX: number, clientY: number) => void;
  onDragHandleEnd?: () => void;
}

/**
 * Native `{ passive: false }` touch + mouse pointer drag handle so dragging never triggers
 * passive-listener warnings or browser scroll hijacking on mobile Chrome/Safari.
 */
function SelectionTeardropHandle({
  which,
  x,
  y,
  onDragHandle,
  onDragHandleEnd,
}: SelectionTeardropHandleProps) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const onDragRef = useRef(onDragHandle);
  onDragRef.current = onDragHandle;
  const onDragEndRef = useRef(onDragHandleEnd);
  onDragEndRef.current = onDragHandleEnd;

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;

    const onTouchStart = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      const t = ev.touches[0];
      onDragRef.current(which, t.clientX, t.clientY);
    };

    const onTouchMove = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      const t = ev.touches[0];
      onDragRef.current(which, t.clientX, t.clientY);
    };

    const onTouchEnd = (ev: TouchEvent) => {
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      onDragEndRef.current?.();
    };

    const onTouchCancel = (ev: TouchEvent) => {
      ev.stopPropagation();
      onDragEndRef.current?.();
    };

    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: false });
    el.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [which]);

  const safeX = which === 'start' ? Math.max(14, Math.round(x)) : Math.max(8, Math.round(x));
  const safeY = Math.round(y);

  return (
    <div
      ref={elRef}
      data-select-handle={which}
      className={clsx(
        'am-term-select-handle pointer-events-auto',
        which === 'start' ? 'am-term-select-handle-start' : 'am-term-select-handle-end',
      )}
      style={{
        transform: `translate3d(${safeX}px, ${safeY}px, 0)`,
      }}
      onPointerDown={(ev: React.PointerEvent) => {
        if (ev.pointerType === 'touch') return;
        ev.preventDefault();
        ev.stopPropagation();
        try {
          ev.currentTarget.setPointerCapture(ev.pointerId);
        } catch {
          // ignore
        }
        onDragHandle(which, ev.clientX, ev.clientY);
      }}
      onPointerMove={(ev: React.PointerEvent) => {
        if (ev.pointerType === 'touch' || ev.buttons === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        onDragHandle(which, ev.clientX, ev.clientY);
      }}
      onPointerUp={(ev: React.PointerEvent) => {
        if (ev.pointerType === 'touch') return;
        ev.stopPropagation();
        onDragHandleEnd?.();
      }}
    >
      <span className="am-term-select-handle-drop" />
    </div>
  );
}

/**
 * Unobtrusive in-place selection HUD rendered directly on top of the live xterm canvas:
 * - Zero new screen, zero text reflow, zero font-size jump.
 * - Compact floating pill at top-right (`复制` / `选整行` / `✕`).
 * - Two native-feel teardrop drag handles pinned to the start & end of the xterm highlight.
 */
export function MobileTerminalSelectionHud({
  active,
  selectedCount,
  handles,
  onDragHandle,
  onDragHandleEnd,
  onCopy,
  onSelectLine,
  onClose,
}: MobileTerminalSelectionHudProps) {
  const { t } = useI18n();
  if (!active) return null;

  return (
    <div
      data-terminal-inplace-select-hud="true"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      {/* Compact floating action pill — never replaces the terminal screen */}
      <div
        data-terminal-select-bar="true"
        className="am-term-select-pill pointer-events-auto absolute top-2 right-2 flex items-center gap-1 rounded-full border px-2 py-1 text-[11px] backdrop-blur-md"
        onTouchStart={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.preventDefault()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <span className="inline-flex items-center gap-1 pl-0.5 pr-1 font-medium whitespace-nowrap">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: 'var(--color-accent)' }}
          />
          <span style={{ color: 'var(--term-fg)' }}>
            {selectedCount > 0 ? t('selectHud.selectedCount', { count: selectedCount }) : t('selectHud.dragToSelect')}
          </span>
        </span>

        <button
          type="button"
          data-select-copy-selected="true"
          disabled={selectedCount === 0}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onCopy}
          className={clsx(
            'inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] font-medium whitespace-nowrap transition-colors active:scale-[0.95]',
            selectedCount > 0
              ? 'border-[var(--border-accent)] bg-[var(--color-accent)] text-[var(--color-accent-fg)]'
              : 'border-[var(--term-border)] text-[var(--term-muted)] opacity-55',
          )}
        >
          <Copy className="h-3 w-3 shrink-0" />
          <span>{t('common.copy')}</span>
        </button>

        <button
          type="button"
          data-select-current-line="true"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onSelectLine}
          className="inline-flex h-6 items-center rounded-full border px-2 text-[11px] font-medium whitespace-nowrap active:scale-[0.95]"
          style={{
            borderColor: 'var(--term-border)',
            color: 'var(--term-fg)',
          }}
        >
          {t('selectHud.selectLine')}
        </button>

        <button
          type="button"
          data-select-done="true"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClose}
          className="inline-flex h-6 w-6 items-center justify-center rounded-full border active:scale-[0.95]"
          style={{
            borderColor: 'var(--term-border)',
            color: 'var(--term-muted)',
          }}
          aria-label={t('selectHud.exit')}
          title={t('selectHud.exit')}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Start teardrop handle (bottom-left of selection start) */}
      {handles?.start.visible && (
        <SelectionTeardropHandle
          which="start"
          x={handles.start.x}
          y={handles.start.y}
          onDragHandle={onDragHandle}
          onDragHandleEnd={onDragHandleEnd}
        />
      )}

      {/* End teardrop handle (bottom-right of selection end) */}
      {handles?.end.visible && (
        <SelectionTeardropHandle
          which="end"
          x={handles.end.x}
          y={handles.end.y}
          onDragHandle={onDragHandle}
          onDragHandleEnd={onDragHandleEnd}
        />
      )}
    </div>
  );
}

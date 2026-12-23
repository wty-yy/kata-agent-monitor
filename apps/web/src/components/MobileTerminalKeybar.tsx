import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import clsx from 'clsx';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ImagePlus,
  Loader2,
  TextSelect,
  X,
} from 'lucide-react';
import {
  formatActiveModifiersLabel,
  hasActiveModifiers,
  type TerminalModifierKey,
  type TerminalModifierState,
  type TerminalSpecialKey,
} from '../utils/terminal-modifiers';
import { useI18n } from '../hooks/useI18n';
import type { MessageKey } from '../i18n';

export interface MobileTerminalKeybarProps {
  modifiers: TerminalModifierState;
  onToggleModifier: (mod: TerminalModifierKey) => void;
  onSendSequence?: (seq: string) => void;
  onSpecialKey: (key: TerminalSpecialKey) => void;
  selectMode?: boolean;
  onToggleSelectMode?: () => void;
  onUploadImages?: (files: File[]) => void;
  uploadingImage?: boolean;
  disabled?: boolean;
  className?: string;
}

type ArrowKey = 'left' | 'up' | 'down' | 'right';

const REPEAT_INITIAL_DELAY_MS = 350;
const REPEAT_INTERVAL_MS = 65;

const ARROW_BUTTONS: ReadonlyArray<{
  key: ArrowKey;
  labelKey: MessageKey;
  Icon: typeof ArrowLeft;
}> = [
  { key: 'left', labelKey: 'keybar.arrowLeft', Icon: ArrowLeft },
  { key: 'up', labelKey: 'keybar.arrowUp', Icon: ArrowUp },
  { key: 'down', labelKey: 'keybar.arrowDown', Icon: ArrowDown },
  { key: 'right', labelKey: 'keybar.arrowRight', Icon: ArrowRight },
];

const KEYCAP_BASE_CLASS =
  'relative inline-flex h-8 min-w-0 select-none touch-manipulation items-center justify-center rounded-md border px-1 font-mono-code text-[11px] leading-none font-medium whitespace-nowrap transition-[transform,background-color,border-color,color] duration-100 active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100';

const KEYCAP_IDLE_CLASS =
  'border-[var(--term-border,#2b3441)] bg-[var(--term-bg,#0d1117)]/90 text-[var(--term-fg,#e6edf3)] hover:border-[var(--border-hover,#3d5375)] active:bg-[var(--bg-active,rgba(148,163,184,0.16))]';

const KEYCAP_MOD_ACTIVE_CLASS =
  'border-[var(--color-accent,#3b82f6)] bg-[var(--bg-accent-tint,rgba(59,130,246,0.18))] text-[var(--color-accent,#60a5fa)] font-semibold shadow-[inset_0_0_0_1px_var(--border-accent,rgba(96,165,250,0.42))]';

export function MobileTerminalKeybar({
  modifiers,
  onToggleModifier,
  onSpecialKey,
  selectMode = false,
  onToggleSelectMode,
  onUploadImages,
  uploadingImage = false,
  disabled = false,
  className,
}: MobileTerminalKeybarProps) {
  const { t } = useI18n();
  const onSpecialKeyRef = useRef(onSpecialKey);
  onSpecialKeyRef.current = onSpecialKey;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const delayTimerRef = useRef<number | null>(null);
  const repeatTimerRef = useRef<number | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const lastArrowPointerDownAtRef = useRef<number>(0);
  const [pressedArrow, setPressedArrow] = useState<ArrowKey | null>(null);

  const stopRepeat = useCallback(() => {
    if (delayTimerRef.current !== null) {
      window.clearTimeout(delayTimerRef.current);
      delayTimerRef.current = null;
    }
    if (repeatTimerRef.current !== null) {
      window.clearInterval(repeatTimerRef.current);
      repeatTimerRef.current = null;
    }
    activePointerIdRef.current = null;
    setPressedArrow(null);
  }, []);

  useEffect(() => {
    if (disabled) {
      stopRepeat();
    }
  }, [disabled, stopRepeat]);

  useEffect(() => {
    const handleVisibilityOrBlur = () => {
      stopRepeat();
    };
    window.addEventListener('blur', handleVisibilityOrBlur);
    document.addEventListener('visibilitychange', handleVisibilityOrBlur);
    return () => {
      stopRepeat();
      window.removeEventListener('blur', handleVisibilityOrBlur);
      document.removeEventListener('visibilitychange', handleVisibilityOrBlur);
    };
  }, [stopRepeat]);

  // Prevent tapping keybar buttons from blurring xterm's hidden textarea
  // so the mobile soft keyboard never collapses mid-chord.
  const preventFocusLoss = useCallback(
    (e: ReactPointerEvent<HTMLElement> | ReactMouseEvent<HTMLElement>) => {
      e.preventDefault();
    },
    [],
  );

  const handleArrowPointerDown = useCallback(
    (key: ArrowKey, e: ReactPointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      if (disabled) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      stopRepeat();
      lastArrowPointerDownAtRef.current = performance.now();
      activePointerIdRef.current = e.pointerId;
      setPressedArrow(key);

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic pointer events without an active pointer ID
      }

      onSpecialKeyRef.current(key);

      delayTimerRef.current = window.setTimeout(() => {
        delayTimerRef.current = null;
        repeatTimerRef.current = window.setInterval(() => {
          onSpecialKeyRef.current(key);
        }, REPEAT_INTERVAL_MS);
      }, REPEAT_INITIAL_DELAY_MS);
    },
    [disabled, stopRepeat],
  );

  const handleArrowPointerEnd = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      if (
        activePointerIdRef.current !== null &&
        e.pointerId !== activePointerIdRef.current
      ) {
        return;
      }
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore release errors on detached/synthetic pointers
      }
      stopRepeat();
    },
    [stopRepeat],
  );

  const handleArrowClickFallback = useCallback(
    (key: ArrowKey) => {
      if (disabled) return;
      // Ignore the trailing click after a real pointerdown (already emitted once).
      if (performance.now() - lastArrowPointerDownAtRef.current < 500) {
        return;
      }
      onSpecialKeyRef.current(key);
    },
    [disabled],
  );

  const clearAllModifiers = useCallback(() => {
    if (disabled) return;
    if (modifiers.ctrl) onToggleModifier('ctrl');
    if (modifiers.alt) onToggleModifier('alt');
    if (modifiers.shift) onToggleModifier('shift');
  }, [disabled, modifiers.alt, modifiers.ctrl, modifiers.shift, onToggleModifier]);

  const stopBubbleOnly = useCallback(
    (e: ReactPointerEvent<HTMLElement> | ReactMouseEvent<HTMLElement>) => {
      e.stopPropagation();
    },
    [],
  );

  const handleOpenImagePicker = useCallback(() => {
    if (disabled || uploadingImage || !onUploadImages) return;
    const input = fileInputRef.current;
    if (!input) return;
    input.value = '';
    input.click();
  }, [disabled, uploadingImage, onUploadImages]);

  const handleImageInputChange = useCallback(
    (e: ReactChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (files.length > 0 && onUploadImages) {
        onUploadImages(files);
      }
    },
    [onUploadImages],
  );

  const anyModArmed = hasActiveModifiers(modifiers);
  const armedLabel = anyModArmed ? formatActiveModifiersLabel(modifiers) : '';

  return (
    <div
      data-mobile-keybar="true"
      role="toolbar"
      aria-label={t('keybar.toolbarAria')}
      onMouseDown={preventFocusLoss}
      className={clsx(
        'w-full max-w-full shrink-0 select-none touch-manipulation overflow-hidden border-t px-1.5 py-1',
        className,
      )}
      style={{
        backgroundColor: 'var(--term-toolbar-bg, #161b22)',
        borderColor: 'var(--term-border, #2b3441)',
        color: 'var(--term-fg, #e6edf3)',
        WebkitUserSelect: 'none',
        WebkitTouchCallout: 'none',
      }}
    >
      {/* Row 1: Esc, sticky modifiers (Ctrl / Alt / Shift), one-tap shortcuts (Ctrl+C, Alt+M), Tab, optional Select toggle */}
      <div className="flex w-full items-center gap-1">
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          data-keybar-key="esc"
          onPointerDown={preventFocusLoss}
          onMouseDown={preventFocusLoss}
          onClick={() => onSpecialKey('esc')}
          className={clsx(KEYCAP_BASE_CLASS, KEYCAP_IDLE_CLASS, 'flex-1')}
          aria-label={t('keybar.sendEsc')}
        >
          Esc
        </button>

        {(
          [
            { mod: 'ctrl', label: 'Ctrl', ariaKey: 'keybar.modCtrl' },
            { mod: 'alt', label: 'Alt', ariaKey: 'keybar.modAlt' },
            { mod: 'shift', label: 'Shift', ariaKey: 'keybar.modShift' },
          ] as const
        ).map(({ mod, label, ariaKey }) => {
          const active = modifiers[mod];
          const modName = t(ariaKey);
          return (
            <button
              key={mod}
              type="button"
              tabIndex={-1}
              disabled={disabled}
              data-keybar-mod={mod}
              data-active={active ? 'true' : 'false'}
              aria-pressed={active}
              aria-label={active ? t('keybar.disableMod', { mod: modName }) : t('keybar.enableMod', { mod: modName })}
              onPointerDown={preventFocusLoss}
              onMouseDown={preventFocusLoss}
              onClick={() => onToggleModifier(mod)}
              className={clsx(
                KEYCAP_BASE_CLASS,
                active ? KEYCAP_MOD_ACTIVE_CLASS : KEYCAP_IDLE_CLASS,
                mod === 'alt' ? 'flex-[0.9]' : mod === 'shift' ? 'flex-[1.08]' : 'flex-1',
              )}
            >
              <span>{label}</span>
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[var(--color-accent,#3b82f6)]"
                />
              )}
            </button>
          );
        })}

        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          data-keybar-key="ctrl_c"
          onPointerDown={preventFocusLoss}
          onMouseDown={preventFocusLoss}
          onClick={() => onSpecialKey('ctrl_c')}
          className={clsx(
            KEYCAP_BASE_CLASS,
            'flex-[1.32] border-[var(--border-error,rgba(251,113,133,0.38))] bg-[var(--bg-error-tint,rgba(244,63,94,0.15))] text-[10.5px] font-semibold text-[var(--color-error,#f43f5e)] active:bg-[var(--bg-error-tint,rgba(244,63,94,0.28))]',
          )}
          aria-label={t('keybar.sendCtrlC')}
        >
          Ctrl+C
        </button>

        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          data-keybar-key="alt_m"
          onPointerDown={preventFocusLoss}
          onMouseDown={preventFocusLoss}
          onClick={() => onSpecialKey('alt_m')}
          className={clsx(
            KEYCAP_BASE_CLASS,
            'flex-[1.24] border-[var(--border-monitoring,rgba(167,139,250,0.40))] bg-[var(--bg-monitoring-tint,rgba(167,139,250,0.15))] text-[10.5px] font-semibold text-[var(--color-monitoring,#a78bfa)] active:bg-[var(--bg-monitoring-tint,rgba(167,139,250,0.28))]',
          )}
          aria-label={t('keybar.sendAltM')}
        >
          Alt+M
        </button>

        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          data-keybar-key="tab"
          onPointerDown={preventFocusLoss}
          onMouseDown={preventFocusLoss}
          onClick={() => onSpecialKey('tab')}
          className={clsx(KEYCAP_BASE_CLASS, KEYCAP_IDLE_CLASS, 'flex-[0.94]')}
          aria-label={t('keybar.sendTab')}
        >
          Tab
        </button>

        {onToggleSelectMode && (
          <button
            type="button"
            tabIndex={-1}
            disabled={disabled}
            data-keybar-select="true"
            data-active={selectMode ? 'true' : 'false'}
            aria-pressed={selectMode}
            aria-label={selectMode ? t('keybar.exitSelect') : t('keybar.enterSelect')}
            onPointerDown={preventFocusLoss}
            onMouseDown={preventFocusLoss}
            onClick={onToggleSelectMode}
            className={clsx(
              KEYCAP_BASE_CLASS,
              'flex-[1.18] gap-0.5 font-sans text-[11px]',
              selectMode
                ? 'border-[var(--border-attention,rgba(251,191,36,0.5))] bg-[var(--bg-attention-tint,rgba(245,158,11,0.16))] font-semibold text-[var(--color-attention,#f59e0b)]'
                : KEYCAP_IDLE_CLASS,
            )}
          >
            <TextSelect className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('keybar.select')}</span>
          </button>
        )}
      </div>

      {/* Row 2: Image upload button + armed-modifier/select live badge + repeating arrow D-pad */}
      <div className="mt-1 flex w-full items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {onUploadImages && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                tabIndex={-1}
                aria-hidden="true"
                data-keybar-image-input="true"
                onPointerDown={stopBubbleOnly}
                onMouseDown={stopBubbleOnly}
                onChange={handleImageInputChange}
                className="sr-only"
              />
              <button
                type="button"
                tabIndex={-1}
                disabled={disabled || uploadingImage}
                data-keybar-upload-image="true"
                aria-label={uploadingImage ? t('keybar.uploadingImageAria') : t('keybar.uploadImageAria')}
                title={t('keybar.uploadImageTitle')}
                onPointerDown={stopBubbleOnly}
                onMouseDown={stopBubbleOnly}
                onClick={handleOpenImagePicker}
                className={clsx(
                  'inline-flex h-7 shrink-0 select-none touch-manipulation items-center justify-center gap-1 rounded-md border px-2 font-sans text-[11px] leading-none font-medium whitespace-nowrap transition-[transform,background-color,border-color,color] duration-100 active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-55',
                  uploadingImage
                    ? 'border-[var(--color-accent,#3b82f6)] bg-[var(--bg-accent-tint,rgba(59,130,246,0.18))] text-[var(--color-accent,#60a5fa)]'
                    : KEYCAP_IDLE_CLASS,
                )}
              >
                {uploadingImage ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                ) : (
                  <ImagePlus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{uploadingImage ? t('keybar.uploading') : t('keybar.image')}</span>
              </button>
            </>
          )}

          {anyModArmed ? (
            <button
              type="button"
              tabIndex={-1}
              disabled={disabled}
              data-keybar-armed-badge="true"
              onPointerDown={preventFocusLoss}
              onMouseDown={preventFocusLoss}
              onClick={clearAllModifiers}
              className="inline-flex h-7 max-w-full min-w-0 items-center gap-1 rounded-md border border-[var(--border-accent,rgba(96,165,250,0.42))] bg-[var(--bg-accent-tint,rgba(59,130,246,0.16))] px-2 text-[11px] font-medium text-[var(--color-accent,#60a5fa)] active:scale-[0.97]"
              title={t('keybar.clearModTitle')}
              aria-label={t('keybar.clearModAria', { label: armedLabel })}
            >
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-accent,#3b82f6)]"
              />
              <span className="truncate font-mono-code">
                {armedLabel}+... <span className="font-sans">{t('keybar.waitingInput')}</span>
              </span>
              <X className="h-3 w-3 shrink-0 opacity-80" aria-hidden="true" />
            </button>
          ) : selectMode ? (
            <span
              data-keybar-select-badge="true"
              className="inline-flex h-7 max-w-full min-w-0 items-center gap-1 rounded-md border border-[var(--border-attention,rgba(251,191,36,0.38))] bg-[var(--bg-attention-tint,rgba(245,158,11,0.14))] px-2 text-[11px] font-medium text-[var(--color-attention,#f59e0b)]"
            >
              <span className="truncate">{t('keybar.selectModeBadge')}</span>
            </span>
          ) : (
            <span
              className="truncate pl-0.5 text-[10.5px] leading-none"
              style={{ color: 'var(--term-muted, #8b949e)' }}
            >
              {t('keybar.modHint')}
            </span>
          )}
        </div>

        <div
          className="flex shrink-0 items-center gap-1"
          role="group"
          aria-label={t('keybar.arrowsAria')}
        >
          {ARROW_BUTTONS.map(({ key, labelKey, Icon }) => {
            const isPressed = pressedArrow === key;
            return (
              <button
                key={key}
                type="button"
                tabIndex={-1}
                disabled={disabled}
                data-keybar-key={key}
                data-pressed={isPressed ? 'true' : 'false'}
                aria-label={t(labelKey)}
                onPointerDown={(e) => handleArrowPointerDown(key, e)}
                onPointerUp={handleArrowPointerEnd}
                onPointerCancel={handleArrowPointerEnd}
                onLostPointerCapture={handleArrowPointerEnd}
                onMouseDown={preventFocusLoss}
                onClick={() => handleArrowClickFallback(key)}
                className={clsx(
                  KEYCAP_BASE_CLASS,
                  'w-10 px-0',
                  isPressed
                    ? 'scale-[0.94] border-[var(--border-accent,rgba(96,165,250,0.42))] bg-[var(--bg-accent-tint,rgba(59,130,246,0.16))] text-[var(--color-accent,#60a5fa)]'
                    : KEYCAP_IDLE_CLASS,
                )}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

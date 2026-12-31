import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CornerDownLeft,
  ImagePlus,
  Keyboard,
  Loader2,
  Slash,
  TextSelect,
  X,
} from 'lucide-react';
import type { AgentKind } from '@agent-monitor/shared';
import {
  applyModifiersToData,
  formatActiveModifiersLabel,
  hasActiveModifiers,
  type TerminalModifierKey,
  type TerminalModifierState,
  type TerminalSpecialKey,
} from '../utils/terminal-modifiers';
import { isLikelyImageFile } from '../utils/terminal-clipboard';
import {
  applySlashCommandSelection,
  extractSlashDraftQuery,
  getSlashAgentBadgeLabel,
  getSlashCommandsForAgent,
  matchSlashCommands,
  type SlashCommandItem,
} from '../utils/slash-commands';
import { useI18n } from '../hooks/useI18n';
import type { MessageKey } from '../i18n';

export interface MobileTerminalKeybarProps {
  paneKey?: string;
  agentKind?: AgentKind | null;
  agyVariant?: string | null;
  modifiers: TerminalModifierState;
  onToggleModifier: (mod: TerminalModifierKey) => void;
  onSendSequence?: (seq: string) => void;
  onSendText?: (text: string, submit: boolean) => void;
  onComposerFocusChange?: (focused: boolean) => void;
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
const COMPOSER_MIN_H_PX = 32;
const COMPOSER_MAX_H_PX = 108;

// Preserve unsent per-pane mobile drafts briefly across pane switches
const draftByPaneMap = new Map<string, string>();

const KEYCAP_BASE_CLASS =
  'relative inline-flex h-[28px] min-w-0 select-none touch-manipulation items-center justify-center rounded-md border px-1.5 font-mono-code text-[11px] leading-none font-medium whitespace-nowrap transition-[transform,background-color,border-color,color] duration-100 active:scale-[0.94] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100';

const KEYCAP_IDLE_CLASS =
  'border-[var(--term-border,#2b3441)] bg-[var(--term-bg,#0d1117)]/90 text-[var(--term-fg,#e6edf3)] hover:border-[var(--border-hover,#3d5375)] active:bg-[var(--bg-active,rgba(148,163,184,0.16))]';

const KEYCAP_MOD_ACTIVE_CLASS =
  'border-[var(--color-accent,#3b82f6)] bg-[var(--bg-accent-tint,rgba(59,130,246,0.18))] text-[var(--color-accent,#60a5fa)] font-semibold shadow-[inset_0_0_0_1px_var(--border-accent,rgba(96,165,250,0.42))]';

export function MobileTerminalKeybar({
  paneKey,
  agentKind,
  agyVariant,
  modifiers,
  onToggleModifier,
  onSendSequence,
  onSendText,
  onComposerFocusChange,
  onSpecialKey,
  selectMode = false,
  onToggleSelectMode,
  onUploadImages,
  uploadingImage = false,
  disabled = false,
  className,
}: MobileTerminalKeybarProps) {
  const { locale, t } = useI18n();
  const onSpecialKeyRef = useRef(onSpecialKey);
  onSpecialKeyRef.current = onSpecialKey;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const slashListRef = useRef<HTMLDivElement | null>(null);

  const [draft, setDraft] = useState<string>(() => (paneKey ? draftByPaneMap.get(paneKey) ?? '' : ''));
  const [moreKeysOpen, setMoreKeysOpen] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [dismissedSlashDraft, setDismissedSlashDraft] = useState<string | null>(null);
  const [activeSlashIndex, setActiveSlashIndex] = useState(0);

  const delayTimerRef = useRef<number | null>(null);
  const repeatTimerRef = useRef<number | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const lastArrowPointerDownAtRef = useRef<number>(0);
  const [pressedArrow, setPressedArrow] = useState<ArrowKey | null>(null);

  // Sync draft cleanly when switching panes
  const prevPaneKeyRef = useRef<string | undefined>(paneKey);
  useEffect(() => {
    if (prevPaneKeyRef.current === paneKey) return;
    prevPaneKeyRef.current = paneKey;
    setDraft(paneKey ? draftByPaneMap.get(paneKey) ?? '' : '');
    setDismissedSlashDraft(null);
    setActiveSlashIndex(0);
  }, [paneKey]);

  const updateDraft = useCallback(
    (next: string) => {
      setDraft(next);
      setDismissedSlashDraft((prev) => (prev !== null && prev !== next ? null : prev));
      if (paneKey) {
        if (next) {
          if (draftByPaneMap.size > 64) {
            const firstKey = draftByPaneMap.keys().next().value;
            if (firstKey !== undefined) draftByPaneMap.delete(firstKey);
          }
          draftByPaneMap.set(paneKey, next);
        } else {
          draftByPaneMap.delete(paneKey);
        }
      }
    },
    [paneKey],
  );

  // Slash-command autocomplete catalog & live closest-match ranking
  const slashCommands = useMemo(() => getSlashCommandsForAgent(agentKind), [agentKind]);
  const slashTrigger = useMemo(
    () => extractSlashDraftQuery(draft, slashCommands),
    [draft, slashCommands],
  );
  const slashMatches = useMemo(
    () => (slashTrigger ? matchSlashCommands(slashTrigger.query, slashCommands, locale) : []),
    [locale, slashCommands, slashTrigger],
  );
  const slashMenuOpen = Boolean(
    !disabled &&
      onSendText &&
      slashTrigger !== null &&
      dismissedSlashDraft !== draft &&
      slashMatches.length > 0,
  );
  const safeActiveSlashIndex =
    slashMatches.length > 0 ? Math.min(activeSlashIndex, slashMatches.length - 1) : 0;
  const slashAgentLabel = useMemo(
    () => getSlashAgentBadgeLabel(agentKind, agyVariant),
    [agentKind, agyVariant],
  );

  // Always highlight the closest match (index 0) whenever the query changes
  const prevSlashQueryRef = useRef<string | null>(null);
  useEffect(() => {
    const nextQuery = slashTrigger ? slashTrigger.query : null;
    if (prevSlashQueryRef.current !== nextQuery) {
      prevSlashQueryRef.current = nextQuery;
      setActiveSlashIndex(0);
    }
  }, [slashTrigger]);

  // Keep the highlighted slash command row scrolled into view when navigating via ↑/↓
  useEffect(() => {
    if (!slashMenuOpen) return;
    const listEl = slashListRef.current;
    if (!listEl) return;
    const activeEl = listEl.querySelector<HTMLElement>('[data-slash-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [safeActiveSlashIndex, slashMenuOpen]);

  const handleSelectSlashCommand = useCallback(
    (item: SlashCommandItem) => {
      const nextText = applySlashCommandSelection(slashTrigger?.leadingSpace ?? '', item);
      setDismissedSlashDraft(nextText);
      setActiveSlashIndex(0);
      setDraft(nextText);
      if (paneKey) {
        draftByPaneMap.set(paneKey, nextText);
      }
      window.requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        try {
          ta.focus({ preventScroll: true });
        } catch {
          ta.focus();
        }
        const pos = nextText.length;
        try {
          ta.setSelectionRange(pos, pos);
        } catch {
          // ignore
        }
      });
    },
    [paneKey, slashTrigger],
  );

  const handleStepSlashSelection = useCallback(
    (delta: number) => {
      setActiveSlashIndex((prev) => {
        const len = slashMatches.length;
        if (len <= 0) return 0;
        const clamped = Math.min(prev, len - 1);
        return (clamped + delta + len) % len;
      });
    },
    [slashMatches.length],
  );

  const dispatchKeybarSpecialKeyRef = useRef<(key: TerminalSpecialKey) => void>(onSpecialKey);
  dispatchKeybarSpecialKeyRef.current = (key: TerminalSpecialKey) => {
    if (slashMenuOpen) {
      if (key === 'up') {
        handleStepSlashSelection(-1);
        return;
      }
      if (key === 'down') {
        handleStepSlashSelection(1);
        return;
      }
      if (key === 'tab') {
        const selected = slashMatches[safeActiveSlashIndex];
        if (selected) {
          handleSelectSlashCommand(selected.item);
          return;
        }
      }
      if (key === 'esc') {
        setDismissedSlashDraft(draft);
        return;
      }
    }
    onSpecialKeyRef.current(key);
  };

  // Exact single-line (32px) -> auto-grow up to 108px without visible scrollbars
  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!el.value) {
      el.style.height = `${COMPOSER_MIN_H_PX}px`;
      el.style.overflowY = 'hidden';
      return;
    }
    el.style.overflowY = 'hidden';
    el.style.height = `${COMPOSER_MIN_H_PX}px`;
    const scrollH = el.scrollHeight;
    const nextH = Math.max(COMPOSER_MIN_H_PX, Math.min(scrollH, COMPOSER_MAX_H_PX));
    el.style.height = `${nextH}px`;
    el.style.overflowY = scrollH > COMPOSER_MAX_H_PX ? 'auto' : 'hidden';
  }, []);

  useEffect(() => {
    syncTextareaHeight();
  }, [draft, paneKey, syncTextareaHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncTextareaHeight();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncTextareaHeight]);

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

  // Prevent tapping keybar shortcut buttons from blurring the active composer or terminal textarea
  // so the mobile soft keyboard never flickers or collapses unexpectedly.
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

      dispatchKeybarSpecialKeyRef.current(key);

      delayTimerRef.current = window.setTimeout(() => {
        delayTimerRef.current = null;
        repeatTimerRef.current = window.setInterval(() => {
          dispatchKeybarSpecialKeyRef.current(key);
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
      if (performance.now() - lastArrowPointerDownAtRef.current < 500) {
        return;
      }
      dispatchKeybarSpecialKeyRef.current(key);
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
  const hasDraft = draft.length > 0;

  const handleComposerChange = useCallback(
    (e: ReactChangeEvent<HTMLTextAreaElement>) => {
      const nextVal = e.target.value;
      // When a sticky modifier (Ctrl / Alt) is armed and user types a single character on an empty composer,
      // convert & dispatch the control/meta chord straight to the terminal!
      if (
        (modifiers.ctrl || modifiers.alt) &&
        draft.length === 0 &&
        nextVal.length === 1 &&
        onSendSequence
      ) {
        const applied = applyModifiersToData(nextVal, modifiers);
        if (applied.consumed) {
          clearAllModifiers();
          onSendSequence(applied.data);
          updateDraft('');
          return;
        }
      }
      updateDraft(nextVal);
    },
    [clearAllModifiers, draft.length, modifiers, onSendSequence, updateDraft],
  );

  const handleSendComposer = useCallback(
    (submit: boolean) => {
      if (disabled || !onSendText) return;
      if (!draft.length) {
        if (submit) {
          onSendText('', true);
        }
        return;
      }
      const payload = draft;
      updateDraft('');
      onSendText(payload, submit);
    },
    [disabled, draft, onSendText, updateDraft],
  );

  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;

      if (slashMenuOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          handleStepSlashSelection(1);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          handleStepSlashSelection(-1);
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          const selected = slashMatches[safeActiveSlashIndex];
          if (selected) handleSelectSlashCommand(selected.item);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          setDismissedSlashDraft(draft);
          return;
        }
      }

      // On desktop narrow windows (fine pointer), Enter submits & Shift+Enter adds newline;
      // on touch phones (coarse pointer), Return adds newline cleanly like WeChat and the ↑ button sends.
      const isCoarse =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(pointer: coarse)').matches;
      if (!isCoarse && e.key === 'Enter' && !e.shiftKey) {
        if (slashMenuOpen) {
          const selected = slashMatches[safeActiveSlashIndex];
          if (selected && draft.trim().toLowerCase() !== selected.item.command.toLowerCase()) {
            e.preventDefault();
            handleSelectSlashCommand(selected.item);
            return;
          }
        }
        e.preventDefault();
        handleSendComposer(true);
      }
    },
    [
      draft,
      handleSelectSlashCommand,
      handleSendComposer,
      handleStepSlashSelection,
      safeActiveSlashIndex,
      slashMatches,
      slashMenuOpen,
    ],
  );

  const handleComposerPaste = useCallback(
    (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
      if (!onUploadImages) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const pastedImages: File[] = [];
      for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f && isLikelyImageFile(f)) pastedImages.push(f);
        }
      }
      if (pastedImages.length > 0) {
        e.preventDefault();
        onUploadImages(pastedImages);
      }
    },
    [onUploadImages],
  );

  const renderArrowButton = (
    key: ArrowKey,
    labelKey: MessageKey,
    Icon: typeof ArrowLeft,
    widthClass = 'w-8',
  ) => {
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
          widthClass,
          'shrink-0 px-0',
          isPressed
            ? 'scale-[0.94] border-[var(--border-accent,rgba(96,165,250,0.42))] bg-[var(--bg-accent-tint,rgba(59,130,246,0.16))] text-[var(--color-accent,#60a5fa)]'
            : KEYCAP_IDLE_CLASS,
        )}
      >
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    );
  };

  return (
    <div
      data-mobile-keybar="true"
      role="toolbar"
      aria-label={t('keybar.toolbarAria')}
      className={clsx(
        'relative z-30 w-full max-w-full shrink-0 touch-manipulation overflow-visible border-t px-1.5 pt-1 pb-1.5',
        className,
      )}
      style={{
        backgroundColor: 'var(--term-toolbar-bg, #161b22)',
        borderColor: 'var(--term-border, #2b3441)',
        color: 'var(--term-fg, #e6edf3)',
      }}
    >
      {/* Gemini-style upward slash-command autocomplete popup */}
      <AnimatePresence>
        {slashMenuOpen && (
          <motion.div
            key="mobile-slash-command-menu"
            initial={{ opacity: 0, y: 8, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.985 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
            role="listbox"
            data-mobile-slash-menu="true"
            aria-label={t('keybar.slashMenuAria')}
            onPointerDown={stopBubbleOnly}
            className="absolute inset-x-1.5 bottom-full z-40 mb-1.5 overflow-hidden rounded-xl border border-[var(--term-border,#2b3441)] bg-[var(--bg-elevated,#161b22)]/96 backdrop-blur-md"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            {/* Compact header */}
            <div className="flex items-center justify-between gap-2 border-b border-[var(--term-border,#2b3441)]/80 bg-[var(--term-toolbar-bg,#161b22)]/90 px-2.5 py-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <Slash
                  className="h-3 w-3 shrink-0 text-[var(--color-accent,#60a5fa)]"
                  aria-hidden="true"
                />
                <span className="truncate text-[11px] font-semibold text-[var(--term-fg,#e6edf3)]">
                  {t('keybar.slashMenuHeader', { agent: slashAgentLabel })}
                </span>
                <span className="shrink-0 rounded bg-[var(--bg-surface-2,rgba(148,163,184,0.14))] px-1.5 py-[1px] font-mono-code text-[10px] text-[var(--term-muted,#8b949e)] tabular-nums">
                  {t('keybar.slashMenuCount', { count: slashMatches.length })}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="hidden text-[10px] text-[var(--term-muted,#8b949e)] min-[360px]:inline">
                  {t('keybar.slashMenuTabHint')}
                </span>
                <button
                  type="button"
                  tabIndex={-1}
                  data-mobile-slash-close="true"
                  aria-label={t('keybar.slashMenuClose')}
                  onMouseDown={preventFocusLoss}
                  onClick={() => setDismissedSlashDraft(draft)}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--term-muted,#8b949e)] hover:bg-[var(--bg-hover)] hover:text-[var(--term-fg,#e6edf3)]"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Scrollable closest-match command rows */}
            <div
              ref={slashListRef}
              className="max-h-[212px] touch-pan-y overflow-y-auto overscroll-contain py-1"
            >
              {slashMatches.map((match, idx) => {
                const isActive = idx === safeActiveSlashIndex;
                const matchedSet = new Set(match.matchedIndices);
                const desc = locale === 'zh-CN' ? match.item.zh : match.item.en;
                return (
                  <button
                    key={match.item.command}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isActive}
                    data-slash-command={match.item.command}
                    data-slash-active={isActive ? 'true' : 'false'}
                    onMouseDown={preventFocusLoss}
                    onClick={() => handleSelectSlashCommand(match.item)}
                    className={clsx(
                      'relative flex w-full items-center justify-between gap-2.5 px-2.5 py-2 text-left transition-colors active:scale-[0.995]',
                      isActive
                        ? 'bg-[var(--bg-accent-tint,rgba(59,130,246,0.16))]'
                        : 'hover:bg-[var(--bg-hover,rgba(148,163,184,0.08))]',
                    )}
                  >
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-1 left-0 w-[3px] rounded-r bg-[var(--color-accent,#3b82f6)]"
                      />
                    )}
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 font-mono-code text-[12.5px] leading-tight">
                        <span className="font-semibold text-[var(--term-fg,#e6edf3)]">
                          {Array.from(match.item.command).map((ch, ci) => (
                            <span
                              key={ci}
                              className={
                                matchedSet.has(ci)
                                  ? 'text-[var(--color-accent,#60a5fa)]'
                                  : undefined
                              }
                            >
                              {ch}
                            </span>
                          ))}
                        </span>
                        {match.item.argHint && (
                          <span className="text-[11px] font-normal text-[var(--term-muted,#8b949e)]">
                            {match.item.argHint}
                          </span>
                        )}
                        {match.matchedAlias && (
                          <span className="rounded bg-[var(--bg-surface-2,rgba(148,163,184,0.14))] px-1 py-[0.5px] text-[10px] font-normal text-[var(--color-accent,#60a5fa)]">
                            = {match.matchedAlias}
                          </span>
                        )}
                      </div>
                      <span className="truncate font-sans text-[11px] leading-snug text-[var(--term-muted,#8b949e)]">
                        {desc}
                      </span>
                    </div>
                    {isActive && (
                      <span className="shrink-0 rounded border border-[var(--border-accent,rgba(96,165,250,0.42))] bg-[var(--bg-accent-tint,rgba(59,130,246,0.14))] px-1.5 py-0.5 font-mono-code text-[9.5px] font-semibold text-[var(--color-accent,#60a5fa)]">
                        Tab
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Row 1: Compact 1-tap quick terminal keys (always accessible right above the WeChat composer) */}
      <div className="flex w-full items-center gap-1 select-none">
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          data-keybar-key="esc"
          onPointerDown={preventFocusLoss}
          onMouseDown={preventFocusLoss}
          onClick={() => dispatchKeybarSpecialKeyRef.current('esc')}
          className={clsx(KEYCAP_BASE_CLASS, KEYCAP_IDLE_CLASS, 'flex-1')}
          aria-label={t('keybar.sendEsc')}
        >
          Esc
        </button>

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
            'flex-[1.2] border-[var(--border-error,rgba(251,113,133,0.38))] bg-[var(--bg-error-tint,rgba(244,63,94,0.15))] text-[10.5px] font-semibold text-[var(--color-error,#f43f5e)] active:bg-[var(--bg-error-tint,rgba(244,63,94,0.28))]',
          )}
          aria-label={t('keybar.sendCtrlC')}
        >
          Ctrl+C
        </button>

        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          data-keybar-key="tab"
          onPointerDown={preventFocusLoss}
          onMouseDown={preventFocusLoss}
          onClick={() => dispatchKeybarSpecialKeyRef.current('tab')}
          className={clsx(
            KEYCAP_BASE_CLASS,
            slashMenuOpen ? KEYCAP_MOD_ACTIVE_CLASS : KEYCAP_IDLE_CLASS,
            'flex-[0.95]',
          )}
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
              'flex-[1.15] gap-0.5 font-sans text-[11px]',
              selectMode
                ? 'border-[var(--border-attention,rgba(251,191,36,0.5))] bg-[var(--bg-attention-tint,rgba(245,158,11,0.16))] font-semibold text-[var(--color-attention,#f59e0b)]'
                : KEYCAP_IDLE_CLASS,
            )}
          >
            <TextSelect className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('keybar.select')}</span>
          </button>
        )}

        {renderArrowButton('up', 'keybar.arrowUp', ArrowUp, 'w-[30px]')}
        {renderArrowButton('down', 'keybar.arrowDown', ArrowDown, 'w-[30px]')}

        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          data-keybar-more="true"
          aria-expanded={moreKeysOpen}
          aria-label={moreKeysOpen ? t('keybar.hideMoreKeys') : t('keybar.moreKeys')}
          title={moreKeysOpen ? t('keybar.hideMoreKeys') : t('keybar.moreKeys')}
          onPointerDown={preventFocusLoss}
          onMouseDown={preventFocusLoss}
          onClick={() => setMoreKeysOpen((v) => !v)}
          className={clsx(
            KEYCAP_BASE_CLASS,
            'w-[32px] shrink-0 px-0',
            moreKeysOpen || anyModArmed ? KEYCAP_MOD_ACTIVE_CLASS : KEYCAP_IDLE_CLASS,
          )}
        >
          <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
          {anyModArmed && !moreKeysOpen && (
            <span
              aria-hidden="true"
              className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[var(--color-accent,#3b82f6)]"
            />
          )}
        </button>
      </div>

      {/* Expandable Extra Keys Tray: sticky Ctrl / Alt / Shift, Alt+M, Left / Right arrows, optional Insert-only */}
      <AnimatePresence initial={false}>
        {(moreKeysOpen || anyModArmed) && (
          <motion.div
            key="keybar-extra-tray"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden select-none"
          >
            <div className="mt-1 flex w-full items-center gap-1">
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
                    aria-label={
                      active
                        ? t('keybar.disableMod', { mod: modName })
                        : t('keybar.enableMod', { mod: modName })
                    }
                    onPointerDown={preventFocusLoss}
                    onMouseDown={preventFocusLoss}
                    onClick={() => onToggleModifier(mod)}
                    className={clsx(
                      KEYCAP_BASE_CLASS,
                      active ? KEYCAP_MOD_ACTIVE_CLASS : KEYCAP_IDLE_CLASS,
                      'flex-1',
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
                data-keybar-key="alt_m"
                onPointerDown={preventFocusLoss}
                onMouseDown={preventFocusLoss}
                onClick={() => onSpecialKey('alt_m')}
                className={clsx(
                  KEYCAP_BASE_CLASS,
                  'flex-[1.1] border-[var(--border-monitoring,rgba(167,139,250,0.40))] bg-[var(--bg-monitoring-tint,rgba(167,139,250,0.15))] text-[10.5px] font-semibold text-[var(--color-monitoring,#a78bfa)] active:bg-[var(--bg-monitoring-tint,rgba(167,139,250,0.28))]',
                )}
                aria-label={t('keybar.sendAltM')}
              >
                Alt+M
              </button>

              {renderArrowButton('left', 'keybar.arrowLeft', ArrowLeft, 'w-[32px]')}
              {renderArrowButton('right', 'keybar.arrowRight', ArrowRight, 'w-[32px]')}

              {onSendText && hasDraft && (
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={disabled}
                  data-keybar-insert-only="true"
                  title={t('keybar.composerInsertOnlyTitle')}
                  onPointerDown={preventFocusLoss}
                  onMouseDown={preventFocusLoss}
                  onClick={() => handleSendComposer(false)}
                  className={clsx(
                    KEYCAP_BASE_CLASS,
                    KEYCAP_IDLE_CLASS,
                    'shrink-0 px-2 font-sans text-[10.5px]',
                  )}
                >
                  {t('keybar.composerInsertOnly')}
                </button>
              )}
            </div>

            {anyModArmed && (
              <div className="mt-1 flex items-center">
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={disabled}
                  data-keybar-armed-badge="true"
                  onPointerDown={preventFocusLoss}
                  onMouseDown={preventFocusLoss}
                  onClick={clearAllModifiers}
                  className="inline-flex h-6 max-w-full min-w-0 items-center gap-1 rounded-md border border-[var(--border-accent,rgba(96,165,250,0.42))] bg-[var(--bg-accent-tint,rgba(59,130,246,0.16))] px-2 text-[11px] font-medium text-[var(--color-accent,#60a5fa)] active:scale-[0.97]"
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
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Row 2: WeChat-style live composer bar directly above the mobile soft keyboard */}
      {onSendText && (
        <div
          data-mobile-wechat-composer="true"
          className="mt-1.5 flex w-full items-end gap-1.5"
        >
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
                aria-label={
                  uploadingImage ? t('keybar.uploadingImageAria') : t('keybar.uploadImageAria')
                }
                title={t('keybar.uploadImageTitle')}
                onPointerDown={stopBubbleOnly}
                onMouseDown={stopBubbleOnly}
                onClick={handleOpenImagePicker}
                className={clsx(
                  'mb-[4px] inline-flex h-[32px] w-[32px] shrink-0 select-none touch-manipulation items-center justify-center rounded-full border transition-[transform,background-color,border-color,color] duration-100 active:scale-[0.93] disabled:cursor-not-allowed disabled:opacity-50',
                  uploadingImage
                    ? 'border-[var(--color-accent,#3b82f6)] bg-[var(--bg-accent-tint,rgba(59,130,246,0.18))] text-[var(--color-accent,#60a5fa)]'
                    : KEYCAP_IDLE_CLASS,
                )}
              >
                {uploadingImage ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
                ) : (
                  <ImagePlus className="h-4 w-4 shrink-0" aria-hidden="true" />
                )}
              </button>
            </>
          )}

          <div
            className={clsx(
              'flex min-w-0 flex-1 items-end gap-1.5 rounded-[20px] border p-[4px] transition-colors',
              composerFocused
                ? 'border-[var(--color-accent,#3b82f6)]'
                : 'border-[var(--term-border,#2b3441)]',
            )}
            style={{ backgroundColor: 'var(--term-bg, #0d1117)' }}
          >
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              disabled={disabled}
              enterKeyHint="enter"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-mobile-composer-input="true"
              onPointerDown={stopBubbleOnly}
              onMouseDown={stopBubbleOnly}
              onFocus={() => {
                setComposerFocused(true);
                onComposerFocusChange?.(true);
              }}
              onBlur={() => {
                setComposerFocused(false);
                onComposerFocusChange?.(false);
              }}
              onChange={handleComposerChange}
              onKeyDown={handleComposerKeyDown}
              onPaste={handleComposerPaste}
              placeholder={
                anyModArmed
                  ? t('keybar.composerArmedPlaceholder', { label: armedLabel })
                  : t('keybar.composerPlaceholder')
              }
              className="no-scrollbar block max-h-[108px] min-h-[32px] flex-1 resize-none overflow-y-hidden bg-transparent py-[6px] pr-1 pl-2.5 font-sans text-[16px] leading-[20px] select-text focus:outline-none disabled:opacity-50 sm:text-[14px]"
              style={{
                color: 'var(--term-fg, #e6edf3)',
                WebkitUserSelect: 'text',
              }}
            />

            <button
              type="button"
              tabIndex={-1}
              disabled={disabled}
              data-mobile-composer-send="true"
              aria-label={hasDraft ? t('keybar.composerSendAria') : t('keybar.composerEnterAria')}
              title={hasDraft ? t('keybar.composerSendAria') : t('keybar.composerEnterAria')}
              onPointerDown={preventFocusLoss}
              onMouseDown={preventFocusLoss}
              onClick={() => handleSendComposer(true)}
              className={clsx(
                'inline-flex h-[32px] w-[32px] shrink-0 select-none touch-manipulation items-center justify-center rounded-full transition-all duration-150 active:scale-[0.93] disabled:cursor-not-allowed disabled:opacity-40',
                hasDraft
                  ? 'bg-[var(--color-accent,#3b82f6)] text-white hover:bg-[var(--color-accent-hover,#2563eb)]'
                  : 'border border-[var(--term-border,#2b3441)] bg-[var(--term-toolbar-bg,#161b22)] text-[var(--term-muted,#8b949e)] active:bg-[var(--bg-active,rgba(148,163,184,0.16))]',
              )}
            >
              {hasDraft ? (
                <ArrowUp className="h-4 w-4" strokeWidth={2.3} aria-hidden="true" />
              ) : (
                <CornerDownLeft className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

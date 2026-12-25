import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { AlertCircle, Check, ChevronDown, Loader2, RefreshCw } from 'lucide-react';
import type {
  AgyVariantInfo,
  PaneInfo,
  SwitchAgyResponse,
} from '@agent-monitor/shared';
import {
  SwitchAgyApiError,
  fetchHostAgyVariants,
  switchPaneAgyAccount,
} from '../utils/api';
import { getPaneAgentLabel } from '../utils/format';
import { localizeHostName } from '../i18n';
import { useI18n } from '../hooks/useI18n';
import { ConfirmDialog } from './ConfirmDialog';

export interface AgyAccountSwitcherProps {
  pane: PaneInfo;
  compact?: boolean;
  onSwitched?: (result: SwitchAgyResponse) => void;
  onNotify?: (kind: 'info' | 'error', title: string, preview?: string) => void;
}

interface PendingSwitchConfirm {
  kind: 'busy' | 'no_conversation_id';
  target: AgyVariantInfo;
  force: boolean;
  allowNewSession: boolean;
}

interface PopoverPosition {
  top: number;
  left: number;
}

const POPOVER_MARGIN_PX = 8;
const POPOVER_GAP_PX = 6;
const POPOVER_MAX_WIDTH_PX = 276;
const OPTIMISTIC_OVERRIDE_TTL_MS = 12_000;

function computePopoverPosition(
  triggerEl: HTMLElement | null,
  popoverEl: HTMLElement | null,
): PopoverPosition | null {
  if (!triggerEl || typeof window === 'undefined') return null;
  const rect = triggerEl.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = popoverEl?.offsetWidth || Math.min(POPOVER_MAX_WIDTH_PX, vw - POPOVER_MARGIN_PX * 2);
  const height = popoverEl?.offsetHeight || 196;

  let left = rect.left;
  if (left + width > vw - POPOVER_MARGIN_PX) {
    left = vw - POPOVER_MARGIN_PX - width;
  }
  if (left < POPOVER_MARGIN_PX) {
    left = POPOVER_MARGIN_PX;
  }

  let top = rect.bottom + POPOVER_GAP_PX;
  if (top + height > vh - POPOVER_MARGIN_PX) {
    const flippedTop = rect.top - POPOVER_GAP_PX - height;
    if (flippedTop >= POPOVER_MARGIN_PX) {
      top = flippedTop;
    } else {
      top = Math.max(POPOVER_MARGIN_PX, vh - POPOVER_MARGIN_PX - height);
    }
  }

  return {
    top: Math.round(top),
    left: Math.round(left),
  };
}

export function AgyAccountSwitcher({
  pane,
  compact = false,
  onSwitched,
  onNotify,
}: AgyAccountSwitcherProps) {
  const { locale, t } = useI18n();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const activePaneKeyRef = useRef(pane.key);
  activePaneKeyRef.current = pane.key;

  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<PopoverPosition | null>(null);
  const [variants, setVariants] = useState<AgyVariantInfo[]>([]);
  const [loadedHostId, setLoadedHostId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [switchingTarget, setSwitchingTarget] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingSwitchConfirm | null>(null);
  const [optimisticOverride, setOptimisticOverride] = useState<{
    paneKey: string;
    variant: string;
  } | null>(null);

  const fetchSeqRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const optimisticTimerRef = useRef<number | null>(null);

  const serverVariant = getPaneAgentLabel(pane);
  const currentVariant =
    optimisticOverride && optimisticOverride.paneKey === pane.key
      ? optimisticOverride.variant
      : serverVariant;
  const isSwitching = switchingTarget !== null;
  const localizedHostName = localizeHostName(pane.hostName, pane.hostId === 'local', locale);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchAbortRef.current?.abort();
      if (optimisticTimerRef.current !== null) {
        window.clearTimeout(optimisticTimerRef.current);
      }
    };
  }, []);

  // Close popover & clear stale confirm when switching panes
  useEffect(() => {
    setOpen(false);
    setPendingConfirm(null);
    setOptimisticOverride((prev) => (prev && prev.paneKey === pane.key ? prev : null));
  }, [pane.key]);

  // Reset host variant list when host changes
  useEffect(() => {
    if (loadedHostId && loadedHostId !== pane.hostId) {
      setVariants([]);
      setLoadedHostId(null);
      setLoadError(null);
    }
  }, [loadedHostId, pane.hostId]);

  // Clear optimistic override once server snapshot catches up
  useEffect(() => {
    if (
      optimisticOverride &&
      optimisticOverride.paneKey === pane.key &&
      serverVariant === optimisticOverride.variant
    ) {
      setOptimisticOverride(null);
      if (optimisticTimerRef.current !== null) {
        window.clearTimeout(optimisticTimerRef.current);
        optimisticTimerRef.current = null;
      }
    }
  }, [optimisticOverride, pane.key, serverVariant]);

  const loadVariants = useCallback(
    async (refresh: boolean) => {
      const targetHostId = pane.hostId;
      fetchAbortRef.current?.abort();
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      const reqSeq = ++fetchSeqRef.current;

      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetchHostAgyVariants(targetHostId, refresh, {
          signal: controller.signal,
        });
        if (!mountedRef.current || reqSeq !== fetchSeqRef.current) return;
        setVariants(res.variants);
        setLoadedHostId(targetHostId);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (!mountedRef.current || reqSeq !== fetchSeqRef.current) return;
        setLoadError(err instanceof Error ? err.message : t('agySwitch.loadFailed'));
      } finally {
        if (mountedRef.current && reqSeq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [pane.hostId, t],
  );

  // Fetch host variants whenever popover opens
  useEffect(() => {
    if (!open) return;
    void loadVariants(false);
  }, [open, loadVariants]);

  // Keep portal popover clamped to viewport on mount, content resize, scroll, or window resize
  const updatePosition = useCallback(() => {
    const pos = computePopoverPosition(triggerRef.current, popoverRef.current);
    if (pos) setPopoverPos(pos);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, variants.length, loading, loadError, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onResizeOrScroll = () => updatePosition();
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [open, updatePosition]);

  // Close cleanly on outside mousedown (without blocking focus transfer to terminal) and Escape
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !pendingConfirm) {
        ev.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, pendingConfirm]);

  const executeSwitch = useCallback(
    async (
      targetVariant: AgyVariantInfo,
      opts?: { force?: boolean; allowNewSession?: boolean },
    ) => {
      const targetPaneKey = pane.key;
      setOpen(false);
      setSwitchingTarget(targetVariant.name);

      try {
        const res = await switchPaneAgyAccount(targetPaneKey, {
          target: targetVariant.name,
          ...(opts?.force ? { force: true } : {}),
          ...(opts?.allowNewSession ? { allowNewSession: true } : {}),
        });

        if (mountedRef.current) {
          setPendingConfirm(null);
          if (activePaneKeyRef.current === targetPaneKey) {
            setOptimisticOverride({ paneKey: targetPaneKey, variant: res.toVariant });
            if (optimisticTimerRef.current !== null) {
              window.clearTimeout(optimisticTimerRef.current);
            }
            optimisticTimerRef.current = window.setTimeout(() => {
              optimisticTimerRef.current = null;
              if (mountedRef.current) {
                setOptimisticOverride(null);
              }
            }, OPTIMISTIC_OVERRIDE_TTL_MS);
          }
        }

        onSwitched?.(res);

        const targetDisplay = targetVariant.label
          ? `${res.toVariant} (${targetVariant.label})`
          : res.toVariant;
        const preview = res.conversationId
          ? t('agySwitch.successResumed', {
              from: res.fromVariant,
              target: res.toVariant,
            })
          : t('agySwitch.successNewSession', {
              from: res.fromVariant,
              target: res.toVariant,
            });
        onNotify?.('info', t('agySwitch.successTitle', { target: targetDisplay }), preview);
      } catch (err) {
        if (err instanceof SwitchAgyApiError && err.status === 409) {
          if (err.code === 'PANE_BUSY') {
            if (mountedRef.current && activePaneKeyRef.current === targetPaneKey) {
              setPendingConfirm({
                kind: 'busy',
                target: targetVariant,
                force: true,
                allowNewSession: Boolean(opts?.allowNewSession),
              });
            }
            return;
          }
          if (err.code === 'NO_CONVERSATION_ID') {
            if (mountedRef.current && activePaneKeyRef.current === targetPaneKey) {
              setPendingConfirm({
                kind: 'no_conversation_id',
                target: targetVariant,
                force: Boolean(opts?.force),
                allowNewSession: true,
              });
            }
            return;
          }
          if (err.code === 'SWITCH_IN_PROGRESS') {
            if (mountedRef.current) setPendingConfirm(null);
            onNotify?.(
              'error',
              t('agySwitch.failedTitle'),
              err.message || t('agySwitch.inProgressError'),
            );
            return;
          }
        }

        if (mountedRef.current) setPendingConfirm(null);
        onNotify?.(
          'error',
          t('agySwitch.failedTitle'),
          err instanceof Error ? err.message : t('common.networkError'),
        );
      } finally {
        if (mountedRef.current) {
          setSwitchingTarget(null);
        }
      }
    },
    [onNotify, onSwitched, pane.key, t],
  );

  const handleToggleOpen = () => {
    if (isSwitching) return;
    if (!open) {
      const initialPos = computePopoverPosition(triggerRef.current, popoverRef.current);
      if (initialPos) setPopoverPos(initialPos);
      setOpen(true);
    } else {
      setOpen(false);
    }
  };

  const handleSelectVariant = (variant: AgyVariantInfo) => {
    if (isSwitching) return;
    if (variant.name === currentVariant) {
      setOpen(false);
      return;
    }
    void executeSwitch(variant);
  };

  const handleConfirmPending = () => {
    if (!pendingConfirm || isSwitching) return;
    const { target, force, allowNewSession } = pendingConfirm;
    void executeSwitch(target, { force, allowNewSession });
  };

  const hasLoadedCurrentHost = loadedHostId === pane.hostId;
  const showInitialLoading = loading && !hasLoadedCurrentHost && variants.length === 0;
  const triggerTitle = isSwitching
    ? t('agySwitch.switchingTitle', { target: switchingTarget })
    : t('agySwitch.triggerTitle', { variant: currentVariant });

  const confirmDetail = pendingConfirm
    ? `${currentVariant} → ${pendingConfirm.target.name}${
        pendingConfirm.target.label ? ` (${pendingConfirm.target.label})` : ''
      }`
    : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="agy-account-switcher"
        data-current-variant={currentVariant}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-busy={isSwitching}
        disabled={isSwitching}
        onClick={handleToggleOpen}
        title={triggerTitle}
        className={clsx(
          'inline-flex shrink-0 items-center rounded border font-mono-code font-medium leading-none tracking-tight transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--color-accent)] active:scale-[0.97]',
          compact
            ? 'h-[19px] gap-0.5 px-1.5 text-[10px]'
            : 'h-[22px] gap-1 px-1.5 text-[11px]',
          isSwitching
            ? 'cursor-wait border-[var(--border-running)] bg-[var(--bg-running-tint)] text-[var(--color-running)]'
            : open
              ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)] shadow-xs'
              : 'border-[var(--border-panel)] bg-[var(--bg-surface-2)] text-[var(--text-primary)] hover:border-[var(--border-accent)] hover:bg-[var(--bg-accent-tint)] hover:text-[var(--color-accent)]',
        )}
      >
        <span>{currentVariant}</span>
        {isSwitching ? (
          <Loader2
            className={clsx('shrink-0 animate-spin', compact ? 'h-2.5 w-2.5' : 'h-3 w-3')}
            strokeWidth={2}
          />
        ) : (
          <ChevronDown
            className={clsx(
              'shrink-0 opacity-70 transition-transform duration-150',
              compact ? 'h-2.5 w-2.5' : 'h-3 w-3',
              open && 'rotate-180 opacity-100',
            )}
            strokeWidth={2}
          />
        )}
      </button>

      {open &&
        popoverPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="menu"
            aria-label={t('agySwitch.menuAria')}
            data-testid="agy-account-switcher-popover"
            style={{
              top: popoverPos.top,
              left: popoverPos.left,
              boxShadow: 'var(--shadow-floating)',
            }}
            className="fixed z-[70] w-[276px] max-w-[calc(100vw-16px)] overflow-hidden rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-primary)]"
          >
            {/* Header Strip */}
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                  {t('agySwitch.popoverTitle')}
                </span>
                <span className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10px] leading-none text-[var(--text-muted)]">
                  {localizedHostName}
                </span>
              </div>
              <button
                type="button"
                data-testid="agy-variants-refresh"
                onClick={() => void loadVariants(true)}
                disabled={loading}
                title={t('agySwitch.refreshTitle')}
                aria-label={t('agySwitch.refreshTitle')}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw
                  className={clsx('h-3.5 w-3.5', loading && 'animate-spin')}
                  strokeWidth={1.9}
                />
              </button>
            </div>

            {/* Body */}
            <div className="p-1.5">
              {showInitialLoading ? (
                <div className="flex items-center justify-center gap-2 px-3 py-5 text-[12px] text-[var(--text-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--color-accent)]" />
                  <span>{t('agySwitch.loading')}</span>
                </div>
              ) : loadError && variants.length === 0 ? (
                <div className="rounded-md border border-[var(--border-error)]/50 bg-[var(--bg-error-tint)]/50 p-2.5 text-[12px]">
                  <div className="flex items-start gap-2 text-[var(--color-error)]">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 break-words leading-snug">{loadError}</span>
                  </div>
                  <div className="mt-2 flex justify-end">
                    <button
                      type="button"
                      onClick={() => void loadVariants(true)}
                      className="rounded border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      {t('agySwitch.retry')}
                    </button>
                  </div>
                </div>
              ) : hasLoadedCurrentHost && variants.length === 0 ? (
                <div className="px-3 py-4 text-center text-[12px] text-[var(--text-muted)]">
                  {t('agySwitch.empty')}
                </div>
              ) : (
                <div className="max-h-[260px] space-y-0.5 overflow-y-auto">
                  {variants.map((variant) => {
                    const isCurrent = variant.name === currentVariant;
                    const isTargetBusy = switchingTarget === variant.name;
                    return (
                      <button
                        key={variant.name}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isCurrent}
                        disabled={isSwitching}
                        data-testid={`agy-variant-option-${variant.name}`}
                        onClick={() => handleSelectVariant(variant)}
                        className={clsx(
                          'group flex w-full items-center justify-between gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-150',
                          isCurrent
                            ? 'bg-[var(--bg-accent-tint)] text-[var(--text-primary)]'
                            : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                          isSwitching && !isTargetBusy && 'opacity-55',
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={clsx(
                                'font-mono-code text-[12.5px] font-semibold leading-none',
                                isCurrent
                                  ? 'text-[var(--color-accent)]'
                                  : 'text-[var(--text-primary)]',
                              )}
                            >
                              {variant.name}
                            </span>
                            {variant.sharesConversations === false && (
                              <span
                                className="inline-flex shrink-0 items-center rounded border border-[var(--border-attention)] bg-[var(--bg-attention-tint)] px-1.5 py-[1px] text-[10px] font-medium leading-tight text-[var(--color-attention)]"
                                title={t('agySwitch.isolatedBadgeTitle')}
                              >
                                {t('agySwitch.isolatedBadge')}
                              </span>
                            )}
                          </div>
                          {variant.label && (
                            <div
                              className="mt-1 truncate font-mono-code text-[11px] leading-tight text-[var(--text-muted)]"
                              title={variant.label}
                            >
                              {variant.label}
                            </div>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center">
                          {isTargetBusy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--color-running)]" />
                          ) : isCurrent ? (
                            <Check
                              className="h-3.5 w-3.5 text-[var(--color-accent)]"
                              strokeWidth={2.2}
                            />
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {loadError && variants.length > 0 && (
                <div className="mt-1.5 flex items-center gap-1.5 rounded bg-[var(--bg-error-tint)]/60 px-2 py-1 text-[11px] text-[var(--color-error)]">
                  <AlertCircle className="h-3 w-3 shrink-0" />
                  <span className="truncate">{loadError}</span>
                </div>
              )}
            </div>

            {/* Footer Note */}
            {hasLoadedCurrentHost && variants.length > 0 && (
              <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-inset)]/65 px-3 py-1.5 text-[11px] leading-snug text-[var(--text-muted)]">
                {variants.length === 1
                  ? t('agySwitch.singleVariantNote')
                  : t('agySwitch.footerHint')}
              </div>
            )}
          </div>,
          document.body,
        )}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        portal
        testId="agy-switch-confirm-dialog"
        tone="warning"
        busy={isSwitching}
        title={
          pendingConfirm?.kind === 'busy'
            ? t('agySwitch.busyTitle')
            : t('agySwitch.noCidTitle')
        }
        description={
          pendingConfirm?.kind === 'busy'
            ? t('agySwitch.busyDesc', { target: pendingConfirm.target.name })
            : t('agySwitch.noCidDesc', { target: pendingConfirm?.target.name ?? '' })
        }
        detail={confirmDetail}
        confirmLabel={
          pendingConfirm?.kind === 'busy'
            ? t('agySwitch.busyConfirm')
            : t('agySwitch.noCidConfirm')
        }
        onConfirm={handleConfirmPending}
        onCancel={() => {
          if (!isSwitching) setPendingConfirm(null);
        }}
      />
    </>
  );
}

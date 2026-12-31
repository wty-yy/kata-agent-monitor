import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { Check, ChevronDown, Copy, Folder, Server, Terminal, X } from 'lucide-react';
import type { PaneInfo } from '@agent-monitor/shared';
import { getPaneAgentLabel } from '../utils/format';
import { useI18n } from '../hooks/useI18n';

export interface MobilePaneMetaBadgeProps {
  pane: PaneInfo;
  localizedHostName: string;
  displayTitle: string;
  isFeishu: boolean;
  isAntigravityApp: boolean;
  isKitty: boolean;
  isStandalone: boolean;
}

interface PopoverPos {
  top: number;
  left: number;
  width: number;
}

const POPOVER_MARGIN_PX = 8;
const POPOVER_GAP_PX = 6;
const POPOVER_MAX_WIDTH_PX = 340;

function computeBadgePopoverPos(triggerEl: HTMLElement | null): PopoverPos | null {
  if (!triggerEl || typeof window === 'undefined') return null;
  const rect = triggerEl.getBoundingClientRect();
  const vw = window.innerWidth;
  const width = Math.min(POPOVER_MAX_WIDTH_PX, Math.max(220, vw - POPOVER_MARGIN_PX * 2));

  let left = rect.left;
  if (left + width > vw - POPOVER_MARGIN_PX) {
    left = vw - POPOVER_MARGIN_PX - width;
  }
  if (left < POPOVER_MARGIN_PX) {
    left = POPOVER_MARGIN_PX;
  }

  return {
    top: Math.round(rect.bottom + POPOVER_GAP_PX),
    left: Math.round(left),
    width: Math.round(width),
  };
}

export function MobilePaneMetaBadge({
  pane,
  localizedHostName,
  displayTitle,
  isFeishu,
  isAntigravityApp,
  isKitty,
  isStandalone,
}: MobilePaneMetaBadgeProps) {
  const { t } = useI18n();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<PopoverPos | null>(null);
  const [copied, setCopied] = useState(false);

  const isTmux = !isFeishu && !isAntigravityApp && !isKitty && !isStandalone;
  const tmuxPrefix = `${localizedHostName}·${pane.sessionName}`;
  const tmuxCoord = `:${pane.windowIndex}.${pane.paneIndex}`;

  const compactSingleLabel = isFeishu
    ? `${t('common.feishuTag')}·${pane.target.replace(/^feishu:/, '')}`
    : isAntigravityApp
      ? pane.antigravityAppMeta?.projectName
        ? `App·${pane.antigravityAppMeta.projectName}`
        : t('common.antigravityTag')
      : isKitty
        ? pane.kittyMeta
          ? `Kitty#${pane.kittyMeta.windowId}`
          : t('common.kittyTag')
        : isStandalone
          ? pane.standaloneMeta?.terminalLabel || t('common.standaloneTag')
          : `${tmuxPrefix}${tmuxCoord}`;

  const fullHostTarget = isFeishu
    ? `${localizedHostName} / ${t('common.feishuAgent')} · ${pane.target}`
    : isAntigravityApp
      ? `${localizedHostName} / ${t('common.antigravityApp')}${
          pane.antigravityAppMeta?.projectName ? ` · ${pane.antigravityAppMeta.projectName}` : ''
        }`
      : isKitty
        ? pane.kittyMeta?.tabTitle
          ? `${localizedHostName} / ${t('workspace.kittyTabWindow', {
              tab: pane.kittyMeta.tabTitle,
              win: pane.kittyMeta.windowId,
            })}`
          : `${localizedHostName} / ${pane.target}`
        : isStandalone
          ? `${localizedHostName} / ${pane.standaloneMeta?.terminalLabel || t('common.standaloneTag')} · ${t(
              'workspace.standalonePid',
              { pid: pane.standaloneMeta?.pid ?? pane.pid },
            )}`
          : `${localizedHostName} / ${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`;

  const originalTitle =
    pane.customAlias && (pane.conversationTitle || pane.paneTitle)
      ? pane.conversationTitle || pane.paneTitle
      : null;

  const agentLabel = getPaneAgentLabel(pane);

  useEffect(() => {
    setOpen(false);
    setCopied(false);
  }, [pane.key]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const syncPos = useCallback(() => {
    setPos(computeBadgePopoverPos(triggerRef.current));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    syncPos();
  }, [open, syncPos]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    const handleViewportChange = () => {
      syncPos();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [open, syncPos]);

  const handleCopyTarget = useCallback(async () => {
    const copyText = isTmux
      ? `${localizedHostName} / ${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`
      : fullHostTarget;
    try {
      await navigator.clipboard?.writeText(copyText);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      // Ignore clipboard errors in restricted contexts
    }
  }, [fullHostTarget, isTmux, localizedHostName, pane.paneIndex, pane.sessionName, pane.windowIndex]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-mobile-pane-meta="true"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t('workspace.metaDetailAria')}
        title={fullHostTarget}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          'inline-flex max-w-[122px] min-w-0 shrink items-center gap-0.5 rounded border px-1.5 py-[1px] font-mono-code text-[10px] font-medium tabular-nums transition-colors active:scale-[0.97]',
          open
            ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
            : 'border-[var(--border-subtle)]/80 bg-[var(--bg-surface-2)]/85 text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        {isTmux ? (
          <span className="flex min-w-0 items-baseline">
            <span className="min-w-0 truncate">{tmuxPrefix}</span>
            <span
              data-mobile-pane-meta-coord="true"
              className={clsx(
                'shrink-0 font-semibold',
                open ? 'text-[var(--color-accent)]' : 'text-[var(--text-primary)]',
              )}
            >
              {tmuxCoord}
            </span>
          </span>
        ) : (
          <span className="min-w-0 truncate">{compactSingleLabel}</span>
        )}
        <ChevronDown
          className={clsx(
            'h-2.5 w-2.5 shrink-0 opacity-65 transition-transform duration-150',
            open && 'rotate-180 opacity-100',
          )}
          aria-hidden="true"
        />
      </button>

      {open &&
        pos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            data-mobile-pane-meta-popover="true"
            aria-label={t('workspace.metaDetailTitle')}
            style={{
              position: 'fixed',
              top: pos.top,
              left: pos.left,
              width: pos.width,
              boxShadow: 'var(--shadow-floating)',
            }}
            className="z-[95] overflow-hidden rounded-xl border border-[var(--border-panel)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
          >
            {/* Header strip */}
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Server className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
                <span className="truncate text-[11.5px] font-semibold text-[var(--text-primary)]">
                  {t('workspace.metaDetailTitle')}
                </span>
                <span className="shrink-0 rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10px] font-medium text-[var(--text-secondary)]">
                  {agentLabel}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-mobile-pane-meta-copy="true"
                  onClick={handleCopyTarget}
                  className={clsx(
                    'inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[10.5px] font-medium transition-colors active:scale-[0.96]',
                    copied
                      ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)]'
                      : 'border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {copied ? (
                    <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
                  )}
                  <span>{copied ? t('workspace.metaCopied') : t('workspace.metaCopyTarget')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('common.close')}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="space-y-2.5 p-3 text-[11.5px]">
              {/* Prominent full host + terminal target */}
              <div>
                <div className="mb-1 text-[10px] font-medium tracking-wide text-[var(--text-muted)] uppercase">
                  {t('workspace.metaHostTarget')}
                </div>
                <div
                  data-mobile-pane-meta-full="true"
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-2 font-mono-code text-[12px] leading-snug font-semibold break-all text-[var(--text-primary)] select-text"
                >
                  {fullHostTarget}
                </div>
                {isTmux && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono-code text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                    {pane.windowName && (
                      <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5">
                        {t('workspace.metaWindow')} {pane.windowIndex}: {pane.windowName}
                      </span>
                    )}
                    {pane.tmuxSocket && (
                      <span className="rounded border border-[var(--border-running)]/40 bg-[var(--bg-running-tint)]/70 px-1.5 py-0.5 text-[var(--color-cyan)]">
                        -L {pane.tmuxSocket}
                      </span>
                    )}
                    <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5">
                      {pane.paneId}
                    </span>
                    {pane.width > 0 && pane.height > 0 && (
                      <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5">
                        {pane.width}×{pane.height}
                      </span>
                    )}
                    {(pane.windowPaneCount ?? 1) > 1 && (
                      <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5">
                        {t('workspace.splitsCount', { count: pane.windowPaneCount ?? 1 })}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Full session / conversation title */}
              <div>
                <div className="mb-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                  {t('workspace.metaFullName')}
                </div>
                <div className="text-[12px] leading-snug font-medium break-words text-[var(--text-primary)] select-text">
                  {displayTitle}
                </div>
                {originalTitle && originalTitle !== displayTitle && (
                  <div className="mt-0.5 text-[10.5px] break-words text-[var(--text-muted)] select-text">
                    {t('workspace.metaOriginalTitle')}: {originalTitle}
                  </div>
                )}
              </div>

              {/* Working directory */}
              {pane.currentPath && (
                <div>
                  <div className="mb-0.5 flex items-center gap-1 text-[10px] font-medium text-[var(--text-muted)]">
                    <Folder className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                    <span>{t('workspace.metaPath')}</span>
                  </div>
                  <div className="font-mono-code text-[11px] leading-snug break-all text-[var(--text-secondary)] select-text">
                    {pane.currentPath}
                  </div>
                </div>
              )}

              {/* Process / command */}
              {(pane.currentCommand || pane.pid > 0) && !isFeishu && !isAntigravityApp && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-[var(--border-subtle)]/70 pt-2 font-mono-code text-[10.5px] text-[var(--text-muted)] tabular-nums">
                  <span className="inline-flex items-center gap-1">
                    <Terminal className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                    <span>{t('workspace.metaProcess')}:</span>
                  </span>
                  {pane.currentCommand && (
                    <span className="font-medium text-[var(--text-secondary)]">
                      {pane.currentCommand}
                    </span>
                  )}
                  {pane.pid > 0 && <span>PID {pane.pid}</span>}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

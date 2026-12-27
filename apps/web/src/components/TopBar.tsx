import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';
import clsx from 'clsx';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  LogOut,
  Moon,
  Plus,
  Server,
  Settings,
  Sun,
  Terminal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { HostInfo } from '@agent-monitor/shared';
import type { WsConnectionState } from '../hooks/useMonitorStore';
import { useI18n } from '../hooks/useI18n';
import { localizeHostName } from '../i18n';
import { HostStatusDot } from './StatusPrimitives';

export type SelectedHostScope = 'local' | 'all' | string;
export type OverviewJumpSection = 'attention' | 'unread' | 'active' | 'sessions';

export interface TopBarOverviewStats {
  attentionCount: number;
  unreadCount: number;
  activeCount: number;
  totalCount: number;
  onlyAgents: boolean;
}

interface TopBarProps {
  hosts: HostInfo[];
  selectedHostId: SelectedHostScope;
  onSelectHost: (hostId: SelectedHostScope) => void;
  totalUnreadAttention: number;
  onlyAgents: boolean;
  onToggleOnlyAgents: (only: boolean) => void;
  wsState: WsConnectionState;
  resolvedTheme: 'dark' | 'light';
  onToggleTheme: () => void;
  soundEnabled: boolean;
  onToggleSound: () => void;
  authRequired: boolean;
  canJumpPrevPane: boolean;
  prevPaneLabel?: string | null;
  onJumpPrevPane: () => void;
  canJumpNextPane: boolean;
  nextPaneLabel?: string | null;
  onJumpNextUnread: () => void;
  onOpenHostManager: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
  onSelectOverview: () => void;
  overviewStats?: TopBarOverviewStats;
  onJumpOverviewSection?: (section: OverviewJumpSection) => void;
  isMobile: boolean;
}

interface PopoverPosition {
  top: number;
  left: number;
}

const HOST_POPOVER_MARGIN_PX = 8;
const HOST_POPOVER_GAP_PX = 6;
const HOST_POPOVER_WIDTH_PX = 280;

function computeHostPopoverPosition(
  triggerEl: HTMLElement | null,
  popoverEl: HTMLElement | null,
): PopoverPosition | null {
  if (!triggerEl || typeof window === 'undefined') return null;
  const rect = triggerEl.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width =
    popoverEl?.offsetWidth || Math.min(HOST_POPOVER_WIDTH_PX, vw - HOST_POPOVER_MARGIN_PX * 2);
  const height = popoverEl?.offsetHeight || 260;

  let left = rect.left;
  if (left + width > vw - HOST_POPOVER_MARGIN_PX) {
    left = vw - HOST_POPOVER_MARGIN_PX - width;
  }
  if (left < HOST_POPOVER_MARGIN_PX) {
    left = HOST_POPOVER_MARGIN_PX;
  }

  let top = rect.bottom + HOST_POPOVER_GAP_PX;
  if (top + height > vh - HOST_POPOVER_MARGIN_PX) {
    const flippedTop = rect.top - HOST_POPOVER_GAP_PX - height;
    if (flippedTop >= HOST_POPOVER_MARGIN_PX) {
      top = flippedTop;
    } else {
      top = Math.max(HOST_POPOVER_MARGIN_PX, vh - HOST_POPOVER_MARGIN_PX - height);
    }
  }

  return {
    top: Math.round(top),
    left: Math.round(left),
  };
}

function getHostAlertCount(h: HostInfo): number {
  return h.stats.needsAttention + h.stats.unreadCompleted;
}

export function TopBar({
  hosts,
  selectedHostId,
  onSelectHost,
  totalUnreadAttention,
  onlyAgents,
  onToggleOnlyAgents,
  wsState,
  resolvedTheme,
  onToggleTheme,
  soundEnabled,
  onToggleSound,
  authRequired,
  canJumpPrevPane,
  prevPaneLabel,
  onJumpPrevPane,
  canJumpNextPane,
  nextPaneLabel,
  onJumpNextUnread,
  onOpenHostManager,
  onOpenSettings,
  onLogout,
  onSelectOverview,
  overviewStats,
  onJumpOverviewSection,
  isMobile,
}: TopBarProps) {
  const { locale, toggleLocale, t } = useI18n();
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [hostPopoverPos, setHostPopoverPos] = useState<PopoverPosition | null>(null);
  const hostTriggerRef = useRef<HTMLButtonElement | null>(null);
  const hostPopoverRef = useRef<HTMLDivElement | null>(null);

  const localHost = hosts.find((h) => h.isLocal || h.id === 'local');
  const remoteHosts = hosts.filter((h) => !(h.isLocal || h.id === 'local'));
  const localHostLabel = localHost
    ? localizeHostName(localHost.name, true, locale)
    : t('common.local');

  const orderedHosts: HostInfo[] = localHost
    ? [localHost, ...remoteHosts]
    : [
        {
          id: 'local',
          name: localHostLabel,
          type: 'local',
          enabled: true,
          isLocal: true,
          order: 0,
          connectionState: 'connected',
          lastSeenAt: null,
          latencyMs: null,
          errorMessage: null,
          stats: {
            totalPanes: 0,
            agentPanes: 0,
            needsAttention: 0,
            unreadCompleted: 0,
            running: 0,
            monitoring: 0,
          },
        },
        ...remoteHosts,
      ];

  const totalHostCount = orderedHosts.length;
  const onlineHostCount = orderedHosts.filter((h) => h.connectionState === 'connected').length;
  const allAlertCount = orderedHosts.reduce((sum, h) => sum + getHostAlertCount(h), 0);
  const allAttentionCount = orderedHosts.reduce((sum, h) => sum + h.stats.needsAttention, 0);
  const allActiveCount = orderedHosts.reduce(
    (sum, h) => sum + h.stats.running + (h.stats.monitoring ?? 0),
    0,
  );
  const allAgentCount = orderedHosts.reduce((sum, h) => sum + h.stats.agentPanes, 0);

  const isAllSelected = selectedHostId === 'all';
  const activeHost = isAllSelected
    ? null
    : orderedHosts.find(
        (h) => h.id === selectedHostId || (selectedHostId === 'local' && h.isLocal),
      ) ??
      orderedHosts[0] ??
      null;
  const activeHostLabel = isAllSelected
    ? t('common.allHosts')
    : activeHost
      ? localizeHostName(activeHost.name, activeHost.isLocal, locale)
      : localHostLabel;
  const activeHostAlertCount = activeHost ? getHostAlertCount(activeHost) : allAlertCount;
  const activeHostAttentionCount = activeHost ? activeHost.stats.needsAttention : allAttentionCount;

  const updateHostPopoverPosition = useCallback(() => {
    const pos = computeHostPopoverPosition(hostTriggerRef.current, hostPopoverRef.current);
    if (pos) setHostPopoverPos(pos);
  }, []);

  // Close menu cleanly when switching between mobile/desktop headers
  useEffect(() => {
    setHostMenuOpen(false);
  }, [isMobile]);

  useLayoutEffect(() => {
    if (!hostMenuOpen) return;
    updateHostPopoverPosition();
  }, [hostMenuOpen, orderedHosts.length, selectedHostId, updateHostPopoverPosition]);

  useEffect(() => {
    if (!hostMenuOpen) return;
    const onResizeOrScroll = () => updateHostPopoverPosition();
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [hostMenuOpen, updateHostPopoverPosition]);

  useEffect(() => {
    if (!hostMenuOpen) return;
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (hostTriggerRef.current?.contains(target) || hostPopoverRef.current?.contains(target)) {
        return;
      }
      setHostMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setHostMenuOpen(false);
        hostTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [hostMenuOpen]);

  const handleToggleHostMenu = () => {
    if (!hostMenuOpen) {
      const initialPos = computeHostPopoverPosition(hostTriggerRef.current, hostPopoverRef.current);
      if (initialPos) setHostPopoverPos(initialPos);
      setHostMenuOpen(true);
    } else {
      setHostMenuOpen(false);
    }
  };

  const handleSelectHostOption = (scope: SelectedHostScope) => {
    onSelectHost(scope);
    setHostMenuOpen(false);
  };

  const renderHostPopover = () => {
    if (!hostMenuOpen || !hostPopoverPos || typeof document === 'undefined') {
      return null;
    }

    return createPortal(
      <div
        ref={hostPopoverRef}
        role="menu"
        aria-label={t('topbar.switchHostAria')}
        data-testid={isMobile ? 'mobile-host-switcher-popover' : 'desktop-host-switcher-popover'}
        style={{
          top: hostPopoverPos.top,
          left: hostPopoverPos.left,
          boxShadow: 'var(--shadow-floating)',
        }}
        className="fixed z-[70] w-[280px] max-w-[calc(100vw-16px)] overflow-hidden rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] text-[var(--text-primary)]"
      >
        {/* Header Strip */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-3 py-2">
          <span className="text-[12px] font-semibold text-[var(--text-primary)]">
            {t('topbar.switchHostTitle')}
          </span>
          <span
            className={clsx(
              'inline-flex items-center gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 py-0.5 font-mono-code text-[10.5px] font-medium leading-none tabular-nums',
              onlineHostCount === totalHostCount
                ? 'text-[var(--color-completed)]'
                : onlineHostCount > 0
                  ? 'text-[var(--color-attention)]'
                  : 'text-[var(--text-muted)]',
            )}
          >
            <span
              className={clsx(
                'h-1.5 w-1.5 rounded-full',
                onlineHostCount === totalHostCount
                  ? 'bg-[var(--color-completed)]'
                  : onlineHostCount > 0
                    ? 'bg-[var(--color-attention)]'
                    : 'bg-[var(--text-muted)]',
              )}
              aria-hidden="true"
            />
            {t('topbar.hostsOnlineSummary', {
              online: onlineHostCount,
              total: totalHostCount,
            })}
          </span>
        </div>

        {/* Body */}
        <div className="p-1.5">
          {/* Option 1: All Hosts */}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isAllSelected}
            data-testid="host-option-all"
            onClick={() => handleSelectHostOption('all')}
            className={clsx(
              'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors duration-150',
              isAllSelected
                ? 'bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Server
                className={clsx(
                  'h-3.5 w-3.5 shrink-0',
                  isAllSelected ? 'text-[var(--color-accent)]' : 'text-[var(--text-muted)]',
                )}
                strokeWidth={1.85}
              />
              <span className="truncate text-[12.5px] font-semibold">
                {t('common.allHosts')}
              </span>
            </span>

            <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
              {(allActiveCount > 0 || allAgentCount > 0) && (
                <span className="rounded bg-[var(--bg-inset)] px-1.5 py-0.5 font-mono-code text-[10.5px] leading-none text-[var(--text-muted)]">
                  {allActiveCount > 0
                    ? t('topbar.hostActiveAgents', { count: allActiveCount })
                    : t('topbar.hostAgentsCount', { count: allAgentCount })}
                </span>
              )}
              {allAlertCount > 0 && (
                <span
                  className={clsx(
                    'inline-flex h-4 min-w-[18px] items-center justify-center rounded px-1 font-mono-code text-[10.5px] font-semibold leading-none',
                    allAttentionCount > 0
                      ? 'bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                      : 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)]',
                  )}
                >
                  {allAlertCount}
                </span>
              )}
              <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                {isAllSelected && (
                  <Check className="h-3.5 w-3.5 text-[var(--color-accent)]" strokeWidth={2.3} />
                )}
              </span>
            </span>
          </button>

          <div className="my-1.5 border-t border-[var(--border-subtle)]" />

          {/* Per-Host Rows */}
          <div className="max-h-[280px] space-y-0.5 overflow-y-auto">
            {orderedHosts.map((host) => {
              const hostScopeId = host.isLocal ? 'local' : host.id;
              const isSelected =
                !isAllSelected &&
                (selectedHostId === host.id || (host.isLocal && selectedHostId === 'local'));
              const displayName = localizeHostName(host.name, host.isLocal, locale);
              const alertCount = getHostAlertCount(host);
              const attentionCount = host.stats.needsAttention;
              const hostTooltip = host.isLocal
                ? t('topbar.localTooltip', {
                    agents: host.stats.agentPanes,
                    panes: host.stats.totalPanes,
                  })
                : [
                    host.sshHost
                      ? `${host.sshUser ? `${host.sshUser}@` : ''}${host.sshHost}`
                      : host.name,
                    host.connectionState === 'connected'
                      ? host.latencyMs != null
                        ? t('topbar.onlineLatency', { ms: host.latencyMs })
                        : t('topbar.online')
                      : host.errorMessage || host.connectionState,
                  ].join(' · ');

              return (
                <button
                  key={host.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  data-testid={`host-option-${host.id}`}
                  title={hostTooltip}
                  onClick={() => handleSelectHostOption(hostScopeId)}
                  className={clsx(
                    'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors duration-150',
                    isSelected
                      ? 'bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <HostStatusDot state={host.connectionState} />
                    <span
                      className={clsx(
                        'truncate text-[12.5px]',
                        isSelected
                          ? 'font-semibold text-[var(--color-accent)]'
                          : 'font-medium text-[var(--text-primary)]',
                      )}
                    >
                      {displayName}
                    </span>
                  </span>

                  <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
                    {host.connectionState === 'connected' ? (
                      host.latencyMs != null ? (
                        <span className="rounded bg-[var(--bg-inset)] px-1.5 py-0.5 font-mono-code text-[10.5px] leading-none text-[var(--text-muted)]">
                          {host.latencyMs}ms
                        </span>
                      ) : (
                        <span className="rounded bg-[var(--bg-inset)] px-1.5 py-0.5 font-mono-code text-[10.5px] leading-none text-[var(--text-muted)]">
                          {t('topbar.online')}
                        </span>
                      )
                    ) : host.connectionState === 'connecting' ? (
                      <span className="rounded bg-[var(--bg-attention-tint)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--color-attention)]">
                        {t('hosts.statusConnecting')}
                      </span>
                    ) : host.connectionState === 'error' ? (
                      <span className="rounded bg-[var(--bg-error-tint)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--color-error)]">
                        {t('topbar.hostOffline')}
                      </span>
                    ) : (
                      <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-[var(--text-muted)]">
                        {t('hosts.statusDisconnected')}
                      </span>
                    )}

                    {alertCount > 0 && (
                      <span
                        className={clsx(
                          'inline-flex h-4 min-w-[18px] items-center justify-center rounded px-1 font-mono-code text-[10.5px] font-semibold leading-none',
                          attentionCount > 0
                            ? 'bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                            : 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)]',
                        )}
                      >
                        {alertCount}
                      </span>
                    )}

                    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                      {isSelected && (
                        <Check
                          className="h-3.5 w-3.5 text-[var(--color-accent)]"
                          strokeWidth={2.3}
                        />
                      )}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Footer Action */}
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-inset)]/55 p-1.5">
          <button
            type="button"
            role="menuitem"
            data-testid="host-dropdown-add-server"
            onClick={() => {
              setHostMenuOpen(false);
              onOpenHostManager();
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] font-medium text-[var(--color-accent)] transition-colors duration-150 hover:bg-[var(--bg-accent-tint)]"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
            <span>{t('topbar.addServerDropdown')}</span>
          </button>
        </div>
      </div>,
      document.body,
    );
  };

  // Token Usage single-icon theme toggle: Sun in dark mode (switch to light), Moon in light mode (switch to dark)
  const ThemeToggleIcon = resolvedTheme === 'dark' ? Sun : Moon;
  const themeToggleLabel =
    resolvedTheme === 'dark' ? t('topbar.switchToLight') : t('topbar.switchToDark');

  const hostTriggerTooltip = isAllSelected
    ? `${t('topbar.allHostsTooltip', { count: totalHostCount })} · ${t('topbar.hostsOnlineSummary', {
        online: onlineHostCount,
        total: totalHostCount,
      })} · ${t('topbar.hostDropdownHint')}`
    : [
        activeHostLabel,
        activeHost?.connectionState === 'connected'
          ? activeHost.latencyMs != null
            ? t('topbar.onlineLatency', { ms: activeHost.latencyMs })
            : t('topbar.online')
          : activeHost?.connectionState === 'connecting'
            ? t('hosts.statusConnecting')
            : activeHost?.errorMessage || t('topbar.hostOffline'),
        t('topbar.hostDropdownHint'),
      ].join(' · ');

  if (isMobile) {
    return (
      <>
        <header className="pt-safe sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 shadow-[var(--shadow-card)]">
          {/* Mobile Host dropdown selector */}
          <div className="relative min-w-0">
            <button
              ref={hostTriggerRef}
              type="button"
              data-testid="mobile-host-switcher"
              aria-haspopup="menu"
              aria-expanded={hostMenuOpen}
              title={hostTriggerTooltip}
              onClick={handleToggleHostMenu}
              className={clsx(
                'inline-flex h-8 max-w-[140px] items-center gap-1 rounded-md border px-2 text-[12px] font-medium transition-all duration-150 active:scale-[0.96] sm:max-w-[168px]',
                hostMenuOpen
                  ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                  : !isAllSelected
                    ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)]/75 text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)]',
              )}
            >
              {activeHost ? (
                <HostStatusDot state={activeHost.connectionState} />
              ) : (
                <Server
                  className={clsx(
                    'h-3.5 w-3.5 shrink-0',
                    hostMenuOpen ? 'text-[var(--color-accent)]' : 'text-[var(--text-secondary)]',
                  )}
                />
              )}
              <span className="min-w-0 truncate">{activeHostLabel}</span>
              {activeHostAlertCount > 0 && (
                <span
                  className={clsx(
                    'shrink-0 rounded px-1 text-[10px] font-semibold tabular-nums',
                    activeHostAttentionCount > 0
                      ? 'bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                      : 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)]',
                  )}
                >
                  {activeHostAlertCount}
                </span>
              )}
              <ChevronDown
                className={clsx(
                  'h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150',
                  hostMenuOpen && 'rotate-180 text-[var(--color-accent)]',
                )}
              />
            </button>
          </div>

          {/* Right mobile quick controls (zero overflow down to 360px) */}
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-jump-prev="true"
              onClick={onJumpPrevPane}
              disabled={!canJumpPrevPane}
              title={
                prevPaneLabel
                  ? t('topbar.prevTitle', { label: prevPaneLabel })
                  : t('topbar.prevNone')
              }
              aria-label={
                prevPaneLabel
                  ? t('topbar.prevTitle', { label: prevPaneLabel })
                  : t('topbar.prevShort')
              }
              className={clsx(
                'inline-flex h-8 w-7 items-center justify-center rounded-md border text-[11.5px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.96] disabled:active:scale-100',
                canJumpPrevPane
                  ? 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)] opacity-50',
              )}
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
            </button>

            <button
              type="button"
              data-jump-next="true"
              onClick={onJumpNextUnread}
              disabled={!canJumpNextPane}
              title={
                totalUnreadAttention > 0
                  ? t('topbar.nextUnreadTitle', { label: nextPaneLabel ?? '' })
                  : nextPaneLabel
                    ? t('topbar.nextTitle', { label: nextPaneLabel })
                    : t('topbar.nextNone')
              }
              className={clsx(
                'inline-flex h-8 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium whitespace-nowrap tabular-nums transition-all duration-150 active:scale-[0.96] disabled:active:scale-100',
                totalUnreadAttention > 0
                  ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                  : canJumpNextPane
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-muted)] opacity-50',
              )}
            >
              <span>{t('topbar.nextShort')}</span>
              {totalUnreadAttention > 0 && (
                <span className="rounded bg-[var(--color-accent)] px-1 text-[10px] font-semibold text-[var(--color-accent-fg)]">
                  {totalUnreadAttention}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => onToggleOnlyAgents(!onlyAgents)}
              className="h-8 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-all duration-150 active:scale-[0.96]"
              title={onlyAgents ? t('topbar.onlyAgentsTitle') : t('topbar.allPanesTitle')}
            >
              {onlyAgents ? (locale === 'en' ? 'AI' : t('topbar.onlyAgents')) : t('topbar.allPanes')}
            </button>

            <button
              type="button"
              id="lang-toggle"
              data-lang-toggle="true"
              onClick={toggleLocale}
              className="inline-flex h-8 min-w-[34px] items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-1.5 text-[11px] font-semibold whitespace-nowrap text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
              title={t('topbar.langToggleTitle')}
              aria-label={t('topbar.langToggleTitle')}
            >
              {t('topbar.langToggleLabel')}
            </button>

            <button
              type="button"
              id="theme-toggle"
              data-theme-toggle="true"
              onClick={onToggleTheme}
              className="flex h-8 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
              title={themeToggleLabel}
              aria-label={themeToggleLabel}
            >
              <ThemeToggleIcon className="h-4 w-4" strokeWidth={1.75} />
            </button>

            <button
              type="button"
              onClick={onOpenSettings}
              className="flex h-8 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
              title={t('topbar.settings')}
              aria-label={t('topbar.settings')}
            >
              <Settings className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </header>
        {renderHostPopover()}
      </>
    );
  }

  // Desktop 52px Command Bar
  return (
    <>
      <header className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-3 shadow-[var(--shadow-card)] xl:gap-3 xl:px-4">
        {/* Left: Brand + Compact Host Switcher Dropdown + Always-Visible "+ Hosts" */}
        <div className="flex min-w-0 shrink-0 items-center gap-2 xl:gap-2.5">
          <button
            type="button"
            onClick={onSelectOverview}
            className="flex shrink-0 items-center gap-2 rounded px-1.5 py-1 transition-all duration-150 hover:bg-[var(--bg-hover)] active:scale-[0.97]"
            title={
              wsState === 'connected'
                ? t('topbar.brandTitleConnected')
                : wsState === 'connecting'
                  ? t('topbar.brandTitleConnecting')
                  : t('topbar.brandTitleDisconnected')
            }
          >
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]">
              <Terminal className="h-3.5 w-3.5" strokeWidth={2} />
            </div>
            <span className="text-[13px] font-semibold tracking-tight whitespace-nowrap text-[var(--text-primary)]">
              Agent Monitor
            </span>
          </button>

          <div className="h-4 w-px shrink-0 bg-[var(--border-subtle)]" />

          {/* Host Switcher Dropdown Trigger + "+ Server" */}
          <div className="flex min-w-0 items-center gap-1">
            <button
              ref={hostTriggerRef}
              type="button"
              data-testid="desktop-host-switcher"
              data-selected-host={selectedHostId}
              aria-haspopup="menu"
              aria-expanded={hostMenuOpen}
              title={hostTriggerTooltip}
              onClick={handleToggleHostMenu}
              className={clsx(
                'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[12px] font-medium whitespace-nowrap transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--color-accent)] active:scale-[0.97]',
                hostMenuOpen
                  ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)] shadow-xs'
                  : !isAllSelected
                    ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)]/75 text-[var(--text-primary)] shadow-xs hover:bg-[var(--bg-accent-tint)]'
                    : 'border-[var(--border-panel)] bg-[var(--bg-surface-2)]/85 text-[var(--text-primary)] shadow-xs hover:border-[var(--border-hover)] hover:bg-[var(--bg-surface-2)]',
              )}
            >
              {isAllSelected ? (
                <>
                  <Server
                    className={clsx(
                      'h-3.5 w-3.5 shrink-0',
                      hostMenuOpen ? 'text-[var(--color-accent)]' : 'text-[var(--text-muted)]',
                    )}
                    strokeWidth={1.85}
                  />
                  <span>{t('common.allHosts')}</span>
                  {totalHostCount > 0 && (
                    <span
                      className={clsx(
                        'font-mono-code text-[11px] font-medium leading-none tabular-nums',
                        onlineHostCount < totalHostCount
                          ? 'text-[var(--color-attention)]'
                          : 'text-[var(--text-muted)]',
                      )}
                    >
                      {onlineHostCount}/{totalHostCount}
                    </span>
                  )}
                  {allAlertCount > 0 && (
                    <span
                      className={clsx(
                        'inline-flex h-4 min-w-[16px] items-center justify-center rounded px-1 font-mono-code text-[10px] font-semibold leading-none tabular-nums',
                        allAttentionCount > 0
                          ? 'bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                          : 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)]',
                      )}
                    >
                      {allAlertCount}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <HostStatusDot state={activeHost?.connectionState ?? 'connected'} />
                  <span className="max-w-[116px] truncate">{activeHostLabel}</span>
                  {activeHostAlertCount > 0 && (
                    <span
                      className={clsx(
                        'inline-flex h-4 min-w-[16px] items-center justify-center rounded px-1 font-mono-code text-[10px] font-semibold leading-none tabular-nums',
                        activeHostAttentionCount > 0
                          ? 'bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                          : 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)]',
                      )}
                    >
                      {activeHostAlertCount}
                    </span>
                  )}
                </>
              )}
              <ChevronDown
                className={clsx(
                  'h-3.5 w-3.5 shrink-0 opacity-70 transition-transform duration-150',
                  hostMenuOpen && 'rotate-180 opacity-100',
                )}
                strokeWidth={2}
              />
            </button>

            <button
              type="button"
              data-add-host-btn="true"
              onClick={onOpenHostManager}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-transparent px-2 text-[12px] font-medium whitespace-nowrap text-[var(--text-muted)] transition-all duration-150 hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
              title={t('topbar.addServerTitle')}
              aria-label={t('topbar.addServerTitle')}
            >
              <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
              <span className="hidden lg:inline">{t('topbar.addServer')}</span>
            </button>
          </div>
        </div>

        {/* Center: Compact Overview KPI Status Strip (1-click jump from anywhere) */}
        {overviewStats && (
          <div
            data-topbar-kpi="true"
            role="group"
            aria-label={t('topbar.kpiGroupAria')}
            className="hidden shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)]/70 p-1 tabular-nums min-[1140px]:flex"
          >
            {(
              [
                {
                  id: 'attention' as const,
                  label: t('topbar.kpiAttention'),
                  shortLabel: t('topbar.kpiAttentionShort'),
                  count: overviewStats.attentionCount,
                  dotClass:
                    overviewStats.attentionCount > 0
                      ? 'bg-[var(--color-attention)] am-pulse-attention'
                      : 'bg-[var(--text-disabled)]',
                  activePillClass:
                    'bg-[var(--bg-attention-tint)]/75 text-[var(--color-attention)] hover:bg-[var(--bg-attention-tint)]',
                  countClass: 'text-[var(--color-attention)]',
                  title: t('topbar.kpiAttentionJump'),
                },
                {
                  id: 'unread' as const,
                  label: t('topbar.kpiUnread'),
                  shortLabel: t('topbar.kpiUnreadShort'),
                  count: overviewStats.unreadCount,
                  dotClass:
                    overviewStats.unreadCount > 0
                      ? 'bg-[var(--color-completed)]'
                      : 'bg-[var(--text-disabled)]',
                  activePillClass:
                    'bg-[var(--bg-completed-tint)]/65 text-[var(--color-completed)] hover:bg-[var(--bg-completed-tint)]',
                  countClass: 'text-[var(--color-completed)]',
                  title: t('topbar.kpiUnreadJump'),
                },
                {
                  id: 'active' as const,
                  label: t('topbar.kpiActive'),
                  shortLabel: t('topbar.kpiActiveShort'),
                  count: overviewStats.activeCount,
                  dotClass:
                    overviewStats.activeCount > 0
                      ? 'bg-[var(--color-running)]'
                      : 'bg-[var(--text-disabled)]',
                  activePillClass:
                    'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]',
                  countClass: 'text-[var(--color-running)]',
                  title: t('topbar.kpiActiveJump'),
                },
                {
                  id: 'sessions' as const,
                  label: overviewStats.onlyAgents
                    ? t('topbar.kpiTotalAgents')
                    : t('topbar.kpiTotalPanes'),
                  shortLabel: overviewStats.onlyAgents
                    ? t('topbar.kpiTotalAgentsShort')
                    : t('topbar.kpiTotalPanesShort'),
                  count: overviewStats.totalCount,
                  dotClass:
                    overviewStats.totalCount > 0
                      ? 'bg-[var(--color-accent)]'
                      : 'bg-[var(--text-disabled)]',
                  activePillClass:
                    'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-2)] hover:text-[var(--text-primary)]',
                  countClass: 'text-[var(--text-primary)]',
                  title: t('topbar.kpiSessionsJump'),
                },
              ] as const
            ).map((item) => {
              const disabled = item.count === 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={disabled}
                  data-kpi-jump={item.id}
                  onClick={() => {
                    if (!disabled) {
                      onJumpOverviewSection?.(item.id);
                    }
                  }}
                  title={disabled ? `${item.label}: 0` : `${item.title} (${item.count})`}
                  className={clsx(
                    'inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.97] disabled:active:scale-100 2xl:px-2.5',
                    disabled ? 'text-[var(--text-muted)] opacity-55' : item.activePillClass,
                  )}
                >
                  <span className={clsx('h-1.5 w-1.5 shrink-0 rounded-full', item.dotClass)} />
                  <span className="2xl:hidden">{item.shortLabel}</span>
                  <span className="hidden 2xl:inline">{item.label}</span>
                  <span
                    className={clsx(
                      'font-mono-code text-[11.5px] font-semibold tabular-nums',
                      disabled ? 'text-[var(--text-muted)]' : item.countClass,
                    )}
                  >
                    {item.count}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Right Action Cluster */}
        <div className="flex shrink-0 items-center justify-end gap-1.5 xl:gap-2">
          {/* Previous Message button (K shortcut) */}
          <button
            type="button"
            data-jump-prev="true"
            onClick={onJumpPrevPane}
            disabled={!canJumpPrevPane}
            title={
              prevPaneLabel
                ? t('topbar.prevDesktopTitle', { label: prevPaneLabel })
                : t('topbar.prevDesktopNone')
            }
            className={clsx(
              'group inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[12px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.96] disabled:active:scale-100',
              canJumpPrevPane
                ? 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-transparent text-[var(--text-muted)] opacity-55',
            )}
          >
            <ArrowLeft
              className={clsx(
                'h-3 w-3 transition-transform duration-150',
                canJumpPrevPane && 'group-hover:-translate-x-0.5',
              )}
            />
            <span>{t('topbar.prevDesktop')}</span>
            <kbd className="hidden rounded border border-current/25 px-1 font-mono-code text-[10px] leading-tight opacity-70 xl:inline">
              K
            </kbd>
          </button>

          {/* Next Message / Next Unread CTA (J shortcut) */}
          <button
            type="button"
            data-jump-next="true"
            onClick={onJumpNextUnread}
            disabled={!canJumpNextPane}
            title={
              totalUnreadAttention > 0
                ? t('topbar.nextUnreadDesktopTitle', {
                    labelPart: nextPaneLabel ? `: ${nextPaneLabel}` : '',
                  })
                : nextPaneLabel
                  ? t('topbar.nextDesktopTitle', { label: nextPaneLabel })
                  : t('topbar.nextDesktopNone')
            }
            className={clsx(
              'group inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium whitespace-nowrap tabular-nums transition-all duration-150 active:scale-[0.96] disabled:active:scale-100',
              totalUnreadAttention > 0
                ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)] hover:shadow-xs'
                : canJumpNextPane
                  ? 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]'
                  : 'border-[var(--border-subtle)] bg-transparent text-[var(--text-muted)] opacity-55',
            )}
          >
            <span>{t('topbar.nextDesktop')}</span>
            {totalUnreadAttention > 0 && (
              <span className="rounded bg-[var(--color-accent)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--color-accent-fg)]">
                {totalUnreadAttention}
              </span>
            )}
            <kbd className="hidden rounded border border-current/25 px-1 font-mono-code text-[10px] leading-tight opacity-70 xl:inline">
              J
            </kbd>
            <ArrowRight
              className={clsx(
                'h-3 w-3 transition-transform duration-150',
                canJumpNextPane && 'group-hover:translate-x-0.5',
              )}
            />
          </button>

          {/* Only AI / All segmented filter */}
          <div
            className="flex h-7 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5"
            role="group"
            aria-label={t('topbar.filterGroupAria')}
          >
            <button
              type="button"
              onClick={() => onToggleOnlyAgents(true)}
              className={clsx(
                'relative h-6 rounded px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.96]',
                onlyAgents
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
              )}
            >
              {onlyAgents && (
                <motion.span
                  layoutId="am-agent-filter-pill"
                  transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                  className="absolute inset-0 rounded bg-[var(--bg-surface-2)] shadow-xs"
                />
              )}
              <span className="relative z-10">{t('topbar.onlyAgents')}</span>
            </button>
            <button
              type="button"
              onClick={() => onToggleOnlyAgents(false)}
              className={clsx(
                'relative h-6 rounded px-2 text-[11px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.96]',
                !onlyAgents
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
              )}
            >
              {!onlyAgents && (
                <motion.span
                  layoutId="am-agent-filter-pill"
                  transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                  className="absolute inset-0 rounded bg-[var(--bg-surface-2)] shadow-xs"
                />
              )}
              <span className="relative z-10">{t('topbar.allPanes')}</span>
            </button>
          </div>

          {/* Single-button Language Toggle (Token Usage standard: EN in zh-CN, 中文 in en) */}
          <button
            type="button"
            id="lang-toggle"
            data-lang-toggle="true"
            onClick={toggleLocale}
            className="inline-flex h-7 min-w-[36px] items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/70 px-2 text-[11.5px] font-semibold whitespace-nowrap text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
            title={t('topbar.langToggleTitle')}
            aria-label={t('topbar.langToggleTitle')}
          >
            {t('topbar.langToggleLabel')}
          </button>

          {/* Single-icon Theme Toggle (Token Usage standard: Sun in dark -> light, Moon in light -> dark) */}
          <button
            type="button"
            id="theme-toggle"
            data-theme-toggle="true"
            onClick={onToggleTheme}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/70 text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
            title={themeToggleLabel}
            aria-label={themeToggleLabel}
          >
            <ThemeToggleIcon className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>

          {/* Sound toggle */}
          <button
            type="button"
            onClick={onToggleSound}
            className={clsx(
              'flex h-7 w-7 items-center justify-center rounded-md transition-all duration-150 hover:bg-[var(--bg-hover)] active:scale-[0.96]',
              soundEnabled ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]',
            )}
            title={soundEnabled ? t('topbar.soundOnTitle') : t('topbar.soundOffTitle')}
            aria-label={soundEnabled ? t('topbar.soundOnAria') : t('topbar.soundOffAria')}
          >
            {soundEnabled ? (
              <Volume2 className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <VolumeX className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
          </button>

          {/* Settings */}
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
            title={t('topbar.systemSettings')}
            aria-label={t('topbar.systemSettings')}
          >
            <Settings className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>

          {/* Logout */}
          {authRequired && (
            <button
              type="button"
              onClick={onLogout}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--color-error)] active:scale-[0.96]"
              title={t('topbar.logout')}
              aria-label={t('topbar.logout')}
            >
              <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          )}
        </div>
      </header>
      {renderHostPopover()}
    </>
  );
}

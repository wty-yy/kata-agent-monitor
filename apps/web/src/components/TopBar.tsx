import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import {
  ArrowLeft,
  ArrowRight,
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
  const hostMenuRef = useRef<HTMLDivElement | null>(null);
  const hostTabsScrollRef = useRef<HTMLDivElement | null>(null);
  const [hostScrollEdge, setHostScrollEdge] = useState({ left: false, right: false });

  useEffect(() => {
    if (!hostMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (hostMenuRef.current && !hostMenuRef.current.contains(e.target as Node)) {
        setHostMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [hostMenuOpen]);

  const updateHostScrollEdges = useCallback(() => {
    const el = hostTabsScrollRef.current;
    if (!el) return;
    const overflow = el.scrollWidth - el.clientWidth > 1;
    const left = overflow && el.scrollLeft > 1;
    const right = overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setHostScrollEdge((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    if (isMobile) return;
    const el = hostTabsScrollRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (delta === 0) return;
      e.preventDefault();
      el.scrollLeft += delta;
      updateHostScrollEdges();
    };

    updateHostScrollEdges();
    el.addEventListener('scroll', updateHostScrollEdges, { passive: true });
    el.addEventListener('wheel', handleWheel, { passive: false });

    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateHostScrollEdges) : null;
    ro?.observe(el);
    window.addEventListener('resize', updateHostScrollEdges);

    return () => {
      el.removeEventListener('scroll', updateHostScrollEdges);
      el.removeEventListener('wheel', handleWheel);
      ro?.disconnect();
      window.removeEventListener('resize', updateHostScrollEdges);
    };
  }, [hosts, isMobile, updateHostScrollEdges]);

  const localHost = hosts.find((h) => h.isLocal || h.id === 'local');
  const remoteHosts = hosts.filter((h) => !(h.isLocal || h.id === 'local'));
  const localHostLabel = localHost
    ? localizeHostName(localHost.name, true, locale)
    : t('common.local');

  const allAlertCount = hosts.reduce((sum, h) => sum + getHostAlertCount(h), 0);
  const localAlertCount = localHost ? getHostAlertCount(localHost) : 0;

  // Token Usage single-icon theme toggle: Sun in dark mode (switch to light), Moon in light mode (switch to dark)
  const ThemeToggleIcon = resolvedTheme === 'dark' ? Sun : Moon;
  const themeToggleLabel =
    resolvedTheme === 'dark' ? t('topbar.switchToLight') : t('topbar.switchToDark');

  if (isMobile) {
    const selectedHost = hosts.find((h) => h.id === selectedHostId);
    const activeHostLabel =
      selectedHostId === 'all'
        ? t('common.allHosts')
        : selectedHostId === 'local'
          ? localHostLabel
          : selectedHost
            ? localizeHostName(selectedHost.name, selectedHost.isLocal, locale)
            : localHostLabel;

    const activeHostObj =
      selectedHostId === 'all'
        ? null
        : selectedHost ?? localHost ?? null;

    return (
      <header className="pt-safe sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-2 shadow-[var(--shadow-card)]">
        {/* Host dropdown selector */}
        <div ref={hostMenuRef} className="relative min-w-0">
          <button
            type="button"
            onClick={() => setHostMenuOpen((v) => !v)}
            className="inline-flex h-8 max-w-[100px] items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-2 text-[12px] font-medium text-[var(--text-primary)] transition-all duration-150 active:scale-[0.96] sm:max-w-[146px]"
          >
            {activeHostObj ? (
              <HostStatusDot state={activeHostObj.connectionState} />
            ) : (
              <Server className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
            )}
            <span className="truncate">{activeHostLabel}</span>
            {allAlertCount > 0 && selectedHostId === 'all' && (
              <span className="rounded bg-[var(--bg-completed-tint)] px-1 text-[10px] font-semibold text-[var(--color-completed)] tabular-nums">
                {allAlertCount}
              </span>
            )}
            <ChevronDown
              className={clsx(
                'h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150',
                hostMenuOpen && 'rotate-180',
              )}
            />
          </button>

          <AnimatePresence>
            {hostMenuOpen && (
              <motion.div
                initial={{ opacity: 0, y: -4, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -4, scale: 0.98 }}
                transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                className="fixed top-12 left-2.5 z-50 w-60 overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)] py-1"
                style={{ boxShadow: 'var(--shadow-floating)' }}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelectHost('all');
                    setHostMenuOpen(false);
                  }}
                  className={clsx(
                    'flex w-full items-center justify-between px-3 py-2 text-left text-[13px]',
                    selectedHostId === 'all'
                      ? 'bg-[var(--bg-accent-tint)] font-medium text-[var(--color-accent)]'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  <span className="flex items-center gap-2">
                    <Server className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>{t('common.allHosts')}</span>
                  </span>
                  {allAlertCount > 0 && (
                    <span className="rounded bg-[var(--bg-completed-tint)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--color-completed)] tabular-nums">
                      {allAlertCount}
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onSelectHost('local');
                    setHostMenuOpen(false);
                  }}
                  className={clsx(
                    'flex w-full items-center justify-between px-3 py-2 text-left text-[13px]',
                    selectedHostId === 'local'
                      ? 'bg-[var(--bg-accent-tint)] font-medium text-[var(--color-accent)]'
                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                  )}
                >
                  <span className="flex items-center gap-2">
                    <HostStatusDot state={localHost?.connectionState ?? 'connected'} />
                    <span>{localHostLabel}</span>
                  </span>
                  {localAlertCount > 0 && (
                    <span className="rounded bg-[var(--bg-attention-tint)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--color-attention)] tabular-nums">
                      {localAlertCount}
                    </span>
                  )}
                </button>

                {remoteHosts.length > 0 && (
                  <div className="my-1 border-t border-[var(--border-subtle)]" />
                )}

                {remoteHosts.map((host) => {
                  const count = getHostAlertCount(host);
                  return (
                    <button
                      key={host.id}
                      type="button"
                      onClick={() => {
                        onSelectHost(host.id);
                        setHostMenuOpen(false);
                      }}
                      className={clsx(
                        'flex w-full items-center justify-between px-3 py-2 text-left text-[13px]',
                        selectedHostId === host.id
                          ? 'bg-[var(--bg-accent-tint)] font-medium text-[var(--color-accent)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <HostStatusDot state={host.connectionState} />
                        <span className="truncate">{host.name}</span>
                      </span>
                      {count > 0 && (
                        <span className="rounded bg-[var(--bg-attention-tint)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--color-attention)] tabular-nums">
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}

                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button
                  type="button"
                  onClick={() => {
                    setHostMenuOpen(false);
                    onOpenHostManager();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] font-medium text-[var(--color-accent)] hover:bg-[var(--bg-hover)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t('topbar.manageAddServers')}</span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>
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
    );
  }

  // Desktop 52px Command Bar
  const hostTabs: Array<{
    id: SelectedHostScope;
    label: string;
    alertCount: number;
    attentionCount: number;
    latencyMs?: number | null;
    state?: HostInfo['connectionState'];
    tooltip: string;
  }> = [
    {
      id: 'all',
      label: t('common.allHosts'),
      alertCount: allAlertCount,
      attentionCount: hosts.reduce((s, h) => s + h.stats.needsAttention, 0),
      latencyMs: null,
      tooltip: t('topbar.allHostsTooltip', { count: hosts.length }),
    },
    {
      id: 'local',
      label: localHostLabel,
      alertCount: localAlertCount,
      attentionCount: localHost?.stats.needsAttention ?? 0,
      latencyMs: null,
      state: localHost?.connectionState ?? 'connected',
      tooltip: localHost
        ? t('topbar.localTooltip', {
            agents: localHost.stats.agentPanes,
            panes: localHost.stats.totalPanes,
          })
        : t('topbar.localTmux'),
    },
    ...remoteHosts.map((h) => ({
      id: h.id,
      label: h.name,
      alertCount: getHostAlertCount(h),
      attentionCount: h.stats.needsAttention,
      latencyMs: h.connectionState === 'connected' ? h.latencyMs : null,
      state: h.connectionState,
      tooltip: [
        h.sshHost ? `${h.sshUser ? `${h.sshUser}@` : ''}${h.sshHost}` : h.name,
        h.connectionState === 'connected'
          ? h.latencyMs != null
            ? t('topbar.onlineLatency', { ms: h.latencyMs })
            : t('topbar.online')
          : h.errorMessage || h.connectionState,
      ].join(' · '),
    })),
  ];

  return (
    <header className="flex h-[52px] shrink-0 items-center justify-between gap-2.5 border-b border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-4 shadow-[var(--shadow-card)] xl:gap-3">
      {/* Left: Brand + Fixed-Bound Wheel-Scrollable Host Switcher + Always-Visible "+ Hosts" */}
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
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

        {/* Host Switcher Pills (mouse-wheel horizontally scrollable on overflow) + Pinned "+ Hosts" */}
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <div className="relative flex min-w-0 items-center">
            <div
              ref={hostTabsScrollRef}
              data-host-tabs-scroll="true"
              onMouseOver={updateHostScrollEdges}
              onMouseLeave={updateHostScrollEdges}
              className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto py-0.5"
            >
              {hostTabs.map((tab) => {
                const active = selectedHostId === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => onSelectHost(tab.id)}
                    title={tab.tooltip}
                    className={clsx(
                      'group relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium whitespace-nowrap transition-all duration-150 active:scale-[0.96]',
                      active
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId="am-host-scope-pill"
                        transition={{ type: 'spring', stiffness: 520, damping: 38 }}
                        className="absolute inset-0 rounded-md border border-[var(--border-hover)] bg-[var(--bg-surface-2)] shadow-xs"
                      />
                    )}
                    <span className="relative z-10 flex items-center gap-1.5">
                      {tab.state ? (
                        <HostStatusDot state={tab.state} />
                      ) : (
                        <Server className="h-3 w-3 text-[var(--text-muted)]" />
                      )}
                      <span>{tab.label}</span>
                      {tab.latencyMs != null && (
                        <span className="hidden rounded bg-[var(--bg-inset)] px-1 py-0.5 font-mono-code text-[10px] leading-none text-[var(--text-muted)] tabular-nums group-hover:inline-flex">
                          {tab.latencyMs}ms
                        </span>
                      )}
                      {tab.alertCount > 0 && (
                        <span
                          className={clsx(
                            'inline-flex h-4 min-w-[16px] items-center justify-center rounded px-1 text-[10px] font-semibold leading-none tabular-nums',
                            tab.attentionCount > 0
                              ? 'bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
                              : 'bg-[var(--bg-completed-tint)] text-[var(--color-completed)]',
                          )}
                        >
                          {tab.alertCount}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
            {hostScrollEdge.left && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 z-20 w-4 bg-gradient-to-r from-[var(--bg-surface-1)] to-transparent"
              />
            )}
            {hostScrollEdge.right && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 z-20 w-4 bg-gradient-to-l from-[var(--bg-surface-1)] to-transparent"
              />
            )}
          </div>

          <button
            type="button"
            data-add-host-btn="true"
            onClick={onOpenHostManager}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] whitespace-nowrap text-[var(--text-muted)] transition-all duration-150 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
            title={t('topbar.addServerTitle')}
          >
            <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
            <span>{t('topbar.addServer')}</span>
          </button>
        </div>
      </div>

      {/* Center: Compact Overview KPI Status Strip (1-click jump from anywhere) */}
      {overviewStats && (
        <div
          data-topbar-kpi="true"
          role="group"
          aria-label={t('topbar.kpiGroupAria')}
          className="hidden shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)]/70 p-1 tabular-nums lg:flex"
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
                  disabled
                    ? 'text-[var(--text-muted)] opacity-55'
                    : item.activePillClass,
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
          <kbd className="hidden rounded border border-current/25 px-1 font-mono-code text-[10px] leading-tight opacity-70 lg:inline">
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
          <kbd className="hidden rounded border border-current/25 px-1 font-mono-code text-[10px] leading-tight opacity-70 lg:inline">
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
  );
}

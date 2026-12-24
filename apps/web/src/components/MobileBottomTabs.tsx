import clsx from 'clsx';
import { BellRing, FolderTree, Terminal } from 'lucide-react';
import { useI18n } from '../hooks/useI18n';

export type MobileTab = 'queue' | 'tree' | 'terminal';

interface MobileBottomTabsProps {
  activeTab: MobileTab;
  onSelectTab: (tab: MobileTab) => void;
  unreadAttentionCount: number;
  hasActivePane: boolean;
}

export function MobileBottomTabs({
  activeTab,
  onSelectTab,
  unreadAttentionCount,
  hasActivePane,
}: MobileBottomTabsProps) {
  const { t } = useI18n();
  const tabs: Array<{
    id: MobileTab;
    label: string;
    icon: typeof BellRing;
    badge?: number;
    dot?: boolean;
  }> = [
    {
      id: 'tree',
      label: t('mobileTabs.tree'),
      icon: FolderTree,
    },
    {
      id: 'queue',
      label: t('mobileTabs.queue'),
      icon: BellRing,
      badge: unreadAttentionCount > 0 ? unreadAttentionCount : undefined,
    },
    {
      id: 'terminal',
      label: t('mobileTabs.terminal'),
      icon: Terminal,
      dot: hasActivePane && activeTab !== 'terminal',
    },
  ];

  return (
    <nav
      className="pb-safe shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-1)]"
      aria-label={t('mobileTabs.navAria')}
    >
      <div className="grid h-14 grid-cols-3">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectTab(tab.id)}
              className={clsx(
                'relative flex min-h-[48px] flex-col items-center justify-center gap-0.5 text-[11px] font-medium',
                active
                  ? 'text-[var(--color-accent)]'
                  : 'text-[var(--text-muted)] active:text-[var(--text-primary)]',
              )}
            >
              {active && (
                <span className="absolute top-0 right-6 left-6 h-0.5 rounded-full bg-[var(--color-accent)]" />
              )}
              <span className="relative flex items-center justify-center">
                <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2 : 1.75} />
                {tab.badge !== undefined && (
                  <span className="absolute -top-1.5 -right-3 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--color-attention)] px-1 text-[10px] font-bold leading-none text-white tabular-nums">
                    {tab.badge > 99 ? '99+' : tab.badge}
                  </span>
                )}
                {tab.dot && (
                  <span className="absolute -top-0.5 -right-1.5 h-2 w-2 rounded-full bg-[var(--color-completed)]" />
                )}
              </span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

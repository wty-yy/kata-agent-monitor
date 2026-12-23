import type { MobileTab } from '../components/MobileBottomTabs';
import type { SelectedHostScope } from '../components/TopBar';

export type RouteModal = 'hosts' | 'settings' | null;

export interface AppRouteState {
  host: SelectedHostScope;
  pane: string | null;
  tab: MobileTab;
  modal: RouteModal;
}

export interface StoredHistoryState {
  __amRoute: true;
  __amIdx: number;
  host: SelectedHostScope;
  pane: string | null;
  lastPane: string | null;
  tab: MobileTab;
  modal: RouteModal;
}

function isMobileTab(value: string | null): value is MobileTab {
  return value === 'queue' || value === 'tree' || value === 'terminal';
}

function isRouteModal(value: string | null): value is Exclude<RouteModal, null> {
  return value === 'hosts' || value === 'settings';
}

export function parseRouteFromLocation(
  search: string = typeof window !== 'undefined' ? window.location.search : '',
): AppRouteState {
  const params = new URLSearchParams(search);
  const rawHost = params.get('host')?.trim() || '';
  const host: SelectedHostScope = rawHost || 'local';

  const rawPane = params.get('pane')?.trim() || '';
  const pane = rawPane || null;

  const rawTab = params.get('tab');
  const tab: MobileTab = isMobileTab(rawTab)
    ? rawTab
    : pane
      ? 'terminal'
      : 'queue';

  const rawModal = params.get('modal');
  const modal: RouteModal = isRouteModal(rawModal) ? rawModal : null;

  return { host, pane, tab, modal };
}

export function buildRouteUrl(
  route: AppRouteState,
  isMobile: boolean,
  pathname: string = typeof window !== 'undefined' ? window.location.pathname : '/',
): string {
  const params = new URLSearchParams();

  if (typeof window !== 'undefined') {
    const currentLang = new URLSearchParams(window.location.search).get('lang');
    if (currentLang) {
      params.set('lang', currentLang);
    }
  }

  if (route.host && route.host !== 'local') {
    params.set('host', route.host);
  }

  if (isMobile) {
    if (route.tab === 'tree') {
      params.set('tab', 'tree');
    } else if (route.tab === 'terminal') {
      params.set('tab', 'terminal');
      if (route.pane) {
        params.set('pane', route.pane);
      }
    }
  } else if (route.pane) {
    params.set('pane', route.pane);
  }

  if (route.modal) {
    params.set('modal', route.modal);
  }

  const qs = params.toString();
  const basePath = pathname || '/';
  return qs ? `${basePath}?${qs}` : basePath;
}

export function isStoredHistoryState(state: unknown): state is StoredHistoryState {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as { __amRoute?: unknown }).__amRoute === true
  );
}

export function makeStoredHistoryState(
  route: AppRouteState,
  idx: number,
  lastPane: string | null,
): StoredHistoryState {
  return {
    __amRoute: true,
    __amIdx: idx,
    host: route.host,
    pane: route.pane,
    lastPane: route.pane ?? lastPane,
    tab: route.tab,
    modal: route.modal,
  };
}

export function routesVisuallyEqual(
  a: AppRouteState,
  b: AppRouteState,
  isMobile: boolean,
): boolean {
  if (a.host !== b.host || a.modal !== b.modal) return false;
  if (isMobile) {
    if (a.tab !== b.tab) return false;
    if (a.tab === 'terminal') {
      return a.pane === b.pane;
    }
    return true;
  }
  return a.pane === b.pane;
}

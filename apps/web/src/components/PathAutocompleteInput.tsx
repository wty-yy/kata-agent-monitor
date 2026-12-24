import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import {
  ChevronDown,
  ChevronRight,
  CornerLeftUp,
  Folder,
  FolderOpen,
  Home,
  Loader2,
  Sparkles,
  X,
} from 'lucide-react';
import type { PathSuggestionItem, PathSuggestionMatchKind } from '@agent-monitor/shared';
import { useI18n } from '../hooks/useI18n';
import { api } from '../utils/api';

export interface PathAutocompleteInputProps {
  hostId: string;
  value: string;
  onChange: (value: string) => void;
  /** Active pane currentPaths on the target host for relevance boosting. */
  activePanePaths?: string[];
  disabled?: boolean;
  placeholder?: string;
  id?: string;
  onDropdownOpenChange?: (open: boolean) => void;
  onHomeDirResolved?: (homeDir: string | null) => void;
}

interface MergedPathSuggestion extends PathSuggestionItem {
  isActivePane: boolean;
  isHomeRoot: boolean;
}

interface DropdownGeometry {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  openUpward: boolean;
}

function stripTrailingSlash(p: string): string {
  if (!p || p === '/' || p === '~') return p;
  if (p === '~/') return '~';
  return p.replace(/\/+$/, '') || '/';
}

function toDisplayPath(rawPath: string, homeDir: string | null): string {
  const clean = stripTrailingSlash(rawPath.trim());
  if (!clean) return '~';
  if (clean === '~' || clean.startsWith('~/')) return clean;
  if (homeDir) {
    const cleanHome = stripTrailingSlash(homeDir);
    if (clean === cleanHome) return '~';
    if (clean.startsWith(`${cleanHome}/`)) {
      return `~/${clean.slice(cleanHome.length + 1)}`;
    }
  }
  return clean;
}

function toCanonicalPath(rawPath: string, homeDir: string | null): string {
  const clean = stripTrailingSlash(rawPath.trim());
  if (!clean) return homeDir ? stripTrailingSlash(homeDir) : '~';
  if (homeDir) {
    const cleanHome = stripTrailingSlash(homeDir);
    if (clean === '~') return cleanHome;
    if (clean.startsWith('~/')) {
      return `${cleanHome}/${clean.slice(2)}`;
    }
  }
  return clean;
}

function getBaseName(displayPath: string): string {
  const clean = stripTrailingSlash(displayPath);
  if (clean === '~' || clean === '/') return clean;
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function toDrillValue(displayPath: string): string {
  const clean = stripTrailingSlash(displayPath);
  if (clean === '/') return '/';
  if (clean === '~') return '~/';
  return `${clean}/`;
}

function computeParentPath(current: string, homeDir: string | null): string {
  const trimmed = current.trim();
  if (!trimmed) {
    return homeDir ? computeParentPath(homeDir, homeDir) : '/';
  }

  // Pure keyword (no leading /, no ~, and no /) -> jump to ~/
  if (!trimmed.startsWith('/') && !trimmed.startsWith('~') && !trimmed.includes('/')) {
    return '~/';
  }

  const clean = stripTrailingSlash(trimmed);
  if (clean === '/') return '/';

  if (clean === '~') {
    if (homeDir) {
      const cleanHome = stripTrailingSlash(homeDir);
      const idx = cleanHome.lastIndexOf('/');
      if (idx <= 0) return '/';
      return `${cleanHome.slice(0, idx)}/`;
    }
    return '/';
  }

  if (clean.startsWith('~/')) {
    const rest = clean.slice(2);
    const idx = rest.lastIndexOf('/');
    if (idx < 0) return '~/';
    return `~/${rest.slice(0, idx)}/`;
  }

  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return '/';
  const parentAbs = clean.slice(0, idx);
  if (homeDir && parentAbs === stripTrailingSlash(homeDir)) {
    return '~/';
  }
  return `${parentAbs}/`;
}

function extractHighlightNeedle(query: string): string {
  const trimmed = query.trim();
  if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '/' || trimmed.endsWith('/')) {
    return '';
  }
  const clean = stripTrailingSlash(trimmed);
  const withoutTilde = clean.startsWith('~/') ? clean.slice(2) : clean;
  const slashIdx = withoutTilde.lastIndexOf('/');
  if (slashIdx >= 0) {
    return withoutTilde.slice(slashIdx + 1);
  }
  return withoutTilde;
}

function renderHighlightedText(text: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '/' || trimmed.endsWith('/')) {
    return text;
  }

  const lowerText = text.toLowerCase();
  const candidates: string[] = [];
  const strippedFull = trimmed.startsWith('~/') ? trimmed.slice(2) : trimmed;
  if (strippedFull && strippedFull !== '/') {
    candidates.push(strippedFull);
  }
  const needle = extractHighlightNeedle(trimmed);
  if (needle && needle !== strippedFull) {
    candidates.push(needle);
  }

  for (const term of candidates) {
    const lowerTerm = term.toLowerCase();
    const idx = lowerText.indexOf(lowerTerm);
    if (idx >= 0) {
      return (
        <>
          {text.slice(0, idx)}
          <mark className="rounded-[2px] bg-[var(--bg-accent-tint)] px-[1px] font-semibold text-[var(--color-accent)]">
            {text.slice(idx, idx + term.length)}
          </mark>
          {text.slice(idx + term.length)}
        </>
      );
    }
  }

  return text;
}

function matchActivePanePath(
  candidateDisplay: string,
  candidateCanonical: string,
  query: string,
  homeDir: string | null,
): { matched: boolean; score: number; matchKind: PathSuggestionMatchKind } {
  const trimmed = query.trim();
  const lowerDisp = candidateDisplay.toLowerCase();
  const lowerCanon = candidateCanonical.toLowerCase();
  const lowerName = getBaseName(candidateDisplay).toLowerCase();

  if (!trimmed || trimmed === '~' || trimmed === '~/') {
    return { matched: true, score: 10, matchKind: 'child' };
  }

  const lowerQ = trimmed.toLowerCase();
  const canonicalQ = toCanonicalPath(trimmed, homeDir).toLowerCase();

  if (trimmed.endsWith('/')) {
    const prefixDisp = lowerQ;
    const prefixCanon = `${canonicalQ === '/' ? '' : canonicalQ}/`;
    if (
      (lowerDisp.startsWith(prefixDisp) && lowerDisp !== stripTrailingSlash(prefixDisp)) ||
      (lowerCanon.startsWith(prefixCanon) && lowerCanon !== stripTrailingSlash(prefixCanon))
    ) {
      return { matched: true, score: 35, matchKind: 'child' };
    }
    return { matched: false, score: 0, matchKind: 'child' };
  }

  if (trimmed.includes('/')) {
    if (lowerDisp === lowerQ || lowerCanon === canonicalQ) {
      return { matched: true, score: 100, matchKind: 'prefix' };
    }
    if (lowerDisp.startsWith(lowerQ) || lowerCanon.startsWith(canonicalQ)) {
      return { matched: true, score: 75, matchKind: 'prefix' };
    }
    const needle = extractHighlightNeedle(trimmed).toLowerCase();
    const parentQ = trimmed.slice(0, trimmed.lastIndexOf('/')).toLowerCase();
    const parentCanon = toCanonicalPath(parentQ || '/', homeDir).toLowerCase();
    if (
      needle &&
      (lowerDisp.startsWith(`${parentQ}/`) || lowerCanon.startsWith(`${parentCanon}/`)) &&
      (lowerName.includes(needle) || lowerDisp.includes(needle))
    ) {
      return { matched: true, score: 55, matchKind: 'segment' };
    }
    return { matched: false, score: 0, matchKind: 'prefix' };
  }

  // Middle-segment / folder name substring search (e.g. "agent_mon", "kata", "g1_rl")
  if (lowerName === lowerQ) {
    return { matched: true, score: 95, matchKind: 'segment' };
  }
  if (lowerName.startsWith(lowerQ)) {
    return { matched: true, score: 85, matchKind: 'prefix' };
  }
  if (lowerName.includes(lowerQ)) {
    return { matched: true, score: 70, matchKind: 'segment' };
  }
  if (lowerDisp.includes(lowerQ) || lowerCanon.includes(lowerQ)) {
    return { matched: true, score: 50, matchKind: 'segment' };
  }
  return { matched: false, score: 0, matchKind: 'segment' };
}

export function PathAutocompleteInput({
  hostId,
  value,
  onChange,
  activePanePaths = [],
  disabled = false,
  placeholder,
  id,
  onDropdownOpenChange,
  onHomeDirResolved,
}: PathAutocompleteInputProps) {
  const { t } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState(false);
  const [homeDir, setHomeDir] = useState<string | null>(null);
  const [serverItems, setServerItems] = useState<PathSuggestionItem[]>([]);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [geometry, setGeometry] = useState<DropdownGeometry | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);
  const abortControllerRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const immediateNextFetchRef = useRef(true);
  const prevHostIdRef = useRef(hostId);

  const setOpenState = useCallback(
    (next: boolean) => {
      setIsOpen(next);
      onDropdownOpenChange?.(next);
    },
    [onDropdownOpenChange],
  );

  useEffect(() => {
    return () => {
      onDropdownOpenChange?.(false);
    };
  }, [onDropdownOpenChange]);

  const fetchSuggestions = useCallback(
    async (targetHostId: string, query: string) => {
      if (!targetHostId) return;
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const seq = ++requestSeqRef.current;

      setLoading(true);
      setFetchError(false);

      try {
        const res = await api.getHostPaths(targetHostId, query, {
          limit: 25,
          signal: controller.signal,
        });
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        const resolvedHome = res.homeDir || null;
        setHomeDir(resolvedHome);
        onHomeDirResolved?.(resolvedHome);
        setServerItems(Array.isArray(res.items) ? res.items : []);
        setFetchError(false);
      } catch (err) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setFetchError(true);
      } finally {
        if (seq === requestSeqRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [onHomeDirResolved],
  );

  // Reset cached state when switching host & prefetch home dir immediately
  useEffect(() => {
    if (prevHostIdRef.current !== hostId) {
      prevHostIdRef.current = hostId;
      setHomeDir(null);
      onHomeDirResolved?.(null);
      setServerItems([]);
      setFetchError(false);
      setHighlightedIndex(0);
      immediateNextFetchRef.current = true;
    }
  }, [hostId, onHomeDirResolved]);

  // Debounced fetch on value / hostId changes (immediate on mount, host switch, Tab, ~, ..)
  useEffect(() => {
    if (!hostId || disabled) return;

    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    const runNow = immediateNextFetchRef.current;
    immediateNextFetchRef.current = false;

    if (runNow) {
      void fetchSuggestions(hostId, value);
    } else {
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        void fetchSuggestions(hostId, value);
      }, 150);
    }

    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [disabled, fetchSuggestions, hostId, value]);

  // Abort any in-flight request on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  // Merge server suggestions with boosted active pane paths from trees
  const mergedItems = useMemo<MergedPathSuggestion[]>(() => {
    const trimmed = value.trim();
    const isHomeBrowse = !trimmed || trimmed === '~' || trimmed === '~/';
    const cleanHome = homeDir ? stripTrailingSlash(homeDir) : null;

    // Normalize unique active pane paths
    const activeSet = new Set<string>();
    const activeEntries: Array<{
      canonical: string;
      displayPath: string;
      name: string;
      score: number;
      matchKind: PathSuggestionMatchKind;
      order: number;
    }> = [];

    activePanePaths.forEach((raw, idx) => {
      const p = raw?.trim();
      if (!p || (!p.startsWith('/') && !p.startsWith('~'))) return;
      const canonical = toCanonicalPath(p, homeDir);
      const displayPath = toDisplayPath(p, homeDir);
      const dedupKey = canonical.toLowerCase();
      if (activeSet.has(dedupKey)) return;
      activeSet.add(dedupKey);

      const m = matchActivePanePath(displayPath, canonical, trimmed, homeDir);
      if (m.matched) {
        activeEntries.push({
          canonical,
          displayPath,
          name: getBaseName(displayPath),
          score: m.score,
          matchKind: m.matchKind,
          order: idx,
        });
      }
    });

    activeEntries.sort((a, b) => b.score - a.score || a.order - b.order);

    const seen = new Set<string>();
    const result: MergedPathSuggestion[] = [];

    const addItem = (item: MergedPathSuggestion) => {
      const key = toCanonicalPath(item.path || item.displayPath, homeDir).toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      result.push(item);
    };

    const serverHomeItem = serverItems.find(
      (item) =>
        item.displayPath === '~' ||
        (cleanHome !== null && stripTrailingSlash(item.path) === cleanHome),
    );

    // 1. In default home browse, show ~ (home root) first, then up to 4 active pane paths, then home children
    if (isHomeBrowse) {
      if (serverHomeItem) {
        addItem({
          ...serverHomeItem,
          isActivePane: activeSet.has(
            toCanonicalPath(serverHomeItem.path, homeDir).toLowerCase(),
          ),
          isHomeRoot: true,
        });
      } else if (cleanHome) {
        addItem({
          path: cleanHome,
          displayPath: '~',
          name: '~',
          matchKind: 'child',
          isActivePane: activeSet.has(cleanHome.toLowerCase()),
          isHomeRoot: true,
        });
      }

      let addedExtraActive = 0;
      for (const act of activeEntries) {
        if (cleanHome && act.canonical === cleanHome) continue;
        if (addedExtraActive >= 4) break;
        addItem({
          path: act.canonical,
          displayPath: act.displayPath,
          name: act.name,
          matchKind: act.matchKind,
          isActivePane: true,
          isHomeRoot: false,
        });
        addedExtraActive += 1;
      }

      for (const item of serverItems) {
        const canonical = toCanonicalPath(item.path, homeDir);
        addItem({
          ...item,
          isActivePane: activeSet.has(canonical.toLowerCase()),
          isHomeRoot: item.displayPath === '~' || (cleanHome !== null && canonical === cleanHome),
        });
      }
      return result.slice(0, 28);
    }

    // 2. When searching (prefix or middle-segment), boost matching active pane paths to the top
    for (const act of activeEntries.slice(0, 6)) {
      addItem({
        path: act.canonical,
        displayPath: act.displayPath,
        name: act.name,
        matchKind: act.matchKind,
        isActivePane: true,
        isHomeRoot: act.displayPath === '~' || (cleanHome !== null && act.canonical === cleanHome),
      });
    }

    for (const item of serverItems) {
      const canonical = toCanonicalPath(item.path, homeDir);
      addItem({
        ...item,
        isActivePane: activeSet.has(canonical.toLowerCase()),
        isHomeRoot: item.displayPath === '~' || (cleanHome !== null && canonical === cleanHome),
      });
    }

    return result.slice(0, 28);
  }, [activePanePaths, homeDir, serverItems, value]);

  // Keep highlightedIndex in range
  useEffect(() => {
    setHighlightedIndex((prev) => {
      if (mergedItems.length === 0) return 0;
      if (prev < 0) return 0;
      if (prev >= mergedItems.length) return 0;
      return prev;
    });
  }, [mergedItems.length]);

  // Scroll highlighted row into view when navigating via keyboard
  useEffect(() => {
    if (!isOpen) return;
    const el = itemRefs.current[highlightedIndex];
    el?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex, isOpen]);

  // Compute portal dropdown coordinates anchored to input container
  const updateGeometry = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const margin = 8;
    const gap = 4;

    const spaceBelow = viewportH - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const openUpward = spaceBelow < 240 && spaceAbove > spaceBelow;
    const availHeight = Math.max(0, openUpward ? spaceAbove : spaceBelow);
    const maxHeight = Math.min(300, Math.floor(availHeight));

    const width = Math.min(rect.width, viewportW - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, viewportW - margin - width));
    const top = openUpward ? Math.max(margin, rect.top - gap) : rect.bottom + gap;

    setGeometry({ top, left, width, maxHeight, openUpward });
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updateGeometry();

    let rafId: number | null = null;
    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateGeometry();
      });
    };

    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    return () => {
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [isOpen, updateGeometry, mergedItems.length]);

  // Close dropdown on outside click/touch
  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      if (dropdownRef.current?.contains(target)) return;
      setOpenState(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [isOpen, setOpenState]);

  // Capture-phase Escape handler ensures Escape ALWAYS closes the dropdown first,
  // never closing the parent modal even if focus moved to toolbar buttons or scrollbar
  useEffect(() => {
    if (!isOpen) return;
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpenState(false);
    };
    document.addEventListener('keydown', onDocKeyDown, true);
    return () => document.removeEventListener('keydown', onDocKeyDown, true);
  }, [isOpen, setOpenState]);

  const focusInputAtEnd = useCallback(() => {
    window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      const len = input.value.length;
      try {
        input.setSelectionRange(len, len);
      } catch {
        // ignore selection errors
      }
    });
  }, []);

  const handleSelectSuggestion = useCallback(
    (item: MergedPathSuggestion) => {
      const nextVal = item.displayPath === '~' ? '~/' : item.displayPath;
      onChange(nextVal);
      setOpenState(false);
      focusInputAtEnd();
    },
    [focusInputAtEnd, onChange, setOpenState],
  );

  const handleDrillSuggestion = useCallback(
    (item: MergedPathSuggestion) => {
      const nextVal = toDrillValue(item.displayPath);
      immediateNextFetchRef.current = true;
      onChange(nextVal);
      setHighlightedIndex(0);
      setOpenState(true);
      focusInputAtEnd();
    },
    [focusInputAtEnd, onChange, setOpenState],
  );

  const handleJumpHome = useCallback(() => {
    immediateNextFetchRef.current = true;
    if (value === '~/') {
      void fetchSuggestions(hostId, '~/');
    } else {
      onChange('~/');
    }
    setHighlightedIndex(0);
    setOpenState(true);
    focusInputAtEnd();
  }, [fetchSuggestions, focusInputAtEnd, hostId, onChange, setOpenState, value]);

  const handleJumpParent = useCallback(() => {
    const parentVal = computeParentPath(value, homeDir);
    immediateNextFetchRef.current = true;
    if (parentVal === value) {
      void fetchSuggestions(hostId, parentVal);
    } else {
      onChange(parentVal);
    }
    setHighlightedIndex(0);
    setOpenState(true);
    focusInputAtEnd();
  }, [fetchSuggestions, focusInputAtEnd, homeDir, hostId, onChange, setOpenState, value]);

  const handleClear = useCallback(() => {
    immediateNextFetchRef.current = true;
    onChange('');
    setHighlightedIndex(0);
    setOpenState(true);
    focusInputAtEnd();
  }, [focusInputAtEnd, onChange, setOpenState]);

  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Escape') {
        if (isOpen) {
          e.preventDefault();
          e.stopPropagation();
          setOpenState(false);
        }
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen) {
          setOpenState(true);
          setHighlightedIndex(0);
        } else if (mergedItems.length > 0) {
          setHighlightedIndex((prev) => (prev + 1) % mergedItems.length);
        }
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen) {
          setOpenState(true);
          setHighlightedIndex(Math.max(0, mergedItems.length - 1));
        } else if (mergedItems.length > 0) {
          setHighlightedIndex((prev) => (prev - 1 + mergedItems.length) % mergedItems.length);
        }
        return;
      }

      if (e.key === 'Tab' && !e.shiftKey) {
        if (isOpen && mergedItems.length > 0) {
          const item = mergedItems[highlightedIndex] ?? mergedItems[0];
          if (item) {
            e.preventDefault();
            handleDrillSuggestion(item);
          }
        }
        return;
      }

      if (e.key === 'Enter') {
        if (isOpen && mergedItems.length > 0) {
          const item = mergedItems[highlightedIndex];
          if (item) {
            e.preventDefault();
            e.stopPropagation();
            handleSelectSuggestion(item);
          }
        }
      }
    },
    [handleDrillSuggestion, handleSelectSuggestion, highlightedIndex, isOpen, mergedItems, setOpenState],
  );

  const activeOptionId =
    isOpen && mergedItems[highlightedIndex]
      ? `am-path-option-${highlightedIndex}`
      : undefined;

  return (
    <div ref={containerRef} className="relative">
      <div
        className={clsx(
          'flex h-9 w-full items-center rounded-md border bg-[var(--bg-inset)] transition-colors sm:h-8',
          isOpen
            ? 'border-[var(--color-accent)] ring-1 ring-[var(--color-accent)]/25'
            : 'border-[var(--border-subtle)] hover:border-[var(--border-hover)]',
          disabled && 'opacity-60',
        )}
      >
        {/* One-tap Home (~) button */}
        <button
          type="button"
          data-path-home-btn="true"
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleJumpHome}
          title={t('pathPicker.homeTitle')}
          aria-label={t('pathPicker.homeAria')}
          className="flex h-full shrink-0 items-center gap-0.5 border-r border-[var(--border-subtle)] px-2 font-mono-code text-[11.5px] font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--color-accent)] active:bg-[var(--bg-active)]"
        >
          <Home className="h-3 w-3" strokeWidth={2} />
          <span>~</span>
        </button>

        {/* One-tap Parent (..) button */}
        <button
          type="button"
          data-path-parent-btn="true"
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleJumpParent}
          title={t('pathPicker.parentTitle')}
          aria-label={t('pathPicker.parentAria')}
          className="flex h-full shrink-0 items-center gap-0.5 border-r border-[var(--border-subtle)] px-1.5 font-mono-code text-[11.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:bg-[var(--bg-active)]"
        >
          <CornerLeftUp className="h-3 w-3" strokeWidth={2} />
          <span>..</span>
        </button>

        {/* Main path input */}
        <input
          ref={inputRef}
          id={id}
          type="text"
          role="combobox"
          aria-expanded={isOpen}
          aria-autocomplete="list"
          aria-controls={isOpen ? 'am-path-autocomplete-listbox' : undefined}
          aria-activedescendant={activeOptionId}
          data-path-autocomplete-input="true"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          value={value}
          placeholder={placeholder ?? t('newWin.cwdPlaceholder')}
          onFocus={() => setOpenState(true)}
          onClick={() => {
            if (!disabled && !isOpen) setOpenState(true);
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setHighlightedIndex(0);
            if (!isOpen) setOpenState(true);
          }}
          onKeyDown={handleKeyDown}
          className="h-full min-w-0 flex-1 bg-transparent px-2 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] focus:outline-none"
        />

        {/* Loading indicator / clear / dropdown toggle */}
        <div className="flex shrink-0 items-center pr-1">
          {loading && (
            <Loader2
              className="mr-1 h-3.5 w-3.5 animate-spin text-[var(--color-accent)]"
              aria-hidden="true"
            />
          )}
          {value && !disabled && (
            <button
              type="button"
              data-path-clear-btn="true"
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleClear}
              title={t('pathPicker.clearTitle')}
              aria-label={t('pathPicker.clearTitle')}
              className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            data-path-toggle-btn="true"
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const next = !isOpen;
              setOpenState(next);
              if (next) focusInputAtEnd();
            }}
            title={t('pathPicker.toggleDropdown')}
            aria-label={t('pathPicker.toggleDropdown')}
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronDown
              className={clsx('h-3.5 w-3.5 transition-transform', isOpen && 'rotate-180')}
            />
          </button>
        </div>
      </div>

      {/* Floating VSCode-style Dropdown Portal */}
      {isOpen &&
        geometry &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={dropdownRef}
            data-path-autocomplete-dropdown="true"
            style={{
              position: 'fixed',
              left: `${geometry.left}px`,
              width: `${geometry.width}px`,
              maxHeight: `${geometry.maxHeight}px`,
              top: geometry.openUpward ? undefined : `${geometry.top}px`,
              bottom: geometry.openUpward
                ? `${Math.max(8, window.innerHeight - geometry.top)}px`
                : undefined,
              boxShadow: 'var(--shadow-floating)',
            }}
            className="z-50 flex flex-col overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)]"
          >
            {/* Compact header strip showing resolved host homeDir */}
            {homeDir && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-2.5 py-1 text-[10.5px] text-[var(--text-muted)]">
                <span className="truncate font-mono-code">
                  {t('pathPicker.homeLabel', { path: homeDir })}
                </span>
                {loading && (
                  <span className="shrink-0 text-[var(--color-accent)]">
                    {t('pathPicker.searching')}
                  </span>
                )}
              </div>
            )}

            {/* Suggestions List */}
            <div
              id="am-path-autocomplete-listbox"
              role="listbox"
              className="min-h-0 flex-1 overflow-y-auto py-1"
            >
              {mergedItems.length === 0 ? (
                <div className="px-3 py-3 text-center text-[11.5px] text-[var(--text-muted)]">
                  {loading
                    ? t('pathPicker.searching')
                    : fetchError
                      ? t('pathPicker.errorFallback')
                      : t('pathPicker.empty')}
                </div>
              ) : (
                mergedItems.map((item, idx) => {
                  const isHighlighted = idx === highlightedIndex;
                  return (
                    <div
                      key={`${item.path}::${item.displayPath}`}
                      id={`am-path-option-${idx}`}
                      ref={(el) => {
                        itemRefs.current[idx] = el;
                      }}
                      role="option"
                      aria-selected={isHighlighted}
                      data-path-option={item.displayPath}
                      data-match-kind={item.matchKind}
                      data-active-pane={item.isActivePane ? 'true' : undefined}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSelectSuggestion(item)}
                      className={clsx(
                        'group/opt flex min-h-[34px] cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 transition-colors sm:min-h-[30px] sm:py-1',
                        isHighlighted
                          ? 'bg-[var(--bg-accent-tint)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {item.isHomeRoot ? (
                          <Home
                            className={clsx(
                              'h-3.5 w-3.5 shrink-0',
                              isHighlighted ? 'text-[var(--color-accent)]' : 'text-[var(--text-muted)]',
                            )}
                            strokeWidth={1.9}
                          />
                        ) : isHighlighted ? (
                          <FolderOpen
                            className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]"
                            strokeWidth={1.9}
                          />
                        ) : (
                          <Folder
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                            strokeWidth={1.8}
                          />
                        )}

                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono-code text-[12px] leading-snug text-[var(--text-primary)]">
                            {renderHighlightedText(item.displayPath, value)}
                          </div>
                          {item.isHomeRoot && item.path !== item.displayPath && (
                            <div className="truncate font-mono-code text-[10.5px] leading-tight text-[var(--text-muted)]">
                              {item.path}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {item.isActivePane && (
                          <span className="inline-flex items-center gap-0.5 rounded border border-[var(--border-completed)] bg-[var(--bg-completed-tint)] px-1.5 py-[1px] text-[10px] font-medium leading-tight text-[var(--color-completed)]">
                            <Sparkles className="h-2.5 w-2.5" />
                            <span>{t('pathPicker.badgeActive')}</span>
                          </span>
                        )}
                        {item.isHomeRoot && !item.isActivePane && (
                          <span className="rounded bg-[var(--bg-surface-2)] px-1.5 py-[1px] text-[10px] font-medium leading-tight text-[var(--text-muted)]">
                            {t('pathPicker.badgeHome')}
                          </span>
                        )}
                        {!item.isActivePane &&
                          !item.isHomeRoot &&
                          item.matchKind === 'segment' && (
                            <span className="rounded border border-[var(--border-accent)]/40 bg-[var(--bg-accent-tint)]/70 px-1.5 py-[1px] text-[10px] font-medium leading-tight text-[var(--color-accent)]">
                              {t('pathPicker.badgeMatch')}
                            </span>
                          )}
                        {/* One-tap drill into child folder (touch equivalent of Tab) */}
                        <button
                          type="button"
                          tabIndex={-1}
                          data-path-drill-btn={item.displayPath}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDrillSuggestion(item);
                          }}
                          title="Tab → /"
                          aria-label={`Drill into ${item.displayPath}`}
                          className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--color-accent)]"
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Compact keyboard hint footer (desktop) */}
            <div className="hidden shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/85 px-2.5 py-1 text-[10.5px] text-[var(--text-muted)] sm:flex">
              <span>{t('pathPicker.kbdHint')}</span>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import {
  AppWindow,
  ChevronDown,
  Columns2,
  LayoutGrid,
  PlusSquare,
  Terminal,
  X,
} from 'lucide-react';
import {
  isVirtualSessionId,
  isVirtualSessionName,
  type HostInfo,
  type HostTree,
  type NewTmuxTargetMode,
  type NewWindowResponse,
  type TmuxSessionTree,
} from '@agent-monitor/shared';
import { useI18n } from '../hooks/useI18n';
import { localizeHostName, localizeWindowName } from '../i18n';
import { api } from '../utils/api';
import { PathAutocompleteInput } from './PathAutocompleteInput';

export interface NewWindowModalProps {
  open: boolean;
  hosts: HostInfo[];
  trees: HostTree[];
  initialHostId: string;
  initialSessionName: string;
  initialMode?: NewTmuxTargetMode;
  initialWindowId?: string;
  initialWindowIndex?: number;
  onClose: () => void;
  onCreated: (created: NewWindowResponse) => Promise<void> | void;
  onFeedback: (kind: 'info' | 'error', title: string, preview?: string) => void;
}

const AGENT_PRESETS = [
  { id: 'agy', label: 'agy', command: 'agy', defaultWin: 'agy' },
  { id: 'agy2', label: 'agy2', command: 'agy2', defaultWin: 'agy2' },
  { id: 'claude', label: 'claude', command: 'claude', defaultWin: 'claude' },
  { id: 'codex', label: 'codex', command: 'codex', defaultWin: 'codex' },
  { id: 'shell', label: 'Shell', command: '', defaultWin: 'shell' },
] as const;

function pickDefaultWindowId(session: TmuxSessionTree | undefined): string {
  if (!session || session.windows.length === 0) return '';
  const activeWin = session.windows.find((w) => w.active);
  return (activeWin ?? session.windows[0]).windowId;
}

export function NewWindowModal({
  open,
  hosts,
  trees,
  initialHostId,
  initialSessionName,
  initialMode = 'window',
  initialWindowId,
  initialWindowIndex,
  onClose,
  onCreated,
  onFeedback,
}: NewWindowModalProps) {
  const { locale, t } = useI18n();
  const [mode, setMode] = useState<NewTmuxTargetMode>(initialMode);
  const [hostId, setHostId] = useState(initialHostId);
  const [sessionName, setSessionName] = useState(initialSessionName);
  const [windowId, setWindowId] = useState(initialWindowId ?? '');
  const [preset, setPreset] = useState<(typeof AGENT_PRESETS)[number]['id']>('agy');
  const [windowName, setWindowName] = useState('agy');
  const [cwd, setCwd] = useState('~/');
  const [command, setCommand] = useState('agy');
  const [resolvedHomeDir, setResolvedHomeDir] = useState<string | null>(null);
  const [sessionDropdownOpen, setSessionDropdownOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wasOpenRef = useRef(false);
  const pathDropdownOpenRef = useRef(false);
  const sessionDropdownOpenRef = useRef(false);
  const sessionComboRef = useRef<HTMLDivElement | null>(null);

  sessionDropdownOpenRef.current = sessionDropdownOpen;

  const getHostSessions = useCallback(
    (targetHostId: string): TmuxSessionTree[] => {
      const hostTree = trees.find((tr) => tr.host.id === targetHostId);
      if (!hostTree) return [];
      return hostTree.sessions.filter(
        (s) => !isVirtualSessionId(s.sessionId) && !s.tmuxSocket,
      );
    },
    [trees],
  );

  const hostSessions = useMemo(() => getHostSessions(hostId), [getHostSessions, hostId]);

  const selectedSessionObj = useMemo(
    () => hostSessions.find((s) => s.sessionName === sessionName.trim()),
    [hostSessions, sessionName],
  );

  const sessionWindows = useMemo(
    () => selectedSessionObj?.windows ?? [],
    [selectedSessionObj],
  );

  const selectedWindowObj = useMemo(
    () => sessionWindows.find((w) => w.windowId === windowId) ?? sessionWindows[0] ?? null,
    [sessionWindows, windowId],
  );

  // Active pane paths for the selected host, prioritizing the selected window & session
  const hostActivePanePaths = useMemo(() => {
    const hostTree = trees.find((tr) => tr.host.id === hostId);
    if (!hostTree) return [];
    const primary: string[] = [];
    const sameSession: string[] = [];
    const other: string[] = [];
    const seen = new Set<string>();

    const pushPath = (bucket: string[], raw: string | undefined) => {
      const clean = raw?.trim();
      if (!clean || (!clean.startsWith('/') && !clean.startsWith('~'))) return;
      if (seen.has(clean)) return;
      seen.add(clean);
      bucket.push(clean);
    };

    for (const s of hostTree.sessions) {
      if (isVirtualSessionId(s.sessionId)) continue;
      for (const w of s.windows) {
        for (const p of w.panes) {
          if (p.sourceKind && p.sourceKind !== 'tmux') continue;
          if (w.windowId === selectedWindowObj?.windowId && s.sessionName === sessionName.trim()) {
            pushPath(primary, p.currentPath);
          } else if (s.sessionName === sessionName.trim()) {
            pushPath(sameSession, p.currentPath);
          } else {
            pushPath(other, p.currentPath);
          }
        }
      }
    }
    return [...primary, ...sameSession, ...other];
  }, [hostId, selectedWindowObj?.windowId, sessionName, trees]);

  // Initialize form ONLY when modal transitions from closed -> open
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;

    const nextHostId = initialHostId || hosts[0]?.id || 'local';
    const nextHostSessions = getHostSessions(nextHostId);
    const safeInitialSession =
      initialSessionName && !isVirtualSessionName(initialSessionName)
        ? initialSessionName
        : '';
    const resolvedSessionName =
      safeInitialSession || nextHostSessions[0]?.sessionName || '';
    const matchedSession = nextHostSessions.find(
      (s) => s.sessionName === resolvedSessionName,
    );

    let resolvedWinId = '';
    if (matchedSession) {
      const byId = initialWindowId
        ? matchedSession.windows.find((w) => w.windowId === initialWindowId)
        : undefined;
      const byIndex =
        !byId && initialWindowIndex !== undefined
          ? matchedSession.windows.find((w) => w.windowIndex === initialWindowIndex)
          : undefined;
      resolvedWinId = (byId ?? byIndex)?.windowId ?? pickDefaultWindowId(matchedSession);
    }

    const nextMode: NewTmuxTargetMode =
      initialMode === 'pane' && !resolvedWinId && nextHostSessions.length === 0
        ? 'window'
        : initialMode;

    setMode(nextMode);
    setHostId(nextHostId);
    setSessionName(resolvedSessionName);
    setWindowId(resolvedWinId);
    setPreset('agy');
    setWindowName('agy');
    setCommand('agy');
    setCwd('~/');
    setResolvedHomeDir(null);
    setSessionDropdownOpen(false);
    setError(null);
  }, [
    getHostSessions,
    hosts,
    initialHostId,
    initialMode,
    initialSessionName,
    initialWindowId,
    initialWindowIndex,
    open,
  ]);

  // Keep windowId valid when windows list changes while open
  useEffect(() => {
    if (!open || mode !== 'pane') return;
    if (sessionWindows.length === 0) {
      if (windowId !== '') setWindowId('');
      return;
    }
    if (!sessionWindows.some((w) => w.windowId === windowId)) {
      setWindowId(pickDefaultWindowId(selectedSessionObj));
    }
  }, [mode, open, selectedSessionObj, sessionWindows, windowId]);

  // Close session combobox dropdown on outside click or capture-phase Escape
  useEffect(() => {
    if (!sessionDropdownOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && sessionComboRef.current?.contains(target)) return;
      setSessionDropdownOpen(false);
    };
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setSessionDropdownOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onDocKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onDocKeyDown, true);
    };
  }, [sessionDropdownOpen]);

  // Layered Escape handling: close any open dropdown FIRST, only close modal when no dropdown is open
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented) return;
      if (pathDropdownOpenRef.current || sessionDropdownOpenRef.current) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleModeChange = (nextMode: NewTmuxTargetMode) => {
    setError(null);
    setSessionDropdownOpen(false);
    setMode(nextMode);
    if (nextMode === 'pane') {
      const exact = hostSessions.find((s) => s.sessionName === sessionName.trim());
      if (exact) {
        setWindowId((prev) =>
          exact.windows.some((w) => w.windowId === prev) ? prev : pickDefaultWindowId(exact),
        );
      } else if (hostSessions.length > 0) {
        const firstWithWin =
          hostSessions.find((s) => s.windows.length > 0) ?? hostSessions[0];
        setSessionName(firstWithWin.sessionName);
        setWindowId(pickDefaultWindowId(firstWithWin));
      } else {
        setWindowId('');
      }
    }
  };

  const handleHostChange = (nextHostId: string) => {
    setHostId(nextHostId);
    setError(null);
    setSessionDropdownOpen(false);
    // Reset cwd to target host's user home directory when switching hosts
    setCwd('~/');
    setResolvedHomeDir(null);

    const nextSessions = getHostSessions(nextHostId);
    const matching = nextSessions.find((s) => s.sessionName === sessionName.trim());
    if (matching) {
      setWindowId(pickDefaultWindowId(matching));
    } else if (nextSessions.length > 0) {
      const firstSession = nextSessions.find((s) => s.windows.length > 0) ?? nextSessions[0];
      setSessionName(firstSession.sessionName);
      setWindowId(pickDefaultWindowId(firstSession));
    } else {
      setSessionName(mode === 'pane' ? '' : sessionName);
      setWindowId('');
    }
  };

  const handleSessionSelectChange = (nextSessionName: string) => {
    setSessionName(nextSessionName);
    setError(null);
    const matched = hostSessions.find((s) => s.sessionName === nextSessionName);
    setWindowId(pickDefaultWindowId(matched));
  };

  const handleSelectPreset = (id: (typeof AGENT_PRESETS)[number]['id']) => {
    const found = AGENT_PRESETS.find((p) => p.id === id);
    if (!found) return;
    setPreset(id);
    setCommand(found.command);
    setWindowName(found.defaultWin);
  };

  const handleSessionComboKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && sessionDropdownOpen) {
      e.preventDefault();
      e.stopPropagation();
      setSessionDropdownOpen(false);
    }
  };

  const filteredSessions = useMemo(() => {
    const q = sessionName.trim().toLowerCase();
    if (!q) return hostSessions;
    const matches = hostSessions.filter((s) => s.sessionName.toLowerCase().includes(q));
    return matches.length > 0 ? matches : hostSessions;
  }, [hostSessions, sessionName]);

  const isBrandNewSession =
    mode === 'window' &&
    sessionName.trim().length > 0 &&
    !hostSessions.some((s) => s.sessionName === sessionName.trim());

  const canSubmitPane = mode !== 'pane' || Boolean(selectedWindowObj && sessionName.trim());

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanSession = sessionName.trim();
    if (!cleanSession) {
      setError(t('newWin.errSessionRequired'));
      return;
    }

    if (mode === 'pane' && !selectedWindowObj) {
      setError(t('newWin.errWindowRequired'));
      return;
    }

    const cleanCwd = cwd.trim();
    const cleanCmd = command.trim();

    setSubmitting(true);
    try {
      const payload =
        mode === 'pane' && selectedWindowObj
          ? {
              hostId,
              sessionName: cleanSession,
              mode: 'pane' as const,
              windowId: selectedWindowObj.windowId,
              windowIndex: selectedWindowObj.windowIndex,
              cwd: cleanCwd || undefined,
              command: cleanCmd || undefined,
            }
          : {
              hostId,
              sessionName: cleanSession,
              mode: 'window' as const,
              windowName: windowName.trim() || undefined,
              cwd: cleanCwd || undefined,
              command: cleanCmd || undefined,
            };

      const created =
        mode === 'pane' ? await api.newPane(payload) : await api.newWindow(payload);

      await onCreated(created);
      onFeedback(
        'info',
        mode === 'pane' ? t('newWin.createdPane') : t('newWin.created'),
        `${created.sessionName}:${created.windowIndex} · ${cleanCmd || 'Shell'}`,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('newWin.createFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="am-newwin-title"
          data-new-window-modal="true"
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.14 }}
            className="fixed inset-0 bg-[var(--backdrop-overlay)]"
            onClick={onClose}
          />

          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4 }}
            transition={{ duration: 0.15, ease: 'easeOut' }}
            className="relative z-10 flex max-h-[min(92dvh,740px)] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-[var(--border-hover)] bg-[var(--bg-surface-1)]"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            {/* Modal Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-header-strip)] px-4 py-3 sm:px-5 sm:py-3.5">
              <div className="flex min-w-0 items-center gap-2">
                {mode === 'pane' ? (
                  <Columns2 className="h-4 w-4 shrink-0 text-[var(--color-accent)]" strokeWidth={1.85} />
                ) : (
                  <PlusSquare className="h-4 w-4 shrink-0 text-[var(--color-accent)]" strokeWidth={1.85} />
                )}
                <h2
                  id="am-newwin-title"
                  className="truncate text-[14px] font-semibold text-[var(--text-primary)]"
                >
                  {mode === 'pane' ? t('newWin.titlePane') : t('newWin.titleWindow')}
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                aria-label={t('common.close')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Form with independently scrollable body for mobile keyboards */}
            <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-3.5 sm:space-y-4 sm:px-5 sm:py-4">
                {/* Mode Segmented Toggle */}
                <div>
                  <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t('newWin.modeLabel')}
                  </label>
                  <div
                    role="tablist"
                    aria-label={t('newWin.modeLabel')}
                    data-create-mode-toggle="true"
                    className="grid grid-cols-2 gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-0.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      data-mode-tab="pane"
                      aria-selected={mode === 'pane'}
                      onClick={() => handleModeChange('pane')}
                      className={clsx(
                        'inline-flex h-8 items-center justify-center gap-1.5 rounded-[5px] px-2.5 text-[12px] transition-all sm:h-7',
                        mode === 'pane'
                          ? 'border border-[var(--border-hover)] bg-[var(--bg-surface-1)] font-semibold text-[var(--text-primary)] shadow-[var(--shadow-card)]'
                          : 'border border-transparent font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
                      )}
                    >
                      <Columns2
                        className={clsx(
                          'h-3.5 w-3.5 shrink-0',
                          mode === 'pane' ? 'text-[var(--color-accent)]' : 'text-[var(--text-muted)]',
                        )}
                      />
                      <span className="truncate">{t('newWin.modePane')}</span>
                    </button>

                    <button
                      type="button"
                      role="tab"
                      data-mode-tab="window"
                      aria-selected={mode === 'window'}
                      onClick={() => handleModeChange('window')}
                      className={clsx(
                        'inline-flex h-8 items-center justify-center gap-1.5 rounded-[5px] px-2.5 text-[12px] transition-all sm:h-7',
                        mode === 'window'
                          ? 'border border-[var(--border-hover)] bg-[var(--bg-surface-1)] font-semibold text-[var(--text-primary)] shadow-[var(--shadow-card)]'
                          : 'border border-transparent font-medium text-[var(--text-muted)] hover:text-[var(--text-secondary)]',
                      )}
                    >
                      <AppWindow
                        className={clsx(
                          'h-3.5 w-3.5 shrink-0',
                          mode === 'window' ? 'text-[var(--color-accent)]' : 'text-[var(--text-muted)]',
                        )}
                      />
                      <span className="truncate">{t('newWin.modeWindow')}</span>
                    </button>
                  </div>
                </div>

                {/* Quick Preset Launcher Chips */}
                <div>
                  <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                    {t('newWin.presets')}
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {AGENT_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        data-agent-preset={p.id}
                        onClick={() => handleSelectPreset(p.id)}
                        className={clsx(
                          'inline-flex h-7 items-center gap-1 rounded border px-2.5 font-mono-code text-[12px] font-medium',
                          preset === p.id
                            ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                        )}
                      >
                        <Terminal className="h-3 w-3" />
                        <span>{p.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Target Host + tmux Session */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="am-newwin-host"
                      className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                    >
                      {t('newWin.targetHost')}
                    </label>
                    <select
                      id="am-newwin-host"
                      data-host-select="true"
                      value={hostId}
                      onChange={(e) => handleHostChange(e.target.value)}
                      className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none sm:h-8"
                    >
                      {hosts.map((h) => (
                        <option key={h.id} value={h.id}>
                          {localizeHostName(h.name, h.isLocal, locale)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="am-newwin-session"
                      className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                    >
                      {t('newWin.sessionLabel')}
                    </label>

                    {mode === 'pane' ? (
                      <select
                        id="am-newwin-session"
                        data-session-select="true"
                        value={selectedSessionObj?.sessionName ?? ''}
                        disabled={hostSessions.length === 0}
                        onChange={(e) => handleSessionSelectChange(e.target.value)}
                        className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none disabled:opacity-60 sm:h-8"
                      >
                        {hostSessions.length === 0 ? (
                          <option value="">{t('newWin.noSessions')}</option>
                        ) : (
                          hostSessions.map((s) => (
                            <option key={s.sessionId || s.sessionName} value={s.sessionName}>
                              {s.sessionName} ({t('newWin.sessionWindowsCount', { count: s.windows.length })})
                            </option>
                          ))
                        )}
                      </select>
                    ) : (
                      <div ref={sessionComboRef} className="relative">
                        <div className="flex h-9 w-full items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] focus-within:border-[var(--color-accent)] sm:h-8">
                          <input
                            id="am-newwin-session"
                            type="text"
                            data-session-input="true"
                            value={sessionName}
                            onFocus={() => {
                              if (hostSessions.length > 0) setSessionDropdownOpen(true);
                            }}
                            onClick={() => {
                              if (hostSessions.length > 0 && !sessionDropdownOpen) {
                                setSessionDropdownOpen(true);
                              }
                            }}
                            onChange={(e) => {
                              setSessionName(e.target.value);
                              if (hostSessions.length > 0) setSessionDropdownOpen(true);
                            }}
                            onKeyDown={handleSessionComboKeyDown}
                            placeholder={t('newWin.sessionPlaceholder')}
                            autoComplete="off"
                            className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] focus:outline-none"
                          />
                          {hostSessions.length > 0 && (
                            <button
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => setSessionDropdownOpen((v) => !v)}
                              aria-label={t('newWin.sessionLabel')}
                              className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <ChevronDown
                                className={clsx(
                                  'h-3.5 w-3.5 transition-transform',
                                  sessionDropdownOpen && 'rotate-180',
                                )}
                              />
                            </button>
                          )}
                        </div>

                        {sessionDropdownOpen && filteredSessions.length > 0 && (
                          <div
                            data-session-dropdown="true"
                            className="absolute right-0 left-0 z-30 mt-1 max-h-40 overflow-y-auto rounded-md border border-[var(--border-hover)] bg-[var(--bg-surface-1)] py-1"
                            style={{ boxShadow: 'var(--shadow-floating)' }}
                          >
                            {filteredSessions.map((s) => {
                              const isCurrent = s.sessionName === sessionName.trim();
                              return (
                                <button
                                  key={s.sessionId || s.sessionName}
                                  type="button"
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => {
                                    handleSessionSelectChange(s.sessionName);
                                    setSessionDropdownOpen(false);
                                  }}
                                  className={clsx(
                                    'flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[12px]',
                                    isCurrent
                                      ? 'bg-[var(--bg-accent-tint)] font-semibold text-[var(--color-accent)]'
                                      : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                                  )}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5 font-mono-code">
                                    <span className="truncate">{s.sessionName}</span>
                                    {s.attached && (
                                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--color-completed)]" />
                                    )}
                                  </span>
                                  <span className="shrink-0 text-[10.5px] text-[var(--text-muted)] tabular-nums">
                                    {t('newWin.sessionWindowsCount', { count: s.windows.length })}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {isBrandNewSession && (
                          <p className="mt-1 truncate text-[11px] text-[var(--color-accent)]">
                            {t('newWin.willCreateSession', { name: sessionName.trim() })}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Window Selector (Pane Mode) OR Window Name (Window Mode) + Command */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {mode === 'pane' ? (
                    <div>
                      <label
                        htmlFor="am-newwin-target-window"
                        className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                      >
                        {t('newWin.targetWindowLabel')}
                      </label>
                      <select
                        id="am-newwin-target-window"
                        data-window-select="true"
                        value={selectedWindowObj?.windowId ?? ''}
                        disabled={sessionWindows.length === 0}
                        onChange={(e) => setWindowId(e.target.value)}
                        className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none disabled:opacity-60 sm:h-8"
                      >
                        {sessionWindows.length === 0 ? (
                          <option value="">—</option>
                        ) : (
                          sessionWindows.map((w) => (
                            <option key={w.windowId} value={w.windowId}>
                              {t('newWin.windowOption', {
                                index: w.windowIndex,
                                name: localizeWindowName(w.windowName, locale),
                                count: w.panes.length,
                              })}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  ) : (
                    <div>
                      <label
                        htmlFor="am-newwin-winname"
                        className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                      >
                        {t('newWin.windowLabel')}
                      </label>
                      <input
                        id="am-newwin-winname"
                        type="text"
                        value={windowName}
                        onChange={(e) => setWindowName(e.target.value)}
                        placeholder="agy"
                        className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none sm:h-8"
                      />
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="am-newwin-cmd"
                      className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]"
                    >
                      {t('newWin.commandLabel')}
                    </label>
                    <input
                      id="am-newwin-cmd"
                      data-command-input="true"
                      type="text"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder={t('newWin.commandPlaceholder')}
                      className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 font-mono-code text-[12px] text-[var(--text-primary)] focus:border-[var(--color-accent)] focus:outline-none sm:h-8"
                    />
                  </div>
                </div>

                {/* Layout Rule Hint / Missing-Windows Notice (Pane mode) */}
                {mode === 'pane' &&
                  (sessionWindows.length === 0 ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-attention)] bg-[var(--bg-attention-tint)] px-3 py-2 text-[11.5px] text-[var(--color-attention)]">
                      <span>{t('newWin.noWindowsInSession')}</span>
                      <button
                        type="button"
                        onClick={() => handleModeChange('window')}
                        className="shrink-0 rounded border border-[var(--border-attention)] bg-[var(--bg-surface-1)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        {t('newWin.modeWindow')}
                      </button>
                    </div>
                  ) : (
                    <div
                      data-layout-rule-hint="true"
                      className="flex items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-2)]/70 px-2.5 py-1.5 text-[11px] leading-snug text-[var(--text-secondary)]"
                    >
                      <LayoutGrid
                        className="h-3.5 w-3.5 shrink-0 text-[var(--color-accent)]"
                        strokeWidth={1.85}
                      />
                      <span>{t('newWin.layoutRuleHint')}</span>
                    </div>
                  ))}

                {/* VSCode-style Working Directory Picker */}
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label
                      htmlFor="am-newwin-cwd"
                      className="text-[12px] font-medium text-[var(--text-secondary)]"
                    >
                      {t('newWin.cwdLabel')}
                    </label>
                    {resolvedHomeDir && (
                      <span
                        className="max-w-[55%] truncate font-mono-code text-[10.5px] text-[var(--text-muted)]"
                        title={resolvedHomeDir}
                      >
                        ~ = {resolvedHomeDir}
                      </span>
                    )}
                  </div>
                  <PathAutocompleteInput
                    id="am-newwin-cwd"
                    hostId={hostId}
                    value={cwd}
                    onChange={setCwd}
                    activePanePaths={hostActivePanePaths}
                    placeholder={t('newWin.cwdPlaceholder')}
                    onDropdownOpenChange={(isDropOpen) => {
                      pathDropdownOpenRef.current = isDropOpen;
                    }}
                    onHomeDirResolved={setResolvedHomeDir}
                  />
                </div>

                {error && (
                  <div className="rounded-md border border-[var(--border-error)] bg-[var(--bg-error-tint)] px-3 py-2 text-[12px] text-[var(--color-error)]">
                    {error}
                  </div>
                )}
              </div>

              {/* Sticky Footer */}
              <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-2)] px-4 py-3 sm:px-5">
                <button
                  type="button"
                  onClick={onClose}
                  className="h-8 rounded-md px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  data-newwin-submit="true"
                  disabled={submitting || !canSubmitPane}
                  className="h-8 rounded-md bg-[var(--color-accent)] px-4 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                >
                  {submitting
                    ? t('newWin.submitting')
                    : mode === 'pane'
                      ? t('newWin.submitPane')
                      : t('newWin.submitWindow')}
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

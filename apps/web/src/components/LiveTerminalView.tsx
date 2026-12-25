import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import { ArrowDown, Check, Copy, RefreshCw, WrapText } from 'lucide-react';
import type { PaneCaptureResponse, PaneInfo } from '@agent-monitor/shared';
import { parseAnsiToLines, type TerminalThemeMode } from '../utils/ansi';
import { formatRelativeTime } from '../utils/format';
import { useI18n } from '../hooks/useI18n';
import {
  TERMINAL_FONT_FAMILY,
  TerminalThemeToggleButton,
  TerminalZoomControls,
  type TerminalFontSize,
  type TerminalFontSizeSetter,
} from './TerminalToolbarControls';

interface LiveTerminalViewProps {
  pane: PaneInfo;
  capture: PaneCaptureResponse | undefined;
  terminalTheme: TerminalThemeMode;
  resolvedTheme: 'dark' | 'light';
  keepTerminalDark: boolean;
  onSetKeepTerminalDark: (keep: boolean) => void;
  fontSize: TerminalFontSize;
  onChangeFontSize: TerminalFontSizeSetter;
  onRefresh: () => void;
  wsConnected: boolean;
  isMobile: boolean;
}

export function LiveTerminalView({
  pane,
  capture,
  terminalTheme,
  resolvedTheme,
  keepTerminalDark,
  onSetKeepTerminalDark,
  fontSize,
  onChangeFontSize,
  onRefresh,
  wsConnected,
  isMobile,
}: LiveTerminalViewProps) {
  const { t } = useI18n();
  // Desktop defaults to exact terminal column grid (nowrap) so box borders & tables never shred
  const [wrap, setWrap] = useState(() => isMobile);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [copied, setCopied] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const lastPaneKeyRef = useRef(pane.key);

  const ansiSource = capture?.ansi ?? '';
  const lines = useMemo(
    () => parseAnsiToLines(ansiSource, terminalTheme),
    [ansiSource, terminalTheme],
  );

  useEffect(() => {
    if (lastPaneKeyRef.current !== pane.key) {
      lastPaneKeyRef.current = pane.key;
      stickToBottomRef.current = true;
      setIsAtBottom(true);
    }
  }, [pane.key]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [lines, pane.key, wrap, fontSize]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 52;
    stickToBottomRef.current = nearBottom;
    setIsAtBottom(nearBottom);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setIsAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  const handleCopy = useCallback(async () => {
    const plain = capture?.plain ?? '';
    if (!plain) return;
    try {
      await navigator.clipboard.writeText(plain);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  }, [capture?.plain]);

  const handleManualRefresh = useCallback(() => {
    setRefreshing(true);
    onRefresh();
    window.setTimeout(() => setRefreshing(false), 400);
  }, [onRefresh]);

  const dimsWidth = capture?.width ?? pane.width;
  const dimsHeight = capture?.height ?? pane.height;

  return (
    <div
      className={clsx(
        'relative flex min-h-0 flex-1 flex-col overflow-hidden',
        terminalTheme === 'dark' ? 'am-terminal-dark' : 'am-terminal-light',
      )}
      style={{
        backgroundColor: 'var(--term-bg)',
        color: 'var(--term-fg)',
      }}
    >
      {/* Crisp Mirror Sub-bar */}
      <div
        className="flex h-9 shrink-0 items-center justify-between gap-2 border-b px-4 text-[11.5px]"
        style={{
          backgroundColor: 'var(--term-toolbar-bg)',
          borderColor: 'var(--term-border)',
          color: 'var(--term-muted)',
        }}
      >
        <div className="flex min-w-0 items-center gap-3 tabular-nums">
          <span className="inline-flex items-center gap-2 whitespace-nowrap">
            <span
              className={clsx(
                'h-2 w-2 rounded-full',
                wsConnected
                  ? pane.status === 'running'
                    ? 'bg-[var(--color-running)] am-pulse-attention'
                    : 'bg-[var(--color-completed)]'
                  : 'bg-[var(--color-error)]',
              )}
            />
            <span className="font-medium" style={{ color: 'var(--term-fg)' }}>
              {wsConnected ? t('term.mirrorReadonly') : t('term.connBroken')}
            </span>
          </span>
          <span className="whitespace-nowrap font-mono-code opacity-80">
            {dimsWidth}×{dimsHeight}
          </span>
          {capture?.capturedAt && (
            <span className="hidden whitespace-nowrap sm:inline">
              {t('term.updatedAt', { time: formatRelativeTime(capture.capturedAt) })}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <TerminalThemeToggleButton
            resolvedTheme={resolvedTheme}
            keepTerminalDark={keepTerminalDark}
            onSetKeepTerminalDark={onSetKeepTerminalDark}
          />

          <TerminalZoomControls fontSize={fontSize} onChangeFontSize={onChangeFontSize} />

          <button
            type="button"
            onClick={() => setWrap((w) => !w)}
            className={clsx(
              'inline-flex h-6 items-center gap-1 rounded px-2 text-[11px]',
              wrap
                ? 'bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
                : 'opacity-80 hover:opacity-100',
            )}
            title={wrap ? t('term.wrapToggleOnTitle') : t('term.wrapToggleOffTitle')}
          >
            <WrapText className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span className="hidden sm:inline">{wrap ? t('term.wrap') : t('term.rawCols')}</span>
          </button>

          <button
            type="button"
            onClick={handleCopy}
            disabled={!capture?.plain}
            className="inline-flex h-6 w-6 items-center justify-center rounded opacity-80 hover:opacity-100 disabled:opacity-35"
            title={t('term.copyTextTitle')}
            aria-label={t('term.copyTextTitle')}
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-[var(--color-completed)]" />
            ) : (
              <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
          </button>

          <button
            type="button"
            onClick={handleManualRefresh}
            className="inline-flex h-6 w-6 items-center justify-center rounded opacity-80 hover:opacity-100"
            title={t('term.refreshCaptureTitle')}
            aria-label={t('term.refreshCaptureTitle')}
          >
            <RefreshCw
              className={clsx('h-3.5 w-3.5', refreshing && 'animate-spin')}
              strokeWidth={1.75}
            />
          </button>
        </div>
      </div>

      {pane.status === 'running' && (
        <div className="relative h-[2px] w-full shrink-0 overflow-hidden bg-transparent">
          <div className="am-running-shimmer h-full w-2/5 bg-[var(--color-running)] opacity-75" />
        </div>
      )}

      {/* Spacious ANSI mirror viewport */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-auto px-4 py-3 font-mono-code selection:bg-[var(--term-selection)]"
        style={{
          fontFamily: TERMINAL_FONT_FAMILY,
          fontSize: `${fontSize}px`,
          lineHeight: 1.28,
          WebkitOverflowScrolling: 'touch',
        }}
      >
        {!capture ? (
          <div
            className="flex h-full min-h-[160px] items-center justify-center text-[12px]"
            style={{ color: 'var(--term-muted)' }}
          >
            {t('term.loadingOutput')}
          </div>
        ) : lines.length === 0 ? (
          <div
            className="flex h-full min-h-[160px] items-center justify-center text-[12px]"
            style={{ color: 'var(--term-muted)' }}
          >
            {t('term.emptyOutput')}
          </div>
        ) : (
          <div
            className={clsx(
              'min-w-0',
              wrap ? 'whitespace-pre-wrap break-words' : 'w-max min-w-full whitespace-pre',
            )}
          >
            {lines.map((spans, lineIdx) => (
              <div key={lineIdx} className="min-h-[1.42em]">
                {spans.length === 0 ? (
                  '\u00A0'
                ) : (
                  spans.map((span, spanIdx) => (
                    <span
                      key={spanIdx}
                      style={{
                        color: span.hidden ? 'transparent' : span.fg,
                        backgroundColor: span.bg,
                        fontWeight: span.bold ? 600 : undefined,
                        opacity: span.dim ? 0.65 : undefined,
                        fontStyle: span.italic ? 'italic' : undefined,
                        textDecoration:
                          span.underline && span.strikethrough
                            ? 'underline line-through'
                            : span.underline
                              ? 'underline'
                              : span.strikethrough
                                ? 'line-through'
                                : undefined,
                      }}
                    >
                      {span.text}
                    </span>
                  ))
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <AnimatePresence>
        {!isAtBottom && (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: 10, scale: 0.92 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.92 }}
            whileTap={{ scale: 0.92 }}
            transition={{ duration: 0.16, ease: 'easeOut' }}
            onClick={scrollToBottom}
            title={t('term.scrollBottom')}
            aria-label={t('term.scrollBottom')}
            className="absolute right-3.5 bottom-3.5 z-10 inline-flex h-[34px] w-[34px] items-center justify-center rounded-full border border-[var(--border-hover)] bg-[var(--bg-elevated)]/90 text-[var(--text-primary)] backdrop-blur-sm transition-colors hover:border-[var(--color-accent)] hover:bg-[var(--bg-elevated)] hover:text-[var(--color-accent)]"
            style={{ boxShadow: 'var(--shadow-floating)' }}
          >
            <ArrowDown className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}

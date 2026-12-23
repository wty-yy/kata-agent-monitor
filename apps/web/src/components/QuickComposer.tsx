import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import clsx from 'clsx';
import { CornerDownLeft, Keyboard, Loader2, Send } from 'lucide-react';
import { QUICK_KEYS, type QuickKeyDefinition } from '@agent-monitor/shared';
import { api } from '../utils/api';
import { useI18n } from '../hooks/useI18n';
import type { MessageKey } from '../i18n';

interface QuickComposerProps {
  paneKey: string;
  paneTarget: string;
  disabled?: boolean;
  defaultShowKeys?: boolean;
  onSent: () => void;
  onError: (msg: string) => void;
}

export function QuickComposer({
  paneKey,
  paneTarget,
  disabled = false,
  defaultShowKeys = false,
  onSent,
  onError,
}: QuickComposerProps) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [textOnly, setTextOnly] = useState(false);
  const [showKeys, setShowKeys] = useState(defaultShowKeys);
  const [sending, setSending] = useState(false);
  const [flashedKeyId, setFlashedKeyId] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setShowKeys(defaultShowKeys);
  }, [defaultShowKeys]);

  // Auto-grow textarea height smoothly up to 112px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(112, Math.max(36, el.scrollHeight))}px`;
  }, [text]);

  const handleSendKey = useCallback(
    async (def: QuickKeyDefinition) => {
      if (disabled) return;
      setFlashedKeyId(def.id);
      window.setTimeout(() => {
        setFlashedKeyId((curr) => (curr === def.id ? null : curr));
      }, 280);

      try {
        await api.sendKey(paneKey, { key: def.tmuxKey });
        onSent();
      } catch (err) {
        onError(err instanceof Error ? err.message : t('composer.sendKeyFailed', { label: def.label }));
      }
    },
    [disabled, onError, onSent, paneKey, t],
  );

  const handleSendText = useCallback(async () => {
    const trimmed = text;
    if (!trimmed.length || sending || disabled) return;
    setSending(true);
    try {
      await api.sendMessage(paneKey, { text: trimmed, submit: !textOnly });
      setText('');
      onSent();
      textareaRef.current?.focus();
    } catch (err) {
      onError(err instanceof Error ? err.message : t('composer.sendMsgFailed'));
    } finally {
      setSending(false);
    }
  }, [disabled, onError, onSent, paneKey, sending, t, text, textOnly]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendText();
    }
  };

  return (
    <div className="shrink-0 border-t border-[var(--border-panel)] bg-[var(--bg-header-strip)]">
      {/* Expandable tactile Quick Keys tray (collapsed by default on desktop to maximize terminal space) */}
      <AnimatePresence initial={false}>
        {showKeys && (
          <motion.div
            key="quick-keys-tray"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.14, ease: 'easeOut' }}
            className="overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-surface-1)]"
          >
            <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto px-3.5 py-2">
              {QUICK_KEYS.map((keyDef) => {
                const isFlashed = flashedKeyId === keyDef.id;
                const toneStyle =
                  keyDef.tone === 'accent'
                    ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)] hover:bg-[var(--color-accent)] hover:text-[var(--color-accent-fg)]'
                    : keyDef.tone === 'confirm'
                      ? 'border-[var(--border-completed)] bg-[var(--bg-completed-tint)] text-[var(--color-completed)] hover:border-[var(--color-completed)]'
                      : keyDef.tone === 'danger'
                        ? 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--color-error)] hover:border-[var(--border-error)] hover:bg-[var(--bg-error-tint)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-2)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]';

                const keyDescKey = `quickKey.${keyDef.id}` as MessageKey;
                const keyTitle = t(keyDescKey) !== keyDescKey ? t(keyDescKey) : keyDef.description;

                return (
                  <button
                    key={keyDef.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => handleSendKey(keyDef)}
                    title={keyTitle}
                    className={clsx(
                      'inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2.5 font-mono-code text-[11px] font-medium transition-transform active:scale-95 disabled:opacity-40',
                      toneStyle,
                      isFlashed && 'ring-1 ring-[var(--color-accent)]',
                    )}
                  >
                    <span>{keyDef.label}</span>
                    {keyDef.shortLabel && keyDef.shortLabel !== keyDef.label && (
                      <span className="opacity-70">{keyDef.shortLabel}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Slim single-row composer bar */}
      <div className="flex items-end gap-2 px-3.5 py-2">
        <button
          type="button"
          onClick={() => setShowKeys((v) => !v)}
          className={clsx(
            'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium',
            showKeys
              ? 'border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
          )}
          title={showKeys ? t('composer.collapseKeys') : t('composer.expandKeys')}
        >
          <Keyboard className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span className="hidden sm:inline">{t('composer.shortcuts')}</span>
        </button>

        <div className="min-w-0 flex-1">
          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            disabled={disabled || sending}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('composer.placeholder', {
              target: paneTarget,
              action: textOnly ? t('composer.actionPaste') : t('composer.actionSend'),
            })}
            className="block max-h-[112px] min-h-[36px] w-full resize-none rounded-lg border border-[var(--border-panel)] bg-[var(--bg-surface-1)] px-3 py-2 text-[13px] leading-[1.45] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none disabled:opacity-50"
          />
        </div>

        <button
          type="button"
          onClick={() => setTextOnly((v) => !v)}
          className={clsx(
            'inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium',
            textOnly
              ? 'border-[var(--border-attention)] bg-[var(--bg-attention-tint)] text-[var(--color-attention)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-muted)] hover:border-[var(--border-hover)] hover:text-[var(--text-primary)]',
          )}
          title={textOnly ? t('composer.textOnlyOnTitle') : t('composer.textOnlyOffTitle')}
          aria-label={t('composer.textOnlyAria')}
        >
          <CornerDownLeft className="h-3.5 w-3.5" />
          <span className="hidden md:inline">{textOnly ? t('composer.noEnter') : t('composer.withEnter')}</span>
        </button>

        <button
          type="button"
          onClick={() => void handleSendText()}
          disabled={disabled || sending || !text.length}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--color-accent)] px-3.5 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-40"
        >
          {sending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Send className="h-3.5 w-3.5" strokeWidth={1.8} />
          )}
          <span>{t('common.send')}</span>
        </button>
      </div>
    </div>
  );
}

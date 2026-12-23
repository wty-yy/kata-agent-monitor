import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, KeyRound, Moon, Sun, Terminal } from 'lucide-react';
import { useI18n } from '../hooks/useI18n';
import { api } from '../utils/api';

interface AuthScreenProps {
  setupRequired: boolean;
  resolvedTheme: 'dark' | 'light';
  onToggleTheme: () => void;
  onAuthenticated: () => void;
}

export function AuthScreen({
  setupRequired,
  resolvedTheme,
  onToggleTheme,
  onAuthenticated,
}: AuthScreenProps) {
  const { toggleLocale, t } = useI18n();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const ThemeIcon = resolvedTheme === 'dark' ? Sun : Moon;
  const themeLabel =
    resolvedTheme === 'dark' ? t('topbar.switchToLight') : t('topbar.switchToDark');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!password.trim()) {
      setError(t('auth.errEmpty'));
      return;
    }

    if (setupRequired) {
      if (password.length < 4) {
        setError(t('auth.errShort'));
        return;
      }
      if (password !== confirmPassword) {
        setError(t('auth.errMismatch'));
        return;
      }
    }

    setSubmitting(true);
    try {
      await api.login({ password });
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auth.errFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-full w-full flex-col items-center justify-center bg-[var(--bg-canvas)] px-4 py-8">
      {/* Top-right single-button language & single-icon theme toggles */}
      <div className="fixed top-4 right-4 flex items-center gap-1.5">
        <button
          type="button"
          id="lang-toggle"
          data-lang-toggle="true"
          onClick={toggleLocale}
          className="inline-flex h-8 min-w-[40px] items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] px-2.5 text-[12px] font-semibold text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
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
          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-1)] text-[var(--text-secondary)] transition-all duration-150 hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] active:scale-[0.96]"
          title={themeLabel}
          aria-label={themeLabel}
        >
          <ThemeIcon className="h-4 w-4" strokeWidth={1.75} />
        </button>
      </div>

      {/* Single flat surface container (no nested boxes) */}
      <div
        className="w-full max-w-[380px] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-1)]"
        style={{ boxShadow: 'var(--shadow-floating)' }}
      >
        <div className="border-b border-[var(--border-subtle)] px-6 pt-6 pb-5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-accent)] bg-[var(--bg-accent-tint)] text-[var(--color-accent)]">
              <Terminal className="h-4 w-4" strokeWidth={2} />
            </div>
            <div>
              <h1 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                Agent Monitor
              </h1>
              <p className="text-[12px] text-[var(--text-secondary)]">
                {setupRequired ? t('auth.subtitleSetup') : t('auth.subtitleLogin')}
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 px-6 py-5">
          {setupRequired && (
            <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {t('auth.setupHint')}
            </p>
          )}

          <div>
            <label
              htmlFor="am-password"
              className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              {setupRequired ? t('auth.labelSetup') : t('auth.labelLogin')}
            </label>
            <div className="relative">
              <KeyRound
                className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                strokeWidth={1.75}
              />
              <input
                id="am-password"
                type={showPassword ? 'text' : 'password'}
                autoFocus
                autoComplete={setupRequired ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={setupRequired ? t('auth.placeholderSetup') : t('auth.placeholderLogin')}
                className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] pr-9 pl-9 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute top-1/2 right-1.5 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
              >
                {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {setupRequired && (
            <div>
              <label
                htmlFor="am-password-confirm"
                className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
              >
                {t('auth.confirmPassword')}
              </label>
              <input
                id="am-password-confirm"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder={t('auth.confirmPlaceholder')}
                className="h-9 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--color-accent)] focus:outline-none"
              />
            </div>
          )}

          {error && (
            <div className="rounded border border-[var(--border-error)] bg-[var(--bg-error-tint)] px-3 py-2 text-[12px] text-[var(--color-error)]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="h-9 w-full rounded-md bg-[var(--color-accent)] text-[13px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
          >
            {submitting
              ? setupRequired
                ? t('auth.submittingSetup')
                : t('auth.submittingLogin')
              : setupRequired
                ? t('auth.submitSetup')
                : t('auth.submitLogin')}
          </button>
        </form>
      </div>
    </div>
  );
}

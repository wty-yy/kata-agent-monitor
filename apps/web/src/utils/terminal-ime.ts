import type { Terminal } from '@xterm/xterm';

// Printable ASCII punctuation/symbol keys that CJK IMEs (e.g. Fcitx5, IBus, macOS/Windows/Mobile
// Chinese IMEs) translate to full-width symbols (，。？！：；（）【】《》、‘’“”～￥……——).
// xterm.js 5.5's `_keyDown` intercepts these via `keyCode >= 48 && key.length === 1` and calls
// `preventDefault()`, bypassing the browser's IME punctuation commit and forcing English ASCII.
const ASCII_PUNCTUATION_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const NON_ASCII_RE = /[^\x00-\x7f]/;

export function shouldDeferKeyToNativeInput(ev: KeyboardEvent): boolean {
  if (ev.type !== 'keydown') return false;
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return false;
  if (ev.isComposing || ev.keyCode === 229) return false;

  const key = ev.key;
  if (!key || key === 'Process' || key === 'Dead') {
    return false;
  }

  // Some Linux/Wayland/Mobile IME direct-commit punctuation paths emit keyCode=0 + Unidentified
  if (key === 'Unidentified') {
    return ev.keyCode === 0;
  }

  if (key.length === 1 && ASCII_PUNCTUATION_RE.test(key)) {
    return true;
  }

  // Direct non-ASCII symbol keydown (including 2-char Chinese symbols like …… or ——)
  if (key.length >= 1 && key.length <= 4 && NON_ASCII_RE.test(key)) {
    return true;
  }

  return false;
}

interface PendingDeferredKey {
  at: number;
  preValue: string;
  selStart: number;
  selEnd: number;
}

export interface TerminalImePunctuationBridge {
  /**
   * Call inside `term.attachCustomKeyEventHandler(ev)`.
   * Returns `false` when xterm.js should let the browser/IME resolve the key natively
   * into `.xterm-helper-textarea` (without `preventDefault()`).
   */
  handleCustomKeyEvent: (ev: KeyboardEvent) => boolean;
  /** Detach DOM listeners on terminal teardown. */
  dispose: () => void;
}

const DEFER_WINDOW_MS = 300;

/**
 * Preserves IME-resolved punctuation (Chinese full-width symbols like ，。？！：；（）“”……——
 * as well as English symbols in English mode) by deferring plain non-modified punctuation
 * `keydown`/`keypress` events out of xterm.js's raw `keyCode` handler into the browser's
 * native `beforeinput`/`input` pipeline on `.xterm-helper-textarea`.
 */
export function attachTerminalImePunctuationBridge(
  hostEl: HTMLElement,
  term: Terminal,
  onCommitText: (text: string) => void,
): TerminalImePunctuationBridge {
  let pending: PendingDeferredKey | null = null;
  let isComposing = false;

  const snapshotTextarea = (): PendingDeferredKey => {
    const ta = term.textarea;
    return {
      at: performance.now(),
      preValue: ta ? ta.value : '',
      selStart: ta?.selectionStart ?? (ta ? ta.value.length : 0),
      selEnd: ta?.selectionEnd ?? (ta ? ta.value.length : 0),
    };
  };

  const restoreTextarea = (snap: PendingDeferredKey): void => {
    const ta = term.textarea;
    if (!ta) return;
    ta.value = snap.preValue;
    try {
      ta.setSelectionRange(snap.selStart, snap.selEnd);
    } catch {
      // Ignore unsupported selection range on detached/hidden textarea
    }
  };

  const handleCustomKeyEvent = (ev: KeyboardEvent): boolean => {
    if (ev.type === 'keydown') {
      if (!isComposing && shouldDeferKeyToNativeInput(ev)) {
        pending = snapshotTextarea();
        return false;
      }
      if (ev.key !== 'Shift') {
        pending = null;
      }
      return true;
    }

    if (ev.type === 'keypress') {
      if (pending && performance.now() - pending.at < DEFER_WINDOW_MS) {
        return false;
      }
      return true;
    }

    return true;
  };

  const onCompositionStart = () => {
    isComposing = true;
    pending = null;
  };

  const onCompositionEnd = () => {
    isComposing = false;
    pending = null;
  };

  const onPaste = () => {
    pending = null;
  };

  const onBeforeInput = (ev: Event) => {
    const ie = ev as InputEvent;
    if (!pending || performance.now() - pending.at >= DEFER_WINDOW_MS) {
      return;
    }
    if (ie.isComposing || ie.inputType !== 'insertText') {
      return;
    }
    // Refresh exact textarea snapshot right before the browser mutates it
    pending = snapshotTextarea();
  };

  const onInput = (ev: Event) => {
    const ie = ev as InputEvent;
    if (!pending || performance.now() - pending.at >= DEFER_WINDOW_MS) {
      pending = null;
      return;
    }
    if (ie.isComposing || ie.inputType !== 'insertText') {
      return;
    }

    const snap = pending;
    pending = null;

    const ta = term.textarea;
    let text = typeof ie.data === 'string' && ie.data.length > 0 ? ie.data : '';
    if (!text && ta) {
      const cur = ta.value;
      if (cur.length > snap.preValue.length) {
        const prefix = snap.preValue.slice(0, snap.selStart);
        const suffix = snap.preValue.slice(snap.selEnd);
        if (cur.startsWith(prefix) && cur.endsWith(suffix)) {
          text = cur.slice(prefix.length, cur.length - suffix.length);
        } else if (cur.startsWith(snap.preValue)) {
          text = cur.slice(snap.preValue.length);
        }
      }
    }

    restoreTextarea(snap);
    ie.stopImmediatePropagation();
    ie.stopPropagation();

    if (text) {
      onCommitText(text);
    }
  };

  hostEl.addEventListener('compositionstart', onCompositionStart, true);
  hostEl.addEventListener('compositionend', onCompositionEnd, true);
  hostEl.addEventListener('paste', onPaste, true);
  hostEl.addEventListener('beforeinput', onBeforeInput, true);
  hostEl.addEventListener('input', onInput, true);

  return {
    handleCustomKeyEvent,
    dispose: () => {
      pending = null;
      hostEl.removeEventListener('compositionstart', onCompositionStart, true);
      hostEl.removeEventListener('compositionend', onCompositionEnd, true);
      hostEl.removeEventListener('paste', onPaste, true);
      hostEl.removeEventListener('beforeinput', onBeforeInput, true);
      hostEl.removeEventListener('input', onInput, true);
    },
  };
}

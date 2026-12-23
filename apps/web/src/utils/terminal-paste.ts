import type { Terminal } from '@xterm/xterm';
import { shouldUseAtomicPaste } from '@agent-monitor/shared';

/**
 * Restores xterm.js's hidden helper textarea value after intercepting an `input` event
 * so xterm.js's `_handleAnyTextareaChanges` (scheduled on Android `keydown(229)`) never sees
 * `ta.value.length < prev.length` and emits a spurious Backspace (`\x7f`).
 */
function restoreTextareaAfterInsert(
  ta: HTMLTextAreaElement | null | undefined,
  inserted: string,
  prevSnapshot?: string | null
): void {
  if (!ta) return;
  if (typeof prevSnapshot === 'string') {
    ta.value = prevSnapshot;
    return;
  }
  if (!inserted) return;
  const val = ta.value;
  if (!val) return;
  if (val.endsWith(inserted)) {
    ta.value = val.slice(0, -inserted.length);
    return;
  }
  const idx = val.lastIndexOf(inserted);
  if (idx !== -1) {
    ta.value = val.slice(0, idx) + val.slice(idx + inserted.length);
  }
}

export function extractClipboardImageFile(dt: DataTransfer | null | undefined): File | null {
  if (!dt) return null;
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) return file;
      }
    }
  }
  if (dt.files) {
    for (let i = 0; i < dt.files.length; i++) {
      const file = dt.files[i];
      if (file.type.startsWith('image/')) {
        return file;
      }
    }
  }
  return null;
}

export interface TerminalPasteInterceptorOptions {
  /** Called when DOM `paste` carries an image payload (e.g. "Copy image" from webpage or screenshot). */
  onPasteImage?: (file: File) => void;
  /** Called when DOM `paste` fired with neither text nor image (e.g. custom X11 clipboard target). */
  onEmptyDomPaste?: () => void;
}

/**
 * Attaches capture-phase `paste`, `beforeinput`, and `input` interceptors on the xterm host
 * element (an ancestor of `.xterm-helper-textarea`, so capture listeners run BEFORE xterm.js's
 * own capture `input` and bubble `paste` listeners).
 *
 * Covers:
 * - Explicit DOM `paste` (desktop Ctrl+V / Ctrl+Shift+V / Cmd+V / right-click / mobile long-press Paste)
 * - Image paste from webpages / screenshots (`image/*` items in `clipboardData`)
 * - Android keyboard clipboard-strip (`insertFromPaste` via `beforeinput` or `input` fallback)
 * - Android keyboard voice-to-text / clipboard bulk inserts (`insertText` exceeding two-tier threshold)
 *
 * Never interferes with `insertCompositionText` or short Tier-1 interactive typing.
 */
export function attachTerminalPasteInterceptors(
  hostEl: HTMLElement,
  term: Terminal,
  onPaste: (text: string) => void,
  options?: TerminalPasteInterceptorOptions
): () => void {
  let pendingInsertFromPastePrev: { value: string; at: number } | null = null;

  const onDomPaste = (ev: ClipboardEvent) => {
    const text = ev.clipboardData?.getData('text/plain') ?? '';
    const imageFile = !text.trim() ? extractClipboardImageFile(ev.clipboardData) : null;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    ev.stopPropagation();
    pendingInsertFromPastePrev = null;

    if (imageFile && options?.onPasteImage) {
      options.onPasteImage(imageFile);
      return;
    }
    if (text) {
      onPaste(text);
      return;
    }
    options?.onEmptyDomPaste?.();
  };

  const onBeforeInput = (ev: Event) => {
    const ie = ev as InputEvent;
    const inputType = ie.inputType || '';
    if (inputType !== 'insertFromPaste' && inputType !== 'insertText') {
      return;
    }

    const ta = term.textarea;
    const text =
      ie.dataTransfer?.getData('text/plain') ||
      (typeof ie.data === 'string' ? ie.data : '');

    if (inputType === 'insertFromPaste') {
      if (text && ie.cancelable) {
        ie.preventDefault();
        ie.stopImmediatePropagation();
        ie.stopPropagation();
        pendingInsertFromPastePrev = null;
        onPaste(text);
        return;
      }
      // Snapshot textarea value before browser inserts so `input` fallback can extract diff cleanly
      pendingInsertFromPastePrev = ta ? { value: ta.value, at: performance.now() } : null;
      return;
    }

    // inputType === 'insertText': intercept only bulk/multiline Tier-2 payloads
    if (!text || ie.isComposing || !shouldUseAtomicPaste(text)) {
      return;
    }
    if (ie.cancelable) {
      ie.preventDefault();
      ie.stopImmediatePropagation();
      ie.stopPropagation();
      onPaste(text);
    }
  };

  const onInput = (ev: Event) => {
    const ie = ev as InputEvent;
    const inputType = ie.inputType || '';
    const ta = term.textarea;

    if (inputType === 'insertFromPaste') {
      const snap =
        pendingInsertFromPastePrev && performance.now() - pendingInsertFromPastePrev.at < 200
          ? pendingInsertFromPastePrev.value
          : null;
      pendingInsertFromPastePrev = null;

      let text = typeof ie.data === 'string' && ie.data.length > 0 ? ie.data : '';
      if (!text && ta) {
        if (snap !== null && ta.value.startsWith(snap)) {
          text = ta.value.slice(snap.length);
        } else {
          text = ta.value;
        }
      }
      if (!text) return;

      restoreTextareaAfterInsert(ta, text, snap);
      ie.stopImmediatePropagation();
      ie.stopPropagation();
      onPaste(text);
      return;
    }

    if (inputType === 'insertText' && !ie.isComposing) {
      const text = typeof ie.data === 'string' && ie.data.length > 0 ? ie.data : '';
      if (!text || !shouldUseAtomicPaste(text)) {
        return;
      }
      restoreTextareaAfterInsert(ta, text);
      ie.stopImmediatePropagation();
      ie.stopPropagation();
      onPaste(text);
    }
  };

  hostEl.addEventListener('paste', onDomPaste, true);
  hostEl.addEventListener('beforeinput', onBeforeInput, true);
  hostEl.addEventListener('input', onInput, true);

  return () => {
    hostEl.removeEventListener('paste', onDomPaste, true);
    hostEl.removeEventListener('beforeinput', onBeforeInput, true);
    hostEl.removeEventListener('input', onInput, true);
  };
}

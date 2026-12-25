import type { Terminal } from '@xterm/xterm';

// Printable ASCII punctuation/symbol keys that CJK IMEs (e.g. Fcitx5, IBus, macOS/Windows/Mobile
// Chinese IMEs) translate to full-width symbols (，。？！：；（）【】《》、‘’“”～￥……——).
// xterm.js 5.5's `_keyDown` intercepts these via `keyCode >= 48 && key.length === 1` and calls
// `preventDefault()`, bypassing the browser's IME punctuation commit and forcing English ASCII.
const ASCII_PUNCTUATION_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;
const NON_ASCII_RE = /[^\x00-\x7f]/;

// Control / navigation keys that edit or move the remote terminal cursor without mutating
// `.xterm-helper-textarea` (xterm.js calls preventDefault() on them). Clearing any leftover
// textarea text when these fire prevents Android IME InputConnection from re-emitting stale words.
const CONTROL_KEYS_RESETTING_TEXTAREA = new Set([
  'Backspace',
  'Delete',
  'Escape',
  'Enter',
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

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
  /**
   * Clears any stale non-composing text from `.xterm-helper-textarea` (e.g. after mobile
   * keybar actions like Esc / Ctrl+C / Tab / arrows) so Android IME never replays old words.
   */
  resetTextarea: () => void;
  /** Detach DOM listeners on terminal teardown. */
  dispose: () => void;
}

const DEFER_WINDOW_MS = 300;
const COMPOSITION_END_CLEANUP_DELAY_MS = 25;
const BACKSPACE_DEDUPE_MS = 50;

function isDirectTextInsertInputType(inputType: string | undefined): boolean {
  return (
    inputType === 'insertText' ||
    inputType === 'insertCompositionText' ||
    inputType === '' ||
    inputType === undefined
  );
}

/**
 * Bridges desktop, remote-desktop (RustDesk/X11/RDP), & mobile IME input cleanly with xterm.js 5.5:
 * 1. Preserves IME-resolved punctuation (Chinese full-width symbols like ，。？！：；（）“”……——
 *    as well as English symbols) by deferring plain non-modified punctuation `keydown`/`keypress`
 *    events out of xterm.js's raw `keyCode` handler into native `beforeinput`/`input`.
 * 2. Eliminates double-emission and dropped-character races in xterm.js 5.5's `CompositionHelper`
 *    and `_inputEvent` (e.g. RustDesk X11 `XTest` press+release arriving before Fcitx5/IBus
 *    `CommitString` resets `xterm._keyDownSeen = false`, causing BOTH `_inputEvent` and
 *    `_handleAnyTextareaChanges` to emit the same comma `，，`; or post-`compositionend`
 *    `insertText` racing with `_finalizeComposition`; or `keydown(229)` + delayed `insertText`
 *    before `keyup` being silently dropped). Non-composing direct text `input` events are
 *    unified through ONE deterministic commit that synchronously clears `.xterm-helper-textarea`
 *    and stops propagation before xterm.js's `_inputEvent` or deferred textarea diff runs.
 * 3. Keeps `.xterm-helper-textarea` cleanly empty whenever no IME composition is active.
 *    xterm.js 5.5's `CompositionHelper` never clears `textarea.value` after `compositionend`,
 *    `_handleAnyTextareaChanges`, or `Backspace` (where xterm calls `preventDefault()`), causing
 *    Android IMEs (Sogou/Xiaomi/Baidu/Gboard) to retain old words (e.g. `/goal`) in InputConnection
 *    and exponentially re-emit `/goal// //goal//goal//` after deleting everything and typing `/`.
 * 4. Handles Android empty-textarea `beforeinput(deleteContentBackward)` fallback and orphaned
 *    non-composing `insertText` events (voice/suggestion bar/emoji) that xterm drops after keydown.
 */
export function attachTerminalImePunctuationBridge(
  hostEl: HTMLElement,
  term: Terminal,
  onCommitText: (text: string) => void,
): TerminalImePunctuationBridge {
  let pending: PendingDeferredKey | null = null;
  let isComposing = false;
  let compositionStartLen = 0;
  let pendingCompositionCommit = false;
  let needsClearAfterCommit = false;
  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  let compositionEndClearTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCompositionResetTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBackspaceKeydownAt = -Infinity;

  // Tracks synchronous `xterm._keyDown` / `xterm._keyPress` data emission within the active
  // keystroke so a redundant same-tick `input(insertText)` (e.g. keydown(229)+keypress+input)
  // is absorbed and cleared without double-emitting, while never throttling distinct keypresses.
  let syncKeyPhase: 'keydown' | 'keypress' | null = null;
  let syncKeyCommittedText: string | null = null;
  let syncKeyCommittedTimer: ReturnType<typeof setTimeout> | null = null;

  // Discourage Android/iOS autofill & predictive word replacement on xterm's hidden helper textarea
  if (term.textarea && typeof term.textarea.setAttribute === 'function') {
    term.textarea.setAttribute('autocomplete', 'off');
    term.textarea.setAttribute('autocorrect', 'off');
    term.textarea.setAttribute('autocapitalize', 'off');
    term.textarea.setAttribute('spellcheck', 'false');
  }

  const clearSyncKeyCommitted = (): void => {
    syncKeyCommittedText = null;
    if (syncKeyCommittedTimer !== null) {
      globalThis.clearTimeout(syncKeyCommittedTimer);
      syncKeyCommittedTimer = null;
    }
  };

  const clearPendingCompositionResetTimer = (): void => {
    if (pendingCompositionResetTimer !== null) {
      globalThis.clearTimeout(pendingCompositionResetTimer);
      pendingCompositionResetTimer = null;
    }
  };

  const cancelClearTimers = (): void => {
    if (clearTimer !== null) {
      globalThis.clearTimeout(clearTimer);
      clearTimer = null;
    }
    if (compositionEndClearTimer !== null) {
      globalThis.clearTimeout(compositionEndClearTimer);
      compositionEndClearTimer = null;
    }
  };

  const clearTextareaValue = (): void => {
    needsClearAfterCommit = false;
    if (isComposing) return;
    const ta = term.textarea;
    if (!ta || ta.value.length === 0) return;
    ta.value = '';
    try {
      ta.setSelectionRange(0, 0);
    } catch {
      // Ignore unsupported selection range on detached/hidden textarea
    }
  };

  const scheduleClearTextarea = (delayMs = 0): void => {
    if (clearTimer !== null) {
      globalThis.clearTimeout(clearTimer);
    }
    clearTimer = globalThis.setTimeout(() => {
      clearTimer = null;
      if (!isComposing && !pending && !pendingCompositionCommit) {
        clearTextareaValue();
      }
    }, delayMs);
  };

  const snapshotTextarea = (): PendingDeferredKey => {
    const ta = term.textarea;
    return {
      at: performance.now(),
      preValue: ta ? ta.value : '',
      selStart: ta?.selectionStart ?? (ta ? ta.value.length : 0),
      selEnd: ta?.selectionEnd ?? (ta ? ta.value.length : 0),
    };
  };

  const isTargetTerminalTextarea = (target: EventTarget | null): boolean => {
    const ta = term.textarea;
    return !ta || target === null || target === ta;
  };

  // Every time xterm.js emits committed data (compositionend / keyCode 229 / keydown / keypress),
  // track synchronous key emissions for dedupe and schedule a post-tick reset so
  // `.xterm-helper-textarea` never retains committed words.
  const dataDisp =
    typeof term.onData === 'function'
      ? term.onData((data) => {
          const isTerminalReply = typeof data === 'string' && data.startsWith('\x1b');
          if (syncKeyPhase !== null && typeof data === 'string' && data.length > 0 && !isTerminalReply) {
            syncKeyCommittedText = data;
            if (syncKeyCommittedTimer !== null) {
              globalThis.clearTimeout(syncKeyCommittedTimer);
            }
            syncKeyCommittedTimer = globalThis.setTimeout(() => {
              syncKeyCommittedTimer = null;
              syncKeyCommittedText = null;
            }, 0);
          }

          if (!isComposing && !isTerminalReply) {
            if (pendingCompositionCommit) {
              pendingCompositionCommit = false;
              clearPendingCompositionResetTimer();
            }
            needsClearAfterCommit = true;
            scheduleClearTextarea(0);
          }
        })
      : null;

  const handleCustomKeyEvent = (ev: KeyboardEvent): boolean => {
    if (ev.type === 'keydown') {
      const now = performance.now();
      clearSyncKeyCommitted();
      if (ev.key === 'Backspace' || ev.keyCode === 8) {
        lastBackspaceKeydownAt = now;
      }

      // If previous committed text is waiting to be cleared (and no composition finalize is
      // still waiting to read textarea.value), flush synchronously BEFORE xterm's
      // `_compositionHelper.keydown(ev)` snapshots `this._textarea.value` for keyCode 229.
      if (!isComposing && !pendingCompositionCommit && needsClearAfterCommit) {
        cancelClearTimers();
        clearTextareaValue();
      }

      // Control/editing keys (Backspace, Esc, Enter, Arrows, Ctrl+*) mutate remote terminal state
      // while xterm calls preventDefault() on the hidden textarea — always keep textarea empty
      // (unless a compositionend finalize is still waiting to read it).
      if (
        !isComposing &&
        !pendingCompositionCommit &&
        (ev.ctrlKey || ev.altKey || ev.metaKey || CONTROL_KEYS_RESETTING_TEXTAREA.has(ev.key))
      ) {
        cancelClearTimers();
        clearTextareaValue();
      }

      const isStandaloneComposingPunctuation =
        !isComposing &&
        ev.isComposing &&
        ev.keyCode !== 229 &&
        !ev.ctrlKey &&
        !ev.altKey &&
        !ev.metaKey &&
        Boolean(ev.key) &&
        ((ev.key.length === 1 && ASCII_PUNCTUATION_RE.test(ev.key)) ||
          (ev.key.length >= 1 && ev.key.length <= 4 && NON_ASCII_RE.test(ev.key)));

      if (!isComposing && (shouldDeferKeyToNativeInput(ev) || isStandaloneComposingPunctuation)) {
        if (!pendingCompositionCommit) {
          cancelClearTimers();
          clearTextareaValue();
        }
        pending = snapshotTextarea();
        return false;
      }
      if (ev.key !== 'Shift') {
        pending = null;
      }
      if (ev.keyCode !== 229) {
        syncKeyPhase = 'keydown';
        queueMicrotask(() => {
          if (syncKeyPhase === 'keydown') {
            syncKeyPhase = null;
          }
        });
      }
      return true;
    }

    if (ev.type === 'keypress') {
      if (pending && performance.now() - pending.at < DEFER_WINDOW_MS) {
        return false;
      }
      syncKeyPhase = 'keypress';
      queueMicrotask(() => {
        if (syncKeyPhase === 'keypress') {
          syncKeyPhase = null;
        }
      });
      return true;
    }

    if (ev.type === 'keyup') {
      syncKeyPhase = null;
      clearSyncKeyCommitted();
      return true;
    }

    return true;
  };

  const onCompositionStart = (ev: Event) => {
    if (!isTargetTerminalTextarea(ev.target)) return;
    isComposing = true;
    pending = null;
    pendingCompositionCommit = false;
    needsClearAfterCommit = false;
    clearSyncKeyCommitted();
    clearPendingCompositionResetTimer();
    cancelClearTimers();
    compositionStartLen = term.textarea ? term.textarea.value.length : 0;
  };

  const onCompositionEnd = (ev: Event) => {
    if (!isTargetTerminalTextarea(ev.target)) return;
    isComposing = false;
    pending = null;
    const ta = term.textarea;
    const ce = ev as CompositionEvent;
    const hasPendingText =
      Boolean(ta && ta.value.length > compositionStartLen) ||
      Boolean(typeof ce.data === 'string' && ce.data.length > 0 && ta && ta.value.length > 0);
    pendingCompositionCommit = hasPendingText;
    clearPendingCompositionResetTimer();
    if (hasPendingText) {
      // Queue from a microtask so our reset timer is strictly AFTER the `setTimeout(..., 0)`
      // scheduled by xterm.js's bubble-phase `CompositionHelper.compositionend()`.
      queueMicrotask(() => {
        pendingCompositionResetTimer = globalThis.setTimeout(() => {
          pendingCompositionResetTimer = null;
          pendingCompositionCommit = false;
        }, 0);
      });
    }
    // Backup cleanup strictly after xterm.js's `setTimeout(..., 0)` `_finalizeComposition`,
    // covering cancelled compositions (0 chars emitted) where `term.onData` never fires.
    if (compositionEndClearTimer !== null) {
      globalThis.clearTimeout(compositionEndClearTimer);
    }
    compositionEndClearTimer = globalThis.setTimeout(() => {
      compositionEndClearTimer = null;
      pendingCompositionCommit = false;
      if (!isComposing && !pending) {
        clearTextareaValue();
      }
    }, COMPOSITION_END_CLEANUP_DELAY_MS);
  };

  const onPaste = (ev: Event) => {
    if (!isTargetTerminalTextarea(ev.target)) return;
    pending = null;
    if (!isComposing) {
      needsClearAfterCommit = true;
      scheduleClearTextarea(0);
    }
  };

  const onBeforeInput = (ev: Event) => {
    if (!isTargetTerminalTextarea(ev.target)) return;
    const ie = ev as InputEvent;

    // Android soft keyboards that emit keyCode 229 + beforeinput(deleteContentBackward)
    // when `.xterm-helper-textarea` is already empty would otherwise be dropped by xterm.js's
    // `_handleAnyTextareaChanges` (since `""` -> `""` has length delta 0).
    if (
      !isComposing &&
      !ie.isComposing &&
      ie.inputType === 'deleteContentBackward'
    ) {
      const ta = term.textarea;
      if (
        ta &&
        ta.value.length === 0 &&
        performance.now() - lastBackspaceKeydownAt > BACKSPACE_DEDUPE_MS
      ) {
        pending = null;
        ie.preventDefault();
        ie.stopImmediatePropagation();
        ie.stopPropagation();
        onCommitText('\x7f');
        return;
      }
    }

    if (!pending || performance.now() - pending.at >= DEFER_WINDOW_MS) {
      return;
    }
    if (
      ie.isComposing ||
      (ie.inputType !== 'insertText' && ie.inputType !== 'insertCompositionText')
    ) {
      return;
    }
    // Refresh exact textarea snapshot right before the browser mutates it
    pending = snapshotTextarea();
  };

  const onInput = (ev: Event) => {
    if (!isTargetTerminalTextarea(ev.target)) return;
    const ie = ev as InputEvent;
    const now = performance.now();

    const activePending =
      pending && now - pending.at < DEFER_WINDOW_MS ? pending : null;
    if (pending && !activePending) {
      pending = null;
    }

    // Never hijack active IME composition updates — xterm.js CompositionHelper owns them.
    if (isComposing || ie.isComposing) {
      return;
    }

    // Between `compositionend` and xterm.js's `setTimeout(..., 0)` `_finalizeComposition`,
    // xterm.js is already scheduled to read and emit `textarea.value`. Stop any redundant
    // post-`compositionend` `input(insertText)` from reaching `xterm._inputEvent` (which would
    // otherwise double-emit whenever `_keyDownSeen` is false or `composed` is false).
    if (pendingCompositionCommit && isDirectTextInsertInputType(ie.inputType)) {
      pending = null;
      ie.stopImmediatePropagation();
      ie.stopPropagation();
      return;
    }

    // Unify ALL non-composing direct text insertions (`insertText`, non-composing
    // `insertCompositionText`, or empty `inputType`) — deferred punctuation, `keyCode=229`
    // direct IME commit (Fcitx5/IBus/RustDesk X11 where `keyup` arrives before `input`), and
    // orphaned suggestion/voice/emoji inserts — through ONE commit that clears `textarea.value`
    // synchronously and stops propagation before `xterm._inputEvent` or
    // `CompositionHelper._handleAnyTextareaChanges` can double-emit or drop the character.
    if (isDirectTextInsertInputType(ie.inputType)) {
      const snap = activePending;
      pending = null;

      const ta = term.textarea;
      let text = typeof ie.data === 'string' && ie.data.length > 0 ? ie.data : '';
      if (!text && ta) {
        const cur = ta.value;
        if (snap && cur.length > snap.preValue.length) {
          const prefix = snap.preValue.slice(0, snap.selStart);
          const suffix = snap.preValue.slice(snap.selEnd);
          if (cur.startsWith(prefix) && cur.endsWith(suffix)) {
            text = cur.slice(prefix.length, cur.length - suffix.length);
          } else if (cur.startsWith(snap.preValue)) {
            text = cur.slice(snap.preValue.length);
          }
        } else if (!snap && cur.length > 0) {
          text = cur;
        }
      }

      cancelClearTimers();
      clearTextareaValue();
      ie.stopImmediatePropagation();
      ie.stopPropagation();

      if (text) {
        if (syncKeyCommittedText !== null && text === syncKeyCommittedText) {
          clearSyncKeyCommitted();
          return;
        }
        onCommitText(text);
      }
      return;
    }

    // Safety net: if any other non-composing input event mutated `.xterm-helper-textarea` without
    // triggering `term.onData` (e.g. browser/IME-specific inputType), clear stale text once
    // xterm.js's own `setTimeout(..., 0)` handlers have finished reading it.
    const ta = term.textarea;
    if (ta && ta.value.length > 0) {
      if (compositionEndClearTimer !== null) {
        globalThis.clearTimeout(compositionEndClearTimer);
      }
      compositionEndClearTimer = globalThis.setTimeout(() => {
        compositionEndClearTimer = null;
        if (!isComposing && !pending && !pendingCompositionCommit) {
          clearTextareaValue();
        }
      }, COMPOSITION_END_CLEANUP_DELAY_MS);
    }
  };

  hostEl.addEventListener('compositionstart', onCompositionStart, true);
  hostEl.addEventListener('compositionend', onCompositionEnd, true);
  hostEl.addEventListener('paste', onPaste, true);
  hostEl.addEventListener('beforeinput', onBeforeInput, true);
  hostEl.addEventListener('input', onInput, true);

  return {
    handleCustomKeyEvent,
    resetTextarea: () => {
      pending = null;
      pendingCompositionCommit = false;
      syncKeyPhase = null;
      clearSyncKeyCommitted();
      clearPendingCompositionResetTimer();
      cancelClearTimers();
      if (!isComposing) {
        clearTextareaValue();
      }
    },
    dispose: () => {
      pending = null;
      pendingCompositionCommit = false;
      needsClearAfterCommit = false;
      syncKeyPhase = null;
      clearSyncKeyCommitted();
      clearPendingCompositionResetTimer();
      cancelClearTimers();
      dataDisp?.dispose();
      hostEl.removeEventListener('compositionstart', onCompositionStart, true);
      hostEl.removeEventListener('compositionend', onCompositionEnd, true);
      hostEl.removeEventListener('paste', onPaste, true);
      hostEl.removeEventListener('beforeinput', onBeforeInput, true);
      hostEl.removeEventListener('input', onInput, true);
    },
  };
}

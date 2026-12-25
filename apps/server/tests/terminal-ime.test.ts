import { describe, expect, it } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import {
  attachTerminalImePunctuationBridge,
  shouldDeferKeyToNativeInput,
} from '../../web/src/utils/terminal-ime.js';

interface ListenerEntry {
  type: string;
  fn: (ev: Event) => void;
}

function createFakeHostAndTerm() {
  const listeners: ListenerEntry[] = [];
  const dataListeners: Array<(data: string) => void> = [];
  const attrs: Record<string, string> = {};

  const textarea = {
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    setAttribute(name: string, val: string) {
      attrs[name] = val;
    },
  };

  const hostEl = {
    addEventListener(type: string, fn: (ev: Event) => void) {
      listeners.push({ type, fn });
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      const idx = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
    dispatch(type: string, props: Record<string, unknown> = {}) {
      let prevented = false;
      let stopped = false;
      const ev = {
        type,
        target: textarea,
        preventDefault() {
          prevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
        stopImmediatePropagation() {
          stopped = true;
        },
        ...props,
      } as unknown as Event;
      for (const l of [...listeners]) {
        if (l.type === type) {
          l.fn(ev);
        }
      }
      return { prevented, stopped };
    },
  } as unknown as HTMLElement & {
    dispatch: (type: string, props?: Record<string, unknown>) => { prevented: boolean; stopped: boolean };
  };

  const term = {
    textarea,
    onData(cb: (data: string) => void) {
      dataListeners.push(cb);
      return {
        dispose() {
          const idx = dataListeners.indexOf(cb);
          if (idx >= 0) dataListeners.splice(idx, 1);
        },
      };
    },
    emitData(data: string) {
      for (const cb of [...dataListeners]) {
        cb(data);
      }
    },
  } as unknown as Terminal & { emitData: (data: string) => void };

  return { hostEl, term, textarea, attrs };
}

function makeKeyEvent(
  key: string,
  extra: Partial<{
    type: string;
    keyCode: number;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    isComposing: boolean;
  }> = {},
): KeyboardEvent {
  return {
    type: 'keydown',
    key,
    keyCode: extra.keyCode ?? 0,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    ...extra,
  } as unknown as KeyboardEvent;
}

describe('terminal IME punctuation & Android textarea hygiene bridge', () => {
  it('clears stale textarea after /goal composition and Backspace so re-typing / never replays /goal//', async () => {
    const { hostEl, term, textarea, attrs } = createFakeHostAndTerm();
    const committed: string[] = [];
    const bridge = attachTerminalImePunctuationBridge(hostEl, term, (text) => committed.push(text));

    expect(attrs.autocomplete).toBe('off');
    expect(attrs.autocorrect).toBe('off');
    expect(attrs.autocapitalize).toBe('off');
    expect(attrs.spellcheck).toBe('false');

    // 1. Type `/` via Android keyCode 229 -> xterm reads "/" and emits onData("/")
    expect(bridge.handleCustomKeyEvent(makeKeyEvent('Unidentified', { keyCode: 229 }))).toBe(true);
    textarea.value = '/';
    textarea.setSelectionRange(1, 1);
    term.emitData('/');

    // Wait a tick -> post-commit cleanup clears stale `/` from textarea
    await new Promise((r) => setTimeout(r, 5));
    expect(textarea.value).toBe('');

    // 2. Type `goal` via Android English composition
    hostEl.dispatch('compositionstart');
    textarea.value = 'goal';
    textarea.setSelectionRange(4, 4);
    // Must NEVER clear while composing
    term.emitData('');
    await new Promise((r) => setTimeout(r, 5));
    expect(textarea.value).toBe('goal');

    // Commit composition (`compositionend` -> xterm reads "goal" and fires onData)
    hostEl.dispatch('compositionend');
    term.emitData('goal');
    await new Promise((r) => setTimeout(r, 5));
    expect(textarea.value).toBe('');

    // 3. Delete all 5 chars: both standard keyCode 8 Backspace and Android keyCode 229 + deleteContentBackward
    expect(bridge.handleCustomKeyEvent(makeKeyEvent('Backspace', { keyCode: 8 }))).toBe(true);
    expect(textarea.value).toBe('');

    // Wait > 50ms dedupe window, then simulate Android keyCode 229 + beforeinput(deleteContentBackward) on empty textarea
    await new Promise((r) => setTimeout(r, 60));
    expect(bridge.handleCustomKeyEvent(makeKeyEvent('Unidentified', { keyCode: 229 }))).toBe(true);
    const delRes = hostEl.dispatch('beforeinput', {
      inputType: 'deleteContentBackward',
      isComposing: false,
    });
    expect(delRes.prevented).toBe(true);
    expect(committed).toEqual(['\x7f']);
    expect(textarea.value).toBe('');

    // 4. Re-type `/` via deferred punctuation keydown (key: '/') -> must send ONLY '/' and keep textarea empty
    const slashDown = makeKeyEvent('/', { keyCode: 191 });
    expect(shouldDeferKeyToNativeInput(slashDown)).toBe(true);
    expect(bridge.handleCustomKeyEvent(slashDown)).toBe(false);
    hostEl.dispatch('beforeinput', { inputType: 'insertText', isComposing: false, data: '/' });
    textarea.value = '/';
    hostEl.dispatch('input', { inputType: 'insertText', isComposing: false, data: '/' });

    expect(committed).toEqual(['\x7f', '/']);
    expect(textarea.value).toBe('');

    bridge.dispose();
  });

  it('synchronously flushes pending post-commit textarea before a fast follow-up keyCode 229 keydown', () => {
    const { hostEl, term, textarea } = createFakeHostAndTerm();
    const bridge = attachTerminalImePunctuationBridge(hostEl, term, () => {});

    textarea.value = '/goal';
    term.emitData('/goal');
    // Immediately (0ms, before setTimeout runs), next Android keyCode 229 arrives
    expect(bridge.handleCustomKeyEvent(makeKeyEvent('Unidentified', { keyCode: 229 }))).toBe(true);
    // Must already be cleared BEFORE xterm CompositionHelper snapshots `oldValue`
    expect(textarea.value).toBe('');

    bridge.dispose();
  });

  it('clears leftover textarea text after a cancelled composition (0 chars emitted) and mobile keybar resetTextarea()', async () => {
    const { hostEl, term, textarea } = createFakeHostAndTerm();
    const bridge = attachTerminalImePunctuationBridge(hostEl, term, () => {});

    // Cancelled composition leaves leftover text in textarea without firing term.onData
    hostEl.dispatch('compositionstart');
    textarea.value = 'stale';
    hostEl.dispatch('compositionend');
    await new Promise((r) => setTimeout(r, 35));
    expect(textarea.value).toBe('');

    // Manual resetTextarea() (e.g. tapping Esc/Ctrl+C on mobile keybar) clears non-composing text
    textarea.value = 'leftover';
    bridge.resetTextarea();
    expect(textarea.value).toBe('');

    // But resetTextarea() does NOT clear mid-composition
    hostEl.dispatch('compositionstart');
    textarea.value = 'nihao';
    bridge.resetTextarea();
    expect(textarea.value).toBe('nihao');

    bridge.dispose();
  });

  it('preserves Chinese full-width punctuation and deduplicates Backspace beforeinput after keyCode 8', () => {
    const { hostEl, term, textarea } = createFakeHostAndTerm();
    const committed: string[] = [];
    const bridge = attachTerminalImePunctuationBridge(hostEl, term, (text) => committed.push(text));

    // Chinese comma `,` -> `，` via deferred native input
    expect(bridge.handleCustomKeyEvent(makeKeyEvent(',', { keyCode: 188 }))).toBe(false);
    hostEl.dispatch('beforeinput', { inputType: 'insertText', isComposing: false, data: '，' });
    textarea.value = '，';
    hostEl.dispatch('input', { inputType: 'insertText', isComposing: false, data: '，' });
    expect(committed).toEqual(['，']);
    expect(textarea.value).toBe('');

    // Real Backspace keydown(8) followed immediately by beforeinput(deleteContentBackward) must NOT double-delete
    expect(bridge.handleCustomKeyEvent(makeKeyEvent('Backspace', { keyCode: 8 }))).toBe(true);
    const dupRes = hostEl.dispatch('beforeinput', {
      inputType: 'deleteContentBackward',
      isComposing: false,
    });
    expect(dupRes.prevented).toBe(false);
    expect(committed).toEqual(['，']);

    bridge.dispose();
  });

  it('prevents RustDesk X11/Fcitx5 keydown(229)+keyup+input and post-compositionend input double commits', async () => {
    const { hostEl, term, textarea } = createFakeHostAndTerm();
    const committed: string[] = [];
    const bridge = attachTerminalImePunctuationBridge(hostEl, term, (text) => committed.push(text));

    // 1. keydown(229) -> keyup -> input(insertText, '，'): bridge commits once, clears textarea & stops propagation
    expect(bridge.handleCustomKeyEvent(makeKeyEvent('Process', { keyCode: 229 }))).toBe(true);
    expect(bridge.handleCustomKeyEvent(makeKeyEvent(',', { type: 'keyup', keyCode: 188 }))).toBe(true);
    textarea.value = '，';
    const inp1 = hostEl.dispatch('input', { inputType: 'insertText', isComposing: false, data: '，' });
    expect(inp1.stopped).toBe(true);
    expect(committed).toEqual(['，']);
    expect(textarea.value).toBe('');

    // 2. compositionend -> same-tick redundant input(insertText, '，'): stopped so xterm._inputEvent cannot double-emit
    hostEl.dispatch('compositionstart');
    textarea.value = '，';
    hostEl.dispatch('compositionend', { data: '，' });
    const inp2 = hostEl.dispatch('input', { inputType: 'insertText', isComposing: false, data: '，' });
    expect(inp2.stopped).toBe(true);
    expect(committed).toEqual(['，']);
    // Emulate xterm._finalizeComposition reading textarea.value on next tick
    term.emitData(textarea.value);
    await new Promise((r) => setTimeout(r, 10));
    expect(textarea.value).toBe('');

    // 3. keydown(229) + keypress(44) emitting synchronously via xterm + same-tick input(',') -> deduped
    expect(bridge.handleCustomKeyEvent(makeKeyEvent('Process', { keyCode: 229 }))).toBe(true);
    expect(bridge.handleCustomKeyEvent(makeKeyEvent(',', { type: 'keypress', keyCode: 44 }))).toBe(true);
    term.emitData(',');
    textarea.value = ',';
    const inp3 = hostEl.dispatch('input', { inputType: 'insertText', isComposing: false, data: ',' });
    expect(inp3.stopped).toBe(true);
    expect(textarea.value).toBe('');
    expect(committed).toEqual(['，']);

    bridge.dispose();
  });
});

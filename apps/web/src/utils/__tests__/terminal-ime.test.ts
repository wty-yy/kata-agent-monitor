import assert from 'node:assert/strict';
import test from 'node:test';
import type { Terminal } from '@xterm/xterm';
import {
  attachTerminalImePunctuationBridge,
  shouldDeferKeyToNativeInput,
} from '../terminal-ime';

interface ListenerEntry {
  type: string;
  capture: boolean;
  fn: (ev: Event) => void;
}

/**
 * Faithful model of `@xterm/xterm@5.5.0` input pipeline (`_keyDown`, `_keyPress`, `_keyUp`,
 * `_inputEvent`, and `CompositionHelper._handleAnyTextareaChanges` / `_finalizeComposition`)
 * wired behind a capture-capable `hostEl -> textarea` event dispatcher so every race between
 * xterm.js 5.5 and `attachTerminalImePunctuationBridge` is exercised deterministically.
 */
function createXterm55Harness() {
  const hostListeners: ListenerEntry[] = [];
  const dataListeners: Array<(data: string) => void> = [];
  const attrs: Record<string, string> = {};
  const emitted: Array<{ source: 'bridge' | 'xterm'; text: string }> = [];

  let customKeyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
  let keyDownHandled = false;
  let keyDownSeen = false;
  let keyPressHandled = false;

  // xterm.js 5.5 CompositionHelper state
  let compIsComposing = false;
  let compIsSending = false;
  let compStart = 0;
  let compEnd = 0;
  let compDataAlreadySent = '';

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

  const triggerDataEvent = (data: string) => {
    for (const cb of [...dataListeners]) {
      cb(data);
    }
  };

  const handleAnyTextareaChanges = () => {
    const oldVal = textarea.value;
    setTimeout(() => {
      if (!compIsComposing) {
        const newVal = textarea.value;
        const diff = newVal.replace(oldVal, '');
        compDataAlreadySent = diff;
        if (newVal.length > oldVal.length) {
          triggerDataEvent(diff);
        } else if (newVal.length < oldVal.length) {
          triggerDataEvent('\x7f');
        } else if (newVal.length === oldVal.length && newVal !== oldVal) {
          triggerDataEvent(newVal);
        }
      }
    }, 0);
  };

  const finalizeComposition = (waitForPropagation: boolean) => {
    compIsComposing = false;
    if (waitForPropagation) {
      const pos = { start: compStart, end: compEnd };
      compIsSending = true;
      setTimeout(() => {
        if (compIsSending) {
          compIsSending = false;
          pos.start += compDataAlreadySent.length;
          const text = compIsComposing
            ? textarea.value.substring(pos.start, pos.end)
            : textarea.value.substring(pos.start);
          if (text.length > 0) {
            triggerDataEvent(text);
          }
        }
      }, 0);
    } else {
      compIsSending = false;
      const text = textarea.value.substring(compStart, compEnd);
      if (text.length > 0) {
        triggerDataEvent(text);
      }
    }
  };

  const xtermKeyDown = (ev: KeyboardEvent): boolean => {
    keyDownHandled = false;
    keyDownSeen = true;
    if (customKeyHandler && customKeyHandler(ev) === false) {
      return false;
    }
    if (compIsComposing || compIsSending) {
      if (ev.keyCode === 229) return false;
      if (ev.keyCode === 16 || ev.keyCode === 17 || ev.keyCode === 18) return false;
      finalizeComposition(false);
    }
    if (ev.keyCode === 229) {
      handleAnyTextareaChanges();
      return false;
    }
    if (ev.keyCode === 8) {
      triggerDataEvent('\x7f');
      ev.preventDefault();
      return false;
    }
    if (
      ev.key &&
      !ev.ctrlKey &&
      !ev.altKey &&
      !ev.metaKey &&
      ev.keyCode >= 48 &&
      ev.key.length === 1
    ) {
      if (ev.key.charCodeAt(0) >= 65 && ev.key.charCodeAt(0) <= 90) {
        // Uppercase A-Z deferred to _keyPress in xterm.js 5.5
        return true;
      }
      triggerDataEvent(ev.key);
      ev.preventDefault();
      return false;
    }
    return true;
  };

  const xtermKeyPress = (ev: KeyboardEvent): boolean => {
    keyPressHandled = false;
    if (keyDownHandled) return false;
    if (customKeyHandler && customKeyHandler(ev) === false) {
      return false;
    }
    ev.preventDefault();
    const code = ev.charCode || ev.which || ev.keyCode;
    if (!code || ev.altKey || ev.ctrlKey || ev.metaKey) return false;
    triggerDataEvent(String.fromCharCode(code));
    keyPressHandled = true;
    return false;
  };

  const xtermKeyUp = (ev: KeyboardEvent): void => {
    keyDownSeen = false;
    if (customKeyHandler && customKeyHandler(ev) === false) {
      return;
    }
    keyPressHandled = false;
  };

  const xtermInputEvent = (ev: InputEvent): boolean => {
    if (
      ev.data &&
      ev.inputType === 'insertText' &&
      (!ev.composed || !keyDownSeen)
    ) {
      if (keyPressHandled) return false;
      triggerDataEvent(ev.data);
      ev.preventDefault();
      return true;
    }
    return false;
  };

  const dispatchOnTextarea = (type: string, props: Record<string, unknown> = {}) => {
    let prevented = false;
    let stopped = false;
    let immediateStopped = false;
    const ev = {
      type,
      target: textarea,
      key: '',
      code: '',
      keyCode: 0,
      charCode: 0,
      which: 0,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      composed: true,
      data: '',
      inputType: '',
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      stopImmediatePropagation() {
        stopped = true;
        immediateStopped = true;
      },
      ...props,
    } as unknown as Event;

    // 1. Capture listeners on hostEl (ancestor of textarea -> runs BEFORE textarea)
    for (const l of [...hostListeners]) {
      if (l.type === type && l.capture) {
        l.fn(ev);
        if (immediateStopped) break;
      }
    }

    // 2. Target listeners on xterm's textarea (skipped if capture listener stopped propagation)
    if (!stopped) {
      if (type === 'keydown') xtermKeyDown(ev as KeyboardEvent);
      else if (type === 'keypress') xtermKeyPress(ev as KeyboardEvent);
      else if (type === 'keyup') xtermKeyUp(ev as KeyboardEvent);
      else if (type === 'input') xtermInputEvent(ev as InputEvent);
      else if (type === 'compositionstart') {
        compIsComposing = true;
        compStart = textarea.value.length;
        compDataAlreadySent = '';
      } else if (type === 'compositionupdate') {
        setTimeout(() => {
          compEnd = textarea.value.length;
        }, 0);
      } else if (type === 'compositionend') {
        finalizeComposition(true);
      }
    }

    return { prevented, stopped };
  };

  const hostEl = {
    addEventListener(type: string, fn: (ev: Event) => void, capture = false) {
      hostListeners.push({ type, fn, capture: Boolean(capture) });
    },
    removeEventListener(type: string, fn: (ev: Event) => void, capture = false) {
      const idx = hostListeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === Boolean(capture),
      );
      if (idx >= 0) hostListeners.splice(idx, 1);
    },
  } as unknown as HTMLElement;

  const term = {
    textarea,
    attachCustomKeyEventHandler(fn: (ev: KeyboardEvent) => boolean) {
      customKeyHandler = fn;
    },
    onData(cb: (data: string) => void) {
      dataListeners.push(cb);
      return {
        dispose() {
          const idx = dataListeners.indexOf(cb);
          if (idx >= 0) dataListeners.splice(idx, 1);
        },
      };
    },
  } as unknown as Terminal;

  const bridge = attachTerminalImePunctuationBridge(hostEl, term, (text) => {
    emitted.push({ source: 'bridge', text });
  });

  // Match SinglePaneTerminalView & InteractiveTerminalView custom key handler ordering
  term.attachCustomKeyEventHandler((ev) => {
    if (
      ev.altKey &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.shiftKey &&
      (/^[1-9]$/.test(ev.key) || /^Digit[1-9]$/.test(ev.code))
    ) {
      return false;
    }
    if (!bridge.handleCustomKeyEvent(ev)) {
      return false;
    }
    return true;
  });

  const dataDisp = term.onData((data) => {
    emitted.push({ source: 'xterm', text: data });
  });

  const waitTick = (ms = 35) => new Promise((r) => setTimeout(r, ms));
  const combinedText = () => emitted.map((e) => e.text).join('');
  const reset = () => {
    emitted.length = 0;
    textarea.value = '';
    textarea.setSelectionRange(0, 0);
    bridge.resetTextarea();
  };

  const dispose = () => {
    dataDisp.dispose();
    bridge.dispose();
  };

  return {
    textarea,
    attrs,
    emitted,
    bridge,
    dispatch: dispatchOnTextarea,
    waitTick,
    combinedText,
    reset,
    dispose,
  };
}

test('local English comma and RustDesk X11 comma (keydown+keypress+input) emit exactly once', async () => {
  const h = createXterm55Harness();
  try {
    h.dispatch('keydown', { key: ',', code: 'Comma', keyCode: 188 });
    const kp = h.dispatch('keypress', { key: ',', code: 'Comma', keyCode: 44, charCode: 44, which: 44 });
    assert.equal(kp.prevented, false);
    h.dispatch('beforeinput', { inputType: 'insertText', data: ',' });
    h.textarea.value = ',';
    h.textarea.setSelectionRange(1, 1);
    h.dispatch('input', { inputType: 'insertText', data: ',' });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    await h.waitTick();

    assert.equal(h.combinedText(), ',');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

test('local Chinese IME comma (keydown "," -> native input "，") preserves full-width comma once', async () => {
  const h = createXterm55Harness();
  try {
    h.dispatch('keydown', { key: ',', code: 'Comma', keyCode: 188 });
    h.dispatch('keypress', { key: ',', code: 'Comma', keyCode: 44, charCode: 44, which: 44 });
    h.dispatch('beforeinput', { inputType: 'insertText', data: '，' });
    h.textarea.value = '，';
    h.textarea.setSelectionRange(1, 1);
    h.dispatch('input', { inputType: 'insertText', data: '，' });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    await h.waitTick();

    assert.equal(h.combinedText(), '，');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

test('RustDesk X11 Unicode comma (keyCode=0 + keypress(65292) + input "，") emits once', async () => {
  const h = createXterm55Harness();
  try {
    h.dispatch('keydown', { key: '，', code: '', keyCode: 0 });
    h.dispatch('keypress', { key: '，', code: '', keyCode: 65292, charCode: 65292, which: 65292 });
    h.dispatch('beforeinput', { inputType: 'insertText', data: '，' });
    h.textarea.value = '，';
    h.textarea.setSelectionRange(1, 1);
    h.dispatch('input', { inputType: 'insertText', data: '，' });
    h.dispatch('keyup', { key: '，', code: '', keyCode: 0 });
    await h.waitTick();

    assert.equal(h.combinedText(), '，');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

test('RustDesk X11 + Fcitx5/IBus keydown(229) + keyup + input("，") never double-emits "，，"', async () => {
  const h = createXterm55Harness();
  try {
    // RustDesk XTestFakeKeyEvent press+release arrives before Fcitx5 D-Bus CommitString("，"),
    // resetting xterm._keyDownSeen = false while CompositionHelper._handleAnyTextareaChanges is armed.
    h.dispatch('keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    h.dispatch('beforeinput', { inputType: 'insertText', data: '，' });
    h.textarea.value = '，';
    h.textarea.setSelectionRange(1, 1);
    h.dispatch('input', { inputType: 'insertText', data: '，', composed: true });
    await h.waitTick();

    assert.equal(h.combinedText(), '，');
    assert.equal(h.textarea.value, '');

    // Same race with ASCII comma "," committed via keyCode 229
    h.reset();
    h.dispatch('keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    h.textarea.value = ',';
    h.dispatch('input', { inputType: 'insertText', data: ',', composed: true });
    await h.waitTick();

    assert.equal(h.combinedText(), ',');
    assert.equal(h.textarea.value, '');

    // Same race when InputEvent.composed is false and keyup arrives after input
    h.reset();
    h.dispatch('keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
    h.textarea.value = '，';
    h.dispatch('input', { inputType: 'insertText', data: '，', composed: false });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    await h.waitTick();

    assert.equal(h.combinedText(), '，');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

test('keydown(229) followed by delayed input("，") before keyup is never dropped', async () => {
  const h = createXterm55Harness();
  try {
    h.dispatch('keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
    // _handleAnyTextareaChanges setTimeout(0) expires before async IME commit arrives
    await h.waitTick(15);
    h.textarea.value = '，';
    h.dispatch('input', { inputType: 'insertText', data: '，', composed: true });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    await h.waitTick();

    assert.equal(h.combinedText(), '，');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

test('RustDesk compositionstart/end + trailing input("，") and keydown(229)+keypress+input never double-emit', async () => {
  const h = createXterm55Harness();
  try {
    // 1. compositionstart -> compositionend -> trailing input(insertText) with no keydown
    h.dispatch('compositionstart', { data: '' });
    h.textarea.value = '，';
    h.dispatch('compositionupdate', { data: '，' });
    h.dispatch('compositionend', { data: '，' });
    h.dispatch('input', { inputType: 'insertText', data: '，', composed: true });
    await h.waitTick();

    assert.equal(h.combinedText(), '，');
    assert.equal(h.textarea.value, '');

    // 2. keydown(229) + compositionstart/end + keyup + trailing input(insertText)
    h.reset();
    h.dispatch('keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
    h.dispatch('compositionstart', { data: '' });
    h.textarea.value = '，';
    h.dispatch('compositionupdate', { data: '，' });
    h.dispatch('compositionend', { data: '，' });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    h.dispatch('input', { inputType: 'insertText', data: '，', composed: true });
    await h.waitTick();

    assert.equal(h.combinedText(), '，');
    assert.equal(h.textarea.value, '');

    // 3. keydown(229) + keypress(44) + same-tick input(",")
    h.reset();
    h.dispatch('keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
    h.dispatch('keypress', { key: ',', charCode: 44, keyCode: 44, which: 44 });
    h.textarea.value = ',';
    h.dispatch('input', { inputType: 'insertText', data: ',', composed: true });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    await h.waitTick();

    assert.equal(h.combinedText(), ',');
    assert.equal(h.textarea.value, '');

    // 4. compositionend("你好") + same-tick keyup + input("，") preserves exact order "你好，"
    h.reset();
    h.dispatch('compositionstart', { data: '' });
    h.textarea.value = '你好';
    h.dispatch('compositionupdate', { data: '你好' });
    h.dispatch('compositionend', { data: '你好' });
    h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    h.textarea.value = '你好，';
    h.dispatch('input', { inputType: 'insertText', data: '，', composed: true });
    await h.waitTick();

    assert.equal(h.combinedText(), '你好，');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

test('rapid intentional double-comma (",," and "，，" 0ms apart) emits both commas', async () => {
  const h = createXterm55Harness();
  try {
    // Two English commas back-to-back with 0ms gap
    for (let i = 0; i < 2; i += 1) {
      h.dispatch('keydown', { key: ',', code: 'Comma', keyCode: 188 });
      h.dispatch('keypress', { key: ',', code: 'Comma', keyCode: 44, charCode: 44, which: 44 });
      h.textarea.value = ',';
      h.dispatch('input', { inputType: 'insertText', data: ',' });
      h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
    }
    await h.waitTick();
    assert.equal(h.combinedText(), ',,');

    // Two RustDesk X11/Fcitx5 Chinese commas back-to-back with 0ms gap
    h.reset();
    for (let i = 0; i < 2; i += 1) {
      h.dispatch('keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
      h.dispatch('keyup', { key: ',', code: 'Comma', keyCode: 188 });
      h.textarea.value = '，';
      h.dispatch('input', { inputType: 'insertText', data: '，', composed: true });
    }
    await h.waitTick();
    assert.equal(h.combinedText(), '，，');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

test('all Chinese and ASCII punctuation emit exactly once and Alt+1..9 passes through', async () => {
  const h = createXterm55Harness();
  try {
    const chinesePunct = ['，', '。', '？', '！', '：', '；', '（', '）', '【', '】', '《', '》', '、', '‘', '’', '“', '”', '～', '……', '——'];
    for (const sym of chinesePunct) {
      h.reset();
      h.dispatch('keydown', { key: 'Process', keyCode: 229 });
      h.dispatch('keyup', { key: ',', keyCode: 188 });
      h.textarea.value = sym;
      h.dispatch('input', { inputType: 'insertText', data: sym, composed: true });
      await h.waitTick(10);
      assert.equal(h.combinedText(), sym, `Chinese punctuation ${sym}`);
      assert.equal(h.textarea.value, '');
    }

    const asciiPunct = [',', '.', '/', ';', ':', '?', '!', '(', ')', '[', ']'];
    for (const sym of asciiPunct) {
      h.reset();
      h.dispatch('keydown', { key: sym, keyCode: 188 });
      h.dispatch('keypress', { key: sym, charCode: sym.charCodeAt(0), keyCode: sym.charCodeAt(0), which: sym.charCodeAt(0) });
      h.textarea.value = sym;
      h.dispatch('input', { inputType: 'insertText', data: sym, composed: true });
      h.dispatch('keyup', { key: sym, keyCode: 188 });
      await h.waitTick(10);
      assert.equal(h.combinedText(), sym, `ASCII punctuation ${sym}`);
      assert.equal(h.textarea.value, '');
    }

    // Alt+1..9 must never be deferred or emitted into terminal
    h.reset();
    const alt1 = { type: 'keydown', key: '1', code: 'Digit1', keyCode: 49, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false } as unknown as KeyboardEvent;
    assert.equal(shouldDeferKeyToNativeInput(alt1), false);
    const res = h.dispatch('keydown', { key: '1', code: 'Digit1', keyCode: 49, altKey: true });
    assert.equal(res.prevented, false);
    await h.waitTick(10);
    assert.equal(h.combinedText(), '');
  } finally {
    h.dispose();
  }
});

test('Android /goal composition, deletion on empty textarea, and re-typing / never replays /goal//', async () => {
  const h = createXterm55Harness();
  try {
    // 1. Type "/" via Android keyCode 229
    h.dispatch('keydown', { key: 'Unidentified', keyCode: 229 });
    h.textarea.value = '/';
    h.textarea.setSelectionRange(1, 1);
    h.dispatch('input', { inputType: 'insertText', data: '/', composed: true });
    await h.waitTick();
    assert.equal(h.combinedText(), '/');
    assert.equal(h.textarea.value, '');

    // 2. Compose "goal"
    h.dispatch('compositionstart', { data: '' });
    h.textarea.value = 'goal';
    h.textarea.setSelectionRange(4, 4);
    h.dispatch('compositionupdate', { data: 'goal' });
    await h.waitTick(10);
    assert.equal(h.textarea.value, 'goal');
    h.dispatch('compositionend', { data: 'goal' });
    await h.waitTick();
    assert.equal(h.combinedText(), '/goal');
    assert.equal(h.textarea.value, '');

    // 3. Delete via standard Backspace (keyCode 8) and Android empty-textarea beforeinput(deleteContentBackward)
    h.dispatch('keydown', { key: 'Backspace', keyCode: 8 });
    assert.equal(h.combinedText(), '/goal\x7f');
    await h.waitTick(60);

    h.dispatch('keydown', { key: 'Unidentified', keyCode: 229 });
    const delRes = h.dispatch('beforeinput', { inputType: 'deleteContentBackward', isComposing: false });
    assert.equal(delRes.prevented, true);
    assert.equal(h.combinedText(), '/goal\x7f\x7f');
    assert.equal(h.textarea.value, '');

    // 4. Re-type "/" cleanly without replaying "/goal//"
    h.dispatch('keydown', { key: '/', code: 'Slash', keyCode: 191 });
    h.dispatch('beforeinput', { inputType: 'insertText', data: '/' });
    h.textarea.value = '/';
    h.dispatch('input', { inputType: 'insertText', data: '/' });
    await h.waitTick();
    assert.equal(h.combinedText(), '/goal\x7f\x7f/');
    assert.equal(h.textarea.value, '');
  } finally {
    h.dispose();
  }
});

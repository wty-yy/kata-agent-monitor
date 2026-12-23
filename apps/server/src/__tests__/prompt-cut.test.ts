import { describe, expect, it } from 'vitest';
import {
  computePromptCutAction,
  type PromptBufferCell,
  type PromptBufferLine,
} from '@agent-monitor/shared';

function isWideChar(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    cp >= 0x1f300
  );
}

function makeLine(text: string, cols = 100, dimFromCol?: number): PromptBufferLine {
  const cells: PromptBufferCell[] = [];
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) ?? 0x20;
    const width = isWideChar(cp) ? 2 : 1;
    const colStart = cells.length;
    const dim = dimFromCol !== undefined && colStart >= dimFromCol ? 1 : 0;
    cells.push({
      getChars: () => ch,
      getWidth: () => width,
      isDim: () => dim,
    });
    if (width === 2) {
      cells.push({
        getChars: () => '',
        getWidth: () => 0,
        isDim: () => dim,
      });
    }
  }
  while (cells.length < cols) {
    cells.push({
      getChars: () => ' ',
      getWidth: () => 1,
      isDim: () => 0,
    });
  }
  return {
    length: cells.length,
    getCell: (x: number) => cells[x],
  };
}

/** Simulates a CLI single-line editor receiving Left/Right/Backspace/Delete sequences. */
function applyEditSeq(initialText: string, initialCursorCharIdx: number, seq: string): {
  text: string;
  cursor: number;
} {
  const chars = Array.from(initialText);
  let cur = initialCursorCharIdx;
  let i = 0;
  while (i < seq.length) {
    if (seq.startsWith('\x1b[D', i)) {
      cur = Math.max(0, cur - 1);
      i += 3;
    } else if (seq.startsWith('\x1b[C', i)) {
      cur = Math.min(chars.length, cur + 1);
      i += 3;
    } else if (seq.startsWith('\x1b[3~', i)) {
      if (cur < chars.length) {
        chars.splice(cur, 1);
      }
      i += 4;
    } else if (seq[i] === '\x7f') {
      if (cur > 0) {
        chars.splice(cur - 1, 1);
        cur -= 1;
      }
      i += 1;
    } else {
      throw new Error(`Unexpected sequence byte at ${i}: ${JSON.stringify(seq.slice(i))}`);
    }
  }
  return { text: chars.join(''), cursor: cur };
}

function colOfCharIndex(prompt: string, input: string, charIdx: number): number {
  let col = 0;
  for (const ch of Array.from(prompt + Array.from(input).slice(0, charIdx).join(''))) {
    const cp = ch.codePointAt(0) ?? 0x20;
    col += isWideChar(cp) ? 2 : 1;
  }
  return col;
}

describe('computePromptCutAction', () => {
  const agyInput = '你能看到wps中的jqV6-1218.pptx这个ppt吧里面第';

  it('cuts entire agy CJK+ASCII prompt when cursor is at end (even when dragging past cursor or over > )', () => {
    const line = makeLine(`> ${agyInput}`, 107);
    const endCol = colOfCharIndex('> ', agyInput, Array.from(agyInput).length);

    // Drag slightly over prompt prefix (`0`) and past cursor cell (`endCol + 2`)
    const action = computePromptCutAction(line, 23, endCol, {
      start: { x: 0, y: 23 },
      end: { x: endCol + 2, y: 23 },
    });

    expect(action).not.toBeNull();
    expect(action!.cutText).toBe(agyInput);
    const result = applyEditSeq(agyInput, Array.from(agyInput).length, action!.seq);
    expect(result.text).toBe('');
    expect(result.cursor).toBe(0);
  });

  it('cuts a middle filename substring when cursor is at the end of the prompt', () => {
    const line = makeLine(`> ${agyInput}`, 107);
    const totalChars = Array.from(agyInput).length;
    const endCol = colOfCharIndex('> ', agyInput, totalChars);
    const startIdx = Array.from('你能看到wps中的').length;
    const stopIdx = startIdx + 'jqV6-1218.pptx'.length;

    const action = computePromptCutAction(line, 23, endCol, {
      start: { x: colOfCharIndex('> ', agyInput, startIdx), y: 23 },
      end: { x: colOfCharIndex('> ', agyInput, stopIdx), y: 23 },
    });

    expect(action).not.toBeNull();
    expect(action!.cutText).toBe('jqV6-1218.pptx');
    const result = applyEditSeq(agyInput, totalChars, action!.seq);
    expect(result.text).toBe('你能看到wps中的这个ppt吧里面第');
    expect(result.cursor).toBe(startIdx);
  });

  it('cuts a substring to the right of the cursor using Right arrows + Delete', () => {
    const line = makeLine(`> ${agyInput}`, 107);
    const startIdx = Array.from('你能看到wps中的').length;
    const stopIdx = startIdx + 'jqV6-1218.pptx'.length;

    const action = computePromptCutAction(line, 23, 2, {
      start: { x: colOfCharIndex('> ', agyInput, startIdx), y: 23 },
      end: { x: colOfCharIndex('> ', agyInput, stopIdx), y: 23 },
    });

    expect(action).not.toBeNull();
    expect(action!.cutText).toBe('jqV6-1218.pptx');
    const result = applyEditSeq(agyInput, 0, action!.seq);
    expect(result.text).toBe('你能看到wps中的这个ppt吧里面第');
    expect(result.cursor).toBe(startIdx);
  });

  it('cuts cleanly when cursor lies inside the selected range', () => {
    const line = makeLine(`> ${agyInput}`, 107);
    const startIdx = Array.from('你能看到wps中的').length;
    const midIdx = startIdx + 'jqV6-'.length;
    const stopIdx = startIdx + 'jqV6-1218.pptx'.length;

    const action = computePromptCutAction(line, 23, colOfCharIndex('> ', agyInput, midIdx), {
      start: { x: colOfCharIndex('> ', agyInput, startIdx), y: 23 },
      end: { x: colOfCharIndex('> ', agyInput, stopIdx), y: 23 },
    });

    expect(action).not.toBeNull();
    expect(action!.cutText).toBe('jqV6-1218.pptx');
    const result = applyEditSeq(agyInput, midIdx, action!.seq);
    expect(result.text).toBe('你能看到wps中的这个ppt吧里面第');
    expect(result.cursor).toBe(startIdx);
  });

  it('handles Powerlevel10k zsh prompt with RPROMPT without inflating content width', () => {
    const prompt = ' ~  ';
    const input = 'git status';
    const rprompt = ' ✔';
    const pad = ' '.repeat(60);
    const line = makeLine(`${prompt}${input}${pad}${rprompt}`, 100);
    const curCol = prompt.length + input.length;

    const action = computePromptCutAction(line, 12, curCol, {
      start: { x: prompt.length + 4, y: 12 },
      end: { x: curCol + 10, y: 12 },
    });

    expect(action).not.toBeNull();
    expect(action!.cutText).toBe('status');
    const result = applyEditSeq(input, input.length, action!.seq);
    expect(result.text).toBe('git ');
  });

  it('returns null on dim placeholder text when prompt is empty', () => {
    const line = makeLine('› Ask Codex to do anything', 100, 2);
    const action = computePromptCutAction(line, 10, 2, {
      start: { x: 2, y: 10 },
      end: { x: 11, y: 10 },
    });
    expect(action).toBeNull();
  });

  it('returns null for multi-line or off-cursor selections (degrades safely to copy-only)', () => {
    const line = makeLine(`> ${agyInput}`, 107);
    const endCol = colOfCharIndex('> ', agyInput, Array.from(agyInput).length);

    expect(
      computePromptCutAction(line, 23, endCol, {
        start: { x: 2, y: 20 },
        end: { x: 10, y: 20 },
      }),
    ).toBeNull();

    expect(
      computePromptCutAction(line, 23, endCol, {
        start: { x: 2, y: 22 },
        end: { x: 10, y: 23 },
      }),
    ).toBeNull();
  });
});

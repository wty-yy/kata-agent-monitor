import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  normalizePasteForTmux,
  sanitizePasteText,
  shouldUseAtomicPaste,
} from '@agent-monitor/shared';
import { LocalTmuxDriver } from '../drivers/local-tmux.js';
import { buildRemotePasteCommand, SshTmuxDriver } from '../drivers/ssh-tmux.js';
import { chunkUtf8Buffer, delay } from '../drivers/tmux-parser.js';

const execFileAsync = promisify(execFile);

async function waitForFileContent(
  filePath: string,
  predicate: (buf: Buffer) => boolean,
  timeoutMs = 5000
): Promise<Buffer> {
  const deadline = Date.now() + timeoutMs;
  let last = Buffer.alloc(0);
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      last = fs.readFileSync(filePath);
      if (predicate(last)) return last;
    }
    await delay(25);
  }
  return last;
}

describe('Two-tier atomic paste classifier, UTF-8 chunking & tmux paste-buffer', () => {
  it('classifies Tier-1 interactive inputs vs Tier-2 atomic paste payloads accurately', () => {
    // Empty & short interactive typing -> Tier 1
    expect(shouldUseAtomicPaste('')).toBe(false);
    expect(shouldUseAtomicPaste('a')).toBe(false);
    expect(shouldUseAtomicPaste('hello world')).toBe(false);
    expect(shouldUseAtomicPaste('你')).toBe(false);
    expect(shouldUseAtomicPaste('你好')).toBe(false);
    expect(shouldUseAtomicPaste('帮我检查一下配置文件')).toBe(false);

    // Exact non-ASCII threshold: 12 stays Tier 1, 13 routes to Tier 2
    expect(shouldUseAtomicPaste('一二三四五六七八九十甲乙')).toBe(false);
    expect(shouldUseAtomicPaste('一二三四五六七八九十甲乙丙')).toBe(true);

    // Surrogate-pair emoji counted as 1 Unicode code point (4 UTF-8 bytes)
    expect(shouldUseAtomicPaste('🚀'.repeat(12))).toBe(false);
    expect(shouldUseAtomicPaste('🚀'.repeat(13))).toBe(true);

    // Exact UTF-8 byte threshold: 64B stays Tier 1, 65B routes to Tier 2
    expect(shouldUseAtomicPaste('a'.repeat(64))).toBe(false);
    expect(shouldUseAtomicPaste('a'.repeat(65))).toBe(true);

    // Multiline payloads -> Tier 2
    expect(shouldUseAtomicPaste('a\nb')).toBe(true);
    expect(shouldUseAtomicPaste('line1\r\nline2')).toBe(true);
    expect(shouldUseAtomicPaste('line1\rline2')).toBe(true);
    expect(shouldUseAtomicPaste('\rline2')).toBe(true);
    expect(shouldUseAtomicPaste('function f() {\n\treturn 1;\n}')).toBe(true);

    // Enter, repeated Enter, trailing Enter on short command, and Ctrl+J stay Tier 1
    expect(shouldUseAtomicPaste('\r')).toBe(false);
    expect(shouldUseAtomicPaste('\r\r')).toBe(false);
    expect(shouldUseAtomicPaste('ls\r')).toBe(false);
    expect(shouldUseAtomicPaste('\n')).toBe(false);

    // Control keys, ESC/ANSI sequences, SGR mouse bursts, and already-bracketed pastes MUST stay Tier 1
    expect(shouldUseAtomicPaste('\x1b')).toBe(false);
    expect(shouldUseAtomicPaste('\x03')).toBe(false);
    expect(shouldUseAtomicPaste('\x7f')).toBe(false);
    expect(shouldUseAtomicPaste('\x1b[A')).toBe(false);
    expect(shouldUseAtomicPaste('\x1b[<64;10;5M'.repeat(12))).toBe(false);
    expect(shouldUseAtomicPaste(`\x1b[200~${'你好世界'.repeat(10)}\x1b[201~`)).toBe(false);

    // allowBareLineBreak mode (used by HTTP sendText where submit Enter is separate)
    expect(shouldUseAtomicPaste('\n', { allowBareLineBreak: true })).toBe(true);
    expect(shouldUseAtomicPaste('\r', { allowBareLineBreak: true })).toBe(true);
    expect(shouldUseAtomicPaste('ls\r', { allowBareLineBreak: true })).toBe(true);
    expect(shouldUseAtomicPaste('echo hi', { allowBareLineBreak: true })).toBe(false);
    expect(shouldUseAtomicPaste('a'.repeat(65), { allowBareLineBreak: true })).toBe(true);
  });

  it('sanitizes embedded bracketed-paste markers and normalizes line breaks for tmux', () => {
    expect(sanitizePasteText('safe \x1b[201~injected\x1b[200~ text')).toBe('safe injected text');
    // Handles nested marker injection attempts
    expect(sanitizePasteText('a\x1b[\x1b[201~201~b')).toBe('ab');
    expect(normalizePasteForTmux('line1\r\nline2\rline3\nline4\x1b[201~')).toBe(
      'line1\nline2\nline3\nline4'
    );
  });

  it('chunks UTF-8 buffers without splitting 2/3/4-byte characters and makes forward progress on invalid bytes', () => {
    const decoder = new TextDecoder('utf-8', { fatal: true });

    expect(chunkUtf8Buffer(Buffer.alloc(0), 8)).toEqual([]);

    // 2-byte (é), 3-byte (中), and 4-byte (🚀) characters straddling every possible offset
    const samples = [
      'a'.repeat(2047) + '中文测试' + '🚀'.repeat(20) + 'é'.repeat(30),
      '中'.repeat(1200),
      '🚀'.repeat(800),
      'a🚀b中cé'.repeat(400),
    ];

    for (const sample of samples) {
      const buf = Buffer.from(sample, 'utf8');
      for (const limit of [4, 5, 7, 16, 2048]) {
        const chunks = chunkUtf8Buffer(buf, limit);
        expect(chunks.length).toBeGreaterThan(0);
        for (const chunk of chunks) {
          expect(chunk.length).toBeGreaterThan(0);
          expect(chunk.length).toBeLessThanOrEqual(limit);
          // Fatal UTF-8 decode proves zero split multi-byte characters (zero U+FFFD)
          expect(() => decoder.decode(chunk)).not.toThrow();
        }
        expect(Buffer.concat(chunks).equals(buf)).toBe(true);
      }
    }

    // Invalid high bytes (all continuation bytes + overlong sequence) must still make forward progress
    const invalidAllCont = Buffer.alloc(17, 0x80);
    const invalidChunks = chunkUtf8Buffer(invalidAllCont, 4);
    expect(invalidChunks.every((c) => c.length > 0 && c.length <= 4)).toBe(true);
    expect(Buffer.concat(invalidChunks).equals(invalidAllCont)).toBe(true);

    const overlong = Buffer.from([0x41, 0xf0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x42]);
    const overlongChunks = chunkUtf8Buffer(overlong, 4);
    expect(overlongChunks.every((c) => c.length > 0 && c.length <= 4)).toBe(true);
    expect(Buffer.concat(overlongChunks).equals(overlong)).toBe(true);
  });

  it('generates 1-RTT SSH atomic paste & paste+capture commands with cleanup and no -r flag', () => {
    const cmd = buildRemotePasteCommand('%12', '_am_buf_test01');
    expect(cmd).toContain("tmux load-buffer -b '_am_buf_test01' -");
    expect(cmd).toContain("tmux paste-buffer -d -p -b '_am_buf_test01' -t '%12'");
    expect(cmd).not.toContain('paste-buffer -r');
    expect(cmd).not.toContain(' -r ');
    expect(cmd).toContain("tmux delete-buffer -b '_am_buf_test01'");
    expect(() => buildRemotePasteCommand('%12; id', '_am_buf_x')).toThrow();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ssh-cmd-'));
    try {
      const sshDriver = new SshTmuxDriver({
        hostId: 'remote-test',
        sshHost: 'example-host',
        controlDir: tmpDir,
      });
      const combined = sshDriver.buildPasteAndCaptureCommand('%12', '_am_buf_test01', 200, '<<<SEP>>>');
      expect(combined).toContain("tmux load-buffer -b '_am_buf_test01' -");
      expect(combined).toContain("tmux paste-buffer -d -p -b '_am_buf_test01' -t '%12'");
      expect(combined).toContain('&& sleep 0.03 &&');
      expect(combined).toContain('tmux display-message -p -t');
      expect(combined).toContain('tmux capture-pane -e -p -t');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('delivers atomic bracketed paste (ON & OFF) + UTF-8 safe raw input on an isolated tmux socket', async () => {
    const socketName = `_am_paste_sock_${crypto.randomBytes(4).toString('hex')}`;
    const driver = new LocalTmuxDriver({ socketName });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-paste-e2e-'));

    const readerScript = path.join(tmpDir, 'raw_reader.py');
    fs.writeFileSync(
      readerScript,
      [
        'import os, select, sys, termios, time, tty',
        'out_path, ready_path, bp_mode = sys.argv[1], sys.argv[2], sys.argv[3]',
        'fd = sys.stdin.fileno()',
        'old = termios.tcgetattr(fd)',
        'try:',
        '  tty.setraw(fd)',
        '  if bp_mode == "on":',
        '    os.write(sys.stdout.fileno(), b"\\x1b[?2004h")',
        '  open(ready_path, "wb").write(b"READY")',
        '  buf = bytearray()',
        '  deadline = time.time() + 6.0',
        '  last_rx = None',
        '  while time.time() < deadline:',
        '    r, _, _ = select.select([fd], [], [], 0.05)',
        '    if r:',
        '      chunk = os.read(fd, 65536)',
        '      if not chunk: break',
        '      buf.extend(chunk)',
        '      last_rx = time.time()',
        '      with open(out_path, "wb") as f: f.write(buf)',
        '    elif last_rx is not None and time.time() - last_rx > 0.35:',
        '      break',
        'finally:',
        '  termios.tcsetattr(fd, termios.TCSADRAIN, old)',
      ].join('\n'),
      'utf8'
    );

    const payload =
      '第一行中文测试 + English mixed\r\n' +
      'const msg = "embedded \x1b[201~attack\x1b[200~ marker";\r' +
      '第三行代码缩进:\n\tfor (let i = 0; i < 10; i++) console.log("🚀你好世界", i);\n' +
      '长文本填充：' +
      '中文内容ABC123🚀'.repeat(120);

    const expectedInner = normalizePasteForTmux(payload).replace(/\n/g, '\r');

    try {
      // 1. Bracketed paste ON: wraps in \x1b[200~...\x1b[201~, CRLF -> single CR, embedded 201~ stripped
      const bpOnOut = path.join(tmpDir, 'bp_on.bin');
      const bpOnReady = path.join(tmpDir, 'bp_on.ready');
      const sessOn = `_am_bp_on_${crypto.randomBytes(3).toString('hex')}`;
      await execFileAsync('tmux', [
        '-L',
        socketName,
        'new-session',
        '-d',
        '-s',
        sessOn,
        '-x',
        '120',
        '-y',
        '32',
        `python3 '${readerScript}' '${bpOnOut}' '${bpOnReady}' on`,
      ]);
      const readyOn = await waitForFileContent(bpOnReady, (b) => b.length >= 5);
      expect(readyOn.toString('utf8')).toBe('READY');
      await delay(50);

      const paneOn = (await driver.listPanes()).find((p) => p.sessionName === sessOn)!;
      expect(paneOn).toBeDefined();

      await driver.pasteText(paneOn.paneId, payload);
      const expectedOnBuf = Buffer.from(`\x1b[200~${expectedInner}\x1b[201~`, 'utf8');
      const receivedOn = await waitForFileContent(bpOnOut, (b) => b.length >= expectedOnBuf.length);
      expect(receivedOn.toString('utf8')).toBe(expectedOnBuf.toString('utf8'));
      expect(receivedOn.toString('utf8')).not.toContain('\r\r');

      // Ensure 0 leaked _am_buf_* buffers remain on the tmux server
      const listBufs = await execFileAsync('tmux', ['-L', socketName, 'list-buffers'])
        .then((r) => r.stdout)
        .catch(() => '');
      expect(listBufs).not.toContain('_am_buf_');

      // 2. Bracketed paste OFF: delivers exact inner text unwrapped (no \x1b[200~ / \x1b[201~)
      const bpOffOut = path.join(tmpDir, 'bp_off.bin');
      const bpOffReady = path.join(tmpDir, 'bp_off.ready');
      const sessOff = `_am_bp_off_${crypto.randomBytes(3).toString('hex')}`;
      await execFileAsync('tmux', [
        '-L',
        socketName,
        'new-session',
        '-d',
        '-s',
        sessOff,
        '-x',
        '120',
        '-y',
        '32',
        `python3 '${readerScript}' '${bpOffOut}' '${bpOffReady}' off`,
      ]);
      const readyOff = await waitForFileContent(bpOffReady, (b) => b.length >= 5);
      expect(readyOff.toString('utf8')).toBe('READY');
      await delay(50);

      const paneOff = (await driver.listPanes()).find((p) => p.sessionName === sessOff)!;
      expect(paneOff).toBeDefined();

      await driver.pasteText(paneOff.paneId, payload);
      const expectedOffBuf = Buffer.from(expectedInner, 'utf8');
      const receivedOff = await waitForFileContent(bpOffOut, (b) => b.length >= expectedOffBuf.length);
      expect(receivedOff.toString('utf8')).toBe(expectedOffBuf.toString('utf8'));
      expect(receivedOff.toString('utf8')).not.toContain('\x1b[200~');
      expect(receivedOff.toString('utf8')).not.toContain('\x1b[201~');

      // 3. sendRawInput UTF-8 boundary test (>2048 bytes with 3-byte CJK straddling byte 2048)
      const rawOut = path.join(tmpDir, 'raw_utf8.bin');
      const rawReady = path.join(tmpDir, 'raw_utf8.ready');
      const sessRaw = `_am_raw_${crypto.randomBytes(3).toString('hex')}`;
      await execFileAsync('tmux', [
        '-L',
        socketName,
        'new-session',
        '-d',
        '-s',
        sessRaw,
        '-x',
        '120',
        '-y',
        '32',
        `python3 '${readerScript}' '${rawOut}' '${rawReady}' off`,
      ]);
      const readyRaw = await waitForFileContent(rawReady, (b) => b.length >= 5);
      expect(readyRaw.toString('utf8')).toBe('READY');
      await delay(50);

      const paneRaw = (await driver.listPanes()).find((p) => p.sessionName === sessRaw)!;
      const boundaryPayload = 'a'.repeat(2047) + '中文边界测试🚀END';
      await driver.sendRawInput(paneRaw.paneId, boundaryPayload);
      const expectedRawBuf = Buffer.from(boundaryPayload, 'utf8');
      const receivedRaw = await waitForFileContent(rawOut, (b) => b.length >= expectedRawBuf.length);
      expect(receivedRaw.toString('utf8')).toBe(boundaryPayload);
      expect(receivedRaw.toString('utf8')).not.toContain('\ufffd');
    } finally {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']).catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

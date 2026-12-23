import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LocalTmuxDriver } from '../drivers/local-tmux.js';
import {
  delay,
  isTmuxNoServerError,
  parseTmuxListPanes,
  shellQuote,
  validateTmuxPaneId,
} from '../drivers/tmux-parser.js';
import { detectAgent, extractConversationId } from '../enrichment/agent-detector.js';
import { buildWebhookBody, isFeishuWebhookUrl } from '../webhook.js';

const execFileAsync = promisify(execFile);

describe('Tmux parser, agent detector, webhook formatter & LocalTmuxDriver smoke test', () => {
  it('parses tab-separated tmux list-panes output cleanly and filters out _am_pty_* grouped sessions', () => {
    const sample = [
      '$1\tdemo\t1\t@1\t1\tagy-win\t1\t%8\t0\t160\t45\t1\t0\tagy\tagy2 --conversation=7673109b-6d9f-491a-9274-8e7ea16f70f9\t/home/dev/work\t12345',
      '$99\t_am_pty_b9819a203a05\t1\t@1\t1\tagy-win\t1\t%8\t0\t160\t45\t1\t0\tagy\tagy2 --conversation=7673109b-6d9f-491a-9274-8e7ea16f70f9\t/home/dev/work\t12345',
      '$2\tdev\t0\t@2\t2\tshell\t0\t%9\t1\t80\t24\t0\t0\tzsh\tdev@host:~\t/home/dev\t12346',
    ].join('\n');

    const panes = parseTmuxListPanes(sample);
    expect(panes).toHaveLength(2);
    expect(panes.some((p) => p.sessionName.startsWith('_am_pty_'))).toBe(false);
    expect(panes[0]).toMatchObject({
      sessionId: '$1',
      sessionName: 'demo',
      sessionAttached: true,
      windowIndex: 1,
      paneId: '%8',
      width: 160,
      height: 45,
      currentCommand: 'agy',
      pid: 12345,
    });

    const detected = detectAgent(panes[0], false);
    expect(detected).toEqual({
      isAgent: true,
      agentKind: 'agy2',
      conversationId: '7673109b-6d9f-491a-9274-8e7ea16f70f9',
    });

    expect(extractConversationId('agy --conversation=0e1e6a34-bdbd-43ff-9572-cd09070057fc')).toBe(
      '0e1e6a34-bdbd-43ff-9572-cd09070057fc'
    );
  });

  it('shell-quotes arguments safely and validates tmux pane IDs', () => {
    expect(shellQuote("hello 'world'; rm -rf /")).toBe("'hello '\\''world'\\''; rm -rf /'");
    expect(() => validateTmuxPaneId('%42')).not.toThrow();
    expect(() => validateTmuxPaneId('%42; id')).toThrow();
    expect(isTmuxNoServerError('no server running on /tmp/tmux-1000/default')).toBe(true);
    expect(isTmuxNoServerError('Permission denied (publickey)')).toBe(false);
  });

  it('formats Feishu vs standard webhook payloads automatically', () => {
    const feishuUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/abc123';
    expect(isFeishuWebhookUrl(feishuUrl)).toBe(true);

    const feishuBody = buildWebhookBody(feishuUrl, {
      event: 'needs_attention',
      host: '本机',
      target: 'demo:1.0',
      title: 'Deploy Agent',
      status: 'needs_attention',
      preview: 'Do you want to proceed? [Y/n]',
      timestamp: 1000,
    });
    expect(feishuBody.msg_type).toBe('text');
    expect((feishuBody.content as { text: string }).text).toContain('需要确认');

    const genericBody = buildWebhookBody('https://example.com/hook', {
      event: 'completed',
      host: '本机',
      target: 'demo:1.0',
      title: 'Build',
      status: 'completed',
      preview: 'Done',
      timestamp: 2000,
    });
    expect(genericBody).toEqual({
      event: 'completed',
      host: '本机',
      target: 'demo:1.0',
      title: 'Build',
      status: 'completed',
      preview: 'Done',
      timestamp: 2000,
    });
  });

  it('runs live read-only LocalTmuxDriver smoke test (listPanes + capturePane)', async () => {
    const driver = new LocalTmuxDriver();
    const panes = await driver.listPanes();
    const status = driver.getStatus();

    expect(status.connectionState).toBe('connected');
    expect(Array.isArray(panes)).toBe(true);
    expect(status.lastSeenAt).not.toBeNull();

    if (panes.length > 0) {
      const first = panes[0];
      expect(first.paneId).toMatch(/^%\d+$/);
      const captured = await driver.capturePane(first.paneId, 40);
      expect(typeof captured.ansi).toBe('string');
      expect(typeof captured.plain).toBe('string');
    }
  });

  it('runs disposable tmux smoke test for capturePaneFrame & sendRawInput with sibling isolation', async () => {
    const socketName = `_am_unit_sock_${crypto.randomBytes(4).toString('hex')}`;
    const driver = new LocalTmuxDriver({ socketName });
    const sessionName = `_am_unit_${crypto.randomBytes(4).toString('hex')}`;

    try {
      // Create isolated disposable 2-pane session on a dedicated tmux server socket (never touches default server!)
      await execFileAsync('tmux', ['-L', socketName, 'new-session', '-d', '-s', sessionName, '-x', '100', '-y', '28', 'sh']);
      await execFileAsync('tmux', ['-L', socketName, 'split-window', '-h', '-t', sessionName, 'sh']);

      const panes = (await driver.listPanes()).filter((p) => p.sessionName === sessionName);
      expect(panes).toHaveLength(2);
      const [paneA, paneB] = panes;

      // Seed distinct markers into pane A and pane B via sendRawInput
      await driver.sendRawInput(paneA.paneId, 'echo PANE_A_ISOLATED_MARKER\r');
      await driver.sendRawInput(paneB.paneId, 'echo PANE_B_TARGET_MARKER\r');
      await delay(300);

      const frameA = await driver.capturePaneFrame(paneA.paneId, 0);
      const frameB = await driver.capturePaneFrame(paneB.paneId, 100);

      expect(frameA.width).toBeGreaterThanOrEqual(20);
      expect(frameA.height).toBeGreaterThanOrEqual(5);
      expect(frameA.historyAnsi).toBe('');
      expect(frameA.screenAnsi).toContain('PANE_A_ISOLATED_MARKER');
      expect(frameA.screenAnsi).not.toContain('PANE_B_TARGET_MARKER');

      expect(frameB.width).toBeGreaterThanOrEqual(20);
      expect(frameB.height).toBeGreaterThanOrEqual(5);
      expect(frameB.cursorX).toBeGreaterThanOrEqual(0);
      expect(frameB.cursorY).toBeGreaterThanOrEqual(0);
      expect(frameB.screenAnsi).toContain('PANE_B_TARGET_MARKER');
      expect(frameB.screenAnsi).not.toContain('PANE_A_ISOLATED_MARKER');
    } finally {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']).catch(() => {});
    }
  });

  it('supports idempotent setPaneZoom & sibling zoom handoff safely on an isolated tmux socket', async () => {
    const socketName = `_am_zoom_sock_${crypto.randomBytes(4).toString('hex')}`;
    const driver = new LocalTmuxDriver({ socketName });
    const sessionName = `_am_zoom_test_${crypto.randomBytes(4).toString('hex')}`;

    try {
      // Single-pane window first: setPaneZoom(true) must be a safe no-op
      await execFileAsync('tmux', ['-L', socketName, 'new-session', '-d', '-s', sessionName, '-x', '120', '-y', '32', 'sh']);
      const singlePanes = (await driver.listPanes()).filter((p) => p.sessionName === sessionName);
      expect(singlePanes).toHaveLength(1);
      const fullWidth = singlePanes[0].width;
      expect(await driver.setPaneZoom(singlePanes[0].paneId, true)).toEqual({
        changed: false,
        zoomed: false,
      });

      // Split into 3 panes (horizontal + vertical) to cover multi-pane sibling handoff safely
      await execFileAsync('tmux', ['-L', socketName, 'split-window', '-h', '-t', sessionName, 'sh']);
      await execFileAsync('tmux', ['-L', socketName, 'split-window', '-v', '-t', sessionName, 'sh']);
      const splitPanes = (await driver.listPanes())
        .filter((p) => p.sessionName === sessionName)
        .sort((a, b) => a.paneIndex - b.paneIndex);
      expect(splitPanes).toHaveLength(3);
      const [paneA, , paneC] = splitPanes;
      expect(paneA.windowPaneCount).toBe(3);
      expect(paneA.windowZoomed).toBe(false);
      expect(paneA.width).toBeLessThan(fullWidth);

      // 1. Zoom paneA
      expect(await driver.setPaneZoom(paneA.paneId, true)).toEqual({ changed: true, zoomed: true });
      const afterZoomA = (await driver.listPanes()).filter((p) => p.sessionName === sessionName);
      const stateA1 = afterZoomA.find((p) => p.paneId === paneA.paneId)!;
      expect(stateA1.windowZoomed).toBe(true);
      expect(stateA1.active).toBe(true);
      expect(stateA1.width).toBe(fullWidth);

      // 2. Idempotent re-zoom paneA -> changed: false
      expect(await driver.setPaneZoom(paneA.paneId, true)).toEqual({ changed: false, zoomed: true });

      // 3. Switch active zoom directly to hidden sibling paneC safely
      expect(await driver.setPaneZoom(paneC.paneId, true)).toEqual({ changed: true, zoomed: true });
      const afterZoomC = (await driver.listPanes()).filter((p) => p.sessionName === sessionName);
      const stateC1 = afterZoomC.find((p) => p.paneId === paneC.paneId)!;
      expect(stateC1.windowZoomed).toBe(true);
      expect(stateC1.active).toBe(true);
      expect(stateC1.width).toBe(fullWidth);

      // 4. Unzoom paneC -> restores 3-pane split safely via window target
      expect(await driver.setPaneZoom(paneC.paneId, false)).toEqual({ changed: true, zoomed: false });
      const afterUnzoom = (await driver.listPanes()).filter((p) => p.sessionName === sessionName);
      expect(afterUnzoom.every((p) => p.windowZoomed === false && p.width < fullWidth)).toBe(true);

      // 5. Idempotent unzoom -> changed: false
      expect(await driver.setPaneZoom(paneC.paneId, false)).toEqual({ changed: false, zoomed: false });
    } finally {
      await execFileAsync('tmux', ['-L', socketName, 'kill-server']).catch(() => {});
    }
  });
});

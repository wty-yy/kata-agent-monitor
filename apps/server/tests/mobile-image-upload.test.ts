import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth.js';
import { AppDatabase } from '../src/db.js';
import type { HostDriver, PasteImageResult, RawTmuxPane } from '../src/drivers/types.js';
import { MonitorEngine } from '../src/engine/monitor.js';
import { createServer } from '../src/server.js';
import {
  isLikelyImageFile,
  normalizeNativeImageMime,
} from '../../web/src/utils/terminal-clipboard.js';

// 1x1 transparent PNG
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('mobile image upload helpers', () => {
  it('detects image files from MIME type or mobile fallback filename extensions', () => {
    expect(isLikelyImageFile(new Blob(['abc'], { type: 'image/png' }))).toBe(true);
    expect(isLikelyImageFile(new Blob(['abc'], { type: 'image/heic' }))).toBe(true);
    expect(isLikelyImageFile(new Blob(['abc'], { type: 'text/plain' }))).toBe(false);

    const noMimeJpg = Object.assign(new Blob(['abc'], { type: '' }), { name: 'IMG_1024.JPG' });
    const noMimeHeic = Object.assign(new Blob(['abc'], { type: '' }), { name: 'photo.heic' });
    const noMimePdf = Object.assign(new Blob(['abc'], { type: '' }), { name: 'report.pdf' });
    expect(isLikelyImageFile(noMimeJpg)).toBe(true);
    expect(isLikelyImageFile(noMimeHeic)).toBe(true);
    expect(isLikelyImageFile(noMimePdf)).toBe(false);
  });

  it('normalizes supported image MIME types and flags mobile HEIC/AVIF for Canvas transcoding', () => {
    expect(normalizeNativeImageMime('image/png')).toBe('image/png');
    expect(normalizeNativeImageMime('image/JPEG')).toBe('image/jpeg');
    expect(normalizeNativeImageMime('image/jpg')).toBe('image/jpeg');
    expect(normalizeNativeImageMime('image/pjpeg')).toBe('image/jpeg');
    expect(normalizeNativeImageMime('image/webp')).toBe('image/webp');
    expect(normalizeNativeImageMime('image/gif')).toBe('image/gif');
    expect(normalizeNativeImageMime('image/heic')).toBeNull();
    expect(normalizeNativeImageMime('image/heif')).toBeNull();
    expect(normalizeNativeImageMime('image/avif')).toBeNull();
    expect(normalizeNativeImageMime('')).toBeNull();
  });
});

describe('pane & feishu image upload API routes', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts uploaded images on /api/panes/:paneKey/paste-image and rejects invalid MIME types', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-upload-test-'));
    dirs.push(dir);
    const db = new AppDatabase({ dataDir: dir });
    const pasted: Array<{ paneId: string; mimeType: string; size: number }> = [];

    const fakePane: RawTmuxPane = {
      sessionId: '$0',
      sessionName: 'demo',
      sessionAttached: true,
      windowId: '@0',
      windowIndex: 1,
      windowName: 'agy',
      windowActive: true,
      paneId: '%7',
      paneIndex: 1,
      width: 120,
      height: 40,
      active: true,
      dead: false,
      currentCommand: 'agy',
      paneTitle: 'agy',
      currentPath: '/tmp',
      pid: 1234,
    };

    const fakeDriver: HostDriver = {
      hostId: 'local',
      isLocal: true,
      getStatus: () => ({
        connectionState: 'connected',
        latencyMs: 1,
        lastSeenAt: Date.now(),
        errorMessage: null,
      }),
      listPanes: async () => [fakePane],
      capturePane: async () => ({ ansi: '> \n', plain: '> \n' }),
      sendText: async () => {},
      sendKey: async () => {},
      pasteImage: async (paneId: string, bytes: Buffer, mimeType: string): Promise<PasteImageResult> => {
        pasted.push({ paneId, mimeType, size: bytes.length });
        return { mode: 'path', path: '/tmp/am-paste/fake.png' };
      },
      newWindow: async () => {},
      killPane: async () => {},
      reconnect: async () => {},
      dispose: async () => {},
    };

    const monitor = new MonitorEngine({ db, localDriver: fakeDriver });
    await monitor.pollHost('local');
    const auth = new AuthService({ dataDir: dir, envPassword: 'test-password' });
    const { app, cleanupWs } = await createServer({
      monitor,
      auth,
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'test-password',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'nonexistent-web-dist'),
      },
    });

    try {
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'test-password' },
      });
      expect(loginRes.statusCode).toBe(200);
      const cookie = String(loginRes.headers['set-cookie']).split(';')[0];

      const okRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent('local::%7')}/paste-image`,
        headers: { cookie },
        payload: { mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({ ok: true, mode: 'path', path: '/tmp/am-paste/fake.png' });
      expect(pasted).toHaveLength(1);
      expect(pasted[0]).toEqual({
        paneId: '%7',
        mimeType: 'image/png',
        size: Buffer.from(TINY_PNG_BASE64, 'base64').length,
      });

      const badMimeRes = await app.inject({
        method: 'POST',
        url: `/api/panes/${encodeURIComponent('local::%7')}/paste-image`,
        headers: { cookie },
        payload: { mimeType: 'image/heic', dataBase64: TINY_PNG_BASE64 },
      });
      expect(badMimeRes.statusCode).toBe(400);

      // Feishu upload route rejects non-feishu pane keys cleanly with 404
      const nonFeishuRes = await app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encodeURIComponent('local::%7')}/upload-image`,
        headers: { cookie },
        payload: { mimeType: 'image/png', dataBase64: TINY_PNG_BASE64 },
      });
      expect(nonFeishuRes.statusCode).toBe(404);
    } finally {
      cleanupWs();
      await app.close();
      await monitor.stop();
      db.close();
    }
  });
});

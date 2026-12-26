import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  AGY_VARIANT_NAME_RE,
  ALLOWED_TMUX_KEYS,
  parseScopedTmuxWindowId,
  type MonitorSnapshot,
  type PaneReplyResponse,
} from '@agent-monitor/shared';
import type { AuthService } from '../auth.js';
import { checkAndSetEtag, weakEtagFromText } from '../compression.js';
import { AgySwitchError } from '../drivers/agy-switch.js';
import { FeishuLocalBridgeError } from '../enrichment/feishu-agent.js';
import type { MonitorEngine } from '../engine/monitor.js';

const loginSchema = z.object({
  password: z.string().min(1, 'Password is required').max(512),
});

const createHostSchema = z.object({
  name: z.string().trim().min(1, 'Host name is required').max(80),
  sshHost: z.string().trim().min(1, 'SSH host is required').max(255),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshUser: z.string().trim().max(128).optional(),
});

const updateHostSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  sshHost: z.string().trim().min(1).max(255).optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshUser: z.string().trim().max(128).optional(),
  enabled: z.boolean().optional(),
  order: z.number().int().min(1).max(10000).optional(),
});

const sendMessageSchema = z.object({
  text: z.string().max(100_000),
  submit: z.boolean().optional().default(true),
});

const sendKeySchema = z.object({
  key: z.string().refine((k) => ALLOWED_TMUX_KEYS.has(k), 'Unsupported tmux key'),
});

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
]);

const pasteImageSchema = z.object({
  mimeType: z.string().refine((m) => ALLOWED_IMAGE_MIMES.has(m), 'Unsupported image MIME type'),
  dataBase64: z.string().min(1, 'Image data is required').max(34 * 1024 * 1024),
});

const setReadSchema = z.object({
  unread: z.boolean(),
});

const setPinSchema = z.object({
  pinned: z.boolean(),
});

const setArchiveSchema = z.object({
  archived: z.boolean(),
});

const archiveStaleSchema = z.object({
  olderThanDays: z.number().int().min(0).max(365),
  sourceKind: z.enum(['tmux', 'feishu', 'kitty', 'standalone', 'antigravity_app']).optional(),
  hostId: z.string().trim().min(1).optional(),
});

const updatePaneMetaSchema = z.object({
  customAlias: z.string().max(120).nullable(),
});

const killPaneSchema = z.object({
  confirm: z.literal(true),
});

const switchAgySchema = z.object({
  target: z
    .string()
    .trim()
    .regex(AGY_VARIANT_NAME_RE, 'Invalid target agy variant (expected agy, agy2, agy3, ...)'),
  force: z.boolean().optional().default(false),
  allowNewSession: z.boolean().optional().default(false),
});

const zoomPaneSchema = z
  .object({
    zoomed: z.boolean().optional(),
  })
  .optional()
  .default({});

const resizePaneSchema = z.object({
  cols: z.number().int().min(30).max(400),
  rows: z.number().int().min(10).max(160),
  restoreWindowSize: z.enum(['latest', 'largest', 'smallest', 'manual', 'unset']).optional(),
});

const markAllReadSchema = z
  .object({
    hostId: z.string().trim().min(1).optional(),
  })
  .optional()
  .default({});

const newWindowSchema = z
  .object({
    hostId: z.string().trim().min(1),
    sessionName: z.string().trim().min(1).max(128),
    mode: z.enum(['window', 'pane']).optional(),
    windowId: z.string().trim().regex(/^@\d+$/, 'Invalid tmux window id').optional(),
    windowIndex: z.number().int().min(0).max(10_000).optional(),
    windowName: z.string().trim().max(128).optional(),
    cwd: z.string().trim().max(1024).optional(),
    command: z.string().trim().max(2048).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.mode === 'pane' && !data.windowId && data.windowIndex === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['windowId'],
        message: 'windowId or windowIndex is required when mode is pane',
      });
    }
    for (const [field, val] of [
      ['sessionName', data.sessionName],
      ['windowName', data.windowName],
      ['cwd', data.cwd],
      ['command', data.command],
    ] as const) {
      if (val && /[\0\r\n]/.test(val)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} contains invalid control characters`,
        });
      }
    }
  });

const renameSessionSchema = z.object({
  hostId: z.string().trim().min(1),
  sessionName: z.string().trim().min(1).max(128),
  newSessionName: z.string().trim().min(1).max(128),
});

const movePaneSchema = z
  .object({
    sourcePaneKey: z.string().trim().min(1, 'sourcePaneKey is required').max(256),
    targetHostId: z.string().trim().min(1, 'targetHostId is required').max(128),
    targetSessionName: z.string().trim().min(1, 'targetSessionName is required').max(128),
    targetWindowId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine(
        (val) => /^@\d+$/.test(val) || parseScopedTmuxWindowId(val) !== null,
        'Invalid tmux window id'
      )
      .optional(),
  })
  .superRefine((data, ctx) => {
    for (const [field, val] of [
      ['sourcePaneKey', data.sourcePaneKey],
      ['targetHostId', data.targetHostId],
      ['targetSessionName', data.targetSessionName],
      ['targetWindowId', data.targetWindowId],
    ] as const) {
      if (val && /[\0\r\n]/.test(val)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} contains invalid control characters`,
        });
      }
    }
  });

const updateFeishuSessionSchema = z.object({
  workspaceName: z.string().trim().min(1).max(120).optional(),
  modelOverride: z.string().trim().max(120).nullable().optional(),
  accountOverride: z.string().trim().max(60).nullable().optional(),
  autoApproveMode: z.string().trim().max(60).nullable().optional(),
  docAlias: z.string().trim().max(120).optional(),
  resetConversation: z.boolean().optional(),
});

const sendFeishuMessageSchema = z.object({
  text: z.string().trim().min(1, '消息内容不能为空').max(100_000),
  mode: z.enum(['queue', 'steer']).optional(),
});

const feishuCardActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('approval'),
    action: z.enum(['approve', 'cancel']),
    approvalId: z.string().trim().min(1, 'approvalId 不能为空').max(128),
  }),
  z.object({
    kind: z.literal('approval_batch'),
    action: z.enum(['approve_batch', 'cancel_batch']),
    approvalIds: z
      .array(z.string().trim().min(1, 'approvalId 不能为空').max(128))
      .min(1, 'approvalIds 不能为空')
      .max(100),
  }),
  z.object({
    kind: z.literal('goal'),
    action: z.enum(['goal_now', 'goal_pause', 'goal_resume', 'goal_stop']),
    goalId: z.string().trim().min(1, 'goalId 不能为空').max(128),
  }),
  z.object({
    kind: z.literal('queue'),
    action: z.enum(['queue_steer', 'queue_clear', 'queue_remove']),
    itemId: z.string().trim().min(1).max(128).optional(),
  }),
]);

const openFeishuInTmuxSchema = z
  .object({
    sessionName: z.string().trim().min(1).max(128).optional(),
    windowName: z.string().trim().max(128).optional(),
  })
  .optional()
  .default({});

const updateSettingsSchema = z.object({
  webhookUrl: z.string().max(2048).optional(),
  webhookEnabled: z.boolean().optional(),
  webhookEvents: z.array(z.enum(['needs_attention', 'completed'])).optional(),
  pollIntervalMs: z.number().int().min(500).max(60_000).optional(),
  silenceThresholdMs: z.number().int().min(1000).max(300_000).optional(),
  soundEnabled: z.boolean().optional(),
  browserNotificationsEnabled: z.boolean().optional(),
  autoMarkReadDelayMs: z.number().int().min(0).max(30_000).optional(),
  conversationRetentionDays: z.number().int().min(0).max(365).optional(),
});

const testWebhookSchema = z
  .object({
    webhookUrl: z.string().max(2048).optional(),
  })
  .optional()
  .default({});

function sendZodError(reply: FastifyReply, err: z.ZodError): void {
  const msg = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
  void reply.code(400).send({ error: msg || 'Invalid request payload' });
}

export function registerApiRoutes(
  app: FastifyInstance,
  auth: AuthService,
  monitor: MonitorEngine
): void {
  const startedAt = Date.now();

  // ---- Health ----
  app.get('/api/health', async () => ({
    ok: true,
    uptimeMs: Date.now() - startedAt,
    timestamp: Date.now(),
  }));

  // ---- Auth ----
  app.get('/api/auth/status', async (request) => auth.getStatus(request));

  app.post('/api/auth/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }

    const result = auth.authenticateOrInitialize(parsed.data.password);
    if (!result.ok) {
      return reply.code(401).send({ error: '密码错误' });
    }

    auth.setSessionCookie(reply, request);
    return {
      authenticated: true,
      authRequired: true,
      setupRequired: false,
    };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    auth.clearSessionCookie(reply, request);
    return { ok: true };
  });

  // ---- Monitor Snapshot ----
  let cachedStateSnap: MonitorSnapshot | null = null;
  let cachedStateJson = '';
  let cachedStateEtag = '';

  app.get('/api/state', async (request, reply) => {
    const snap = monitor.getSnapshot();
    if (snap !== cachedStateSnap) {
      cachedStateSnap = snap;
      cachedStateJson = JSON.stringify(snap);
      // Compute stable ETag ignoring per-tick `updatedAt`, `lastSeenAt` ticks, and sub-10ms latency jitter
      const stableSignature = JSON.stringify({
        hosts: snap.hosts.map((h) => ({
          ...h,
          lastSeenAt: h.lastSeenAt !== null,
          latencyMs: h.latencyMs !== null ? Math.round(h.latencyMs / 10) : null,
        })),
        trees: snap.trees.map((t) => ({
          hostId: t.host.id,
          sessions: t.sessions,
        })),
        attentionQueue: snap.attentionQueue.map((a) => ({
          paneKey: a.paneKey,
          bucket: a.bucket,
          priorityScore: a.priorityScore,
        })),
      });
      cachedStateEtag = weakEtagFromText(stableSignature);
    }

    if (checkAndSetEtag(request, reply, cachedStateEtag, 'no-cache')) {
      return reply.send();
    }
    return reply.type('application/json; charset=utf-8').send(cachedStateJson);
  });

  // ---- Hosts ----
  app.get('/api/hosts/ssh-config', async () => ({
    candidates: monitor.getSshConfigCandidates(),
  }));

  app.post('/api/hosts', async (request, reply) => {
    const parsed = createHostSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }

    const host = monitor.addHost(parsed.data);
    return reply.code(201).send(host);
  });

  app.patch<{ Params: { hostId: string } }>('/api/hosts/:hostId', async (request, reply) => {
    const { hostId } = request.params;
    if (hostId === 'local') {
      return reply.code(400).send({ error: 'Cannot modify local host' });
    }
    const parsed = updateHostSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }

    const updated = await monitor.updateHost(hostId, parsed.data);
    if (!updated) {
      return reply.code(404).send({ error: 'Host not found' });
    }
    return updated;
  });

  app.delete<{ Params: { hostId: string } }>('/api/hosts/:hostId', async (request, reply) => {
    const { hostId } = request.params;
    if (hostId === 'local') {
      return reply.code(400).send({ error: 'Cannot delete local host' });
    }
    const ok = await monitor.deleteHost(hostId);
    if (!ok) {
      return reply.code(404).send({ error: 'Host not found' });
    }
    return { ok: true };
  });

  app.post<{ Params: { hostId: string } }>('/api/hosts/:hostId/reconnect', async (request, reply) => {
    const { hostId } = request.params;
    const host = await monitor.reconnectHost(hostId);
    if (!host) {
      return reply.code(404).send({ error: 'Host not found' });
    }
    return host;
  });

  app.get<{
    Params: { hostId: string };
    Querystring: { q?: string; limit?: string };
  }>('/api/hosts/:hostId/paths', async (request, reply) => {
    const { hostId } = request.params;
    const rawQuery = typeof request.query?.q === 'string' ? request.query.q : '';
    if (rawQuery.length > 512 || /[\0\r\n]/.test(rawQuery)) {
      return reply.code(400).send({ error: 'Invalid path query' });
    }

    const limitRaw = request.query?.limit;
    let limit: number | undefined;
    if (limitRaw !== undefined && limitRaw !== '') {
      const parsedLimit = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(parsedLimit)) {
        return reply.code(400).send({ error: 'Invalid limit parameter' });
      }
      limit = Math.max(1, Math.min(25, parsedLimit));
    }

    try {
      const result = await monitor.listHostPaths(hostId, rawQuery, limit);
      if (!result) {
        return reply.code(404).send({ error: 'Host not found' });
      }
      reply.header('Cache-Control', 'no-store');
      return result;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get<{
    Params: { hostId: string };
    Querystring: { refresh?: string };
  }>('/api/hosts/:hostId/agy-variants', async (request, reply) => {
    const { hostId } = request.params;
    const rawRefresh = request.query?.refresh;
    const refresh = rawRefresh === '1' || rawRefresh === 'true';

    try {
      const result = await monitor.listHostAgyVariants(hostId, refresh);
      if (!result) {
        return reply.code(404).send({ error: 'Host not found' });
      }
      reply.header('Cache-Control', 'no-store');
      return result;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Panes ----
  app.post('/api/panes/mark-all-read', async (request, reply) => {
    const parsed = markAllReadSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    const updated = monitor.markAllRead(parsed.data.hostId);
    return { ok: true, updated };
  });

  app.post('/api/panes/archive-stale', async (request, reply) => {
    const parsed = archiveStaleSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    const result = monitor.archiveStalePanes(parsed.data);
    return { ok: true, ...result };
  });

  app.get<{ Params: { paneKey: string }; Querystring: { lines?: string } }>(
    '/api/panes/:paneKey/capture',
    async (request, reply) => {
      const { paneKey } = request.params;
      const linesRaw = request.query?.lines;
      const lines = linesRaw !== undefined ? Number.parseInt(linesRaw, 10) : 300;
      const clampedLines = Number.isFinite(lines) ? Math.max(10, Math.min(2000, lines)) : 300;

      try {
        return await monitor.capturePane(paneKey, clampedLines);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Lazy-fetch full latest reply text for a selected pane (paired with compact WS snapshots)
  app.get<{ Params: { paneKey: string } }>(
    '/api/panes/:paneKey/reply',
    async (request, reply) => {
      const pane = monitor.getPane(request.params.paneKey);
      if (!pane) {
        return reply.code(404).send({ error: 'Pane not found' });
      }
      const payload: PaneReplyResponse = {
        paneKey: pane.key,
        latestReply: pane.latestReply,
      };
      const json = JSON.stringify(payload);
      const etag = weakEtagFromText(json);
      if (checkAndSetEtag(request, reply, etag, 'no-cache')) {
        return reply.send();
      }
      return reply.type('application/json; charset=utf-8').send(json);
    }
  );

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/send', async (request, reply) => {
    const parsed = sendMessageSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      await monitor.sendText(request.params.paneKey, parsed.data.text, parsed.data.submit);
      return { ok: true };
    } catch (err) {
      const status = err instanceof FeishuLocalBridgeError ? err.statusCode : 400;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/key', async (request, reply) => {
    const parsed = sendKeySchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      await monitor.sendKey(request.params.paneKey, parsed.data.key);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { paneKey: string } }>(
    '/api/panes/:paneKey/paste-image',
    { bodyLimit: 36 * 1024 * 1024 },
    async (request, reply) => {
      const parsed = pasteImageSchema.safeParse(request.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error);
        return;
      }
      const bytes = Buffer.from(parsed.data.dataBase64, 'base64');
      if (bytes.length === 0 || bytes.length > 24 * 1024 * 1024) {
        return reply.code(400).send({ error: 'Invalid or oversized image payload (max 24 MB)' });
      }
      try {
        const result = await monitor.pasteImage(
          request.params.paneKey,
          bytes,
          parsed.data.mimeType
        );
        return { ok: true, ...result };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/read', async (request, reply) => {
    const parsed = setReadSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    const updated = monitor.setPaneRead(request.params.paneKey, parsed.data.unread);
    if (!updated) {
      return { ok: true, paneKey: request.params.paneKey, unread: parsed.data.unread };
    }
    return updated;
  });

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/pin', async (request, reply) => {
    const parsed = setPinSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    const updated = monitor.setPanePin(request.params.paneKey, parsed.data.pinned);
    if (!updated) {
      return { ok: true, paneKey: request.params.paneKey, pinned: parsed.data.pinned };
    }
    return updated;
  });

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/archive', async (request, reply) => {
    const parsed = setArchiveSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    const updated = monitor.setPaneArchived(request.params.paneKey, parsed.data.archived);
    if (!updated) {
      return { ok: true, paneKey: request.params.paneKey, archived: parsed.data.archived };
    }
    return updated;
  });

  app.patch<{ Params: { paneKey: string } }>('/api/panes/:paneKey/meta', async (request, reply) => {
    const parsed = updatePaneMetaSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    const updated = monitor.updatePaneMeta(request.params.paneKey, parsed.data.customAlias);
    if (!updated) {
      return { ok: true, paneKey: request.params.paneKey, customAlias: parsed.data.customAlias };
    }
    return updated;
  });

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/zoom', async (request, reply) => {
    const parsed = zoomPaneSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      const result = await monitor.toggleZoomPane(request.params.paneKey, parsed.data.zoomed);
      return { ok: true, changed: result.changed, zoomed: result.zoomed };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/resize', async (request, reply) => {
    const parsed = resizePaneSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      const result = await monitor.resizePaneWindow(
        request.params.paneKey,
        parsed.data.cols,
        parsed.data.rows,
        parsed.data.restoreWindowSize
      );
      return { ok: true, ...result };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { paneKey: string } }>('/api/panes/:paneKey/kill', async (request, reply) => {
    const parsed = killPaneSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      await monitor.killPane(request.params.paneKey);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { paneKey: string } }>(
    '/api/panes/:paneKey/switch-agy',
    async (request, reply) => {
      const parsed = switchAgySchema.safeParse(request.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error);
        return;
      }
      try {
        return await monitor.switchPaneAgy(request.params.paneKey, parsed.data);
      } catch (err) {
        if (err instanceof AgySwitchError) {
          return reply.code(err.statusCode).send({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.extra ?? {}),
          });
        }
        return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // ---- Tmux Operations ----
  app.post('/api/tmux/new-window', async (request, reply) => {
    const parsed = newWindowSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      return await monitor.newWindow({
        ...parsed.data,
        mode: parsed.data.mode ?? 'window',
      });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tmux/new-pane', async (request, reply) => {
    const rawBody =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? request.body
        : {};
    const parsed = newWindowSchema.safeParse({ mode: 'pane', ...rawBody });
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      return await monitor.newWindow(parsed.data);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tmux/rename-session', async (request, reply) => {
    const parsed = renameSessionSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      await monitor.renameSession(parsed.data);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/tmux/move-pane', async (request, reply) => {
    const parsed = movePaneSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    try {
      return await monitor.movePane(parsed.data);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Feishu Agent Headless Conversations ----
  app.get<{ Params: { paneKey: string }; Querystring: { maxTurns?: string } }>(
    '/api/feishu/sessions/:paneKey/transcript',
    async (request, reply) => {
      const rawMax = Number.parseInt(request.query?.maxTurns ?? '40', 10);
      const maxTurns = Number.isFinite(rawMax) ? Math.max(5, Math.min(120, rawMax)) : 40;
      try {
        const transcript = await monitor.getFeishuTranscript(request.params.paneKey, maxTurns);
        // Hash content excluding volatile `updatedAt` so polling unchanged chats returns 304 Not Modified
        const contentHashInput = JSON.stringify({
          paneKey: transcript.paneKey,
          conversationId: transcript.conversationId,
          title: transcript.title,
          totalTurns: transcript.totalTurns,
          turns: transcript.turns,
          feishuMeta: transcript.feishuMeta,
        });
        const etag = weakEtagFromText(contentHashInput);
        if (checkAndSetEtag(request, reply, etag, 'no-cache')) {
          return reply.send();
        }
        return reply.type('application/json; charset=utf-8').send(JSON.stringify(transcript));
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.patch<{ Params: { paneKey: string } }>(
    '/api/feishu/sessions/:paneKey',
    async (request, reply) => {
      const parsed = updateFeishuSessionSchema.safeParse(request.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error);
        return;
      }
      try {
        const updated = await monitor.updateFeishuSession(request.params.paneKey, parsed.data);
        return { ok: true, pane: updated };
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  app.post<{ Params: { paneKey: string } }>(
    '/api/feishu/sessions/:paneKey/send',
    async (request, reply) => {
      const parsed = sendFeishuMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error);
        return;
      }
      try {
        return await monitor.sendFeishuMessage(request.params.paneKey, parsed.data.text, {
          mode: parsed.data.mode,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status =
          err instanceof FeishuLocalBridgeError
            ? err.statusCode
            : /Invalid Feishu session|not found|未找到/.test(msg)
              ? 404
              : 400;
        return reply.code(status).send({ error: msg });
      }
    }
  );

  app.post<{ Params: { paneKey: string } }>(
    '/api/feishu/sessions/:paneKey/card-action',
    async (request, reply) => {
      const parsed = feishuCardActionSchema.safeParse(request.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error);
        return;
      }
      try {
        return await monitor.handleFeishuCardAction(request.params.paneKey, parsed.data);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status =
          err instanceof FeishuLocalBridgeError
            ? err.statusCode
            : /Invalid Feishu session|not found|未找到/.test(msg)
              ? 404
              : 400;
        return reply.code(status).send({ error: msg });
      }
    }
  );

  app.post<{ Params: { paneKey: string } }>(
    '/api/feishu/sessions/:paneKey/upload-image',
    { bodyLimit: 36 * 1024 * 1024 },
    async (request, reply) => {
      const pane = monitor.getPane(request.params.paneKey);
      if (!pane || pane.sourceKind !== 'feishu') {
        return reply.code(404).send({ error: '未找到对应的飞书会话' });
      }
      const parsed = pasteImageSchema.safeParse(request.body);
      if (!parsed.success) {
        sendZodError(reply, parsed.error);
        return;
      }
      const bytes = Buffer.from(parsed.data.dataBase64, 'base64');
      if (bytes.length === 0 || bytes.length > 24 * 1024 * 1024) {
        return reply.code(400).send({ error: '图片无效或超过 24 MB 上限' });
      }
      const extMap: Record<string, string> = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/bmp': 'bmp',
      };
      const ext = extMap[parsed.data.mimeType] ?? 'png';
      try {
        const dir = '/tmp/am-paste';
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const filePath = path.join(
          dir,
          `feishu-img-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`
        );
        await fs.writeFile(filePath, bytes, { mode: 0o600 });
        return { ok: true, path: filePath };
      } catch (err) {
        return reply
          .code(500)
          .send({ error: err instanceof Error ? err.message : '保存图片失败' });
      }
    }
  );

  app.post<{ Params: { paneKey: string } }>(
    '/api/feishu/sessions/:paneKey/cancel',
    async (request, reply) => {
      try {
        const cancelled = await monitor.cancelFeishuTurn(request.params.paneKey);
        return { ok: true, cancelled };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status =
          err instanceof FeishuLocalBridgeError
            ? err.statusCode
            : /Invalid Feishu session|not found|未找到/.test(msg)
              ? 404
              : 400;
        return reply.code(status).send({ error: msg });
      }
    }
  );

  app.post<{ Params: { paneKey: string } }>(
    '/api/feishu/sessions/:paneKey/open-tmux',
    async (request, reply) => {
      const parsed = openFeishuInTmuxSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        sendZodError(reply, parsed.error);
        return;
      }
      try {
        return await monitor.openFeishuInTmux(request.params.paneKey, parsed.data);
      } catch (err) {
        return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // ---- Standalone Non-Tmux Agent Sessions ----
  app.get<{ Params: { paneKey: string }; Querystring: { maxTurns?: string } }>(
    '/api/standalone/sessions/:paneKey/transcript',
    async (request, reply) => {
      const rawMax = Number.parseInt(request.query?.maxTurns ?? '40', 10);
      const maxTurns = Number.isFinite(rawMax) ? Math.max(5, Math.min(120, rawMax)) : 40;
      try {
        const transcript = await monitor.getStandaloneTranscript(request.params.paneKey, maxTurns);
        // Hash content excluding volatile `updatedAt` so polling unchanged logs returns 304 Not Modified
        const contentHashInput = JSON.stringify({
          paneKey: transcript.paneKey,
          conversationId: transcript.conversationId,
          sessionTitle: transcript.sessionTitle,
          model: transcript.model,
          cwd: transcript.cwd,
          agentType: transcript.agentType,
          totalTurns: transcript.totalTurns,
          truncated: transcript.truncated,
          turns: transcript.turns,
          terminalApp: transcript.terminalApp,
          terminalLabel: transcript.terminalLabel,
          pid: transcript.pid,
          tty: transcript.tty,
          transcriptSource: transcript.transcriptSource,
          standaloneMeta: transcript.standaloneMeta,
        });
        const etag = weakEtagFromText(contentHashInput);
        if (checkAndSetEtag(request, reply, etag, 'no-cache')) {
          return reply.send();
        }
        return reply.type('application/json; charset=utf-8').send(JSON.stringify(transcript));
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // ---- Antigravity App Read-Only Conversations ----
  app.get<{ Params: { paneKey: string }; Querystring: { maxTurns?: string } }>(
    '/api/antigravity-app/sessions/:paneKey/transcript',
    async (request, reply) => {
      const rawMax = Number.parseInt(request.query?.maxTurns ?? '40', 10);
      const maxTurns = Number.isFinite(rawMax) ? Math.max(5, Math.min(120, rawMax)) : 40;
      try {
        const transcript = monitor.getAntigravityAppTranscript(request.params.paneKey, maxTurns);
        // Hash content excluding volatile `updatedAt` so polling unchanged chats returns 304 Not Modified
        const contentHashInput = JSON.stringify({
          paneKey: transcript.paneKey,
          conversationId: transcript.conversationId,
          sessionTitle: transcript.sessionTitle,
          title: transcript.title,
          model: transcript.model,
          cwd: transcript.cwd,
          agentType: transcript.agentType,
          totalTurns: transcript.totalTurns,
          truncated: transcript.truncated,
          turns: transcript.turns,
          transcriptSource: transcript.transcriptSource,
          antigravityAppMeta: transcript.antigravityAppMeta,
        });
        const etag = weakEtagFromText(contentHashInput);
        if (checkAndSetEtag(request, reply, etag, 'no-cache')) {
          return reply.send();
        }
        return reply.type('application/json; charset=utf-8').send(JSON.stringify(transcript));
      } catch (err) {
        return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // ---- Settings ----
  app.get('/api/settings', async (request, reply) => {
    const json = JSON.stringify(monitor.getSettings());
    const etag = weakEtagFromText(json);
    if (checkAndSetEtag(request, reply, etag, 'no-cache')) {
      return reply.send();
    }
    return reply.type('application/json; charset=utf-8').send(json);
  });

  app.patch('/api/settings', async (request, reply) => {
    const parsed = updateSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    return monitor.updateSettings(parsed.data);
  });

  app.post('/api/settings/test-webhook', async (request, reply) => {
    const parsed = testWebhookSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendZodError(reply, parsed.error);
      return;
    }
    return monitor.testWebhook(parsed.data.webhookUrl);
  });
}

import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AuthService } from './auth.js';
import { registerHttpCompression } from './compression.js';
import type { ServerConfig } from './config.js';
import type { MonitorEngine } from './engine/monitor.js';
import { registerApiRoutes } from './routes/api.js';
import { registerEventsWs } from './ws/events.js';
import { registerPaneTermWs } from './ws/pane-term.js';
import { registerPtyWs } from './ws/pty.js';

export interface CreateServerOptions {
  config: ServerConfig;
  auth: AuthService;
  monitor: MonitorEngine;
  logger?: boolean;
}

export interface ServerBundle {
  app: FastifyInstance;
  cleanupWs: () => Promise<void>;
}

const PUBLIC_API_PATHS = new Set<string>([
  '/api/health',
  '/api/auth/status',
  '/api/auth/login',
]);

export async function createServer(options: CreateServerOptions): Promise<ServerBundle> {
  const { config, auth, monitor } = options;

  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: config.trustProxy,
  });

  // Tolerate empty JSON bodies (e.g. POST with Content-Type: application/json and no body)
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch (err) {
      const parseErr = err instanceof Error ? err : new Error('Invalid JSON');
      (parseErr as Error & { statusCode?: number }).statusCode = 400;
      done(parseErr, undefined);
    }
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: true,
    credentials: true,
  });
  registerHttpCompression(app);
  await app.register(websocket, {
    options: {
      maxPayload: 2 * 1024 * 1024,
      perMessageDeflate: {
        zlibDeflateOptions: {
          chunkSize: 1024,
          memLevel: 7,
          level: 3,
        },
        zlibInflateOptions: {
          chunkSize: 10 * 1024,
        },
        clientNoContextTakeover: false,
        serverNoContextTakeover: false,
        serverMaxWindowBits: 12,
        concurrencyLimit: 10,
        threshold: 256,
      },
    },
  });

  // Auth guard for all protected /api/* and /ws/* routes
  app.addHook('onRequest', async (request, reply) => {
    const rawUrl = request.url;
    const pathname = rawUrl.split('?')[0];

    if (pathname.startsWith('/api/') || pathname === '/api') {
      if (PUBLIC_API_PATHS.has(pathname)) return;
      if (!auth.isRequestAuthenticated(request)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      return;
    }

    if (pathname === '/ws/events' || pathname === '/ws/pty' || pathname === '/ws/pane-term') {
      if (!auth.isRequestAuthenticated(request)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
    }
  });

  registerApiRoutes(app, auth, monitor);
  const disposeEventsWs = registerEventsWs(app, auth, monitor);
  const disposePaneTermWs = registerPaneTermWs(app, auth, monitor);
  const disposePtyWs = registerPtyWs(app, auth, monitor);

  // Serve built frontend static bundle dynamically from disk (`wildcard: true`) so `vite build`
  // updates to `assets/index-<newHash>.js` are served immediately without returning 404 before restart.
  const hasWebDist = fs.existsSync(config.webDistDir) && fs.existsSync(path.join(config.webDistDir, 'index.html'));
  if (hasWebDist) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      wildcard: true,
      allowedPath: (pathName) =>
        !pathName.startsWith('/api/') &&
        pathName !== '/api' &&
        !pathName.startsWith('/ws/') &&
        pathName !== '/ws',
      cacheControl: false,
      etag: true,
      lastModified: true,
      setHeaders: (res, filePath) => {
        const rel = path.relative(config.webDistDir, filePath).replace(/\\/g, '/');
        if (rel.startsWith('assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (rel === 'index.html') {
          res.setHeader('Cache-Control', 'no-cache');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
        }
      },
    });
  }

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = request.url.split('?')[0];
    if (
      request.method === 'GET' &&
      !pathname.startsWith('/api/') &&
      pathname !== '/api' &&
      !pathname.startsWith('/ws/') &&
      pathname !== '/ws' &&
      !pathname.startsWith('/assets/') &&
      hasWebDist
    ) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not Found' });
  });

  const cleanupWs = async () => {
    disposeEventsWs();
    disposePaneTermWs();
    await disposePtyWs();
  };

  return { app, cleanupWs };
}

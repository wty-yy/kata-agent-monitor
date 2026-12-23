import { AuthService } from './auth.js';
import { loadConfig } from './config.js';
import { AppDatabase } from './db.js';
import { MonitorEngine } from './engine/monitor.js';
import { createServer } from './server.js';

async function main(): Promise<void> {
  const config = loadConfig();

  const db = new AppDatabase({
    dataDir: config.dataDir,
    defaultPollIntervalMs: config.defaultPollIntervalMs,
    defaultSilenceThresholdMs: config.defaultSilenceThresholdMs,
  });

  const auth = new AuthService({
    dataDir: config.dataDir,
    envPassword: config.envPassword,
    envSessionSecret: config.envSessionSecret,
    trustProxy: config.trustProxy,
  });

  const monitor = new MonitorEngine({
    db,
    dataDir: config.dataDir,
    logger: {
      info: (msg) => console.log(`[monitor] ${msg}`),
      warn: (msg) => console.warn(`[monitor] ${msg}`),
      error: (msg) => console.error(`[monitor] ${msg}`),
    },
  });

  const { app, cleanupWs } = await createServer({
    config,
    auth,
    monitor,
    logger: false,
  });

  monitor.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] Received ${signal}, shutting down cleanly...`);
    try {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    } catch (err) {
      console.error('[server] Error during shutdown:', err);
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  const address = await app.listen({ host: config.host, port: config.port });
  console.log(`[server] Agent Monitor listening at ${address}`);
  console.log(`[server] Data directory: ${config.dataDir}`);
  if (auth.isSetupRequired()) {
    console.log('[server] First-time setup required: set your password/PIN in the Web UI on first login.');
  }
}

void main().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});

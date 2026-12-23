import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ServerConfig {
  host: string;
  port: number;
  envPassword: string;
  envSessionSecret: string;
  trustProxy: boolean;
  dataDir: string;
  defaultPollIntervalMs: number;
  defaultSilenceThresholdMs: number;
  webDistDir: string;
}

/**
 * Parse a simple .env file (KEY=VALUE, comments, optional quotes, optional `export ` prefix).
 * Never overwrites variables that are already defined in targetEnv.
 */
export function parseDotEnvContent(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      // Strip inline comments preceded by whitespace
      const hashIdx = value.search(/\s+#/);
      if (hashIdx >= 0) {
        value = value.slice(0, hashIdx).trim();
      }
    }

    parsed[key] = value;
  }

  return parsed;
}

export function loadDotEnvFiles(paths: string[], targetEnv: NodeJS.ProcessEnv = process.env): void {
  for (const envPath of paths) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const content = fs.readFileSync(envPath, 'utf8');
      const entries = parseDotEnvContent(content);
      for (const [key, value] of Object.entries(entries)) {
        if (targetEnv[key] === undefined) {
          targetEnv[key] = value;
        }
      }
    } catch {
      // Ignore unreadable .env files
    }
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
  // apps/server/src -> monorepo root is ../../../
  const repoRoot = path.resolve(currentFileDir, '../../..');

  loadDotEnvFiles([path.resolve(process.cwd(), '.env'), path.resolve(repoRoot, '.env')], env);

  const host = (env.HOST || '0.0.0.0').trim() || '0.0.0.0';
  const port = parsePositiveInt(env.PORT, 3789, 1, 65535);
  const envPassword = (env.AGENT_MONITOR_PASSWORD ?? '').trim();
  const envSessionSecret = (env.AGENT_MONITOR_SESSION_SECRET ?? '').trim();
  const trustProxy = parseBool(env.TRUST_PROXY, false);

  const rawDataDir = (env.DATA_DIR ?? '').trim();
  let dataDir: string;
  if (!rawDataDir) {
    dataDir = path.resolve(repoRoot, 'data');
  } else if (path.isAbsolute(rawDataDir)) {
    dataDir = rawDataDir;
  } else {
    // If running inside apps/server (e.g. pnpm --filter dev), resolve ./data relative to repo root
    const cwd = process.cwd();
    const isInsideServerPkg =
      path.basename(cwd) === 'server' && path.basename(path.dirname(cwd)) === 'apps';
    dataDir = isInsideServerPkg ? path.resolve(repoRoot, rawDataDir) : path.resolve(cwd, rawDataDir);
  }

  const defaultPollIntervalMs = parsePositiveInt(env.POLL_INTERVAL_MS, 1500, 500, 60_000);
  const defaultSilenceThresholdMs = parsePositiveInt(env.SILENCE_THRESHOLD_MS, 4500, 1000, 300_000);
  const webDistDir = path.resolve(repoRoot, 'apps/web/dist');

  return {
    host,
    port,
    envPassword,
    envSessionSecret,
    trustProxy,
    dataDir,
    defaultPollIntervalMs,
    defaultSilenceThresholdMs,
    webDistDir,
  };
}

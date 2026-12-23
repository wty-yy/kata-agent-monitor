import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthStatusResponse } from '@agent-monitor/shared';

export const SESSION_COOKIE_NAME = 'am_session';
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

interface PersistedAuthConfig {
  sessionSecret: string;
  passwordHash?: string;
  passwordSalt?: string;
  createdAt: string;
  updatedAt: string;
}

interface SessionPayload {
  v: 1;
  iat: number;
  exp: number;
}

export interface AuthServiceOptions {
  dataDir: string;
  envPassword?: string;
  envSessionSecret?: string;
  trustProxy?: boolean;
}

function hashPassword(password: string, saltHex: string): string {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function isRequestSecure(request: FastifyRequest, trustProxy: boolean): boolean {
  if (request.protocol === 'https') return true;
  if (trustProxy) {
    const protoHeader = request.headers['x-forwarded-proto'];
    const first = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
    if (first && first.split(',')[0].trim().toLowerCase() === 'https') {
      return true;
    }
  }
  return false;
}

export class AuthService {
  private readonly configPath: string;
  private readonly envPassword: string;
  private readonly trustProxy: boolean;
  private persisted: PersistedAuthConfig;
  private readonly sessionSecret: string;

  constructor(options: AuthServiceOptions) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    this.configPath = path.join(options.dataDir, 'config.json');
    this.envPassword = (options.envPassword ?? '').trim();
    this.trustProxy = Boolean(options.trustProxy);
    this.persisted = this.loadOrCreateConfig();
    this.sessionSecret = (options.envSessionSecret ?? '').trim() || this.persisted.sessionSecret;
  }

  private loadOrCreateConfig(): PersistedAuthConfig {
    if (fs.existsSync(this.configPath)) {
      try {
        const raw = fs.readFileSync(this.configPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PersistedAuthConfig>;
        if (parsed && typeof parsed.sessionSecret === 'string' && parsed.sessionSecret.length >= 16) {
          return {
            sessionSecret: parsed.sessionSecret,
            passwordHash: typeof parsed.passwordHash === 'string' ? parsed.passwordHash : undefined,
            passwordSalt: typeof parsed.passwordSalt === 'string' ? parsed.passwordSalt : undefined,
            createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
          };
        }
      } catch {
        // Recreate corrupted config below
      }
    }

    const now = new Date().toISOString();
    const fresh: PersistedAuthConfig = {
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      createdAt: now,
      updatedAt: now,
    };
    this.saveConfig(fresh);
    return fresh;
  }

  private saveConfig(cfg: PersistedAuthConfig): void {
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    try {
      fs.chmodSync(this.configPath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX filesystems
    }
  }

  public isSetupRequired(): boolean {
    if (this.envPassword.length > 0) return false;
    return !(this.persisted.passwordHash && this.persisted.passwordSalt);
  }

  public getConfigPath(): string {
    return this.configPath;
  }

  public getStatus(request: FastifyRequest): AuthStatusResponse {
    const setupRequired = this.isSetupRequired();
    const authenticated = !setupRequired && this.isRequestAuthenticated(request);
    return {
      authenticated,
      authRequired: true,
      setupRequired,
    };
  }

  public authenticateOrInitialize(password: string): { ok: boolean; initialized: boolean } {
    if (!password || password.length === 0) {
      return { ok: false, initialized: false };
    }

    if (this.envPassword.length > 0) {
      return { ok: safeEqualStrings(password, this.envPassword), initialized: false };
    }

    if (!this.persisted.passwordHash || !this.persisted.passwordSalt) {
      const saltHex = crypto.randomBytes(16).toString('hex');
      const derivedHex = hashPassword(password, saltHex);
      this.persisted = {
        ...this.persisted,
        passwordSalt: saltHex,
        passwordHash: derivedHex,
        updatedAt: new Date().toISOString(),
      };
      this.saveConfig(this.persisted);
      return { ok: true, initialized: true };
    }

    const candidateHex = hashPassword(password, this.persisted.passwordSalt);
    return { ok: safeEqualHex(candidateHex, this.persisted.passwordHash), initialized: false };
  }

  public createSessionToken(nowMs: number = Date.now()): string {
    const payload: SessionPayload = {
      v: 1,
      iat: nowMs,
      exp: nowMs + SESSION_MAX_AGE_SECONDS * 1000,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.sessionSecret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  public verifySessionToken(token: string | undefined, nowMs: number = Date.now()): boolean {
    if (!token || typeof token !== 'string') return false;
    const dotIdx = token.indexOf('.');
    if (dotIdx <= 0 || dotIdx >= token.length - 1) return false;

    const encoded = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    const expectedSig = crypto.createHmac('sha256', this.sessionSecret).update(encoded).digest('base64url');

    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return false;
    }

    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SessionPayload>;
      if (payload.v !== 1) return false;
      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return false;
      return nowMs < payload.exp;
    } catch {
      return false;
    }
  }

  public extractSessionCookie(request: FastifyRequest): string | undefined {
    const cookies = request.cookies as Record<string, string | undefined> | undefined;
    if (cookies && typeof cookies[SESSION_COOKIE_NAME] === 'string') {
      return cookies[SESSION_COOKIE_NAME];
    }
    const parsed = parseCookieHeader(request.headers.cookie);
    return parsed[SESSION_COOKIE_NAME];
  }

  public isRequestAuthenticated(request: FastifyRequest): boolean {
    if (this.isSetupRequired()) return false;
    const token = this.extractSessionCookie(request);
    return this.verifySessionToken(token);
  }

  public setSessionCookie(reply: FastifyReply, request: FastifyRequest): string {
    const token = this.createSessionToken();
    reply.setCookie(SESSION_COOKIE_NAME, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: SESSION_MAX_AGE_SECONDS,
      secure: isRequestSecure(request, this.trustProxy),
    });
    return token;
  }

  public clearSessionCookie(reply: FastifyReply, request: FastifyRequest): void {
    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: isRequestSecure(request, this.trustProxy),
    });
  }
}

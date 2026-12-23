import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export type HttpEncoding = 'br' | 'gzip';

const MIN_COMPRESS_BYTES = 256;
const MAX_STATIC_CACHE_BYTES = 5 * 1024 * 1024;
const MAX_STATIC_CACHE_ENTRIES = 64;

const COMPRESSIBLE_MIME_RE =
  /^(?:text\/|application\/(?:json|javascript|ecmascript|manifest\+json|xml|xhtml\+xml)|image\/svg\+xml)|\+(?:json|xml)(?:;|$)/i;

export function isCompressibleContentType(
  header: string | number | string[] | undefined
): boolean {
  if (header === undefined) return false;
  const value = Array.isArray(header) ? header[0] : String(header);
  return COMPRESSIBLE_MIME_RE.test(value.trim());
}

export function pickHttpEncoding(
  acceptEncoding: string | string[] | undefined
): HttpEncoding | null {
  if (!acceptEncoding) return null;
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding;
  if (!raw) return null;

  let brQ = -1;
  let gzipQ = -1;
  let wildcardQ = -1;

  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';');
    const token = segments[0].trim().toLowerCase();
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i].trim().toLowerCase();
      if (seg.startsWith('q=')) {
        const parsed = Number.parseFloat(seg.slice(2));
        if (Number.isFinite(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
      }
    }
    if (token === 'br') brQ = q;
    else if (token === 'gzip' || token === 'x-gzip') gzipQ = Math.max(gzipQ, q);
    else if (token === '*') wildcardQ = q;
  }

  const effectiveBr = brQ >= 0 ? brQ : wildcardQ;
  const effectiveGzip = gzipQ >= 0 ? gzipQ : wildcardQ;

  if (effectiveBr <= 0 && effectiveGzip <= 0) return null;
  if (effectiveBr >= effectiveGzip && effectiveBr > 0) return 'br';
  if (effectiveGzip > 0) return 'gzip';
  return null;
}

export function compressBuffer(
  raw: Buffer,
  encoding: HttpEncoding,
  mode: 'dynamic' | 'static' = 'dynamic'
): Buffer {
  if (encoding === 'br') {
    return zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: mode === 'static' ? 6 : 4,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    });
  }
  return zlib.gzipSync(raw, { level: mode === 'static' ? 7 : 6 });
}

export function appendVaryHeader(reply: FastifyReply, value: string): void {
  const existing = reply.getHeader('vary');
  if (!existing) {
    reply.header('vary', value);
    return;
  }
  const list = Array.isArray(existing) ? existing.join(', ') : String(existing);
  const tokens = list
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.includes(value.toLowerCase())) {
    reply.header('vary', `${list}, ${value}`);
  }
}

export function weakEtagFromText(text: string): string {
  const digest = crypto.createHash('sha1').update(text).digest('hex').slice(0, 20);
  return `W/"${digest}"`;
}

function normalizeEtagForWeakCompare(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
}

export function etagMatchesIfNoneMatch(
  ifNoneMatch: string | string[] | undefined,
  currentEtag: string
): boolean {
  if (!ifNoneMatch) return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  const target = normalizeEtagForWeakCompare(currentEtag);
  for (const candidate of trimmed.split(',')) {
    if (normalizeEtagForWeakCompare(candidate) === target) {
      return true;
    }
  }
  return false;
}

/**
 * Sets ETag + Cache-Control headers and checks `If-None-Match`.
 * Returns `true` if a `304 Not Modified` status was set on `reply` (caller should return `reply.send()`).
 */
export function checkAndSetEtag(
  request: FastifyRequest,
  reply: FastifyReply,
  etag: string,
  cacheControl = 'no-cache'
): boolean {
  reply.header('etag', etag);
  reply.header('cache-control', cacheControl);
  if (etagMatchesIfNoneMatch(request.headers['if-none-match'], etag)) {
    reply.code(304);
    return true;
  }
  return false;
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export function registerHttpCompression(app: FastifyInstance): void {
  const staticCache = new Map<string, Buffer>();

  const setStaticCache = (key: string, buf: Buffer) => {
    if (staticCache.size >= MAX_STATIC_CACHE_ENTRIES) {
      const oldestKey = staticCache.keys().next().value;
      if (oldestKey !== undefined) {
        staticCache.delete(oldestKey);
      }
    }
    staticCache.set(key, buf);
  };

  app.addHook('onSend', async (request, reply, payload) => {
    if (payload === null || payload === undefined) return payload;
    if (request.method === 'HEAD') return payload;

    const status = reply.statusCode;
    if (status < 200 || status === 204 || status === 304) {
      return payload;
    }

    if (reply.getHeader('content-encoding')) {
      return payload;
    }

    const contentType = reply.getHeader('content-type');
    if (!isCompressibleContentType(contentType)) {
      return payload;
    }

    appendVaryHeader(reply, 'Accept-Encoding');

    const encoding = pickHttpEncoding(request.headers['accept-encoding']);
    if (!encoding) {
      return payload;
    }

    // Buffer / string / Uint8Array responses (JSON APIs, HTML strings, etc.)
    if (typeof payload === 'string' || Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
      const rawBuf = Buffer.isBuffer(payload)
        ? payload
        : typeof payload === 'string'
          ? Buffer.from(payload, 'utf8')
          : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);

      if (rawBuf.length < MIN_COMPRESS_BYTES) {
        return payload;
      }

      const compressed = compressBuffer(rawBuf, encoding, 'dynamic');
      if (compressed.length >= rawBuf.length) {
        return payload;
      }

      reply.header('content-encoding', encoding);
      reply.header('content-length', compressed.length);
      return compressed;
    }

    // Readable streams (e.g. @fastify/static serving dist/assets/*, index.html, icon.svg)
    if (payload instanceof Readable) {
      const maybeFsStream = payload as fs.ReadStream;
      const filePath = typeof maybeFsStream.path === 'string' ? maybeFsStream.path : null;
      const rawLenHeader = reply.getHeader('content-length');
      const rawLen =
        typeof rawLenHeader === 'number'
          ? rawLenHeader
          : typeof rawLenHeader === 'string'
            ? Number.parseInt(rawLenHeader, 10)
            : Number.NaN;

      if (Number.isFinite(rawLen) && rawLen < MIN_COMPRESS_BYTES) {
        return payload;
      }

      const etagHeader = reply.getHeader('etag');
      const cacheKey =
        filePath && etagHeader && (!Number.isFinite(rawLen) || rawLen <= MAX_STATIC_CACHE_BYTES)
          ? `${filePath}|${String(etagHeader)}|${encoding}`
          : null;

      if (cacheKey) {
        const hit = staticCache.get(cacheKey);
        if (hit) {
          payload.destroy();
          reply.header('content-encoding', encoding);
          reply.header('content-length', hit.length);
          return hit;
        }

        const rawBuf = await readStreamToBuffer(payload);
        if (rawBuf.length < MIN_COMPRESS_BYTES) {
          reply.header('content-length', rawBuf.length);
          return rawBuf;
        }

        const compressed = compressBuffer(rawBuf, encoding, 'static');
        if (compressed.length >= rawBuf.length) {
          reply.header('content-length', rawBuf.length);
          return rawBuf;
        }

        if (rawBuf.length <= MAX_STATIC_CACHE_BYTES) {
          setStaticCache(cacheKey, compressed);
        }
        reply.header('content-encoding', encoding);
        reply.header('content-length', compressed.length);
        return compressed;
      }

      // Large or non-file stream: stream-compress on the fly
      reply.removeHeader('content-length');
      reply.header('content-encoding', encoding);
      const transform =
        encoding === 'br'
          ? zlib.createBrotliCompress({
              params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
              },
            })
          : zlib.createGzip({ level: 6 });
      return payload.pipe(transform);
    }

    return payload;
  });
}

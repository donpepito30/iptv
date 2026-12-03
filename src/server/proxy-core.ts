/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { URL } from 'url';
import type { Request, Response as ExpressResponse } from 'express';

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const BLOCKED_PORTS = new Set([21, 22, 23, 25, 110, 143, 445, 3306, 5432, 6379, 9200, 11211, 27017]);

// PROXY_SECRET setup with random fallback and warning if missing in production
let PROXY_SECRET = process.env.PROXY_SECRET;
if (!PROXY_SECRET) {
  PROXY_SECRET = crypto.randomBytes(32).toString('hex');
  if (process.env.NODE_ENV === 'production') {
    console.warn('[SECURITY WARNING] PROXY_SECRET not set in environment. Generated random secret for session.');
  }
}

const SIGNATURE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// Insecure TLS whitelist from ALLOW_INSECURE_TLS_HOSTS
const insecureTlsHosts = new Set(
  (process.env.ALLOW_INSECURE_TLS_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);
const insecureAgent = new https.Agent({ rejectUnauthorized: false });

// Rate limit & Concurrency state in memory
const ipConnections = new Map<string, number>();
const ipTokens = new Map<string, { tokens: number; lastRefill: number }>();

function checkRateLimit(ip: string, maxTokens: number): boolean {
  const now = Date.now();
  let bucket = ipTokens.get(ip);
  if (!bucket) {
    bucket = { tokens: maxTokens, lastRefill: now };
    ipTokens.set(ip, bucket);
  } else {
    const elapsed = now - bucket.lastRefill;
    if (elapsed > 60000) {
      bucket.tokens = maxTokens;
      bucket.lastRefill = now;
    }
  }

  if (bucket.tokens <= 0) {
    return false;
  }
  bucket.tokens--;
  return true;
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || '127.0.0.1';
}

export function signUrl(targetUrl: string, ref?: string | null, ua?: string | null, exp?: number): { exp: number; sig: string } {
  const expiration = exp || Date.now() + SIGNATURE_TTL_MS;
  const payload = `${targetUrl}|${ref || ''}|${ua || ''}|${expiration}`;
  const sig = crypto.createHmac('sha256', PROXY_SECRET!).update(payload).digest('hex');
  return { exp: expiration, sig };
}

export function verifySignature(targetUrl: string, ref?: string | null, ua?: string | null, exp?: string | null, sig?: string | null): boolean {
  if (!exp || !sig) return false;
  const expNum = Number(exp);
  if (isNaN(expNum) || Date.now() > expNum) return false;

  const payload = `${targetUrl}|${ref || ''}|${ua || ''}|${expNum}`;
  const expectedSig = crypto.createHmac('sha256', PROXY_SECRET!).update(payload).digest('hex');

  try {
    const bufExp = Buffer.from(expectedSig, 'hex');
    const bufSig = Buffer.from(sig, 'hex');
    if (bufExp.length !== bufSig.length) return false;
    return crypto.timingSafeEqual(bufExp, bufSig);
  } catch {
    return false;
  }
}

/**
 * Validates whether an IPv4 or IPv6 address is private, loopback, link-local, or reserved (SSRF protection).
 */
export function isIpBlocked(ip: string): boolean {
  if (!net.isIP(ip)) return true;

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4) return true;
    const [a, b, c, d] = parts;

    // 0.0.0.0/8
    if (a === 0) return true;
    // 10.0.0.0/8
    if (a === 10) return true;
    // 100.64.0.0/10 (Carrier-grade NAT)
    if (a === 100 && b >= 64 && b <= 127) return true;
    // 127.0.0.0/8 (Loopback)
    if (a === 127) return true;
    // 169.254.0.0/16 (Link-local & Cloud metadata)
    if (a === 169 && b === 254) return true;
    // 172.16.0.0/12
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16
    if (a === 192 && b === 168) return true;
    // 224.0.0.0/4 and above (Multicast, Broadcast, Reserved)
    if (a >= 224) return true;

    return false;
  }

  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    // Loopback
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
    // Unique local address (fc00::/7)
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    // Link-local address (fe80::/10)
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96)
    if (lower.startsWith('::ffff:')) {
      const ipv4Part = lower.substring(7);
      if (net.isIPv4(ipv4Part)) {
        return isIpBlocked(ipv4Part);
      }
      return true;
    }
    return false;
  }

  return true;
}

export async function validateUrlAndDns(urlStr: string): Promise<{ ok: boolean; status: number; error?: string; resolvedUrl?: string }> {
  if (!urlStr || typeof urlStr !== 'string') {
    return { ok: false, status: 400, error: 'URL parameter required' };
  }

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { ok: false, status: 400, error: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 400, error: 'Only http and https protocols are allowed' };
  }

  const port = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80;
  if (BLOCKED_PORTS.has(port)) {
    return { ok: false, status: 403, error: 'Access to sensitive ports is blocked' };
  }

  const hostname = parsed.hostname.toLowerCase().trim();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    return { ok: false, status: 403, error: 'Localhost and private domains are blocked' };
  }

  // Resolve DNS and check all IPs against SSRF blocklist
  try {
    const addresses = await dns.promises.lookup(hostname, { all: true });
    if (!addresses || addresses.length === 0) {
      return { ok: false, status: 400, error: 'DNS resolution failed' };
    }
    for (const addr of addresses) {
      if (isIpBlocked(addr.address)) {
        return { ok: false, status: 403, error: 'Access to private or reserved IP address is blocked' };
      }
    }
  } catch {
    return { ok: false, status: 400, error: 'Failed to resolve hostname' };
  }

  return { ok: true, status: 200, resolvedUrl: parsed.toString() };
}

/**
 * Performs secure fetch with redirect manual tracking (max 5 hops) and revalidation on each hop.
 */
export async function secureFetch(
  initialUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
  maxRedirects = 5
): Promise<Response> {
  let currentUrl = initialUrl;
  let redirectsCount = 0;

  while (true) {
    const validation = await validateUrlAndDns(currentUrl);
    if (!validation.ok) {
      throw new Error(validation.error || 'SSRF Validation failed');
    }

    const parsed = new URL(currentUrl);
    const host = parsed.hostname.toLowerCase();
    const isAllowedInsecure = insecureTlsHosts.has(host) && currentUrl.startsWith('https://');

    const fetchOptions: RequestInit = {
      method: options.method || 'GET',
      headers: options.headers || {},
      redirect: 'manual',
      signal: options.signal,
    };

    if (isAllowedInsecure) {
      (fetchOptions as any).agent = insecureAgent;
    }

    const res = await fetch(currentUrl, fetchOptions);

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) return res;

      redirectsCount++;
      if (redirectsCount > maxRedirects) {
        throw new Error('Too many redirects');
      }

      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return res;
  }
}

export function getCorsOrigin(originHeader?: string): string {
  const appUrl = process.env.APP_URL;
  const allowedOriginsEnv = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

  if (originHeader) {
    if (appUrl) {
      try {
        const appOrigin = new URL(appUrl).origin;
        if (originHeader === appOrigin) return originHeader;
      } catch {}
    }
    if (allowedOriginsEnv.includes(originHeader)) {
      return originHeader;
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    return originHeader || '*';
  }

  return appUrl ? new URL(appUrl).origin : (allowedOriginsEnv[0] || '*');
}

export function rewriteM3u8Content(
  content: string,
  baseUrl: string,
  customRef?: string | null,
  customUa?: string | null,
  originAllowsCors = false
): string {
  const lines = content.split('\n');
  const rewrittenLines: string[] = [];

  const makeProxyUrl = (target: string) => {
    const expObj = signUrl(target, customRef, customUa);
    let p = `/api/stream-proxy?url=${encodeURIComponent(target)}&exp=${expObj.exp}&sig=${expObj.sig}`;
    if (customRef) p += `&ref=${encodeURIComponent(customRef)}`;
    if (customUa) p += `&ua=${encodeURIComponent(customUa)}`;
    return p;
  };

  const hasCustomHeaders = Boolean(customRef || customUa);
  let nextIsManifest = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      rewrittenLines.push(line);
      continue;
    }

    if (trimmed.startsWith('#')) {
      // Rewrite any tag with URI="..." (EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF, EXT-X-SESSION-KEY, EXT-X-PART, EXT-X-PRELOAD-HINT)
      if (trimmed.includes('URI="')) {
        const rewrittenTag = trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
          try {
            const absolute = new URL(uri, baseUrl).toString();
            return `URI="${makeProxyUrl(absolute)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
        rewrittenLines.push(rewrittenTag);
      } else {
        rewrittenLines.push(line);
      }
      if (trimmed.startsWith('#EXT-X-STREAM-INF') || trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF')) {
        nextIsManifest = true;
      }
    } else {
      try {
        const absolute = new URL(trimmed, baseUrl).toString();
        const isChildManifest = nextIsManifest || trimmed.includes('.m3u8');
        nextIsManifest = false;

        if (isChildManifest) {
          rewrittenLines.push(makeProxyUrl(absolute));
        } else if (originAllowsCors && !hasCustomHeaders) {
          rewrittenLines.push(absolute);
        } else {
          rewrittenLines.push(makeProxyUrl(absolute));
        }
      } catch {
        rewrittenLines.push(line);
      }
    }
  }

  return rewrittenLines.join('\n');
}

/**
 * Handle Stream Proxy request (/api/stream-proxy or /api/proxy)
 */
export async function handleStreamProxy(req: Request, res: ExpressResponse): Promise<void> {
  const ip = getClientIp(req);
  const activeConn = ipConnections.get(ip) || 0;
  if (activeConn >= 8) {
    res.status(429).json({ error: 'Too many concurrent connections from this IP' });
    return;
  }

  ipConnections.set(ip, activeConn + 1);

  const cleanupConn = () => {
    const count = ipConnections.get(ip) || 1;
    if (count <= 1) ipConnections.delete(ip);
    else ipConnections.set(ip, count - 1);
  };

  res.on('finish', cleanupConn);
  res.on('close', cleanupConn);

  const targetUrl = req.query.url as string;
  const customRef = req.query.ref as string | undefined;
  const customUa = req.query.ua as string | undefined;
  const exp = req.query.exp as string | undefined;
  const sig = req.query.sig as string | undefined;

  // Parameter validation
  if (customRef) {
    try {
      const parsedRef = new URL(customRef);
      if (parsedRef.protocol !== 'http:' && parsedRef.protocol !== 'https:') {
        res.status(400).json({ error: 'Invalid ref parameter' });
        return;
      }
    } catch {
      res.status(400).json({ error: 'Invalid ref parameter' });
      return;
    }
  }

  if (customUa && (customUa.length > 256 || customUa.includes('\r') || customUa.includes('\n'))) {
    res.status(400).json({ error: 'Invalid ua parameter' });
    return;
  }

  const isSigned = Boolean(sig && exp);
  const rateLimitMax = isSigned ? 600 : 30;

  if (!checkRateLimit(ip, rateLimitMax)) {
    res.setHeader('Retry-After', '60');
    res.status(429).json({ error: 'Rate limit exceeded' });
    return;
  }

  if (isSigned) {
    if (!verifySignature(targetUrl, customRef, customUa, exp, sig)) {
      res.status(403).json({ error: 'Invalid or expired signature' });
      return;
    }
  }

  const validation = await validateUrlAndDns(targetUrl);
  if (!validation.ok) {
    res.status(validation.status).json({ error: validation.error });
    return;
  }

  const allowedOrigin = getCorsOrigin(req.headers.origin as string | undefined);
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type, Content-Range, X-Upstream-Status');
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  req.on('close', () => {
    clearTimeout(timer);
    controller.abort();
  });

  try {
    const upstreamHeaders: Record<string, string> = {
      'User-Agent': customUa || DEFAULT_USER_AGENT,
      Accept: '*/*',
    };
    if (customRef) {
      upstreamHeaders['Referer'] = customRef;
      try {
        upstreamHeaders['Origin'] = new URL(customRef).origin;
      } catch {}
    }
    if (req.headers['range']) {
      upstreamHeaders['Range'] = req.headers['range'] as string;
    }
    // Never forward Cookie or Authorization upstream

    const upstreamRes = await secureFetch(targetUrl, {
      method: req.method,
      headers: upstreamHeaders,
      signal: controller.signal,
    });

    clearTimeout(timer);
    res.setHeader('X-Upstream-Status', String(upstreamRes.status));

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      res.status(upstreamRes.status).send(`Upstream returned ${upstreamRes.status}`);
      return;
    }

    const contentType = upstreamRes.headers.get('content-type') || '';
    const originAllowsCors = Boolean(upstreamRes.headers.get('access-control-allow-origin'));

    // Read first chunk to check if manifest by content
    const reader = upstreamRes.body?.getReader();
    let firstChunk: Uint8Array | null = null;
    let isM3u8 =
      targetUrl.includes('.m3u8') ||
      contentType.includes('application/vnd.apple.mpegurl') ||
      contentType.includes('application/x-mpegurl') ||
      contentType.includes('audio/x-mpegurl') ||
      contentType.includes('text/plain') ||
      contentType.includes('application/octet-stream') ||
      !contentType;

    if (reader) {
      const { value, done } = await reader.read();
      if (!done && value) {
        firstChunk = value;
        const snippet = new TextDecoder().decode(value.slice(0, 500)).trim();
        if (snippet.startsWith('#EXTM3U') || snippet.includes('#EXT-X-STREAM-INF')) {
          isM3u8 = true;
        } else if (isM3u8 && !snippet.startsWith('#EXTM3U')) {
          isM3u8 = false;
        }
      }
    }

    if (isM3u8) {
      // Reconstruct full text up to 5 MB
      const chunks: Uint8Array[] = [];
      if (firstChunk) chunks.push(firstChunk);
      let totalBytes = firstChunk?.length || 0;

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            totalBytes += value.length;
            if (totalBytes > 5 * 1024 * 1024) {
              break; // 5 MB limit
            }
          }
        }
      }

      const fullBuffer = Buffer.concat(chunks.map((c) => Buffer.from(c)));
      const text = fullBuffer.toString('utf-8');
      const finalBaseUrl = upstreamRes.url || targetUrl;
      const rewritten = rewriteM3u8Content(text, finalBaseUrl, customRef, customUa, originAllowsCors);

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).send(rewritten);
      return;
    }

    // Non-manifest response
    res.status(upstreamRes.status);
    if (contentType) res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const contentLength = upstreamRes.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    // Stream back first chunk if any, then pipe rest
    if (firstChunk) {
      res.write(Buffer.from(firstChunk));
    }
    if (reader && upstreamRes.body) {
      // Stream with backpressure control
      const nodeStream = require('stream').Readable.fromWeb(upstreamRes.body as any);
      nodeStream.pipe(res);
    } else {
      res.end();
    }
  } catch (err: any) {
    clearTimeout(timer);
    const isTimeout = err?.name === 'AbortError';
    res.setHeader('X-Upstream-Status', isTimeout ? '504' : '502');
    res.status(isTimeout ? 504 : 502).json({
      error: isTimeout ? 'Gateway Timeout' : 'Bad Gateway',
      message: err?.message || 'Failed to fetch upstream stream',
    });
  }
}

/**
 * Handle Image Proxy request (/api/image-proxy)
 */
export async function handleImageProxy(req: Request, res: ExpressResponse): Promise<void> {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip, 120)) {
    res.setHeader('Retry-After', '60');
    res.status(429).json({ error: 'Rate limit exceeded' });
    return;
  }

  const targetUrl = req.query.url as string;
  const validation = await validateUrlAndDns(targetUrl);
  if (!validation.ok) {
    res.status(validation.status).end();
    return;
  }

  try {
    const upstreamRes = await secureFetch(targetUrl, {
      method: 'GET',
      headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'image/*,*/*' },
    });

    if (!upstreamRes.ok) {
      res.status(upstreamRes.status).end();
      return;
    }

    const ct = upstreamRes.headers.get('content-type') || 'image/png';
    if (!ct.startsWith('image/')) {
      res.status(403).end();
      return;
    }

    const buf = Buffer.from(await upstreamRes.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) {
      res.status(413).end();
      return;
    }

    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    res.setHeader('Access-Control-Allow-Origin', getCorsOrigin(req.headers.origin as string | undefined));
    res.setHeader('Vary', 'Origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  } catch {
    res.status(502).end();
  }
}

/**
 * Handle Probe request (/api/probe)
 */
export async function handleProbe(req: Request, res: ExpressResponse): Promise<void> {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip, 20)) {
    res.setHeader('Retry-After', '60');
    res.setHeader('Access-Control-Allow-Origin', getCorsOrigin(req.headers.origin as string | undefined));
    res.status(429).json({ ok: false, status: 429, isHls: false, ms: 0, error: 'Rate limit exceeded' });
    return;
  }

  const targetUrl = req.query.url as string;
  const customUa = req.query.ua as string | undefined;

  const allowedOrigin = getCorsOrigin(req.headers.origin as string | undefined);
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  const validation = await validateUrlAndDns(targetUrl);
  if (!validation.ok) {
    res.json({ ok: false, status: validation.status, isHls: false, ms: 0, error: validation.error });
    return;
  }

  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);

  try {
    const upstreamRes = await secureFetch(targetUrl, {
      method: 'GET',
      headers: {
        'User-Agent': customUa || DEFAULT_USER_AGENT,
        Range: 'bytes=0-2048',
        Accept: '*/*',
      },
      signal: controller.signal,
    });

    const elapsed = Math.round(performance.now() - start);
    let sampleText = '';

    if (upstreamRes.body) {
      const reader = upstreamRes.body.getReader();
      try {
        const { value } = await reader.read();
        if (value) {
          sampleText = new TextDecoder().decode(value.slice(0, 2048));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }

    clearTimeout(timer);
    const isHls =
      sampleText.includes('#EXTM3U') ||
      sampleText.includes('#EXT-X-VERSION') ||
      sampleText.includes('#EXT-X-STREAM-INF') ||
      targetUrl.includes('.m3u8');

    res.json({
      ok: upstreamRes.ok || upstreamRes.status === 206,
      status: upstreamRes.status,
      isHls,
      ms: elapsed,
    });
  } catch {
    clearTimeout(timer);
    const elapsed = Math.round(performance.now() - start);
    res.json({ ok: false, status: 504, isHls: false, ms: elapsed });
  }
}

/**
 * Handle Health ping (/api/health)
 */
export function handleHealth(req: Request, res: ExpressResponse): void {
  res.setHeader('Access-Control-Allow-Origin', getCorsOrigin(req.headers.origin as string | undefined));
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.json({ status: 'ok', time: Date.now() });
}

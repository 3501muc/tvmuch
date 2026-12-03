import { timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function readJson(req, maxBytes = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

// Owner check for alert and push endpoints: "Authorization: Bearer <ADMIN_TOKEN>".
// Without ADMIN_TOKEN those features are off (404) rather than open.
export function createOwnerCheck(adminToken) {
  const want = Buffer.from(adminToken || '');
  return {
    enabled: want.length > 0,
    require(req) {
      if (!want.length) throw new HttpError(404, 'disabled (ADMIN_TOKEN not set)');
      const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
      if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'invalid token');
    },
  };
}

// Behind a reverse proxy the real client address is in X-Forwarded-For (Caddy replaces any client-sent value).
export const clientIp = (req) => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;

// Token bucket per client IP.
export function createRateLimiter({ burst, perSecond }) {
  const buckets = new Map();
  setInterval(() => {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [ip, b] of buckets) if (b.t < cutoff) buckets.delete(ip);
  }, 60_000).unref();
  return (ip) => {
    const now = Date.now();
    const b = buckets.get(ip) ?? { tokens: burst, t: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.t) / 1000) * perSecond);
    b.t = now;
    buckets.set(ip, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}

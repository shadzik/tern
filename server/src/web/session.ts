import type { NextFunction, Request, Response } from 'express';
import type { AppContext } from '../context.js';
import { randomToken, sha256Hex, timingSafeEqualStr } from '../crypto.js';
import { getUserById, type User } from '../repo.js';

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export interface WebSession {
  user: User;
  csrfToken: string;
  idHash: string;
}

export function cookieName(ctx: AppContext): string {
  // __Host- cookies must be Secure, so the prefix is only used over HTTPS.
  return ctx.cfg.publicBaseUrl.startsWith('https://') ? '__Host-tern_session' : 'tern_session';
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function createSession(ctx: AppContext, res: Response, userId: string): void {
  const token = randomToken(32);
  const now = Date.now();
  ctx.db.run(
    'INSERT INTO web_sessions (id_hash, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    sha256Hex(token),
    userId,
    randomToken(24),
    now,
    now + SESSION_TTL_MS,
  );
  res.cookie(cookieName(ctx), token, {
    httpOnly: true,
    secure: ctx.cfg.publicBaseUrl.startsWith('https://'),
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

export function destroySession(ctx: AppContext, req: Request, res: Response): void {
  const s = res.locals['session'] as WebSession | undefined;
  if (s) ctx.db.run('DELETE FROM web_sessions WHERE id_hash = ?', s.idHash);
  res.clearCookie(cookieName(ctx), { path: '/', secure: ctx.cfg.publicBaseUrl.startsWith('https://'), sameSite: 'lax', httpOnly: true });
}

export function sessionMiddleware(ctx: AppContext) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = parseCookies(req.headers.cookie)[cookieName(ctx)];
    if (token) {
      const idHash = sha256Hex(token);
      const r = ctx.db.get<{ user_id: string; csrf_token: string; expires_at: number }>(
        'SELECT user_id, csrf_token, expires_at FROM web_sessions WHERE id_hash = ?',
        idHash,
      );
      if (r && r.expires_at > Date.now()) {
        const user = getUserById(ctx.db, r.user_id);
        if (user) res.locals['session'] = { user, csrfToken: r.csrf_token, idHash } satisfies WebSession;
      }
    }
    next();
  };
}

export function currentSession(res: Response): WebSession | undefined {
  return res.locals['session'] as WebSession | undefined;
}

/** Only same-site relative paths may be used as post-login destinations. */
export function safeNext(next: unknown): string {
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/app';
  return next;
}

export function requireLogin(req: Request, res: Response, next: NextFunction): void {
  if (currentSession(res)) return next();
  res.redirect(303, `/login?next=${encodeURIComponent(safeNext(req.originalUrl))}`);
}

/** CSRF: the form token must match the session, and a present Origin header must be ours. */
export function requireCsrf(ctx: AppContext) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const s = currentSession(res);
    const origin = req.headers.origin;
    if (origin && origin !== ctx.cfg.publicBaseUrl) {
      res.status(403).type('text/plain').send('Cross-site request blocked.');
      return;
    }
    const sent = typeof req.body?._csrf === 'string' ? req.body._csrf : '';
    if (!s || !sent || !timingSafeEqualStr(sent, s.csrfToken)) {
      res.status(403).type('text/plain').send('Form expired. Go back, reload the page and try again.');
      return;
    }
    next();
  };
}

/** Very small fixed-window limiter for the login form. */
export class LoginLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  constructor(
    private readonly max = 10,
    private readonly windowMs = 15 * 60_000,
  ) {}

  allow(key: string): boolean {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.resetAt < now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.resetAt < now) this.hits.delete(k);
      return true;
    }
    h.count++;
    return h.count <= this.max;
  }

  /** Takes back one attempt, without forgiving the earlier ones. */
  release(key: string): void {
    const h = this.hits.get(key);
    if (h && h.count > 0) h.count--;
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}

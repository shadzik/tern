import type { NextFunction, Request, Response } from 'express';
import type { AppContext } from '../context.js';
import { randomToken, sha256Hex, timingSafeEqualStr } from '../crypto.js';
import { getUserById, type User } from '../repo.js';
import { parseCookies } from './cookies.js';
import { tr } from './i18n/index.js';

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export interface WebSession {
  user: User;
  csrfToken: string;
  idHash: string;
}

const overHttps = (ctx: AppContext) => ctx.cfg.publicBaseUrl.startsWith('https://');
/** __Host- cookies must be Secure, so the prefix is only used over HTTPS. */
export const hostCookie = (ctx: AppContext, name: string): string => (overHttps(ctx) ? `__Host-${name}` : name);
export const cookieOptions = (ctx: AppContext) => ({ httpOnly: true, secure: overHttps(ctx), sameSite: 'lax', path: '/' }) as const;

export const cookieName = (ctx: AppContext): string => hostCookie(ctx, 'tern_session');

/**
 * Signs somebody in without asking for anything else. For a person who only gave a password so far, use `signIn` in
 * two-factor.ts instead: they may have to enter a code too. If a passkey was used, the session ends when that is removed.
 */
export function createSession(ctx: AppContext, res: Response, userId: string, passkeyId?: string): void {
  const token = randomToken(32);
  const now = Date.now();
  ctx.db.run(
    'INSERT INTO web_sessions (id_hash, user_id, csrf_token, created_at, expires_at, passkey_id) VALUES (?, ?, ?, ?, ?, ?)',
    sha256Hex(token),
    userId,
    randomToken(24),
    now,
    now + SESSION_TTL_MS,
    passkeyId,
  );
  res.cookie(cookieName(ctx), token, { ...cookieOptions(ctx), maxAge: SESSION_TTL_MS });
}

export function destroySession(ctx: AppContext, req: Request, res: Response): void {
  const s = res.locals['session'] as WebSession | undefined;
  if (s) ctx.db.run('DELETE FROM web_sessions WHERE id_hash = ?', s.idHash);
  res.clearCookie(cookieName(ctx), cookieOptions(ctx));
}

export function sessionMiddleware(ctx: AppContext) {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = parseCookies(req.headers.cookie)[cookieName(ctx)];
    if (token) {
      const idHash = sha256Hex(token);
      const r = ctx.db.get<{ user_id: string; csrf_token: string; expires_at: number; lang: string | null }>(
        'SELECT s.user_id, s.csrf_token, s.expires_at, u.lang FROM web_sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?',
        idHash,
      );
      if (r && r.expires_at > Date.now()) {
        const user = getUserById(ctx.db, r.user_id);
        if (user) res.locals['session'] = { user, csrfToken: r.csrf_token, idHash } satisfies WebSession;
        // Emails that Tern sends by itself are written in the language that somebody last used here.
        const { lang } = tr(res);
        if (r.lang !== lang) ctx.db.run('UPDATE users SET lang = ? WHERE id = ?', lang, r.user_id);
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

const nextCookie = (ctx: AppContext) => hostCookie(ctx, 'tern_next');

/**
 * Remembers where to go once somebody has opened the link in an email. This stays in the browser of the person who asked
 * and never gets into the email: otherwise, anyone could have Tern send people a link to a page of their choice, such as
 * the one that lets an app in.
 */
export function keepNext(ctx: AppContext, res: Response, next: unknown): void {
  const path = safeNext(next);
  if (path === '/app' || path.length > 2000) res.clearCookie(nextCookie(ctx), cookieOptions(ctx));
  else res.cookie(nextCookie(ctx), path, { ...cookieOptions(ctx), maxAge: 3600_000 });
}

/** The page that `keepNext` remembered in this browser, or else the start page. */
export function takeNext(ctx: AppContext, req: Request, res: Response): string {
  const next = safeNext(parseCookies(req.headers.cookie)[nextCookie(ctx)]);
  if (next !== '/app') res.clearCookie(nextCookie(ctx), cookieOptions(ctx));
  return next;
}

export function requireLogin(req: Request, res: Response, next: NextFunction): void {
  if (currentSession(res)) return next();
  res.redirect(303, `/login?next=${encodeURIComponent(safeNext(req.originalUrl))}`);
}

/** CSRF: the form token must match the session, and a present Origin header must be ours. */
export function requireCsrf(ctx: AppContext) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isOwnForm(ctx, req, res, req.body?._csrf)) next();
  };
}

/** Whether a form comes from one of Tern's own pages. `sent` is its field `_csrf`. If not, this answers with the reason. */
export function isOwnForm(ctx: AppContext, req: Request, res: Response, sent: unknown): boolean {
  const s = currentSession(res);
  const origin = req.headers.origin;
  const { error } = tr(res).t;
  const problem =
    origin && origin !== ctx.cfg.publicBaseUrl ? error.crossSite : !s || typeof sent !== 'string' || !sent || !timingSafeEqualStr(sent, s.csrfToken) ? error.formExpired : undefined;
  if (problem) res.status(403).type('text/plain').send(problem);
  return problem === undefined;
}

/** What counts as one visitor when limiting something: one connection usually has a whole /64 of IPv6 addresses. */
export function networkOf(ip: string): string {
  return ip.includes(':') && !ip.includes('.') ? `${ip.split('::')[0]!.split(':').slice(0, 4).join(':')}::` : ip;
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

/** Results of the last seconds, by form: after a double click, the second answer must be the same as the first. */
export function justNow<T>() {
  const results = new Map<string, T>();
  return {
    get: (key: string) => results.get(key),
    keep(key: string, result: T): T {
      results.set(key, result);
      setTimeout(() => results.delete(key), 10_000).unref();
      return result;
    },
  };
}

import express, { type NextFunction, type Request, type Response } from 'express';
import type { AppContext } from '../context.js';
import type { MenuItem, Notice } from '../extension.js';
import { PlanError } from '../plans/common.js';
import { glide } from './brand.js';
import { html, type Raw } from './html.js';
import { sameLanguage, tr } from './i18n/index.js';
import { layout, type LayoutOptions } from './layout.js';
import { currentSession, safeNext, type WebSession } from './session.js';

/** Messages after an action that report a problem; the others report success. */
const PROBLEMS = new Set(['connected_no_ig', 'connected_missing_scopes', 'connect_missing_scopes', 'connect_canceled', 'invite_failed', 'files_kept']);

/** The message that `?msg=` stands for, after an action that led back to a page. */
export function flashFrom(req: Request, res: Response): LayoutOptions['flash'] {
  const done: Record<string, string> = tr(res).t.done;
  const msg = req.query['msg'];
  if (typeof msg !== 'string' || !Object.hasOwn(done, msg)) return undefined;
  return { kind: PROBLEMS.has(msg) ? 'error' : 'info', text: done[msg]! };
}

/** Reads what a form sends. */
export const form = express.urlencoded({ extended: false, limit: '64kb' });

export const csrfField = (s: WebSession) => html`<input type="hidden" name="_csrf" value="${s.csrfToken}">`;

/**
 * For forms that people send before they are signed in. There is no session to check them with yet, so what the browser
 * says about where the form comes from has to do.
 */
export function ownFormsOnly(ctx: AppContext) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const { origin } = req.headers;
    if (!origin || origin === ctx.cfg.publicBaseUrl) return next();
    const { error } = tr(res).t;
    errorPage(res, 403, error.blocked, error.crossSite);
  };
}

/** Why an extension refuses something, in the visitor's language, or undefined if it doesn't. */
export function whyNot(ctx: AppContext, res: Response, ask: () => void): string | undefined {
  try {
    ask();
    return undefined;
  } catch (err) {
    if (err instanceof PlanError) return ctx.extensions.problem(err.message, tr(res));
    throw err;
  }
}

/** Lets `page` show what extensions add: links in the header and at the bottom, and lines at the top. */
export function menuMiddleware(ctx: AppContext) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const s = currentSession(res);
    const { path } = req;
    if (s) {
      res.locals['menu'] = () => ctx.extensions.menu({ user: s.user, lang: tr(res).lang });
      res.locals['notices'] = () => ctx.extensions.notices({ user: s.user, lang: tr(res).lang, workspaceId: res.locals['workspaceId'] });
    } else {
      res.locals['visitorMenu'] = () => ctx.extensions.visitorMenu(tr(res).lang, path);
    }
    res.locals['footer'] = () => ctx.extensions.footer(tr(res).lang);
    next();
  };
}

/** Sends a whole page around `body`, in the visitor's language. */
export function page(
  res: Response,
  title: string,
  body: Raw,
  status = 200,
  flash?: LayoutOptions['flash'],
  look?: LayoutOptions['look'],
  more: Pick<LayoutOptions, 'head' | 'addresses' | 'bar'> = {},
): void {
  const s = currentSession(res);
  // Switching the language opens the same page again. A page that answers a form can't be opened again, so go elsewhere:
  // for signing in and the like to the empty form, which has the same address.
  const { method, originalUrl, body: sent } = res.req;
  const empty = sent?.next === undefined ? originalUrl : `${originalUrl.split('?')[0]}?next=${encodeURIComponent(safeNext(sent.next))}`;
  const here = method === 'GET' && !originalUrl.startsWith('/connect/') ? originalUrl : look === 'signin' ? empty : '/app';
  const links = (place: 'menu' | 'visitorMenu' | 'footer') => (res.locals[place] as (() => MenuItem[]) | undefined)?.().map((m) => ({ ...m, href: sameLanguage(res, m.href) }));
  // Pages with a single question or message stay as they are.
  const isWhole = look === undefined || look === 'page' || look === 'wide';
  const notices = isWhole ? (res.locals['notices'] as (() => Notice[]) | undefined)?.() : undefined;
  res
    .status(status)
    .vary('Accept-Language, Cookie')
    .type('html')
    .send(layout({ translation: tr(res), here, home: sameLanguage(res, s ? '/app' : '/'), title, body, userEmail: s?.user.email, csrf: s?.csrfToken, menu: links('menu') ?? (isWhole ? links('visitorMenu') : undefined), footer: links('footer'), notices, flash, look, ...more }));
}

export function errorPage(res: Response, status: number, title: string, text: string, back = { href: '/app', label: tr(res).t.backToTern }): void {
  page(
    res,
    title,
    html`<div class="card">${glide(44, 'light')}<h1>${title}</h1><p>${text}</p><p><a class="btn" href="${back.href}">${back.label}</a></p></div>`,
    status,
    undefined,
    'center',
  );
}

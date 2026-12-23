import express, { type NextFunction, type Request, type Response } from 'express';
import type { AppContext } from '../context.js';
import type { MenuItem } from '../extension.js';
import { glide } from './brand.js';
import { html, type Raw } from './html.js';
import { tr } from './i18n/index.js';
import { layout, type LayoutOptions } from './layout.js';
import { currentSession, safeNext, type WebSession } from './session.js';

/** Reads what a form sends. */
export const form = express.urlencoded({ extended: false, limit: '64kb' });

export const csrfField = (s: WebSession) => html`<input type="hidden" name="_csrf" value="${s.csrfToken}">`;

/** Lets `page` show the links that extensions add to the header. */
export function menuMiddleware(ctx: AppContext) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    const s = currentSession(res);
    if (s) res.locals['menu'] = () => ctx.extensions.menu({ user: s.user, lang: tr(res).lang });
    next();
  };
}

/** Sends a whole page around `body`, in the visitor's language. */
export function page(res: Response, title: string, body: Raw, status = 200, flash?: LayoutOptions['flash'], look?: LayoutOptions['look']): void {
  const s = currentSession(res);
  // Switching the language opens the same page again. A page that answers a form can't be opened again, so go elsewhere:
  // for signing in and the like to the empty form, which has the same address.
  const { method, originalUrl, body: sent } = res.req;
  const empty = sent?.next === undefined ? originalUrl : `${originalUrl.split('?')[0]}?next=${encodeURIComponent(safeNext(sent.next))}`;
  const here = method === 'GET' && !originalUrl.startsWith('/connect/') ? originalUrl : look === 'signin' ? empty : '/app';
  const menu = (res.locals['menu'] as (() => MenuItem[]) | undefined)?.();
  res
    .status(status)
    .vary('Accept-Language, Cookie')
    .type('html')
    .send(layout({ translation: tr(res), here, title, body, userEmail: s?.user.email, csrf: s?.csrfToken, menu, flash, look }));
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

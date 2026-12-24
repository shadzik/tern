import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { chooseEmails, emailChoice } from '../notices.js';
import { isStopKey } from '../report/letter.js';
import { sourcesOf } from '../report/numbers.js';
import { getUserById, type Role } from '../repo.js';
import { html, type Raw } from './html.js';
import { tr } from './i18n/index.js';
import { csrfField, errorPage, form, page, whyNot } from './page.js';
import { LoginLimiter, currentSession, requireCsrf, requireLogin } from './session.js';

/** The part of the workspace page about the weekly report. Undefined if there can't be one. */
export function reportCard(ctx: AppContext, res: Response, wsId: string): Raw | undefined {
  if (!ctx.mail || sourcesOf(ctx, wsId).length === 0 || whyNot(ctx, res, () => ctx.extensions.beforeReport(wsId))) return undefined;
  const s = currentSession(res)!;
  const t = tr(res).t.report;
  return html`<h2>${t.title}</h2><div class="card"><p>${emailChoice(ctx, s.user.id).report ? t.card : t.cardOff}</p>
    <form method="post" action="/app/w/${wsId}/report">${csrfField(s)}<button class="secondary slim" type="submit">${t.now}</button></form>
    <p class="small" style="margin:12px 0 0"><a href="/account">${t.choose}</a></p></div>`;
}

export function reportPages(r: Router, ctx: AppContext, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  // Every report asks the networks dozens of times.
  const requests = new LoginLimiter(3, 3600_000);

  r.post('/app/w/:ws/report', form, requireLogin, requireCsrf(ctx), (req, res) => {
    const wsId = String(req.params['ws']);
    if (!membership(req, res, wsId)) return;
    const { t, lang } = tr(res);
    const { user } = currentSession(res)!;
    const back = { href: `/app/w/${wsId}`, label: t.backToTern };
    if (!ctx.mail || sourcesOf(ctx, wsId).length === 0) return errorPage(res, 409, t.report.title, t.report.impossible, back);
    const why = whyNot(ctx, res, () => ctx.extensions.beforeReport(wsId));
    if (why) return errorPage(res, 403, t.report.title, why, back);
    if (!requests.allow(`${user.id} ${wsId}`)) return errorPage(res, 429, t.report.title, t.report.tooMany, back);
    ctx.reports.sendNow(wsId, user.id, lang);
    res.redirect(303, `/app/w/${wsId}?msg=report_coming`);
  });

  /** Whom the link in an email belongs to. It works without signing in, and all it can do is to switch the report off. */
  const reader = (req: Request, res: Response): string | undefined => {
    const { user, key } = req.query;
    if (typeof user === 'string' && typeof key === 'string' && isStopKey(ctx, user, key) && getUserById(ctx.db, user)) return user;
    const { t } = tr(res);
    errorPage(res, 404, t.error.notFound, t.report.badLink, { href: '/account', label: t.account.title });
    return undefined;
  };

  // Some mail programs open every link in an email, so opening it changes nothing yet.
  r.get('/emails/report/off', (req, res) => {
    if (!reader(req, res)) return;
    const t = tr(res).t.report.stop;
    page(res, t.title, html`<div class="card"><h1>${t.title}</h1><p>${t.text}</p><form method="post" action="${req.originalUrl}"><button type="submit">${t.button}</button></form></div>`, 200, undefined, 'center');
  });

  // Mail programs send this too, when somebody uses their own button for it.
  r.post('/emails/report/off', (req, res) => {
    const user = reader(req, res);
    if (!user) return;
    chooseEmails(ctx, user, { ...emailChoice(ctx, user), report: false });
    const { t } = tr(res);
    page(res, t.report.stop.done, html`<div class="card"><h1>${t.report.stop.done}</h1><p>${t.report.stop.doneText}</p><p><a class="btn" href="/account">${t.account.title}</a></p></div>`, 200, undefined, 'center');
  });
}

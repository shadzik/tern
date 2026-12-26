import { pipeline } from 'node:stream/promises';
import type { Router } from 'express';
import { AccountError, deleteAccount, fingerprint, whatHappens, type Leaving } from '../account/delete.js';
import { prepareExport } from '../account/export.js';
import type { AppContext } from '../context.js';
import { verifyPassword } from '../crypto.js';
import { networkConnectionsBy } from '../networks/store.js';
import { chooseEmails, emailChoice } from '../notices.js';
import { passkeysOf, siteOf } from '../passkeys.js';
import { getUserById, listMemberships } from '../repo.js';
import { twoFactorOf } from '../two-factor.js';
import { youtubeNote } from './disconnect.js';
import { html, raw } from './html.js';
import { tr, type Texts } from './i18n/index.js';
import { csrfField, errorPage, flashFrom, form, page } from './page.js';
import { LoginLimiter, currentSession, destroySession, justNow, requireCsrf, requireLogin } from './session.js';
import { tellAboutDeletion } from './workspaces.js';

type Res = Parameters<typeof page>[0];
type Problem = keyof Texts['account']['problem'];

const STATUS: Record<Problem, number> = { password: 401, tooMany: 429, choose: 422, busy: 409, changed: 409 };

/** What people can do with their own account: take their data with them, and delete it. */
export function accountPages(r: Router, ctx: AppContext): void {
  const { db } = ctx;
  const csrf = requireCsrf(ctx);
  // The password is asked for again before a deletion, and nobody at someone else's desk may try one after the other.
  const attempts = new LoginLimiter(10);
  const downloads = new LoginLimiter(5, 3600_000);

  r.get('/account', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const { t: all, day } = tr(res);
    const t = all.account;
    const { created_at: since } = db.get<{ created_at: number }>('SELECT created_at FROM users WHERE id = ?', s.user.id)!;
    const workspaces = listMemberships(db, s.user.id);
    const protectedNow = twoFactorOf(db, s.user.id) !== undefined;
    const passkeys = passkeysOf(db, s.user.id).length;
    const emails = emailChoice(ctx, s.user.id);
    const choice = (name: keyof typeof emails) => html`<label class="check"><input type="checkbox" name="${name}" value="1"${emails[name] ? raw(' checked') : ''}> ${all.notices.setting[name]}</label>`;
    page(
      res,
      t.title,
      html`<h1>${t.title}</h1><div class="columns"><div>
        ${siteOf(ctx.cfg) ? html`<section><h2>${all.passkeys.title}</h2><div class="card">${passkeys > 0 ? html`<p><span class="pill ok">${all.passkeys.count(passkeys)}</span></p>` : ''}<p>${all.passkeys.text}</p>
          <p><a class="btn${passkeys > 0 ? ' secondary' : ''}" href="/account/passkeys">${passkeys > 0 ? all.passkeys.manage : all.passkeys.add}</a></p></div></section>` : ''}
        <section><h2>${all.twoFactor.title}</h2><div class="card"><p><span class="pill ${protectedNow ? 'ok' : 'warn'}">${protectedNow ? all.twoFactor.isOn : all.twoFactor.isOff}</span></p><p>${all.twoFactor.text}</p>
          <p><a class="btn${protectedNow ? ' secondary' : ''}" href="/account/two-factor">${protectedNow ? all.twoFactor.manage : all.twoFactor.setUp}</a></p></div></section>
        ${ctx.mail ? html`<section><h2>${all.notices.setting.title}</h2><div class="card"><p>${all.notices.setting.text}</p>
          <form method="post" action="/account/emails">${csrfField(s)}${choice('posts')}${choice('logins')}${choice('report')}<button type="submit">${all.notices.setting.save}</button></form></div></section>` : ''}
        <section><h2>${t.download}</h2><div class="card"><p>${t.downloadText}</p><p class="small muted">${t.downloadHelp}</p>
          <form method="post" action="/account/export">${csrfField(s)}<button type="submit">${t.downloadButton}</button></form></div></section>
        <section><h2>${t.remove}</h2><div class="card"><p>${t.removeText}</p><p><a class="btn secondary" href="/account/delete">${t.removeStart}</a></p></div></section>
      </div><aside>
        <h2>${t.details}</h2>
        <div class="card"><dl class="times"><dt>${all.signIn.email}</dt><dd>${s.user.email}</dd>
          ${s.user.name ? html`<dt>${t.name}</dt><dd>${s.user.name}</dd>` : ''}
          <dt>${t.since}</dt><dd>${day(since)}</dd></dl></div>
        <h2>${t.workspaces}</h2><div class="card">
          ${workspaces.length > 0 ? html`<table>${workspaces.map((w) => html`<tr><td><a href="/app/w/${w.id}">${w.name}</a></td><td class="fit muted small">${all.role[w.role]}</td></tr>`)}</table>` : ''}
          <p style="margin-top:12px"><a class="btn secondary slim" href="/app/workspaces/new">${all.workspaces.create}</a></p></div>
      </aside></div>`,
      200,
      flashFrom(req, res),
    );
  });

  r.post('/account/emails', form, requireLogin, csrf, (req, res) => {
    chooseEmails(ctx, currentSession(res)!.user.id, { posts: req.body?.posts === '1', logins: req.body?.logins === '1', report: req.body?.report === '1' });
    res.redirect(303, '/account?msg=saved');
  });

  // ---------- Taking the data along ----------
  r.post('/account/export', form, requireLogin, csrf, async (req, res) => {
    const { user } = currentSession(res)!;
    const { t } = tr(res);
    if (!downloads.allow(user.id)) return errorPage(res, 429, t.account.tooManyTitle, t.account.tooManyText, { href: '/account', label: t.account.back });
    const file = prepareExport(ctx, user.id);
    db.audit(null, user.id, 'account.export', { ip: req.ip });
    res.set({
      'Content-Type': 'application/zip',
      'Content-Length': String(file.size),
      'Content-Disposition': `attachment; filename="${file.fileName}"`,
      'Cache-Control': 'no-store',
    });
    try {
      await pipeline(file.stream(), res);
    } catch (err) {
      // The browser sees that the file is incomplete. Often it is the browser that stopped.
      ctx.log.warn('export broke off', { userId: user.id, err: String(err) });
    }
  });

  // ---------- Deleting it ----------
  const fateOf = (res: Res, w: Leaving, choices: ReadonlyMap<string, string>) => {
    const { t: all, lang, number } = tr(res);
    const t = all.account.fate;
    const logins = w.logins.map((n) => all.network[n]).join(', ');
    const content = html`<p class="small muted">${t.posts(number(w.posts))}<br>${t.media(number(w.media))}</p>`;
    const pill = html`<span class="pill ${w.fate === 'keep' ? 'ok' : w.fate === 'delete' ? 'bad' : 'warn'}">${t.pill[w.fate]}</span>`;
    const head = html`<p class="row"><strong>${w.name}</strong><span class="spacer"></span>${pill}</p>`;
    const notes = ctx.extensions.deletionNotes({ user: currentSession(res)!.user, lang, workspaceId: w.id, fate: w.fate }).map((note) => html`<p>${note}</p>`);
    if (w.fate === 'delete') return html`<div class="card">${head}<p>${t.delete}</p>${content}${notes}</div>`;
    if (w.fate === 'keep') return html`<div class="card">${head}<p>${t.keep}</p>${logins ? html`<p class="small">${t.logins(logins)}</p>` : ''}${notes}</div>`;
    const field = `ws_${w.id}`;
    const chosen = choices.get(w.id);
    const option = (value: string, label: string) => html`<option value="${value}" ${value === chosen ? 'selected' : ''}>${label}</option>`;
    return html`<div class="card">${head}<p>${t.choose}</p>${content}${notes}
      <label for="${field}">${t.what}</label><select id="${field}" name="${field}" required><option value="">${t.pick}</option>
        ${w.others.map((o) => option(o.id, t.handOver(o.email)))}${option('delete', t.deleteForAll)}</select>
      <p class="small muted" style="margin-top:12px">${t.handOverHelp}${logins ? html` ${t.logins(logins)}` : ''}</p></div>`;
  };

  const deletePage = (res: Res, problem?: Problem, choices: ReadonlyMap<string, string> = new Map()) => {
    const s = currentSession(res)!;
    const { t: all } = tr(res);
    const t = all.account;
    const list = whatHappens(db, s.user.id);
    page(
      res,
      t.remove,
      html`<div style="max-width:680px"><p class="crumb"><a href="/account">${t.title}</a></p><h1>${t.remove}</h1>
      ${problem ? html`<p class="flash error" role="alert">${t.problem[problem]}</p>` : ''}
      <p>${t.final((label) => html`<a href="/account">${label}</a>`)}</p>
      <form method="post" action="/account/delete">${csrfField(s)}<input type="hidden" name="seen" value="${fingerprint(list)}">
        ${list.length > 0 ? html`<h2>${t.workspaces}</h2>${list.map((w) => fateOf(res, w, choices))}` : ''}
        <h2>${t.alsoTitle}</h2><div class="card"><p>${t.apps}</p>${youtubeNote(db, all, networkConnectionsBy(db, s.user.id), s.user.id)}<p>${t.published}</p></div>
        <h2>${t.confirmTitle}</h2><div class="card">
          <input type="email" value="${s.user.email}" autocomplete="username" hidden readonly>
          <label for="password" style="margin-top:0">${t.password}</label><input id="password" type="password" name="password" autocomplete="current-password" maxlength="200" required>
          <div class="row" style="margin-top:20px"><button class="danger" type="submit">${t.removeNow}</button><a href="/account">${t.cancel}</a></div></div>
      </form></div>`,
      problem ? STATUS[problem] : 200,
    );
  };

  r.get('/account/delete', requireLogin, (_req, res) => deletePage(res));

  /** The forms that deleted an account in the last seconds: after a double click, the second one must not end on the sign-in page. */
  const done = justNow<true>();
  const gone = (res: Res) => res.redirect(303, '/account/deleted');

  r.post('/account/delete', form, (req, res, next) => (done.get(String(req.body?._csrf)) ? gone(res) : next()), requireLogin, csrf, async (req, res) => {
    const { user, csrfToken } = currentSession(res)!;
    const { t, lang } = tr(res);
    const choices = new Map(
      Object.entries((req.body ?? {}) as Record<string, unknown>).flatMap(([k, v]): Array<[string, string]> => (k.startsWith('ws_') && typeof v === 'string' && v ? [[k.slice(3), v]] : [])),
    );
    if (!attempts.allow(user.id)) return deletePage(res, 'tooMany', choices);
    const { password_hash: hash } = db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', user.id)!;
    const right = await verifyPassword(String(req.body?.password ?? ''), hash);
    if (!getUserById(db, user.id)) return gone(res);
    if (!right) return deletePage(res, 'password', choices);
    attempts.reset(user.id);
    let lost: Leaving[];
    try {
      lost = await deleteAccount(ctx, user.id, choices, String(req.body?.seen ?? ''));
    } catch (err) {
      if (err instanceof AccountError) return deletePage(res, err.problem, choices);
      throw err;
    }
    done.keep(csrfToken, true);
    destroySession(ctx, req, res);
    gone(res);

    const { subject, paragraphs } = t.account.mail;
    ctx.mail?.send(user.email, { lang, subject, paragraphs: paragraphs(ctx.extensions.contacts.support) }).catch((err: unknown) => ctx.log.error('email about a deleted account not sent', { userId: user.id, err: String(err) }));
    for (const w of lost) tellAboutDeletion(ctx, res, w.name, w.others);
  });

  r.get('/account/deleted', (_req, res) => {
    const { t } = tr(res);
    errorPage(res, 200, t.account.goneTitle, t.account.goneText, { href: '/login', label: t.signIn.title });
  });
}

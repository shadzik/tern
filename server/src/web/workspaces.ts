import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { sha256Hex, verifyPassword } from '../crypto.js';
import { listNetworkConnections } from '../networks/store.js';
import { languageOf } from '../notices.js';
import { MAX_NAME, cleanName, getWorkspace, listMembers, type Role, type User } from '../repo.js';
import { MAX_OWNED, WorkspaceError, addWorkspace, deleteWorkspace, lossFingerprint, renameWorkspace, whatGoes } from '../workspaces.js';
import { youtubeNote } from './disconnect.js';
import { html, type Raw } from './html.js';
import { tr, translation, type Texts } from './i18n/index.js';
import { csrfField, errorPage, form, page } from './page.js';
import { nameForEmail } from './people.js';
import { LoginLimiter, currentSession, justNow, requireCsrf, requireLogin, type WebSession } from './session.js';

type Problem = Exclude<keyof Texts['account']['problem'], 'choose'>;
const STATUS: Record<Problem, number> = { password: 401, tooMany: 429, busy: 409, changed: 409 };

/** Tells people that a workspace they were in is gone, in their language if Tern knows it. */
export function tellAboutDeletion(ctx: AppContext, res: Response, name: string, people: readonly User[]): void {
  for (const p of people) {
    const { t, lang } = translation(languageOf(ctx, p.id) ?? tr(res).lang);
    const { subject, text } = t.workspaces.remove.mail;
    ctx.mail?.send(p.email, { lang, subject, paragraphs: text(nameForEmail(name)) }).catch((err: unknown) => ctx.log.error('email about a deleted workspace not sent', { userId: p.id, err: String(err) }));
  }
}

/** The owner's form for the name, on the page of the workspace. */
export const nameForm = (s: WebSession, t: Texts, ws: { id: string; name: string }): Raw =>
  html`<form method="post" action="/app/w/${ws.id}/name">${csrfField(s)}<label for="name" style="margin-top:0">${t.workspaces.name}</label>
    <input id="name" type="text" name="name" value="${ws.name}" maxlength="${MAX_NAME}" autocomplete="off" required>
    <button class="secondary slim" type="submit" style="margin-top:12px">${t.workspaces.rename}</button></form>`;

/** Creating, renaming and deleting workspaces. `membership` answers visitors who are not in a workspace. */
export function workspacePages(r: Router, ctx: AppContext, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  const { db } = ctx;
  const csrf = requireCsrf(ctx);

  // ---------- Creating ----------
  const perDay = new LoginLimiter(20, 24 * 3600_000);
  const created = justNow<string>();

  const newPage = (res: Response, name = '', problem?: string, status = 200) => {
    const s = currentSession(res)!;
    const { t: all } = tr(res);
    const t = all.workspaces;
    page(
      res,
      t.create,
      html`<div style="max-width:680px"><p class="crumb"><a href="/app?all=1">${t.title}</a></p><h1>${t.create}</h1>
      ${problem ? html`<p class="flash error" role="alert">${problem}</p>` : ''}
      <p>${t.createText}</p>
      <form class="card" method="post" action="/app/workspaces">${csrfField(s)}
        <label for="name" style="margin-top:0">${t.name}</label><input id="name" type="text" name="name" value="${name}" maxlength="${MAX_NAME}" autocomplete="off" required>
        <div class="row" style="margin-top:20px"><button type="submit">${t.createNow}</button><a href="/app?all=1">${all.account.cancel}</a></div></form>
      <p class="small muted">${t.createApps}</p></div>`,
      status,
    );
  };

  r.get('/app/workspaces/new', requireLogin, (_req, res) => newPage(res));

  r.post('/app/workspaces', form, requireLogin, csrf, (req, res) => {
    const s = currentSession(res)!;
    const t = tr(res).t.workspaces;
    const name = cleanName(req.body?.name);
    if (!name) return newPage(res, '', t.noName, 422);
    const key = sha256Hex(`${s.idHash} ${name}`);
    const open = (id: string) => res.redirect(303, `/app/w/${id}?msg=workspace_created`);
    // After a double click there is one workspace, not two.
    const before = created.get(key);
    if (before) return open(before);
    if (!perDay.allow(s.user.id)) return newPage(res, name, t.tooManyToday, 429);
    try {
      open(created.keep(key, addWorkspace(db, name, s.user.id).id));
    } catch (err) {
      if (err instanceof WorkspaceError && err.problem === 'tooMany') return newPage(res, name, t.tooMany(MAX_OWNED, ctx.extensions.contacts.support), 422);
      throw err;
    }
  });

  // ---------- For owners ----------
  /** The workspace, if this person is one of its owners. Undefined after an answer that says why not. */
  const asOwner = (req: Request, res: Response): string | undefined => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (role === 'owner') return wsId;
    const { t } = tr(res);
    if (role) errorPage(res, 403, t.error.notAllowed, t.workspaces.ownersOnly, { href: `/app/w/${wsId}`, label: t.workspaces.back });
    return undefined;
  };

  r.post('/app/w/:ws/name', form, requireLogin, csrf, (req, res) => {
    const wsId = asOwner(req, res);
    if (!wsId) return;
    const { t } = tr(res);
    const name = cleanName(req.body?.name);
    if (!name) return errorPage(res, 422, t.error.notSaved, t.workspaces.noName, { href: `/app/w/${wsId}`, label: t.workspaces.back });
    renameWorkspace(db, wsId, name, currentSession(res)!.user.id);
    res.redirect(303, `/app/w/${wsId}?msg=saved`);
  });

  // ---------- Deleting ----------
  // The password is asked for again, and nobody at someone else's desk may try one after the other.
  const attempts = new LoginLimiter(10);
  const deleted = justNow<true>();

  const deletePage = (res: Response, wsId: string, problem?: Problem) => {
    const s = currentSession(res)!;
    const { t: all, lang, number } = tr(res);
    const t = all.workspaces.remove;
    const loss = whatGoes(db, wsId);
    const others = loss.members.filter((m) => m.id !== s.user.id);
    page(
      res,
      t.title,
      html`<div style="max-width:680px"><p class="crumb"><a href="/app/w/${wsId}">${loss.name}</a></p><h1>${t.title}</h1>
      ${problem ? html`<p class="flash error" role="alert">${all.account.problem[problem]}</p>` : ''}
      <p>${all.account.final((label) => html`<a href="/account">${label}</a>`)}</p>
      <form method="post" action="/app/w/${wsId}/delete">${csrfField(s)}<input type="hidden" name="seen" value="${lossFingerprint(loss)}">
        <h2>${loss.name}</h2><div class="card"><p>${t.everything}</p>
          <p class="small muted">${all.account.fate.posts(number(loss.posts))}<br>${all.account.fate.media(number(loss.media))}${
            loss.connected.length > 0 ? html`<br>${t.connected(loss.connected.map((n) => all.network[n]).join(', '))}` : ''
          }</p>${ctx.extensions.deletionNotes({ user: s.user, lang, workspaceId: wsId, fate: 'delete' }).map((note) => html`<p>${note}</p>`)}</div>
        ${others.length > 0
          ? html`<h2>${t.others}</h2><div class="card"><ul style="margin:0 0 12px;padding-left:20px">${others.map((m) => html`<li>${m.email}</li>`)}</ul><p>${ctx.mail ? t.told : t.notTold}</p></div>`
          : ''}
        <h2>${all.account.alsoTitle}</h2><div class="card"><p>${t.apps}</p>${youtubeNote(db, all, listNetworkConnections(db, wsId), s.user.id)}<p>${all.account.published}</p></div>
        <h2>${all.account.confirmTitle}</h2><div class="card">
          <input type="email" value="${s.user.email}" autocomplete="username" hidden readonly>
          <label for="password" style="margin-top:0">${all.account.password}</label><input id="password" type="password" name="password" autocomplete="current-password" maxlength="200" required>
          <div class="row" style="margin-top:20px"><button class="danger" type="submit">${t.now}</button><a href="/app/w/${wsId}">${all.account.cancel}</a></div></div>
      </form></div>`,
      problem ? STATUS[problem] : 200,
    );
  };

  r.get('/app/w/:ws/delete', requireLogin, (req, res) => {
    const wsId = asOwner(req, res);
    if (wsId) deletePage(res, wsId);
  });

  r.post('/app/w/:ws/delete', form, requireLogin, csrf, async (req, res) => {
    const { user, idHash } = currentSession(res)!;
    const key = `${idHash} ${String(req.params['ws'])}`;
    const gone = () => res.redirect(303, '/app?all=1&msg=workspace_deleted');
    if (deleted.get(key)) return gone();
    const wsId = asOwner(req, res);
    if (!wsId) return;
    if (!attempts.allow(user.id)) return deletePage(res, wsId, 'tooMany');
    const { password_hash: hash } = db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', user.id)!;
    const right = await verifyPassword(String(req.body?.password ?? ''), hash);
    // Checking a password takes a moment. The other half of a double click may have been faster.
    if (deleted.get(key)) return gone();
    if (!asOwner(req, res)) return;
    if (!right) return deletePage(res, wsId, 'password');
    attempts.reset(user.id);
    try {
      // The workspace is out of the database before this waits for the files.
      const removing = deleteWorkspace(ctx, wsId, user.id, String(req.body?.seen ?? ''));
      if (!getWorkspace(db, wsId)) deleted.keep(key, true);
      const loss = await removing;
      gone();
      tellAboutDeletion(ctx, res, loss.name, loss.members.filter((m) => m.id !== user.id));
    } catch (err) {
      if (err instanceof WorkspaceError && (err.problem === 'busy' || err.problem === 'changed')) return deletePage(res, wsId, err.problem);
      throw err;
    }
  });
}

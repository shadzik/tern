import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import {
  PeopleError,
  acceptInvitation,
  changeRole,
  invitationOf,
  invitationToken,
  invite,
  isOnlyOwner,
  leaveWorkspace,
  listInvitations,
  loginsBy,
  markInvitationFailed,
  removePerson,
  withdrawInvitation,
  type Invitation,
} from '../people.js';
import { listNetworkConnections } from '../networks/store.js';
import { withdrawGoogle } from '../networks/withdraw.js';
import { PlanError } from '../plans/common.js';
import { createUser, getRole, getUserByEmail, getWorkspace, listMembers, type Role } from '../repo.js';
import { youtubeNote } from './disconnect.js';
import { html, raw, type Raw } from './html.js';
import { tr, type Lang } from './i18n/index.js';
import { csrfField, errorPage, flashFrom, form, ownFormsOnly, page, whyNot } from './page.js';
import { LoginLimiter, createSession, currentSession, networkOf, requireCsrf, requireLogin } from './session.js';

const HOUR = 3600_000;
/** How long an owner waits to hear that the mail server refuses an address. A slow one can take minutes, and the page shows it later. */
const WAIT_FOR_MAIL_MS = 2000;

/**
 * Plain addresses only, as browsers check them, with a dot in the domain. Without letters that merely look like others,
 * nobody can get an account with an address that resembles somebody else's.
 */
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * The name of a workspace for an email to somebody who may not know the sender, or null if it could pass for a message of
 * its own: mail programs turn addresses into links, and nobody should be able to have Tern send people theirs.
 */
export const nameForEmail = (name: string): string | null => (name.length > 60 || /[/\\@:]|\.\S|www|https?/i.test(name) ? null : name.replace(/\s+/g, ' ').trim());

const roleOf = (v: unknown): Role => (v === 'owner' ? 'owner' : 'member');
const problemBox = (problem: string | undefined) => (problem ? html`<p class="flash error" role="alert">${problem}</p>` : '');
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const command = (text: string) => html`<span class="mono">${text}</span>`;

/** Who is in a workspace: inviting people, their roles, and leaving. `membership` answers visitors who are not in it. */
export function peoplePages(r: Router, ctx: AppContext, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  const { db, mail } = ctx;
  const csrf = requireCsrf(ctx);
  const peopleUrl = (wsId: string) => `/app/w/${wsId}/people`;

  /** The workspace, if this person is one of its owners. Undefined after an answer that says why not. */
  const asOwner = (req: Request, res: Response): string | undefined => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (role === 'owner') return wsId;
    const { t } = tr(res);
    if (role) errorPage(res, 403, t.error.notAllowed, t.people.ownersOnly, { href: peopleUrl(wsId), label: t.people.back });
    return undefined;
  };

  /** Why nobody else can be invited, in the visitor's language. */
  const noRoom = (res: Response, wsId: string): string | undefined => whyNot(ctx, res, () => ctx.extensions.beforeMember({ workspaceId: wsId, step: 'invite' }));

  // ---------- Everyone in a workspace ----------
  const peoplePage = (req: Request, res: Response, wsId: string, role: Role, filled: { email?: string; role?: Role; problem?: string } = {}, status = 200) => {
    const s = currentSession(res)!;
    const { t: all, day } = tr(res);
    const t = all.people;
    const isOwner = role === 'owner';
    const open = isOwner ? listInvitations(db, wsId) : [];
    const full = isOwner && mail ? noRoom(res, wsId) : undefined;
    const button = (i: Invitation, action: string, label: string, name: string) =>
      html`<form method="post" action="${peopleUrl(wsId)}/invitations/${i.id}/${action}">${csrfField(s)}<button class="secondary slim" type="submit" aria-label="${name}">${label}</button></form>`;
    page(
      res,
      t.title,
      html`<p class="crumb"><a href="/app/w/${wsId}">${getWorkspace(db, wsId)!.name}</a></p><h1>${t.title}</h1>
      <div class="columns"><div>
        <section><h2>${t.inWorkspace}</h2><div class="card"><table>${listMembers(db, wsId).map((m) => {
          const me = m.id === s.user.id;
          return html`<tr><td><strong>${m.email}</strong><br><span class="small muted">${[all.role[m.role], me ? t.you : ''].filter(Boolean).join(', ')}</span></td>
            ${isOwner ? html`<td class="fit"><a class="btn secondary slim" href="${peopleUrl(wsId)}/${m.id}" aria-label="${t.changeName(m.email)}">${t.change}</a></td>` : ''}</tr>`;
        })}</table>${isOwner ? '' : html`<p style="margin-top:12px"><a class="btn secondary slim" href="${peopleUrl(wsId)}/${s.user.id}">${t.leave}</a></p>`}</div></section>
        ${open.length > 0
          ? html`<section><h2>${t.openTitle}</h2><div class="card"><table>${open.map(
              (i) => html`<tr><td><strong>${i.email}</strong>${i.failed ? html` <span class="pill bad">${t.notSent}</span>` : ''}<br><span class="small muted">${all.role[i.role]}, ${t.until(day(i.expiresAt))}</span></td>
                <td class="fit"><div class="row end">${mail ? button(i, 'send', t.again, t.againName(i.email)) : ''}${button(i, 'withdraw', t.withdraw, t.withdrawName(i.email))}</div></td></tr>`,
            )}</table></div></section>`
          : ''}
      </div>${isOwner
        ? html`<aside><h2>${mail ? t.inviteTitle : t.addTitle}</h2><div class="card">${full
            ? html`${filled.problem && filled.problem !== full ? problemBox(filled.problem) : ''}<p>${full}</p>`
            : mail
            ? html`${problemBox(filled.problem)}<form method="post" action="${peopleUrl(wsId)}/invitations">${csrfField(s)}
              <label for="email" style="margin-top:0">${all.signIn.email}</label><input id="email" type="email" name="email" value="${filled.email ?? ''}" autocomplete="off" maxlength="254" required>
              <label for="role">${t.role}</label><select id="role" name="role" aria-describedby="role-help">${(['member', 'owner'] as const).map((o) => html`<option value="${o}"${filled.role === o ? raw(' selected') : ''}>${capital(all.role[o])}</option>`)}</select>
              <p id="role-help" class="small muted">${t.roles}</p>
              <button type="submit">${t.send}</button></form>`
            : html`<p class="small">${t.add(command('npm run cli -- workspace:member'))}</p>`}</div></aside>`
        : ''}</div>`,
      status,
      flashFrom(req, res),
    );
  };

  r.get('/app/w/:ws/people', requireLogin, (req, res) => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (role) peoplePage(req, res, wsId, role);
  });

  // ---------- Inviting ----------
  // An invitation goes to an address that somebody typed in, so this must not become a way to flood a stranger's inbox. The
  // limit for all together protects the good name of the mail server.
  const byPerson = new LoginLimiter(30, 24 * HOUR);
  const byEmail = new LoginLimiter(3, HOUR);
  const byAll = new LoginLimiter(100, HOUR);
  const maySend = (userId: string, email: string): boolean => {
    if (!byPerson.allow(userId) || !byEmail.allow(email)) return false;
    if (byAll.allow('all')) return true;
    ctx.log.warn('too many invitations in an hour, sending no more emails for now');
    return false;
  };

  /** Sends the email and says whether it looks fine so far. A refusal that comes later shows up in the list. */
  const send = async (res: Response, i: Invitation): Promise<boolean> => {
    const { t, lang } = tr(res);
    const { subject, text, button, after } = t.invitation.mail;
    const href = `${ctx.cfg.publicBaseUrl}/invitation?token=${invitationToken(ctx, i)}`;
    const sending = mail!.send(i.email, { lang, subject, paragraphs: [text(i.invitedBy, nameForEmail(i.workspaceName))], button: { label: button, href }, after: after(ctx.extensions.contacts.abuse) }).then(
      () => true,
      (err: unknown) => {
        ctx.log.error('invitation not sent', { invitationId: i.id, err: String(err) });
        markInvitationFailed(db, i.id);
        return false;
      },
    );
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<true>((resolve) => (timer = setTimeout(() => resolve(true), WAIT_FOR_MAIL_MS)));
    return Promise.race([sending, patience]).finally(() => clearTimeout(timer));
  };

  if (mail) {
    r.post('/app/w/:ws/people/invitations', form, requireLogin, csrf, async (req, res) => {
      const wsId = asOwner(req, res);
      if (!wsId) return;
      const { problem } = tr(res).t.people;
      const { user } = currentSession(res)!;
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const role = roleOf(req.body?.role);
      const again = (text: string, status: number) => peoplePage(req, res, wsId, 'owner', { email: email.slice(0, 254), role, problem: text }, status);
      if (email.length > 254 || !EMAIL.test(email)) return again(problem.badEmail, 422);
      if (listMembers(db, wsId).some((m) => m.email === email)) return again(problem.already, 422);
      // An address that is invited already only gets its email again.
      const full = listInvitations(db, wsId).some((i) => i.email === email) ? undefined : noRoom(res, wsId);
      if (full) return again(full, 403);
      if (!maySend(user.id, email)) return again(problem.tooMany, 429);
      // Whether the address has an account makes no difference here, so nobody can find out who uses Tern.
      const sent = await send(res, invite(db, wsId, user.id, email, role));
      res.redirect(303, `${peopleUrl(wsId)}?msg=${sent ? 'invited' : 'invite_failed'}`);
    });

    r.post('/app/w/:ws/people/invitations/:id/send', form, requireLogin, csrf, async (req, res) => {
      const wsId = asOwner(req, res);
      if (!wsId) return;
      const { user } = currentSession(res)!;
      const i = listInvitations(db, wsId).find((o) => o.id === req.params['id']);
      if (!i) return res.redirect(303, peopleUrl(wsId));
      if (!maySend(user.id, i.email)) return peoplePage(req, res, wsId, 'owner', { problem: tr(res).t.people.problem.tooMany }, 429);
      const sent = await send(res, invite(db, wsId, user.id, i.email, i.role));
      res.redirect(303, `${peopleUrl(wsId)}?msg=${sent ? 'invited' : 'invite_failed'}`);
    });
  }

  r.post('/app/w/:ws/people/invitations/:id/withdraw', form, requireLogin, csrf, (req, res) => {
    const wsId = asOwner(req, res);
    if (!wsId) return;
    withdrawInvitation(db, wsId, String(req.params['id']), currentSession(res)!.user.id);
    res.redirect(303, `${peopleUrl(wsId)}?msg=invite_withdrawn`);
  });

  // ---------- One person ----------
  /** The person that the address names, if the visitor may change something about them: owners everyone, others themselves. */
  const personOf = (req: Request, res: Response) => {
    const s = currentSession(res)!;
    const { t } = tr(res);
    const wsId = String(req.params['ws']);
    const id = String(req.params['user']);
    if (id !== s.user.id ? !asOwner(req, res) : !membership(req, res, wsId)) return undefined;
    const person = listMembers(db, wsId).find((m) => m.id === id);
    if (!person) errorPage(res, 404, t.error.notFound, t.people.noPerson, { href: peopleUrl(wsId), label: t.people.back });
    return person && { wsId, person, me: id === s.user.id, byOwner: listMembers(db, wsId).some((m) => m.id === s.user.id && m.role === 'owner') };
  };

  const personPage = (res: Response, p: NonNullable<ReturnType<typeof personOf>>, problem?: string, status = 200) => {
    const s = currentSession(res)!;
    const { t: all } = tr(res);
    const t = all.people;
    const { wsId, person, me, byOwner } = p;
    const other: Role = person.role === 'owner' ? 'member' : 'owner';
    const stuck = isOnlyOwner(db, wsId, person.id);
    const logins = loginsBy(db, wsId, person.id).map((n) => all.network[n]).join(', ');
    page(
      res,
      person.email,
      html`<div style="max-width:680px"><p class="crumb"><a href="${peopleUrl(wsId)}">${getWorkspace(db, wsId)!.name}: ${t.title}</a></p><h1>${person.email}</h1>${problemBox(problem)}
      ${stuck ? html`<div class="card"><p>${t.lastOwner}</p></div>` : ''}
      ${byOwner && !stuck
        ? html`<section><h2>${t.roleIs(all.role[person.role])}</h2><div class="card"><p>${t.roles}</p>
          <form method="post" action="${peopleUrl(wsId)}/${person.id}/role">${csrfField(s)}<input type="hidden" name="role" value="${other}"><button class="secondary" type="submit">${other === 'owner' ? t.makeOwner : me ? t.stepDown : t.makeMember}</button></form></div></section>`
        : ''}
      ${stuck
        ? ''
        : html`<section><h2>${me ? t.leave : t.removeTitle}</h2><div class="card"><p>${me ? t.leaveText : t.removeText}</p>
          ${logins ? html`<p>${me ? all.account.fate.logins(logins) : t.theirLogins(logins)}</p>` : ''}
          ${me ? youtubeNote(db, all, listNetworkConnections(db, wsId).filter((c) => c.connectedBy === person.id), person.id) : ''}
          <form method="post" action="${peopleUrl(wsId)}/${person.id}/remove">${csrfField(s)}<div class="row"><button class="danger" type="submit">${me ? t.leave : t.remove}</button><a href="${peopleUrl(wsId)}">${all.account.cancel}</a></div></form></div></section>`}</div>`,
      status,
    );
  };

  r.get('/app/w/:ws/people/:user', requireLogin, (req, res) => {
    const p = personOf(req, res);
    if (p) personPage(res, p);
  });

  /** Runs a change, and shows the person's page again with the reason if it is not possible. */
  const attempt = (res: Response, p: NonNullable<ReturnType<typeof personOf>>, change: () => void): boolean => {
    try {
      change();
      return true;
    } catch (err) {
      if (!(err instanceof PeopleError)) throw err;
      personPage(res, p, err.problem === 'busy' ? tr(res).t.people.busy : undefined, 409);
      return false;
    }
  };

  r.post('/app/w/:ws/people/:user/role', form, requireLogin, csrf, (req, res) => {
    const wsId = asOwner(req, res);
    if (!wsId) return;
    const p = personOf(req, res);
    if (!p || !attempt(res, p, () => changeRole(db, wsId, p.person.id, roleOf(req.body?.role), currentSession(res)!.user.id))) return;
    res.redirect(303, `${peopleUrl(wsId)}?msg=role_changed`);
  });

  r.post('/app/w/:ws/people/:user/remove', form, requireLogin, csrf, async (req, res) => {
    const p = personOf(req, res);
    if (!p) return;
    const { wsId, person, me } = p;
    if (!attempt(res, p, () => (me ? leaveWorkspace(db, wsId, person.id) : removePerson(db, wsId, person.id, currentSession(res)!.user.id)))) return;
    if (me) await withdrawGoogle(ctx);
    res.redirect(303, me ? '/app?all=1&msg=left' : `${peopleUrl(wsId)}?msg=person_removed`);
  });
}

/** The page behind the link in an invitation. */
export function invitationPages(r: Router, ctx: AppContext): void {
  const { db } = ctx;
  const csrf = requireCsrf(ctx);
  const own = ownFormsOnly(ctx);
  const byNetwork = new LoginLimiter(20, HOUR);

  const oldLink = (res: Response) => {
    const { t } = tr(res);
    errorPage(res, 410, t.invitation.oldTitle, t.invitation.old);
  };

  const strong = (text: string) => html`<strong style="overflow-wrap:anywhere">${text}</strong>`;
  const introOf = (res: Response, i: Invitation): Raw => {
    const { t } = tr(res);
    return html`<p>${t.invitation.text(strong(i.invitedBy), strong(i.workspaceName))}</p><p class="small muted">${t.people.roleIs(t.role[i.role])}. ${t.people.roles}</p>`;
  };
  /** Instead of the form, when an extension lets nobody else in. */
  const showFull = (res: Response, i: Invitation, why: string) => {
    const { title } = tr(res).t.invitation;
    page(res, title, html`<div class="card"><h1 style="margin-top:0">${title}</h1>${introOf(res, i)}${problemBox(why)}</div>`, 403, undefined, 'center');
  };

  const show = (res: Response, i: Invitation, token: string, problem?: string, status = problem ? 422 : 200) => {
    const s = currentSession(res);
    const { t: all, lang } = tr(res);
    const t = all.invitation;
    const here = `/invitation?token=${encodeURIComponent(token)}`;
    const intro = html`${introOf(res, i)}${problemBox(problem)}`;
    if (s) {
      const mine = s.user.email === i.email;
      const next: Raw = mine
        ? html`<form method="post" action="${here}">${csrfField(s)}<button type="submit">${t.join}</button></form>`
        : html`<p>${t.other(strong(i.email), strong(s.user.email))}</p><form method="post" action="/logout">${csrfField(s)}<input type="hidden" name="next" value="${here}"><button type="submit">${t.signOut}</button></form>`;
      return page(res, t.title, html`<div class="card"><h1 style="margin-top:0">${t.title}</h1>${intro}${next}</div>`, status, undefined, 'center');
    }
    const known = getUserByEmail(db, i.email) !== undefined;
    const body = known
      ? html`<p>${t.haveAccount(strong(i.email))}</p><form method="get" action="/login"><input type="hidden" name="next" value="${here}"><button type="submit">${t.signIn}</button></form>`
      : html`<form method="post" action="${here}">
        <label for="email">${all.signIn.email}</label><input id="email" type="email" value="${i.email}" autocomplete="username" readonly style="background:none;border-style:dashed">
        <label for="password">${t.password}</label><input id="password" type="password" name="password" autocomplete="new-password" minlength="10" maxlength="200" aria-describedby="password-help" required>
        <p id="password-help" class="muted small">${all.password.help}</p>
        ${ctx.extensions.signUpNote(lang) ?? ''}
        <button type="submit">${t.create}</button></form>`;
    page(res, t.title, html`<h1>${t.title}</h1>${intro}${body}`, status, undefined, 'signin');
  };

  r.get('/invitation', (req, res) => {
    const { token } = req.query;
    const i = invitationOf(ctx, token);
    if (!i) return oldLink(res);
    // Opened again after joining.
    if (i.accepted) return res.redirect(303, `/app/w/${i.workspaceId}`);
    const full = noRoom(res, i);
    if (full) return showFull(res, i, full);
    show(res, i, String(token));
  });

  /** Lets somebody in who is not in the workspace yet. An extension may refuse it with a PlanError. */
  const join = (i: Invitation, userId: string, newAccount = false): void => {
    if (!getRole(db, i.workspaceId, userId)) ctx.extensions.beforeMember({ workspaceId: i.workspaceId, step: 'join' });
    acceptInvitation(db, i, userId, newAccount);
  };
  /** Why there is no room for whoever has this link, before they fill in anything. */
  const noRoom = (res: Response, i: Invitation): string | undefined => {
    const user = getUserByEmail(db, i.email);
    return user && getRole(db, i.workspaceId, user.id) ? undefined : whyNot(ctx, res, () => ctx.extensions.beforeMember({ workspaceId: i.workspaceId, step: 'join' }));
  };

  /** Accounts created in the last seconds, by link: after a double click, the second one must not end on an error. */
  const created = new Map<string, Promise<string | undefined>>();

  const createAccount = async (token: string, i: Invitation, password: string, lang: Lang): Promise<string | undefined> => {
    const { id } = await createUser(db, i.email, password, '', lang);
    // The invitation may have been withdrawn while the password was being saved. Then there was never an account.
    const still = invitationOf(ctx, token);
    try {
      if (still) join(still, id, true);
      else db.run('DELETE FROM users WHERE id = ?', id);
    } catch (err) {
      // Somebody else took the last place in the meantime.
      db.run('DELETE FROM users WHERE id = ?', id);
      throw err;
    }
    return still && id;
  };

  r.post('/invitation', form, (req, res, next) => (currentSession(res) ? csrf : own)(req, res, next), async (req, res) => {
    const token = String(req.query['token'] ?? '');
    const s = currentSession(res);
    let creating = s ? undefined : created.get(token);
    const i = invitationOf(ctx, token);
    if (!i) return oldLink(res);
    const workspace = `/app/w/${i.workspaceId}`;
    if (!creating) {
      if (i.accepted) return res.redirect(303, workspace);
      if (s) {
        if (s.user.email !== i.email) return show(res, i, token, undefined, 403);
        const full = whyNot(ctx, res, () => join(i, s.user.id));
        if (full) return showFull(res, i, full);
        return res.redirect(303, `${workspace}?msg=joined`);
      }
      if (getUserByEmail(db, i.email)) return show(res, i, token);
      const { t, lang } = tr(res);
      const password = String(req.body?.password ?? '');
      const problem = password.length < 10 ? t.password.short : password.length > 200 ? t.password.long : undefined;
      if (problem) return show(res, i, token, problem);
      if (!byNetwork.allow(networkOf(`${req.ip}`))) return show(res, i, token, t.password.tooMany, 429);
      const full = noRoom(res, i);
      if (full) return showFull(res, i, full);
      creating = createAccount(token, i, password, lang);
      created.set(token, creating);
      const forget = () => created.delete(token);
      creating.then(() => setTimeout(forget, 10_000).unref(), forget);
    }
    let userId: string | undefined;
    try {
      userId = await creating;
    } catch (err) {
      if (err instanceof PlanError) return showFull(res, i, ctx.extensions.problem(err.message, tr(res)));
      throw err;
    }
    if (!userId) return oldLink(res);
    createSession(ctx, res, userId);
    res.redirect(303, `${workspace}?msg=joined`);
  });
}

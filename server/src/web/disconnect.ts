import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import type { Db } from '../db.js';
import { getNetworkConnection } from '../networks/store.js';
import type { Connection } from '../networks/types.js';
import { alsoStops, dropLogins, isWithdrawn, withdrawGoogle } from '../networks/withdraw.js';
import { deleteConnection, getWorkspace, type Role } from '../repo.js';
import { isPublishing } from '../workspaces.js';
import { html, type Raw } from './html.js';
import { tr, type Texts } from './i18n/index.js';
import { csrfField, errorPage, form, page } from './page.js';
import { currentSession, requireCsrf, requireLogin } from './session.js';

/** What people have to know before a YouTube login goes, also when it goes with a workspace or an account. Empty if there is none. */
export function youtubeNote(db: Db, t: Texts, logins: readonly Connection[], userId: string): Raw | '' {
  if (!logins.some((c) => c.network === 'youtube')) return '';
  const others = alsoStops(db, logins, userId);
  return html`<p>${t.disconnect.withdraws}</p>${
    others.length > 0
      ? html`<p>${t.disconnect.stops}</p><ul style="margin:0 0 12px;padding-left:20px">${others.map(({ login, workspace }) => html`<li>${t.network[login.network]}: ${login.name || login.externalId} (${workspace})</li>`)}</ul>`
      : ''
  }`;
}

/** Disconnecting a login. `membership` answers visitors who are not in a workspace. */
export function disconnectPages(r: Router, ctx: AppContext, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  const { db } = ctx;

  /** The workspace, if this person may disconnect something there. Undefined after an answer that says why not. */
  const asOwner = (req: Request, res: Response): string | undefined => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (role === 'owner') return wsId;
    if (role) errorPage(res, 403, tr(res).t.error.notAllowed, tr(res).t.error.ownersDisconnect);
    return undefined;
  };

  const loginOf = (req: Request, wsId: string): Connection | undefined => {
    const c = getNetworkConnection(db, String(req.params['id']));
    return c?.workspaceId === wsId ? c : undefined;
  };

  /** Only for YouTube: there it has effects that nobody would expect. */
  const askFirst = (res: Response, wsId: string, c: Connection, problem?: string) => {
    const s = currentSession(res)!;
    const { t: all, number } = tr(res);
    const t = all.disconnect;
    const { n } = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM plans p WHERE workspace_id = ? AND provider = 'youtube' AND status IN ('approved', 'pending_approval')
         AND EXISTS (SELECT 1 FROM json_each(p.steps) s WHERE json_extract(s.value, '$.args.channelId') = ?)`,
      wsId,
      c.externalId,
    )!;
    page(
      res,
      t.title,
      html`<div style="max-width:680px"><p class="crumb"><a href="/app/w/${wsId}">${getWorkspace(db, wsId)!.name}</a></p><h1>${t.title}</h1>
      ${problem ? html`<p class="flash error" role="alert">${problem}</p>` : ''}
      <h2>${c.name || c.externalId}</h2><div class="card">${youtubeNote(db, all, [c], s.user.id)}</div>
      <h2>${t.dataTitle}</h2><div class="card"><p>${t.data}</p>${n > 0 ? html`<p>${t.scheduled(number(n))}</p>` : ''}</div>
      <form method="post" action="/app/w/${wsId}/connections/${c.id}/delete">${csrfField(s)}<input type="hidden" name="asked" value="1">
        <div class="row" style="margin-top:20px"><button class="danger" type="submit">${all.workspace.disconnect}</button><a href="/app/w/${wsId}">${all.account.cancel}</a></div></form></div>`,
      problem ? 409 : 200,
    );
  };

  r.get('/app/w/:ws/connections/:id/disconnect', requireLogin, (req, res) => {
    const wsId = asOwner(req, res);
    if (!wsId) return;
    const c = loginOf(req, wsId);
    if (c?.network !== 'youtube') return res.redirect(303, `/app/w/${wsId}`);
    askFirst(res, wsId, c);
  });

  r.post('/app/w/:ws/connections/:id/delete', form, requireLogin, requireCsrf(ctx), async (req, res) => {
    const wsId = asOwner(req, res);
    if (!wsId) return;
    const userId = currentSession(res)!.user.id;
    const id = String(req.params['id']);
    const done = (msg: string) => res.redirect(303, `/app/w/${wsId}?msg=${msg}`);
    const c = loginOf(req, wsId);
    if (!c) {
      if (deleteConnection(db, wsId, id)) db.audit(wsId, userId, 'meta.disconnect', { connectionId: id });
      return done('disconnected');
    }
    const youtube = c.network === 'youtube';
    if (youtube && req.body?.asked !== '1') return res.redirect(303, `/app/w/${wsId}/connections/${id}/disconnect`);
    if (youtube && isPublishing(db, wsId)) return askFirst(res, wsId, c, tr(res).t.people.busy);
    db.transaction(() => {
      dropLogins(db, [c]);
      db.audit(wsId, userId, 'network.disconnect', { connectionId: id, network: c.network });
    });
    if (!youtube) return done('disconnected');
    await withdrawGoogle(ctx);
    done(isWithdrawn(db, id) ? 'disconnected_youtube' : 'disconnected_waiting');
  });
}

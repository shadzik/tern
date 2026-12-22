import express, { type Request, type Response, type Router } from 'express';
import type { AppContext } from '../context.js';
import { DUMMY_PASSWORD_HASH, newId, randomToken, sha256Hex, verifyPassword } from '../crypto.js';
import { MetaApiError } from '../meta/graph.js';
import { REQUIRED_SCOPES, buildLoginUrl } from '../meta/oauth.js';
import type { TernOAuthProvider } from '../oauth/provider.js';
import { PlanError, type Plan, type PlanService } from '../plans/service.js';
import {
  deleteConnection,
  getRole,
  getUserByEmail,
  getWorkspace,
  listConnections,
  listIgAccounts,
  listMembers,
  listMemberships,
  setAutoApprove,
  type Role,
} from '../repo.js';
import { humanInZone } from '../time.js';
import { html, layout, raw, type Raw } from './html.js';
import {
  LoginLimiter,
  createSession,
  currentSession,
  destroySession,
  requireCsrf,
  requireLogin,
  safeNext,
  type WebSession,
} from './session.js';

const MESSAGES: Record<string, { kind: 'info' | 'error'; text: string }> = {
  connected: { kind: 'info', text: 'Instagram connected.' },
  connected_no_ig: {
    kind: 'error',
    text: 'Connected to Meta, but none of the Pages you picked has an Instagram professional account linked. Link the account to a Facebook Page in Instagram settings, then reconnect.',
  },
  connected_missing_scopes: {
    kind: 'error',
    text: 'Connected, but some permissions were not granted. Reconnect and keep every permission switched on.',
  },
  connect_canceled: { kind: 'error', text: 'The Meta login was canceled. Nothing changed.' },
  disconnected: { kind: 'info', text: 'Connection removed.' },
  saved: { kind: 'info', text: 'Saved.' },
  approved: { kind: 'info', text: 'Approved. It will publish at the scheduled time.' },
  rejected: { kind: 'info', text: 'Rejected. Nothing will be published.' },
  change_confirmed: { kind: 'info', text: 'Change confirmed.' },
  change_rejected: { kind: 'info', text: 'Change rejected. The schedule stays as it was.' },
  revoked: { kind: 'info', text: 'Access revoked.' },
};

function flashFrom(req: Request) {
  const m = typeof req.query['msg'] === 'string' ? MESSAGES[req.query['msg']] : undefined;
  return m;
}

function page(res: Response, title: string, body: Raw, status = 200, flash?: { kind: 'info' | 'error'; text: string }): void {
  const s = currentSession(res);
  res
    .status(status)
    .type('html')
    .send(layout({ title, body, userEmail: s?.user.email, csrf: s?.csrfToken, flash }));
}

function errorPage(res: Response, status: number, title: string, text: string, back = { href: '/app', label: 'Back to Tern' }): void {
  page(res, title, html`<div class="card"><h1>${title}</h1><p>${text}</p><p><a href="${back.href}">${back.label}</a></p></div>`, status);
}

/** Tells the server which version of the post the owner was looking at. */
const versionField = (p: Plan) => html`<input type="hidden" name="version" value="${p.updatedAt}">`;

const csrfField = (s: WebSession) => html`<input type="hidden" name="_csrf" value="${s.csrfToken}">`;

function statusPill(status: string): Raw {
  const cls =
    status === 'published' || status === 'approved' || status === 'connected'
      ? 'ok'
      : status === 'pending_approval' || status === 'publishing' || status === 'needs_reconnect'
        ? 'warn'
        : status === 'failed' || status === 'rejected'
          ? 'bad'
          : '';
  const label = status === 'approved' ? 'scheduled' : status.replace(/_/g, ' ');
  return html`<span class="pill ${cls}">${label}</span>`;
}

export function webRouter(ctx: AppContext, deps: { plans: PlanService; oauth: TernOAuthProvider }): Router {
  const r = express.Router();
  const form = express.urlencoded({ extended: false, limit: '64kb' });
  const csrf = requireCsrf(ctx);
  // Failed sign-ins count per address and per account. A successful one clears only its own account's count: clearing the
  // address too would let someone with an account of their own guess another password without end.
  const attemptsByIp = new LoginLimiter(10);
  const attemptsByEmail = new LoginLimiter(20);

  const membership = (req: Request, res: Response, wsId: string): Role | undefined => {
    const s = currentSession(res)!;
    const role = getRole(ctx.db, wsId, s.user.id);
    if (!role) errorPage(res, 404, 'Not found', 'That workspace does not exist or you are not a member.');
    return role;
  };

  r.get('/', (_req, res) => res.redirect(303, '/app'));

  // ---------- Login ----------
  const loginForm = (next: string, error?: string) =>
    html`<div class="card" style="max-width:420px"><h1>Sign in</h1>
      ${error ? html`<p class="flash error">${error}</p>` : ''}
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${next}">
        <label for="email">Email</label><input id="email" type="email" name="email" autocomplete="username" required>
        <label for="password">Password</label><input id="password" type="password" name="password" autocomplete="current-password" required>
        <p><button type="submit">Sign in</button></p>
      </form>
      <p class="muted small">Accounts are created by the server admin with <span class="mono">npm run cli -- user:add</span>.</p></div>`;

  r.get('/login', (req, res) => {
    const next = safeNext(req.query['next']);
    if (currentSession(res)) return res.redirect(303, next);
    page(res, 'Sign in', loginForm(next));
  });

  r.post('/login', form, async (req, res) => {
    const next = safeNext(req.body?.next);
    const origin = req.headers.origin;
    if (origin && origin !== ctx.cfg.publicBaseUrl) return errorPage(res, 403, 'Blocked', 'Cross-site sign-in blocked.');
    const email = String(req.body?.email ?? '');
    const password = String(req.body?.password ?? '');
    const ipKey = `${req.ip}`;
    const emailKey = email.trim().toLowerCase().slice(0, 254);
    if (!attemptsByIp.allow(ipKey) || !attemptsByEmail.allow(emailKey)) return page(res, 'Sign in', loginForm(next, 'Too many attempts. Wait 15 minutes and try again.'), 429);
    const user = getUserByEmail(ctx.db, email);
    const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !ok) return page(res, 'Sign in', loginForm(next, 'Wrong email or password.'), 401);
    attemptsByIp.release(ipKey);
    attemptsByEmail.reset(emailKey);
    createSession(ctx, res, user.id);
    ctx.db.audit(null, user.id, 'web.login', { ip: req.ip });
    res.redirect(303, next);
  });

  r.post('/logout', form, requireLogin, csrf, (req, res) => {
    destroySession(ctx, req, res);
    res.redirect(303, '/login');
  });

  // ---------- Dashboard ----------
  r.get('/app', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const ws = listMemberships(ctx.db, s.user.id);
    if (ws.length === 1 && !req.query['all']) return res.redirect(303, `/app/w/${ws[0]!.id}`);
    const pending = ctx.db.all<{ id: string; workspace_id: string; summary: string; publish_at: number; time_zone: string }>(
      `SELECT p.id, p.workspace_id, p.summary, p.publish_at, p.time_zone FROM plans p
       JOIN memberships m ON m.workspace_id = p.workspace_id AND m.user_id = ? AND m.role = 'owner'
       WHERE p.status = 'pending_approval' ORDER BY p.publish_at LIMIT 50`,
      s.user.id,
    );
    page(
      res,
      'Workspaces',
      html`<h1>Workspaces</h1>
      ${ws.length === 0 ? html`<div class="card">You are not in any workspace yet. Ask the admin to run <span class="mono">npm run cli -- workspace:add</span>.</div>` : ''}
      ${ws.map((w) => html`<div class="card row"><a href="/app/w/${w.id}"><strong>${w.name}</strong></a><span class="pill">${w.role}</span></div>`)}
      ${pending.length > 0
        ? html`<h2>Waiting for your approval</h2>${pending.map(
            (p) => html`<div class="card row"><a href="/app/plans/${p.id}">${p.summary || 'Scheduled post'}</a><span class="spacer"></span><span class="muted small">${humanInZone(p.publish_at, p.time_zone)}</span></div>`,
          )}`
        : ''}`,
      200,
      flashFrom(req),
    );
  });

  r.get('/app/w/:ws', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    const ws = getWorkspace(ctx.db, wsId)!;
    const conns = listConnections(ctx.db, wsId);
    const accounts = listIgAccounts(ctx.db, wsId);
    const members = listMembers(ctx.db, wsId);
    const pending = deps.plans.list(wsId, { status: 'upcoming', limit: 100 });
    const past = deps.plans.list(wsId, { status: 'past', limit: 15 });
    const grants = ctx.db.all<{ family_id: string; client_id: string; all_workspaces: number; created_at: number; data: string | null }>(
      `SELECT t.family_id, t.client_id, t.all_workspaces, MIN(t.created_at) AS created_at, c.data FROM oauth_tokens t
       LEFT JOIN oauth_clients c ON c.client_id = t.client_id
       WHERE t.user_id = ? AND (t.workspace_id = ? OR t.all_workspaces = 1) AND t.kind = 'refresh' AND t.revoked_at IS NULL AND t.expires_at > ?
       GROUP BY t.family_id ORDER BY created_at DESC`,
      s.user.id,
      wsId,
      Date.now(),
    );
    const isOwner = role === 'owner';
    const planRow = (p: Plan) =>
      html`<tr><td><a href="/app/plans/${p.id}">${p.summary || p.steps.map((x) => x.op.replace('ig_publish_', '')).join(', ')}</a>
        ${p.source === 'direct' ? html` <span class="muted small">(published from chat)</span>` : ''}</td>
        <td class="small">${humanInZone(p.publishAt, p.timeZone)}</td><td>${statusPill(p.status)}</td></tr>`;
    page(
      res,
      ws.name,
      html`<h1>${ws.name}</h1>
      <h2>Instagram</h2>
      ${conns.length === 0 ? html`<div class="card">No Instagram account connected yet.</div>` : ''}
      ${conns.map((c) => {
        const missing = REQUIRED_SCOPES.filter((sc) => !c.scopes.includes(sc));
        const mine = accounts.filter((a) => a.connectionId === c.id);
        return html`<div class="card">
          <div class="row"><strong>Meta login: ${c.fbUserName || c.fbUserId}</strong>${statusPill(c.status)}<span class="spacer"></span>
          ${isOwner
            ? html`<form method="post" action="/app/w/${wsId}/connections/${c.id}/delete">${csrfField(s)}<button class="secondary" type="submit">Disconnect</button></form>`
            : ''}</div>
          ${c.status === 'needs_reconnect' ? html`<p class="flash error">This connection stopped working: ${c.statusDetail ?? ''}. Reconnect it.</p>` : ''}
          ${missing.length > 0 ? html`<p class="small muted">Permissions not granted: ${missing.join(', ')}</p>` : ''}
          ${mine.length === 0 ? html`<p class="muted">No Instagram professional account found on this login's Pages.</p>` : ''}
          <table>${mine.map(
            (a) => html`<tr><td><strong>@${a.username}</strong> <span class="muted small">${a.name}</span></td>
              <td class="small">Page: ${a.pageName}</td><td class="small">${a.followersCount ?? '?'} followers</td>
              <td class="mono small">${a.igUserId}</td></tr>`,
          )}</table></div>`;
      })}
      ${isOwner
        ? html`<p><a class="btn" href="/app/w/${wsId}/connect/instagram">${conns.length ? 'Reconnect or add accounts' : 'Connect Instagram'}</a></p>`
        : html`<p class="muted small">Only workspace owners can connect accounts.</p>`}

      <h2>Upcoming</h2>
      ${pending.length === 0 ? html`<div class="card muted">Nothing scheduled.</div>` : html`<div class="card"><table>${pending.map(planRow)}</table></div>`}
      <h2>Recent</h2>
      ${past.length === 0 ? html`<div class="card muted">Nothing yet.</div>` : html`<div class="card"><table>${past.map(planRow)}</table></div>`}

      <h2>Settings</h2>
      <div class="card">
        ${isOwner
          ? html`<form method="post" action="/app/w/${wsId}/settings">${csrfField(s)}
            <label><input type="checkbox" name="auto_approve" value="1" ${ws.autoApprove ? raw('checked') : ''}> Auto-approve posts scheduled from chat</label>
            <p class="small muted">Off (recommended): every scheduled post waits for an owner to approve it here, and only owners can publish directly from chat. On: members can do both without an owner. Posts published directly from chat always need an explicit yes in the conversation.</p>
            <button type="submit">Save</button></form>`
          : html`<p>Auto-approve: ${ws.autoApprove ? 'on' : 'off'}</p>`}
      </div>

      <h2>Connect an AI client</h2>
      <div class="card"><p>MCP server URL: <span class="mono">${ctx.cfg.mcpUrl}</span></p>
        <p class="small muted">Claude Code: <span class="mono">claude mcp add --transport http tern ${ctx.cfg.mcpUrl}</span>, then run /mcp to sign in.</p>
        ${grants.length > 0
          ? html`<table><tr><th>Your connected apps</th><th>Since</th><th></th></tr>${grants.map((g) => {
              let name = g.client_id;
              try {
                name = (JSON.parse(g.data ?? '{}').client_name as string) || g.client_id;
              } catch {
                /* keep id */
              }
              return html`<tr><td>${name}${g.all_workspaces ? html` <span class="muted small">(all your workspaces)</span>` : ''}</td><td class="small">${new Date(g.created_at).toISOString().slice(0, 10)}</td>
                <td><form method="post" action="/app/grants/${g.family_id}/revoke">${csrfField(s)}<input type="hidden" name="ws" value="${wsId}"><button class="secondary" type="submit">Revoke</button></form></td></tr>`;
            })}</table>`
          : html`<p class="small muted">No apps connected yet.</p>`}
      </div>

      <h2>Members</h2>
      <div class="card"><table>${members.map((m) => html`<tr><td>${m.email}</td><td>${m.role}</td></tr>`)}</table>
      <p class="small muted">Add people with <span class="mono">npm run cli -- workspace:member</span>.</p></div>
      <p class="small muted">Workspace id: <span class="mono">${wsId}</span></p>`,
      200,
      flashFrom(req),
    );
  });

  r.post('/app/w/:ws/settings', form, requireLogin, csrf, (req, res) => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    if (role !== 'owner') return errorPage(res, 403, 'Not allowed', 'Only owners can change settings.');
    setAutoApprove(ctx.db, wsId, req.body?.auto_approve === '1');
    ctx.db.audit(wsId, currentSession(res)!.user.id, 'workspace.settings', { autoApprove: req.body?.auto_approve === '1' });
    res.redirect(303, `/app/w/${wsId}?msg=saved`);
  });

  r.post('/app/w/:ws/connections/:id/delete', form, requireLogin, csrf, (req, res) => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    if (role !== 'owner') return errorPage(res, 403, 'Not allowed', 'Only owners can remove connections.');
    deleteConnection(ctx.db, wsId, String(req.params['id']));
    ctx.db.audit(wsId, currentSession(res)!.user.id, 'meta.disconnect', { connectionId: req.params['id'] });
    res.redirect(303, `/app/w/${wsId}?msg=disconnected`);
  });

  r.post('/app/grants/:family/revoke', form, requireLogin, csrf, (req, res) => {
    const s = currentSession(res)!;
    deps.oauth.revokeFamilyById(String(req.params['family']), s.user.id);
    const ws = typeof req.body?.ws === 'string' && /^ws_[A-Za-z0-9_-]+$/.test(req.body.ws) ? req.body.ws : '';
    res.redirect(303, ws ? `/app/w/${ws}?msg=revoked` : '/app?all=1&msg=revoked');
  });

  // ---------- Meta (Facebook Login) connection ----------
  r.get('/app/w/:ws/connect/instagram', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    if (role !== 'owner') return errorPage(res, 403, 'Not allowed', 'Only workspace owners can connect accounts.');
    if (!ctx.cfg.meta.appId || !ctx.cfg.meta.appSecret) {
      return errorPage(res, 500, 'Meta app not configured', 'Set META_APP_ID and META_APP_SECRET on the server, then try again.');
    }
    const state = randomToken(24);
    ctx.db.run(
      'INSERT INTO meta_oauth_states (state_hash, user_id, workspace_id, expires_at) VALUES (?, ?, ?, ?)',
      sha256Hex(state),
      s.user.id,
      wsId,
      Date.now() + 15 * 60_000,
    );
    res.redirect(303, buildLoginUrl(ctx.cfg, state));
  });

  r.get('/connect/meta/callback', requireLogin, async (req, res) => {
    const s = currentSession(res)!;
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : '';
    const row = state
      ? ctx.db.get<{ user_id: string; workspace_id: string; expires_at: number }>(
          'SELECT user_id, workspace_id, expires_at FROM meta_oauth_states WHERE state_hash = ?',
          sha256Hex(state),
        )
      : undefined;
    if (state) ctx.db.run('DELETE FROM meta_oauth_states WHERE state_hash = ?', sha256Hex(state));
    if (!row || row.expires_at < Date.now() || row.user_id !== s.user.id) {
      return errorPage(res, 400, 'Link expired', 'This connection attempt expired or was started by someone else. Start again from the workspace page.');
    }
    const wsId = row.workspace_id;
    if (getRole(ctx.db, wsId, s.user.id) !== 'owner') return errorPage(res, 403, 'Not allowed', 'Only workspace owners can connect accounts.');
    if (typeof req.query['error'] === 'string' || typeof req.query['code'] !== 'string') {
      return res.redirect(303, `/app/w/${wsId}?msg=connect_canceled`);
    }
    try {
      const short = await ctx.metaOAuth.exchangeCode(req.query['code']);
      const long = await ctx.metaOAuth.exchangeForLongLived(short.accessToken);
      const debug = await ctx.metaOAuth.debugToken(long.accessToken);
      const me = await ctx.metaOAuth.me(long.accessToken);
      const pages = await ctx.metaOAuth.pagesWithInstagram(long.accessToken);
      const now = Date.now();
      const expiresAt = debug.expiresAt ?? (long.expiresIn ? now + long.expiresIn * 1000 : null);
      const withIg = pages.filter((p) => p.ig);
      ctx.db.transaction(() => {
        const existing = ctx.db.get<{ id: string }>(
          'SELECT id FROM meta_connections WHERE workspace_id = ? AND fb_user_id = ?',
          wsId,
          me.id,
        );
        const connId = existing?.id ?? newId('conn');
        if (existing) {
          ctx.db.run(
            `UPDATE meta_connections SET fb_user_name = ?, user_token_enc = ?, user_token_expires_at = ?, data_access_expires_at = ?,
               scopes = ?, status = 'connected', status_detail = NULL, connected_by = ?, updated_at = ? WHERE id = ?`,
            me.name,
            ctx.keys.encrypt(long.accessToken),
            expiresAt,
            debug.dataAccessExpiresAt,
            debug.scopes.join(','),
            s.user.id,
            now,
            connId,
          );
          ctx.db.run('DELETE FROM ig_accounts WHERE connection_id = ?', connId);
        } else {
          ctx.db.run(
            `INSERT INTO meta_connections (id, workspace_id, fb_user_id, fb_user_name, user_token_enc, user_token_expires_at,
               data_access_expires_at, scopes, status, connected_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?)`,
            connId,
            wsId,
            me.id,
            me.name,
            ctx.keys.encrypt(long.accessToken),
            expiresAt,
            debug.dataAccessExpiresAt,
            debug.scopes.join(','),
            s.user.id,
            now,
            now,
          );
        }
        for (const p of withIg) {
          const ig = p.ig!;
          ctx.db.run(
            `INSERT INTO ig_accounts (workspace_id, ig_user_id, connection_id, page_id, page_name, page_token_enc, username, name,
               profile_picture_url, followers_count, media_count, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (workspace_id, ig_user_id) DO UPDATE SET connection_id = excluded.connection_id, page_id = excluded.page_id,
               page_name = excluded.page_name, page_token_enc = excluded.page_token_enc, username = excluded.username,
               name = excluded.name, profile_picture_url = excluded.profile_picture_url,
               followers_count = excluded.followers_count, media_count = excluded.media_count, updated_at = excluded.updated_at`,
            wsId,
            ig.id,
            connId,
            p.pageId,
            p.pageName,
            p.pageToken ? ctx.keys.encrypt(p.pageToken) : null,
            ig.username,
            ig.name,
            ig.profilePictureUrl,
            ig.followersCount,
            ig.mediaCount,
            now,
          );
        }
        ctx.db.audit(wsId, s.user.id, 'meta.connect', { fbUserId: me.id, igAccounts: withIg.map((p) => p.ig!.id) });
      });
      const missing = REQUIRED_SCOPES.filter((sc) => !debug.scopes.includes(sc));
      const msg = withIg.length === 0 ? 'connected_no_ig' : missing.length > 0 ? 'connected_missing_scopes' : 'connected';
      res.redirect(303, `/app/w/${wsId}?msg=${msg}`);
    } catch (err) {
      ctx.log.error('meta connect failed', { err: err instanceof MetaApiError ? err.toJSON() : String(err) });
      errorPage(
        res,
        502,
        'Could not connect',
        `Meta returned an error: ${err instanceof MetaApiError ? err.message : 'unexpected error'}. Check the app's redirect URI (${ctx.cfg.meta.redirectUri}) and try again.`,
      );
    }
  });

  // ---------- Plan approval ----------
  const loadPlanFor = (req: Request, res: Response): { plan: Plan; role: Role } | undefined => {
    const plan = deps.plans.get(String(req.params['id']));
    if (!plan) {
      errorPage(res, 404, 'Not found', 'That post does not exist.');
      return undefined;
    }
    const role = membership(req, res, plan.workspaceId);
    return role ? { plan, role } : undefined;
  };

  const mediaPreview = (wsId: string, ids: string[]) =>
    html`<div class="media">${ids.map((id) => {
      const rec = ctx.media.get(wsId, id);
      if (!rec || rec.status !== 'ready') return html`<span class="pill bad">missing media ${id}</span>`;
      const url = ctx.media.signedUrl(rec, 3600);
      return rec.kind === 'video' ? html`<video src="${url}" controls preload="metadata"></video>` : html`<img src="${url}" alt="">`;
    })}</div>`;

  r.get('/app/plans/:id', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const loaded = loadPlanFor(req, res);
    if (!loaded) return;
    const { plan, role } = loaded;
    const accounts = listIgAccounts(ctx.db, plan.workspaceId);
    const overdue = plan.publishAt < Date.now();
    page(
      res,
      'Review post',
      html`<h1>${plan.summary || 'Review post'}</h1>
      <div class="card"><div class="row"><span>Publishes</span><strong>${humanInZone(plan.publishAt, plan.timeZone)}</strong>
        <span class="spacer"></span>${statusPill(plan.status)}</div>
        ${plan.status === 'pending_approval' && overdue
          ? html`<p class="flash error">This was due ${humanInZone(plan.publishAt, plan.timeZone)}. Approving now publishes it right away.</p>`
          : ''}
        ${plan.error ? html`<p class="flash error">${plan.error}</p>` : ''}</div>
      ${plan.steps.map((st) => {
        const acc = accounts.find((a) => a.igUserId === st.args.igAccountId);
        const ids =
          st.op === 'ig_publish_reel'
            ? [st.args.mediaId, ...(st.args.coverMediaId ? [st.args.coverMediaId] : [])]
            : st.op === 'ig_publish_carousel'
              ? (st.args.mediaIds ?? [])
              : st.args.mediaId
                ? [st.args.mediaId]
                : [];
        const urls = st.op === 'ig_publish_carousel' ? (st.args.imageUrls ?? []) : st.op === 'ig_publish_image' && st.args.imageUrl ? [st.args.imageUrl] : [];
        const result = plan.results.find((x) => x.stepId === st.id);
        return html`<div class="card">
          <div class="row"><strong>${st.op === 'ig_publish_reel' ? 'Reel' : st.op === 'ig_publish_carousel' ? 'Carousel' : 'Image post'}</strong>
            <span class="muted">to @${acc?.username ?? st.args.igAccountId}</span></div>
          ${mediaPreview(plan.workspaceId, ids)}
          ${urls.length > 0 ? html`<p class="small">External images. Instagram loads them from these addresses when the post goes out, so they can still change after you approve:</p><ul>${urls.map((u) => html`<li class="mono">${u}</li>`)}</ul>` : ''}
          ${st.op === 'ig_publish_reel' && st.args.coverMediaId ? html`<p class="small muted">Last image above is the cover.</p>` : ''}
          ${st.op === 'ig_publish_reel' && st.args.thumbOffsetMs !== undefined ? html`<p class="small muted">Cover frame at ${st.args.thumbOffsetMs} ms.</p>` : ''}
          <p class="small muted">Caption</p><div class="caption">${st.args.caption ?? ''}</div>
          ${result ? html`<p>${statusPill(result.status)} ${result.permalink ? html`<a href="${result.permalink}" rel="noreferrer">${result.permalink}</a>` : ''} ${result.error ?? ''}</p>` : ''}
        </div>`;
      })}
      ${plan.status === 'pending_approval'
        ? role === 'owner'
          ? html`<div class="row"><form method="post" action="/app/plans/${plan.id}/approve">${csrfField(s)}${versionField(plan)}<button type="submit">Approve</button></form>
              <form method="post" action="/app/plans/${plan.id}/reject">${csrfField(s)}${versionField(plan)}<button class="secondary" type="submit">Reject</button></form></div>`
          : html`<p class="muted">An owner of this workspace needs to approve this.</p>`
        : ''}
      <p><a href="/app/w/${plan.workspaceId}">Back to workspace</a></p>`,
      200,
      flashFrom(req),
    );
  });

  const decide = (decision: 'approve' | 'reject') => (req: Request, res: Response) => {
    const s = currentSession(res)!;
    const loaded = loadPlanFor(req, res);
    if (!loaded) return;
    try {
      deps.plans.decide(loaded.plan.id, s.user.id, decision, Number(req.body?.version));
      res.redirect(303, `/app/plans/${loaded.plan.id}?msg=${decision === 'approve' ? 'approved' : 'rejected'}`);
    } catch (err) {
      if (err instanceof PlanError) {
        return errorPage(res, 409, 'Could not save', err.message, { href: `/app/plans/${loaded.plan.id}`, label: 'Open the post again' });
      }
      throw err;
    }
  };
  r.post('/app/plans/:id/approve', form, requireLogin, csrf, decide('approve'));
  r.post('/app/plans/:id/reject', form, requireLogin, csrf, decide('reject'));

  // ---------- Schedule change confirmation ----------
  r.get('/app/changes/:id', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const change = deps.plans.getChange(String(req.params['id']));
    if (!change) return errorPage(res, 404, 'Not found', 'That change request does not exist.');
    const plan = deps.plans.get(change.plan_id)!;
    const role = membership(req, res, plan.workspaceId);
    if (!role) return;
    const tooLate = change.status === 'pending' && change.kind === 'move' && change.new_publish_at <= Date.now();
    page(
      res,
      'Confirm change',
      html`<h1>${change.kind === 'cancel' ? 'Cancel this scheduled post?' : 'Move this scheduled post?'}</h1>
      <div class="card"><p><a href="/app/plans/${plan.id}">${plan.summary || 'Scheduled post'}</a> ${statusPill(plan.status)}</p>
        <p>Currently: <strong>${humanInZone(plan.publishAt, plan.timeZone)}</strong></p>
        ${change.kind === 'move' ? html`<p>New time: <strong>${humanInZone(change.new_publish_at, change.new_time_zone)}</strong></p>` : ''}
        ${tooLate ? html`<p class="flash error">The proposed time has already passed, so this move can't be confirmed any more. Ask for a new time.</p>` : ''}
        <p>Request status: ${statusPill(change.status)}</p></div>
      ${change.status === 'pending' && role === 'owner'
        ? html`<div class="row">${tooLate ? '' : html`<form method="post" action="/app/changes/${change.id}/confirm">${csrfField(s)}<button type="submit">Confirm</button></form>`}
            <form method="post" action="/app/changes/${change.id}/reject">${csrfField(s)}<button class="secondary" type="submit">Keep as is</button></form></div>`
        : ''}`,
      200,
      flashFrom(req),
    );
  });

  const decideChange = (decision: 'confirm' | 'reject') => (req: Request, res: Response) => {
    const s = currentSession(res)!;
    const change = deps.plans.getChange(String(req.params['id']));
    if (!change) return errorPage(res, 404, 'Not found', 'That change request does not exist.');
    const plan = deps.plans.get(change.plan_id)!;
    if (!membership(req, res, plan.workspaceId)) return;
    try {
      deps.plans.decideChange(change.id, s.user.id, decision);
      res.redirect(303, `/app/changes/${change.id}?msg=${decision === 'confirm' ? 'change_confirmed' : 'change_rejected'}`);
    } catch (err) {
      if (err instanceof PlanError) return errorPage(res, 409, 'Could not apply', err.message);
      throw err;
    }
  };
  r.post('/app/changes/:id/confirm', form, requireLogin, csrf, decideChange('confirm'));
  r.post('/app/changes/:id/reject', form, requireLogin, csrf, decideChange('reject'));

  // ---------- MCP OAuth consent ----------
  r.get('/oauth/consent', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const pending = deps.oauth.getPending(String(req.query['req'] ?? ''));
    if (!pending) return errorPage(res, 400, 'Request expired', 'This sign-in request expired. Start the connection again from your AI app.');
    const client = ctx.db.get<{ data: string }>('SELECT data FROM oauth_clients WHERE client_id = ?', pending.clientId);
    const info = client ? JSON.parse(client.data) : {};
    const workspaces = listMemberships(ctx.db, s.user.id);
    if (workspaces.length === 0) return errorPage(res, 403, 'No workspace', 'You are not a member of any workspace yet.');
    const redirectHost = (() => {
      try {
        const u = new URL(pending.redirectUri);
        return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : `${u.protocol}//`;
      } catch {
        return pending.redirectUri;
      }
    })();
    page(
      res,
      'Allow access',
      html`<div class="card" style="max-width:560px"><h1>Allow ${info.client_name || 'an app'} to use Tern?</h1>
        <p>It will be able to read your Instagram posts, insights and comments, upload media, and, when you confirm in the conversation, reply to comments and, where you are an owner, publish. Scheduled posts still wait for approval here unless auto-approve is on.</p>
        <p class="small muted">After you allow, you return to <span class="mono">${redirectHost}</span>. Only continue if you started this from your own AI app.</p>
        <form method="post" action="/oauth/consent">${csrfField(s)}<input type="hidden" name="req" value="${pending.id}">
          <label for="ws">Workspace</label>
          <select id="ws" name="workspace">${workspaces.map((w) => html`<option value="${w.id}">${w.name} (${w.role})</option>`)}</select>
          ${workspaces.length > 1
            ? html`<p class="small muted">The app can use only this workspace, unless you tick the box.</p>
              <label><input type="checkbox" name="all_workspaces" value="1"> Also allow all my other workspaces, including ones I join later</label>`
            : ''}
          <div class="row" style="margin-top:16px"><button type="submit" name="action" value="approve">Allow</button>
          <button class="secondary" type="submit" name="action" value="deny">Deny</button></div>
        </form></div>`,
    );
  });

  r.post('/oauth/consent', form, requireLogin, csrf, (req, res) => {
    const s = currentSession(res)!;
    const id = String(req.body?.req ?? '');
    if (req.body?.action !== 'approve') {
      const back = deps.oauth.denyPending(id);
      return back ? res.redirect(303, back) : errorPage(res, 400, 'Request expired', 'This sign-in request expired.');
    }
    const wsId = String(req.body?.workspace ?? '');
    if (!getRole(ctx.db, wsId, s.user.id)) return errorPage(res, 403, 'Not allowed', 'Pick one of your workspaces.');
    try {
      res.redirect(303, deps.oauth.approvePending(id, s.user.id, wsId, req.body?.all_workspaces === '1'));
    } catch (err) {
      errorPage(res, 400, 'Could not continue', err instanceof Error ? err.message : 'Unexpected error.');
    }
  });

  return r;
}

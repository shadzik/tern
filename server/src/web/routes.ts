import express, { type Request, type Response, type Router } from 'express';
import type { AppContext } from '../context.js';
import { DUMMY_PASSWORD_HASH, newId, randomToken, sha256Hex, verifyPassword } from '../crypto.js';
import { storageOf } from '../media/library.js';
import { MetaApiError } from '../meta/graph.js';
import { ApiError } from '../networks/http.js';
import { KEY_LOGINS, beginLogin, callbackOf, finishLogin, isConfigured, missingPermissions, type PageLogin } from '../networks/index.js';
import { describeStep, type DetailName } from '../networks/ops.js';
import { getChannel, getNetworkConnection, listChannels, listNetworkConnections, loginEndsAt, saveConnection } from '../networks/store.js';
import { NETWORKS, SOURCES, isService, providerOfSource, usesKeys, type KeyService, type ProviderId } from '../networks/types.js';
import { YOUTUBE_KEEP_DAYS } from '../networks/youtube-upkeep.js';
import type { TernOAuthProvider } from '../oauth/provider.js';
import { PlanError, accountOf, isIgStep, networkOf, type Plan, type PlanService, type Step } from '../plans/service.js';
import {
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
import { LoginProblem } from '../services/common.js';
import { accountPages } from './account.js';
import { appIcon, coverPng, glide, iconPng, iconSvg } from './brand.js';
import { html, raw, type Raw } from './html.js';
import { LANG_COOKIE, isLang, tr, type Texts } from './i18n/index.js';
import { csrfField, errorPage, flashFrom, form, page, whyNot } from './page.js';
import { passwordPages } from './password.js';
import { disconnectPages } from './disconnect.js';
import { filePages } from './files.js';
import { invitationPages, peoplePages } from './people.js';
import { signIn, twoFactorPages } from './two-factor.js';
import { nameForm, workspacePages } from './workspaces.js';
import {
  LoginLimiter,
  currentSession,
  destroySession,
  requireCsrf,
  requireLogin,
  safeNext,
} from './session.js';

/** What the login page sends back when the person said no. Everything else is a problem worth showing. */
const CANCELED = new Set(['access_denied', 'user_cancelled_login', 'user_cancelled_authorize']);

/** The settings that whatever has a login page needs, for the server's admin. */
const SETTINGS: Record<PageLogin, string> = {
  meta_ig: 'META_APP_ID, META_APP_SECRET',
  meta_pages: 'META_APP_ID, META_APP_SECRET',
  x: 'X_CLIENT_ID, X_CLIENT_SECRET',
  youtube: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET',
  linkedin_pages: 'LINKEDIN_PAGES_CLIENT_ID, LINKEDIN_PAGES_CLIENT_SECRET',
  linkedin_profile: 'LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET',
  gbp: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_BUSINESS_PROFILE=true',
  ga4: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_SERVICES=google_analytics',
  gsc: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_SERVICES=search_console',
  gtm: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_SERVICES=tag_manager',
  sheets: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_SERVICES=google_sheets',
  google_ads: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_SERVICES=google_ads',
  meta_ads: 'META_APP_ID, META_APP_SECRET, META_ADS=true',
  linkedin_ads: 'LINKEDIN_ADS_CLIENT_ID, LINKEDIN_ADS_CLIENT_SECRET',
  x_ads: 'X_ADS_CLIENT_ID, X_ADS_CLIENT_SECRET',
};

/** How the workspace page sorts what can be connected. */
export const GROUPS: Record<keyof Texts['workspace']['group'], readonly ProviderId[]> = {
  posts: NETWORKS,
  numbers: ['ga4', 'gsc', 'gtm', 'sheets'],
  ads: ['meta_ads', 'google_ads', 'linkedin_ads', 'x_ads', 'chatgpt_ads'],
  websites: ['wordpress', 'shopify', 'github', 'vercel'],
};
const GROUP_NAMES = Object.keys(GROUPS) as Array<keyof typeof GROUPS>;

/** What tells accounts of the same name apart: branches of a business, properties of an Analytics account, ad accounts. */
const HANDLE_TELLS: readonly ProviderId[] = ['gbp', 'ga4', 'gtm'];
const ID_TELLS: readonly ProviderId[] = [...GROUPS.ads, 'wordpress', 'shopify'];
/** A Google account can have access to hundreds of properties. */
const ACCOUNTS_SHOWN = 6;

/** Tells the server which version of the post the owner was looking at. */
const versionField = (p: Plan) => html`<input type="hidden" name="version" value="${p.updatedAt}">`;

const command = (text: string) => html`<span class="mono">${text}</span>`;
const stepType = (t: Texts, st: Step) => (st.op === 'page_publish_video' && st.args.format === 'video' ? t.facebookVideo : t.postType[st.op]);
const postTypes = (t: Texts, p: Plan) => p.steps.map((st) => stepType(t, st)).join(', ');

/** What a step shows: its files, its cover, and all details of posts on other networks. */
function contentOf(st: Step): { text: string | undefined; mediaIds: string[]; coverId?: string; details: Array<[DetailName, string | boolean]> } {
  if (!isIgStep(st)) return describeStep(st);
  const mediaIds = st.op === 'ig_publish_carousel' ? (st.args.mediaIds ?? []) : st.args.mediaId ? [st.args.mediaId] : [];
  return { text: st.args.caption, mediaIds, coverId: st.op === 'ig_publish_reel' ? st.args.coverMediaId : undefined, details: [] };
}
const statusName = (t: Texts, status: string) => t.status[status as keyof Texts['status']] ?? status;

function statusPill(t: Texts, status: string): Raw {
  const cls =
    status === 'published' || status === 'approved' || status === 'connected'
      ? 'ok'
      : status === 'pending_approval' || status === 'publishing' || status === 'needs_reconnect'
        ? 'warn'
        : status === 'failed' || status === 'rejected'
          ? 'bad'
          : '';
  return html`<span class="pill ${cls}">${statusName(t, status)}</span>`;
}

export function webRouter(ctx: AppContext, deps: { plans: PlanService; oauth: TernOAuthProvider }): Router {
  const r = express.Router();
  const csrf = requireCsrf(ctx);
  // Failed sign-ins count per address and per account. A successful one clears only its own account's count: clearing the
  // address too would let someone with an account of their own guess another password without end.
  const attemptsByIp = new LoginLimiter(10);
  const attemptsByEmail = new LoginLimiter(20);

  const membership = (req: Request, res: Response, wsId: string): Role | undefined => {
    const s = currentSession(res)!;
    const role = getRole(ctx.db, wsId, s.user.id);
    const { t } = tr(res);
    if (role) res.locals['workspaceId'] = wsId;
    else errorPage(res, 404, t.error.notFound, t.error.noSuchWorkspace);
    return role;
  };

  r.get('/', (_req, res) => res.redirect(303, '/app'));

  // ---------- Icons ----------
  const icon = (res: Response) => res.set('Cache-Control', 'public, max-age=86400');
  r.get('/icon.svg', (_req, res) => void icon(res).type('image/svg+xml').send(iconSvg(22)));
  // Browsers accept a PNG under the name favicon.ico.
  r.get('/favicon.ico', async (_req, res) => void icon(res).type('png').send(await iconPng(48, 22)));
  r.get('/icon.png', async (_req, res) => void icon(res).type('png').send(await iconPng(512, 22)));
  r.get('/apple-touch-icon.png', async (_req, res) => void icon(res).type('png').send(await iconPng(180, 0)));
  r.get('/cover.png', async (_req, res) => void icon(res).type('png').send(await coverPng()));

  // ---------- Language ----------
  r.get('/language/:lang', (req, res) => {
    const lang = req.params['lang'];
    if (isLang(lang)) {
      const secure = ctx.cfg.publicBaseUrl.startsWith('https://');
      res.cookie(LANG_COOKIE, lang, { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: 365 * 24 * 3600 * 1000 });
    }
    res.redirect(303, safeNext(req.query['next']));
  });

  // ---------- Login ----------
  const { signUpUrl } = ctx.extensions;
  const loginForm = (t: Texts['signIn'], next: string, error?: string) =>
    html`<h1>${t.title}</h1><p class="muted">${t.intro}</p>
      ${error ? html`<p class="flash error">${error}</p>` : ''}
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${next}">
        <label for="email">${t.email}</label><input id="email" type="email" name="email" autocomplete="username" required>
        <label for="password">${t.password}</label><input id="password" type="password" name="password" autocomplete="current-password" required>
        <button type="submit">${t.title}</button>
      </form>
      ${ctx.mail ? html`<p class="small"><a href="/password?next=${encodeURIComponent(next)}">${t.forgot}</a></p>` : ''}
      <p class="muted small">${signUpUrl ? html`${t.noAccount} <a href="${signUpUrl}?next=${encodeURIComponent(next)}">${t.signUp}</a>` : t.admin(command('npm run cli -- user:add'))}</p>`;
  const loginPage = (res: Response, next: string, error?: string, status = 200) => {
    const { signIn: t } = tr(res).t;
    page(res, t.title, loginForm(t, next, error), status, undefined, 'signin');
  };

  r.get('/login', (req, res) => {
    const next = safeNext(req.query['next']);
    if (currentSession(res)) return res.redirect(303, next);
    loginPage(res, next);
  });

  r.post('/login', form, async (req, res) => {
    const next = safeNext(req.body?.next);
    const { t } = tr(res);
    const origin = req.headers.origin;
    if (origin && origin !== ctx.cfg.publicBaseUrl) return errorPage(res, 403, t.error.blocked, t.error.crossSiteSignIn);
    const email = String(req.body?.email ?? '');
    const password = String(req.body?.password ?? '');
    const ipKey = `${req.ip}`;
    const emailKey = email.trim().toLowerCase().slice(0, 254);
    if (!attemptsByIp.allow(ipKey) || !attemptsByEmail.allow(emailKey)) return loginPage(res, next, t.signIn.tooMany, 429);
    const user = getUserByEmail(ctx.db, email);
    const ok = await verifyPassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !ok) return loginPage(res, next, t.signIn.wrong, 401);
    attemptsByIp.release(ipKey);
    attemptsByEmail.reset(emailKey);
    const signedIn = signIn(ctx, res, user.id, next);
    if (signedIn) ctx.db.audit(null, user.id, 'web.login', { ip: req.ip });
  });

  twoFactorPages(r, ctx);
  passwordPages(r, ctx);

  r.post('/logout', form, requireLogin, csrf, (req, res) => {
    destroySession(ctx, req, res);
    const next = safeNext(req.body?.next);
    res.redirect(303, next === '/app' ? '/login' : next);
  });

  accountPages(r, ctx);
  invitationPages(r, ctx);
  peoplePages(r, ctx, membership);
  workspacePages(r, ctx, membership);
  disconnectPages(r, ctx, membership);
  filePages(r, ctx, membership);

  // ---------- Dashboard ----------
  /** A small picture of the post: its cover or first image, or a symbol for a video without a cover or a text. */
  const thumb = (p: Plan): Raw => {
    const posts = p.steps.map(contentOf);
    const ids = posts.flatMap((c) => [c.coverId, ...c.mediaIds]);
    for (const id of ids) {
      const rec = id ? ctx.media.get(p.workspaceId, id) : undefined;
      if (rec?.status === 'ready' && rec.kind === 'image') return html`<span class="thumb"><img src="${ctx.media.signedUrl(rec, 3600)}" alt="" loading="lazy"></span>`;
    }
    const isVideo = posts.some((c) => c.mediaIds.some((id) => ctx.media.get(p.workspaceId, id)?.kind === 'video'));
    const hasMedia = posts.some((c) => c.mediaIds.length > 0) || p.provider === 'meta_ig';
    const shape = isVideo ? '<path d="M8 5v14l11-7z"/>' : hasMedia ? '<path d="M4 5h16v14H4zm2 11h12l-4-5-3 3.5-2-2z" fill-rule="evenodd"/>' : '<path d="M5 6h14v2H5zm0 5h14v2H5zm0 5h9v2H5z"/>';
    return html`<span class="thumb" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">${raw(shape)}</svg></span>`;
  };

  /** The account a step posts to, the way people know it. Undefined if Tern had to forget it. */
  const accountName = (wsId: string, st: Step): string | undefined => {
    if (isIgStep(st)) {
      const username = listIgAccounts(ctx.db, wsId).find((a) => a.igUserId === st.args.igAccountId)?.username;
      return username ? `@${username}` : st.args.igAccountId;
    }
    const network = networkOf(st);
    const channel = network === 'meta_ig' ? undefined : getChannel(ctx.db, wsId, network, accountOf(st));
    if (!channel) return accountOf(st);
    return network === 'x' && channel.handle ? `@${channel.handle}` : channel.name;
  };
  const toAccount = (t: Texts, wsId: string, st: Step): string => {
    const name = accountName(wsId, st);
    return name ? t.toAccount(name) : '';
  };

  r.get('/app', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const { t, when } = tr(res);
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
      t.workspaces.title,
      html`<h1>${t.workspaces.title}</h1>
      ${ws.length === 0 ? html`<div class="card"><p>${t.workspaces.none}</p></div>` : ''}
      ${pending.length > 0
        ? html`<section class="waiting"><h2>${t.workspace.waiting} <span class="count">${pending.length}</span></h2>${pending.map(
            (p) => html`<div class="card row"><span><strong>${p.summary || t.scheduledPost}</strong><br><span class="muted small">${ws.find((w) => w.id === p.workspace_id)?.name}, ${when(p.publish_at, p.time_zone)}</span></span><span class="spacer"></span><a class="btn slim" href="/app/plans/${p.id}" aria-label="${t.workspace.reviewPost(p.summary || t.scheduledPost)}">${t.workspace.review}</a></div>`,
          )}</section><h2>${t.workspaces.all}</h2>`
        : ''}
      ${ws.map((w) => html`<div class="card row"><a href="/app/w/${w.id}"><strong>${w.name}</strong></a><span class="spacer"></span><span class="pill">${t.role[w.role]}</span></div>`)}
      <p style="margin-top:24px"><a class="btn${ws.length === 0 ? '' : ' secondary'}" href="/app/workspaces/new">${t.workspaces.create}</a></p>`,
      200,
      flashFrom(req, res),
    );
  });

  /** All logins of a workspace in one shape, Instagram's first. */
  const loginsOf = (wsId: string) => {
    const ig = listIgAccounts(ctx.db, wsId);
    const channels = listChannels(ctx.db, wsId);
    return [
      ...listConnections(ctx.db, wsId).map((c) => ({
        id: c.id,
        network: 'meta_ig' as ProviderId,
        name: c.fbUserName || c.fbUserId,
        status: c.status,
        statusDetail: c.statusDetail,
        endsAt: null,
        forgetAt: null,
        missing: missingPermissions(ctx.cfg, 'meta_ig', c.scopes),
        accounts: ig
          .filter((a) => a.connectionId === c.id)
          .map((a) => ({ name: `@${a.username}`, url: `https://www.instagram.com/${a.username}/`, followers: a.followersCount, page: a.pageName, about: '' })),
      })),
      ...listNetworkConnections(ctx.db, wsId).map((c) => ({
        id: c.id,
        network: c.network as ProviderId,
        name: c.name || c.externalId,
        status: c.status,
        statusDetail: c.statusDetail,
        endsAt: loginEndsAt(c),
        forgetAt: c.network === 'youtube' ? (channels.find((a) => a.connectionId === c.id)?.checkedAt ?? c.updatedAt) + YOUTUBE_KEEP_DAYS * 86_400_000 : null,
        missing: missingPermissions(ctx.cfg, c.network, c.scopes),
        accounts: channels
          .filter((a) => a.connectionId === c.id)
          .map((a) => ({
            name: a.network === 'x' && a.handle ? `@${a.handle}` : a.name,
            url: a.url,
            followers: a.followers,
            page: '',
            about: HANDLE_TELLS.includes(a.network) ? (a.handle ?? '') : ID_TELLS.includes(a.network) && a.id !== a.name ? a.id : '',
          })),
      })),
    ];
  };

  r.get('/app/w/:ws', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    const ws = getWorkspace(ctx.db, wsId)!;
    const logins = loginsOf(wsId);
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
    const { t, when, day, number, size, problem } = tr(res);
    const w = t.workspace;
    const waiting = isOwner ? pending.filter((p) => p.status === 'pending_approval') : [];
    const upcoming = pending.filter((p) => !waiting.includes(p));
    const broken = logins.filter((c) => c.status === 'needs_reconnect');
    const connectUrl = (n: ProviderId) => `/app/w/${wsId}/connect/${SOURCES[n]}`;
    // Instagram is always offered: its page says what the admin has to set up.
    const offered = (g: keyof typeof GROUPS) => GROUPS[g].filter((n) => n === 'meta_ig' || isConfigured(ctx.cfg, n));
    const connected = logins.length > 0;
    const storage = storageOf(ctx.db, wsId);
    // The start card already has the social networks.
    const open = GROUP_NAMES.filter((g) => connected || g !== 'posts')
      .map((g) => ({ g, items: offered(g).filter((n) => !logins.some((c) => c.network === n)) }))
      .filter((o) => o.items.length > 0);
    const postRow = (p: Plan) => {
      const types = postTypes(t, p);
      const name = p.summary || types;
      return html`<li>${thumb(p)}<div><a class="name" href="/app/plans/${p.id}">${name}</a>
        <span class="small muted">${types} ${toAccount(t, wsId, p.steps[0]!)}${p.source === 'direct' ? ` ${t.fromChat}` : ''}</span>
        <span class="small muted">${when(p.publishAt, p.timeZone)}</span></div>
        <div class="end">${waiting.includes(p) ? html`<a class="btn slim" href="/app/plans/${p.id}" aria-label="${w.reviewPost(name)}">${w.review}</a>` : statusPill(t, p.status)}</div></li>`;
    };
    page(
      res,
      ws.name,
      html`<h1>${ws.name}</h1>
      ${broken.map((c) => html`<div class="flash error">${w.loginBroken(t.network[c.network], c.name, c.statusDetail ? problem(c.statusDetail).replace(/\.$/, '') : null, isOwner ? html`<a href="${connectUrl(c.network)}">${w.reconnect}</a>` : w.ownerReconnects)}${c.forgetAt ? html` ${w.youtubeForgets(day(c.forgetAt))}` : ''}</div>`)}
      <div class="columns"><div>
        ${!connected
          ? html`<section class="card start">${glide(72, 'light')}<div><h2>${w.startTitle}</h2>
              ${isOwner
                ? html`<p>${w.startText}</p><div class="row">${offered('posts').map((n, i) => html`<a class="btn ${i === 0 ? '' : 'secondary'}" href="${connectUrl(n)}">${w.connect(t.network[n])}</a>`)}</div>`
                : html`<p>${w.startMember}</p>`}</div></section>`
          : ''}
        ${waiting.length > 0
          ? html`<section class="waiting"><h2>${w.waiting} <span class="count">${waiting.length}</span></h2><ul class="posts">${waiting.map(postRow)}</ul></section>`
          : ''}
        <section><h2>${w.upcoming}</h2>
          ${upcoming.length === 0 ? html`<div class="card muted">${w.noUpcoming}</div>` : html`<ul class="posts">${upcoming.map(postRow)}</ul>`}</section>
        <section><h2>${w.recent}</h2>
          ${past.length === 0 ? html`<div class="card muted">${w.noRecent}</div>` : html`<ul class="posts">${past.map(postRow)}</ul>`}</section>
      </div>
      <aside>
        <h2>${w.accounts}</h2>
        ${connected ? '' : html`<div class="card muted">${w.notConnected}</div>`}
        ${logins.map(
          (c) => html`<div class="card">
            <p class="row"><strong>${t.network[c.network]}</strong><span class="spacer"></span>${statusPill(t, c.status)}</p>
            ${c.accounts.length === 0 ? html`<p class="muted">${c.network === 'meta_ig' ? w.noInstagram : w.noAccount}</p>` : ''}
            ${c.accounts.slice(0, ACCOUNTS_SHOWN).map(
              (a) => html`<div class="account">${a.url ? html`<a href="${a.url}" rel="noreferrer">${a.name}</a>` : html`<strong>${a.name}</strong>`}<br><span class="small">${[
                a.followers === null ? '' : (c.network === 'youtube' ? w.subscribers : w.followers)(a.followers, number(a.followers)),
                a.page ? w.fbPage(a.page) : '',
                a.about,
              ].filter(Boolean).join(', ')}</span></div>`,
            )}
            ${c.accounts.length > ACCOUNTS_SHOWN ? html`<p class="small muted" style="margin-top:14px">${w.more(c.accounts.length - ACCOUNTS_SHOWN)}</p>` : ''}
            ${c.missing.length > 0 ? html`<p class="small muted" style="margin-top:12px">${w.missingPermissions(c.missing.join(', '))}</p>` : ''}
            <p class="small muted" style="margin-top:14px">${w.login(c.name)}${c.endsAt ? html`<br>${w.loginEnds(day(c.endsAt))}` : ''}</p>
            ${isOwner
              ? html`<div class="row"><a class="btn secondary slim" href="${connectUrl(c.network)}" aria-label="${w.reconnectName(t.network[c.network])}">${w.reconnectOrAdd}</a>
                <form method="post" action="/app/w/${wsId}/connections/${c.id}/delete">${csrfField(s)}<button class="secondary slim" type="submit" aria-label="${w.disconnectName(t.network[c.network])}">${w.disconnect}</button></form></div>`
              : ''}</div>`,
        )}
        ${isOwner
          ? open.length > 0
            ? html`<div class="card">${open.map(
                ({ g, items }, i) => html`<details${i === 0 ? raw(' open') : ''}><summary>${w.group[g]}</summary><table>${items.map((n) => html`<tr><td>${t.network[n]}</td><td><a class="btn secondary slim" href="${connectUrl(n)}" aria-label="${w.connect(t.network[n])}">${w.connectShort}</a></td></tr>`)}</table></details>`,
              )}</div>`
            : ''
          : connected
            ? html`<p class="muted small">${w.ownersConnect}</p>`
            : ''}

        <h2>${w.aiClient}</h2>
        <div class="card"><p class="small">${w.mcpUrl}<br><span class="mono">${ctx.cfg.mcpUrl}</span></p>
          <p class="small">Claude Code:<br><span class="mono">claude mcp add --transport http tern ${ctx.cfg.mcpUrl}</span><br>${w.thenMcp}</p>
          ${grants.length > 0
            ? html`<table><tr><th>${w.yourApps}</th><th></th></tr>${grants.map((g) => {
                let name = g.client_id;
                try {
                  name = (JSON.parse(g.data ?? '{}').client_name as string) || g.client_id;
                } catch {
                  /* keep id */
                }
                return html`<tr><td>${name}${g.all_workspaces ? html` <span class="muted small">${w.allYours}</span>` : ''}<br><span class="muted small">${w.since(day(g.created_at))}</span></td>
                  <td><form method="post" action="/app/grants/${g.family_id}/revoke">${csrfField(s)}<input type="hidden" name="ws" value="${wsId}"><button class="secondary slim" type="submit" aria-label="${w.revokeApp(name)}">${w.revoke}</button></form></td></tr>`;
              })}</table>`
            : html`<p class="small muted">${w.noApps}</p>`}
        </div>

        ${storage.files > 0 || connected
          ? html`<h2>${t.files.title}</h2><div class="card"><p>${storage.files > 0 ? t.files.summary(number(storage.files), size(storage.bytes)) : t.files.short}</p><a class="btn secondary slim" href="/app/w/${wsId}/files">${storage.files > 0 ? t.files.manage : t.files.upload.title}</a></div>`
          : ''}

        <h2>${w.settings}</h2>
        ${isOwner ? html`<div class="card">${nameForm(s, t, ws)}</div>` : ''}
        <div class="card">
          ${isOwner
            ? html`<form method="post" action="/app/w/${wsId}/settings">${csrfField(s)}
              <label class="check"><input type="checkbox" name="auto_approve" value="1" ${ws.autoApprove ? raw('checked') : ''}> ${w.autoApprove}</label>
              <p class="small muted">${w.autoApproveHelp}</p>
              <button class="secondary slim" type="submit">${w.save}</button></form>`
            : html`<p>${w.autoApproveIs(ws.autoApprove)}</p>`}
        </div>

        <h2>${w.members}</h2>
        <div class="card"><table>${members.map((m) => html`<tr><td>${m.email}</td><td class="fit muted small">${t.role[m.role]}</td></tr>`)}</table>
        <p style="margin-top:12px">${isOwner ? html`<a class="btn secondary slim" href="/app/w/${wsId}/people">${t.people.manage}</a>` : html`<a class="small" href="/app/w/${wsId}/people/${s.user.id}">${t.people.leave}</a>`}</p></div>
        <p class="small muted">${w.id} <span class="mono">${wsId}</span></p>
        <p class="small row"><a href="/app/workspaces/new">${t.workspaces.create}</a>${isOwner ? html`<a href="/app/w/${wsId}/delete">${t.workspaces.remove.title}</a>` : ''}</p>
      </aside></div>`,
      200,
      flashFrom(req, res),
    );
  });

  r.post('/app/w/:ws/settings', form, requireLogin, csrf, (req, res) => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    if (role !== 'owner') return errorPage(res, 403, tr(res).t.error.notAllowed, tr(res).t.error.ownersSettings);
    setAutoApprove(ctx.db, wsId, req.body?.auto_approve === '1');
    ctx.db.audit(wsId, currentSession(res)!.user.id, 'workspace.settings', { autoApprove: req.body?.auto_approve === '1' });
    res.redirect(303, `/app/w/${wsId}?msg=saved`);
  });

  r.post('/app/grants/:family/revoke', form, requireLogin, csrf, (req, res) => {
    const s = currentSession(res)!;
    deps.oauth.revokeFamilyById(String(req.params['family']), s.user.id);
    const ws = typeof req.body?.ws === 'string' && /^ws_[A-Za-z0-9_-]+$/.test(req.body.ws) ? req.body.ws : '';
    res.redirect(303, ws ? `/app/w/${ws}?msg=revoked` : '/app?all=1&msg=revoked');
  });

  // ---------- Connecting accounts ----------
  /** Who may connect what the address names, or undefined after an answer that says why not. */
  const toConnect = (req: Request, res: Response): { wsId: string; provider: ProviderId } | undefined => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return undefined;
    const { t } = tr(res);
    const provider = providerOfSource(String(req.params['source']));
    if (!provider) errorPage(res, 404, t.error.notFound, t.error.noSuchNetwork);
    else if (role !== 'owner') errorPage(res, 403, t.error.notAllowed, t.workspace.ownersConnect);
    else return { wsId, provider };
    return undefined;
  };

  /**
   * Why this login cannot be added, in the visitor's language. `account` is the one at the network, once it is known. Before that,
   * a network that the workspace has already may only be connected again.
   */
  const noRoom = (res: Response, wsId: string, network: ProviderId, account?: string): string | undefined => {
    const known = network === 'meta_ig' ? listConnections(ctx.db, wsId).map((c) => c.fbUserId) : listNetworkConnections(ctx.db, wsId).filter((c) => c.network === network).map((c) => c.externalId);
    if (account === undefined ? known.length > 0 : known.includes(account)) return undefined;
    return whyNot(ctx, res, () => ctx.extensions.beforeConnect({ workspaceId: wsId, userId: currentSession(res)!.user.id, network }));
  };
  const refuse = (res: Response, wsId: string, network: ProviderId, why: string): void => {
    const { t } = tr(res);
    errorPage(res, 403, t.workspace.connect(t.network[network]), why, { href: `/app/w/${wsId}`, label: t.backToTern });
  };

  const keyPage = (res: Response, wsId: string, service: KeyService, values: Record<string, string> = {}, problem?: string): void => {
    const { t } = tr(res);
    const labels: Record<string, string> = t.keys.field[service];
    const title = t.workspace.connect(t.network[service]);
    page(
      res,
      title,
      html`<div class="card"><h1 style="margin-top:0">${title}</h1><p>${t.keys.help[service]}</p>
      ${problem ? html`<div class="flash error" role="alert">${problem}</div>` : ''}
      <form method="post" action="/app/w/${wsId}/connect/${SOURCES[service]}">${csrfField(currentSession(res)!)}
      ${Object.entries(KEY_LOGINS[service].fields).map(([name, kind]) =>
        // "new-password" keeps browsers from filling in the password for Tern.
        html`<label for="${name}">${labels[name]}</label><input id="${name}" name="${name}" required maxlength="2000" spellcheck="false" autocapitalize="none" ${
          kind === 'secret' ? raw('type="password" autocomplete="new-password"') : html`type="text" autocomplete="off" value="${values[name] ?? ''}"`
        }>`,
      )}
      <p class="small muted" style="margin:14px 0 20px">${t.keys.stored}</p>
      <div class="row"><button type="submit">${t.workspace.connectShort}</button><a href="/app/w/${wsId}">${t.keys.cancel}</a></div></form></div>`,
      problem ? 422 : 200,
      undefined,
      'center',
    );
  };

  r.post('/app/w/:ws/connect/:source', form, requireLogin, csrf, async (req, res) => {
    const asked = toConnect(req, res);
    if (!asked) return;
    const { wsId, provider } = asked;
    const { t } = tr(res);
    if (!usesKeys(provider)) return errorPage(res, 404, t.error.notFound, t.error.noSuchNetwork);
    const early = noRoom(res, wsId, provider);
    if (early) return refuse(res, wsId, provider, early);
    const { fields, login } = KEY_LOGINS[provider];
    const values = Object.fromEntries(Object.keys(fields).map((f) => [f, String(req.body?.[f] ?? '').trim()]));
    const again = (problem: string) => keyPage(res, wsId, provider, values, problem);
    if (Object.values(values).some((v) => !v)) return again(t.keys.fillIn);
    if (Object.entries(values).some(([f, v]) => fields[f] === 'secret' && !/^[\x20-\x7e]+$/.test(v))) return again(t.keys.odd);
    try {
      const { tokens, found } = await login(ctx, values);
      if (!found.account.id || found.channels.length === 0) return again(t.keys.noAccount);
      const full = noRoom(res, wsId, provider, found.account.id);
      if (full) return refuse(res, wsId, provider, full);
      saveConnection(ctx.db, ctx.keys, { workspaceId: wsId, userId: currentSession(res)!.user.id, network: provider, tokens, found });
      res.redirect(303, `/app/w/${wsId}?msg=connected_service`);
    } catch (err) {
      if (err instanceof LoginProblem) return again(t.keys.problem[err.problem]);
      ctx.log.warn('connect failed', { network: provider, err: String(err) });
      if (!(err instanceof ApiError)) return again(t.error.crashed);
      again(err.kind === 'transient' ? t.keys.noAnswer(t.network[provider]) : t.keys.refused(t.network[provider], err.message));
    }
  });

  r.get('/app/w/:ws/connect/:source', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const asked = toConnect(req, res);
    if (!asked) return;
    const { wsId, provider: network } = asked;
    const { t } = tr(res);
    if (!usesKeys(network) && !isConfigured(ctx.cfg, network)) {
      return errorPage(res, 500, t.error.notSetUp(t.network[network]), t.error.notSetUpHelp(SETTINGS[network]));
    }
    const full = noRoom(res, wsId, network);
    if (full) return refuse(res, wsId, network, full);
    if (usesKeys(network)) return keyPage(res, wsId, network);
    const state = randomToken(24);
    const { url, verifier } = beginLogin(ctx.cfg, network, state);
    ctx.db.run(
      'INSERT INTO connect_states (state_hash, user_id, workspace_id, network, verifier_enc, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      sha256Hex(state),
      s.user.id,
      wsId,
      network,
      verifier ? ctx.keys.encrypt(verifier) : null,
      Date.now() + 15 * 60_000,
    );
    res.redirect(303, url);
  });

  /** Networks that share a developer app share the address they send people back to. The state says which one it was. */
  r.get('/connect/:via/callback', requireLogin, async (req, res) => {
    const s = currentSession(res)!;
    const { t } = tr(res);
    const state = typeof req.query['state'] === 'string' ? req.query['state'] : '';
    const row = state
      ? ctx.db.get<{ user_id: string; workspace_id: string; network: PageLogin; verifier_enc: string | null; expires_at: number }>(
          'DELETE FROM connect_states WHERE state_hash = ? RETURNING user_id, workspace_id, network, verifier_enc, expires_at',
          sha256Hex(state),
        )
      : undefined;
    const here = row && new URL(callbackOf(ctx.cfg, row.network)).pathname.endsWith(`/connect/${String(req.params['via'])}/callback`);
    if (!row || !here || row.expires_at < Date.now() || row.user_id !== s.user.id) {
      return errorPage(res, 400, t.error.linkExpired, t.error.linkExpiredHelp);
    }
    const { network } = row;
    const wsId = row.workspace_id;
    if (getRole(ctx.db, wsId, s.user.id) !== 'owner') return errorPage(res, 403, t.error.notAllowed, t.workspace.ownersConnect);
    const back = { href: `/app/w/${wsId}`, label: t.backToTern };
    const failed = (reason: string | null) =>
      errorPage(res, 502, t.error.noConnection, t.error.noConnectionHelp(t.network[network], reason?.replace(/\.$/, '') ?? null, callbackOf(ctx.cfg, network)), back);
    const { code, error, error_description: described } = req.query;
    if (typeof error === 'string' && !CANCELED.has(error)) return failed(typeof described === 'string' ? described.slice(0, 300) : error.slice(0, 100));
    if (typeof error === 'string' || typeof code !== 'string') return res.redirect(303, `/app/w/${wsId}?msg=connect_canceled`);
    try {
      if (network !== 'meta_ig') {
        const login = await finishLogin(ctx, network, code, row.verifier_enc && ctx.keys.decrypt(row.verifier_enc));
        if (login === 'missing_permissions') return res.redirect(303, `/app/w/${wsId}?msg=connect_missing_scopes`);
        if (login === 'nothing_found') return errorPage(res, 422, t.error.nothingFound, t.error.nothingFoundHelp[network], back);
        const full = noRoom(res, wsId, network, login.found.account.id);
        if (full) return refuse(res, wsId, network, full);
        saveConnection(ctx.db, ctx.keys, { workspaceId: wsId, userId: s.user.id, network, ...login });
        const incomplete = missingPermissions(ctx.cfg, network, login.tokens.scopes).length > 0;
        return res.redirect(303, `/app/w/${wsId}?msg=${incomplete ? 'connected_missing_scopes' : isService(network) ? 'connected_service' : 'connected'}`);
      }
      const short = await ctx.metaOAuth.exchangeCode(code);
      const long = await ctx.metaOAuth.exchangeForLongLived(short.accessToken);
      const debug = await ctx.metaOAuth.debugToken(long.accessToken);
      const me = await ctx.metaOAuth.me(long.accessToken);
      const pages = await ctx.metaOAuth.pagesWithInstagram(long.accessToken);
      const now = Date.now();
      const expiresAt = debug.expiresAt ?? (long.expiresIn ? now + long.expiresIn * 1000 : null);
      const withIg = pages.filter((p) => p.ig);
      const full = noRoom(res, wsId, network, me.id);
      if (full) return refuse(res, wsId, network, full);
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
      const missing = missingPermissions(ctx.cfg, 'meta_ig', debug.scopes);
      const msg = withIg.length === 0 ? 'connected_no_ig' : missing.length > 0 ? 'connected_missing_scopes' : 'connected';
      res.redirect(303, `/app/w/${wsId}?msg=${msg}`);
    } catch (err) {
      ctx.log.error('connect failed', { network, err: err instanceof MetaApiError ? err.toJSON() : String(err) });
      failed(err instanceof MetaApiError || err instanceof ApiError ? err.message : null);
    }
  });

  // ---------- Plan approval ----------
  const loadPlanFor = (req: Request, res: Response): { plan: Plan; role: Role } | undefined => {
    const plan = deps.plans.get(String(req.params['id']));
    if (!plan) {
      errorPage(res, 404, tr(res).t.error.notFound, tr(res).t.error.noSuchPost);
      return undefined;
    }
    const role = membership(req, res, plan.workspaceId);
    return role ? { plan, role } : undefined;
  };

  const mediaPreview = (t: Texts, wsId: string, ids: string[], kind = ids.length > 1 ? 'many' : '') =>
    html`<div class="media ${kind}">${ids.map((id) => {
      const rec = ctx.media.get(wsId, id);
      if (!rec || rec.status !== 'ready') return html`<span class="pill bad">${t.post.missingMedia(id)}</span>`;
      const url = ctx.media.signedUrl(rec, 3600);
      return rec.kind === 'video' ? html`<video src="${url}" controls playsinline preload="metadata"></video>` : html`<img src="${url}" alt="">`;
    })}</div>`;

  /** When the login ends that a plan needs, if it has a fixed end. */
  const loginEndOf = (plan: Plan): number | null => {
    if (plan.provider === 'meta_ig') return null;
    const channel = getChannel(ctx.db, plan.workspaceId, plan.provider, accountOf(plan.steps[0]!));
    const conn = channel && getNetworkConnection(ctx.db, channel.connectionId);
    return conn ? loginEndsAt(conn) : null;
  };

  const detailValue = (t: Texts, name: DetailName, value: string | boolean): Raw | string => {
    if (typeof value === 'boolean') return value ? t.post.yes : t.post.no;
    if (name === 'privacy') return t.post.privacy[value as keyof Texts['post']['privacy']] ?? value;
    if (name === 'format') return value === 'video' ? t.facebookVideo : t.postType.page_publish_video;
    if (name === 'button') {
      const [type, ...url] = value.split(': ');
      const label = t.post.button[type as keyof Texts['post']['button']] ?? type!;
      return url.length > 0 ? html`${label}<br><a href="${url.join(': ')}" rel="noreferrer">${url.join(': ')}</a>` : label;
    }
    return /^https?:\/\//.test(value) ? html`<a href="${value}" rel="noreferrer">${value}</a>` : value;
  };

  r.get('/app/plans/:id', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const loaded = loadPlanFor(req, res);
    if (!loaded) return;
    const { plan, role } = loaded;
    const { t, when, number } = tr(res);
    const problem = (text: string) => ctx.extensions.problem(text, tr(res));
    const publishAt = when(plan.publishAt, plan.timeZone);
    const overdue = plan.publishAt < Date.now();
    const open = plan.status === 'pending_approval' || plan.status === 'approved' || plan.status === 'publishing';
    const endsAt = open && plan.provider !== 'meta_ig' ? loginEndOf(plan) : null;
    const label = !open ? t.post.plannedFor : plan.status === 'pending_approval' && overdue ? t.post.wasDue : t.post.publishes;
    page(
      res,
      t.post.title,
      html`<p class="crumb"><a href="/app/w/${plan.workspaceId}">${t.post.backTo(getWorkspace(ctx.db, plan.workspaceId)!.name)}</a></p>
      <h1>${plan.summary || t.post.title}</h1>
      <div class="card"><div class="row"><span>${label} <strong>${publishAt}</strong></span>
        <span class="spacer"></span>${statusPill(t, plan.status)}</div>
        ${plan.status === 'pending_approval' && overdue
          ? html`<p class="flash error">${t.post.overdue(publishAt)}</p>`
          : ''}
        ${endsAt && endsAt < plan.publishAt ? html`<p class="flash error">${t.post.loginEnds(t.network[plan.provider], when(endsAt, plan.timeZone))}</p>` : ''}
        ${plan.error ? html`<p class="flash error">${problem(plan.error)}</p>` : ''}</div>
      ${plan.steps.map((st) => {
        const { text, mediaIds: ids, coverId, details } = contentOf(st);
        const urls = st.op === 'ig_publish_carousel' ? (st.args.imageUrls ?? []) : st.op === 'ig_publish_image' && st.args.imageUrl ? [st.args.imageUrl] : [];
        const result = plan.results.find((x) => x.stepId === st.id);
        return html`<div class="card review ${ids.length > 0 ? '' : 'plain'}">
          ${ids.length > 0 ? mediaPreview(t, plan.workspaceId, ids) : ''}
          <div><h2>${stepType(t, st)} <span class="muted">${toAccount(t, plan.workspaceId, st)}</span></h2>
          ${urls.length > 0 ? html`<p class="small">${t.post.externalImages}</p><ul>${urls.map((u) => html`<li class="mono">${u}</li>`)}</ul>` : ''}
          ${st.op === 'ig_publish_reel' && st.args.thumbOffsetMs !== undefined ? html`<p class="small muted">${t.post.coverFrame(number(st.args.thumbOffsetMs))}</p>` : ''}
          <p class="small muted">${isIgStep(st) ? t.post.caption : t.post.text}</p><div class="caption">${text || html`<span class="muted">${isIgStep(st) ? t.post.noCaption : t.post.noText}</span>`}</div>
          ${details.length > 0 ? html`<dl class="times details">${details.map(([name, value]) => html`<dt>${t.post.detail[name]}</dt><dd>${detailValue(t, name, value)}</dd>`)}</dl>` : ''}
          ${coverId ? html`<p class="small muted">${t.post.cover}</p>${mediaPreview(t, plan.workspaceId, [coverId], 'cover')}` : ''}
          ${result ? html`<p>${statusPill(t, result.status)} ${result.permalink ? html`<a href="${result.permalink}" rel="noreferrer">${result.permalink}</a>` : ''} ${result.error ? problem(result.error) : ''}</p>${!isIgStep(st) && result.note ? result.note.split('\n').map((n) => html`<p class="small">${problem(n)}</p>`) : ''}` : ''}
        </div></div>`;
      })}
      ${plan.status === 'pending_approval'
        ? role === 'owner'
          ? html`<div class="actions"><form method="post" action="/app/plans/${plan.id}/approve">${csrfField(s)}${versionField(plan)}<button type="submit">${t.post.approve}</button></form>
              <form method="post" action="/app/plans/${plan.id}/reject">${csrfField(s)}${versionField(plan)}<button class="secondary" type="submit">${t.post.reject}</button></form></div>`
          : html`<p class="muted">${t.post.ownerNeeded}</p>`
        : ''}`,
      200,
      flashFrom(req, res),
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
        const { t } = tr(res);
        const text =
          err.code === 'forbidden'
            ? t.error.ownersDecide
            : err.code === 'not_pending'
              ? t.error.notWaiting(statusName(t, deps.plans.get(loaded.plan.id)!.status))
              : err.code === 'plan_changed'
                ? t.error.postChanged
                : err.message;
        return errorPage(res, 409, t.error.notSaved, text, { href: `/app/plans/${loaded.plan.id}`, label: t.error.openAgain });
      }
      throw err;
    }
  };
  r.post('/app/plans/:id/approve', form, requireLogin, csrf, decide('approve'));
  r.post('/app/plans/:id/reject', form, requireLogin, csrf, decide('reject'));

  // ---------- Schedule change confirmation ----------
  r.get('/app/changes/:id', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const { t, when } = tr(res);
    const change = deps.plans.getChange(String(req.params['id']));
    if (!change) return errorPage(res, 404, t.error.notFound, t.error.noSuchChange);
    const plan = deps.plans.get(change.plan_id)!;
    const role = membership(req, res, plan.workspaceId);
    if (!role) return;
    const tooLate = change.status === 'pending' && change.kind === 'move' && change.new_publish_at <= Date.now();
    page(
      res,
      t.change.title,
      html`<div class="card"><h1 style="margin-top:0">${change.kind === 'cancel' ? t.change.cancel : t.change.move}</h1>
        <p class="row"><a href="/app/plans/${plan.id}">${plan.summary || t.scheduledPost}</a> ${statusPill(t, plan.status)}</p>
        <dl class="times"><dt>${change.kind === 'move' && change.status === 'pending' ? t.change.now : t.change.time}</dt><dd>${when(plan.publishAt, plan.timeZone)}</dd>
        ${change.kind === 'move' ? html`<dt>${t.change.newTime}</dt><dd>${when(change.new_publish_at, change.new_time_zone)}</dd>` : ''}
        <dt>${t.change.request}</dt><dd>${statusPill(t, change.status)}</dd></dl>
        ${tooLate ? html`<p class="flash error">${t.change.tooLate}</p>` : ''}
      ${change.status === 'pending' && role === 'owner'
        ? html`<div class="row" style="margin-top:22px">${tooLate ? '' : html`<form method="post" action="/app/changes/${change.id}/confirm">${csrfField(s)}<button type="submit">${t.change.confirm}</button></form>`}
            <form method="post" action="/app/changes/${change.id}/reject">${csrfField(s)}<button class="secondary" type="submit">${t.change.keep}</button></form></div>`
        : ''}</div>`,
      200,
      flashFrom(req, res),
      'center',
    );
  });

  const decideChange = (decision: 'confirm' | 'reject') => (req: Request, res: Response) => {
    const s = currentSession(res)!;
    const { t, when } = tr(res);
    const change = deps.plans.getChange(String(req.params['id']));
    if (!change) return errorPage(res, 404, t.error.notFound, t.error.noSuchChange);
    const plan = deps.plans.get(change.plan_id)!;
    if (!membership(req, res, plan.workspaceId)) return;
    try {
      deps.plans.decideChange(change.id, s.user.id, decision);
      res.redirect(303, `/app/changes/${change.id}?msg=${decision === 'confirm' ? 'change_confirmed' : 'change_rejected'}`);
    } catch (err) {
      if (err instanceof PlanError) {
        const now = deps.plans.get(plan.id)!;
        const text =
          err.code === 'forbidden'
            ? t.error.ownersConfirm
            : err.code === 'not_pending'
              ? t.error.changeClosed(statusName(t, deps.plans.getChange(change.id)!.status))
              : err.code === 'publish_at_in_past'
                ? t.error.timePassed(when(now.publishAt, now.timeZone))
                : err.code === 'not_changeable'
                  ? t.error.postMovedOn(statusName(t, now.status))
                  : err.message;
        return errorPage(res, 409, t.error.notApplied, text);
      }
      throw err;
    }
  };
  r.post('/app/changes/:id/confirm', form, requireLogin, csrf, decideChange('confirm'));
  r.post('/app/changes/:id/reject', form, requireLogin, csrf, decideChange('reject'));

  // ---------- MCP OAuth consent ----------
  r.get('/oauth/consent', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const { t } = tr(res);
    const c = t.consent;
    const pending = deps.oauth.getPending(String(req.query['req'] ?? ''));
    if (!pending) return errorPage(res, 400, t.error.requestExpired, t.error.requestExpiredHelp);
    const client = ctx.db.get<{ data: string }>('SELECT data FROM oauth_clients WHERE client_id = ?', pending.clientId);
    const info = client ? JSON.parse(client.data) : {};
    const workspaces = listMemberships(ctx.db, s.user.id);
    if (workspaces.length === 0) return errorPage(res, 403, t.error.noWorkspace, t.error.noWorkspaceHelp, { href: '/app/workspaces/new', label: t.workspaces.create });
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
      c.title,
      html`<div class="card">${appIcon(56)}<h1>${c.question(info.client_name || null)}</h1>
        <p>${c.scope}</p>
        <p class="small muted">${c.returnTo(command(redirectHost))}</p>
        <form method="post" action="/oauth/consent">${csrfField(s)}<input type="hidden" name="req" value="${pending.id}">
          <label for="ws">${c.workspace}</label>
          <select id="ws" name="workspace">${workspaces.map((w) => html`<option value="${w.id}">${w.name} (${t.role[w.role]})</option>`)}</select>
          ${workspaces.length > 1
            ? html`<p class="small muted">${c.onlyThis}</p>
              <label class="check"><input type="checkbox" name="all_workspaces" value="1"> ${c.alsoAll}</label>`
            : ''}
          <div class="row" style="margin-top:16px"><button type="submit" name="action" value="approve">${c.allow}</button>
          <button class="secondary" type="submit" name="action" value="deny">${c.deny}</button></div>
        </form></div>`,
      200,
      undefined,
      'center',
    );
  });

  r.post('/oauth/consent', form, requireLogin, csrf, (req, res) => {
    const s = currentSession(res)!;
    const { t } = tr(res);
    const id = String(req.body?.req ?? '');
    const expired = () => errorPage(res, 400, t.error.requestExpired, t.error.requestExpiredHelp);
    if (req.body?.action !== 'approve') {
      const back = deps.oauth.denyPending(id);
      return back ? res.redirect(303, back) : expired();
    }
    const wsId = String(req.body?.workspace ?? '');
    if (!getRole(ctx.db, wsId, s.user.id)) return errorPage(res, 403, t.error.notAllowed, t.error.pickYours);
    if (!deps.oauth.getPending(id)) return expired();
    try {
      res.redirect(303, deps.oauth.approvePending(id, s.user.id, wsId, req.body?.all_workspaces === '1'));
    } catch (err) {
      errorPage(res, 400, t.error.noContinue, err instanceof Error ? err.message : t.error.crashed);
    }
  });

  return r;
}

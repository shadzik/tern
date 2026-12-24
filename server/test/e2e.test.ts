import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type TernApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createContext, type AppContext } from '../src/context.js';
import { createUser, createWorkspace, setMembership } from '../src/repo.js';
import { APP_ID, APP_SECRET, IG_ID, IG_ID_2, PAGE_TOKEN, startMockMeta, type MockState } from './mock-meta.js';

let server: http.Server;
let base = '';
let mock: { url: string; state: MockState; close: () => Promise<void> };
let ctx: AppContext;
let tern: TernApp;
let dataDir = '';
let wsId = '';
let ownerCookie = '';
let memberCookie = '';
let client: Client;
let tokens: { access_token: string; refresh_token: string };
const REDIRECT = 'http://localhost:33418/callback';

// ---------- helpers ----------

async function req(
  url: string,
  init: RequestInit & { cookie?: string; form?: Record<string, string> } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set('cookie', init.cookie);
  let body = init.body;
  if (init.form) {
    headers.set('content-type', 'application/x-www-form-urlencoded');
    body = new URLSearchParams(init.form).toString();
  }
  return fetch(url.startsWith('http') ? url : `${base}${url}`, { ...init, headers, body, redirect: 'manual' });
}

async function login(email: string, password: string): Promise<string> {
  // Browsers send Origin on form posts; it must be accepted when it is this server.
  const r = await req('/login', { method: 'POST', headers: { origin: base }, form: { email, password, next: '/app' } });
  expect(r.status).toBe(303);
  const set = r.headers.get('set-cookie') ?? '';
  const m = /^(tern_session=[^;]+)/.exec(set);
  expect(m).not.toBeNull();
  return m![1]!;
}

async function csrfFrom(pathname: string, cookie: string): Promise<{ html: string; csrf: string }> {
  const r = await req(pathname, { cookie });
  const html = await r.text();
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  return { html, csrf: m ? m[1]! : '' };
}

/** The version of the post that a review page was rendered from. */
const versionIn = (html: string) => /name="version" value="(\d+)"/.exec(html)![1]!;

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function registerClient(): Promise<string> {
  const r = await req('/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test Client',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(r.status).toBe(201);
  return ((await r.json()) as any).client_id;
}

async function authorizeCode(clientId: string, challenge: string, cookie: string, state = 'xyz'): Promise<string> {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    scope: 'tern',
    resource: `${base}/mcp`,
  });
  const a = await req(`/authorize?${q}`);
  expect(a.status).toBe(302);
  const consentPath = a.headers.get('location')!;
  expect(consentPath).toMatch(/^\/oauth\/consent\?req=/);
  const { html, csrf } = await csrfFrom(consentPath, cookie);
  expect(html).toContain('Allow Test Client to use Tern?');
  const reqId = /name="req" value="([^"]+)"/.exec(html)![1]!;
  const c = await req('/oauth/consent', { method: 'POST', cookie, form: { _csrf: csrf, req: reqId, workspace: wsId, action: 'approve' } });
  expect(c.status).toBe(303);
  const back = new URL(c.headers.get('location')!);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get('state')).toBe(state);
  return back.searchParams.get('code')!;
}

async function token(form: Record<string, string>): Promise<{ status: number; body: any }> {
  const r = await req('/token', { method: 'POST', form });
  return { status: r.status, body: await r.json() };
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; data: any }> {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '{}';
  try {
    return { isError: r.isError === true, data: JSON.parse(text) };
  } catch {
    // Input-schema failures come back from the SDK as plain text.
    return { isError: r.isError === true, data: { raw: text } };
  }
}

async function upload(bytes: Buffer, filename: string, mimeType: string): Promise<any> {
  const c = await call('media_create_upload', { filename, mimeType, byteSize: bytes.length });
  expect(c.isError).toBe(false);
  if (c.data.uploadUrl) {
    const put = await fetch(c.data.uploadUrl, { method: 'PUT', body: bytes });
    expect(put.status).toBe(200);
    expect(put.headers.get('etag')).toMatch(/^"[0-9a-f]{32}"$/);
    return call('media_complete', { mediaId: c.data.mediaId });
  }
  const parts: Array<{ partNumber: number; etag: string }> = [];
  for (const p of c.data.multipart.parts) {
    const put = await fetch(p.url, { method: 'PUT', body: bytes.subarray(p.byteStart, p.byteEnd + 1) });
    expect(put.status).toBe(200);
    parts.push({ partNumber: p.partNumber, etag: put.headers.get('etag')! });
  }
  return call('media_complete', { mediaId: c.data.mediaId, parts });
}

// ---------- setup ----------

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tern-test-'));
  server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mock = await startMockMeta(() => `${base}/connect/meta/callback`);
  const cfg = loadConfig({
    PUBLIC_BASE_URL: base,
    ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    DATA_DIR: dataDir,
    META_APP_ID: APP_ID,
    META_APP_SECRET: APP_SECRET,
    META_GRAPH_BASE_URL: mock.url,
    META_DIALOG_BASE_URL: 'https://www.facebook.com',
    ALLOW_PRIVATE_MEDIA_URLS: 'true',
    CONTAINER_POLL_MS: '20',
    PUBLISH_WAIT_SECONDS: '20',
    SCHEDULER_INTERVAL_MS: '3600000',
    LOG_LEVEL: 'error',
  });
  ctx = createContext(cfg);
  tern = createApp(ctx);
  server.on('request', tern.app);

  const owner = await createUser(ctx.db, 'owner@example.test', 'correct horse battery', 'Owner');
  const member = await createUser(ctx.db, 'member@example.test', 'member password 123', 'Member');
  const outsider = await createUser(ctx.db, 'outsider@example.test', 'outsider password', 'Out');
  wsId = createWorkspace(ctx.db, 'Florist', owner.id).id;
  setMembership(ctx.db, wsId, member.id, 'member');
  createWorkspace(ctx.db, 'Someone else', outsider.id);
});

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await tern.executor.waitAll();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await mock.close();
  ctx.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---------- tests (run in order) ----------

describe('discovery and auth', () => {
  it('advertises OAuth metadata and rejects anonymous MCP calls', async () => {
    const r = await req('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
    const prm = (await (await req('/.well-known/oauth-protected-resource/mcp')).json()) as any;
    expect(prm.resource).toBe(`${base}/mcp`);
    expect(prm.authorization_servers).toEqual([`${base}/`]);
    const as = (await (await req('/.well-known/oauth-authorization-server')).json()) as any;
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.registration_endpoint).toBe(`${base}/register`);
  });

  it('signs in with a password and rate-limits nothing on success', async () => {
    const bad = await req('/login', { method: 'POST', form: { email: 'owner@example.test', password: 'nope', next: '/app' } });
    expect(bad.status).toBe(401);
    ownerCookie = await login('owner@example.test', 'correct horse battery');
    memberCookie = await login('member@example.test', 'member password 123');
    const app = await req('/app', { cookie: ownerCookie });
    expect(app.status).toBe(303);
    expect(app.headers.get('location')).toBe(`/app/w/${wsId}`);
    expect(app.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    // no-referrer would make browsers send `Origin: null` on same-origin posts and break every form.
    expect(app.headers.get('referrer-policy')).toBe('same-origin');
    const nullOrigin = await req('/login', { method: 'POST', headers: { origin: 'null' }, form: { email: 'owner@example.test', password: 'correct horse battery', next: '/app' } });
    expect(nullOrigin.status).toBe(403);
  });

  it('refuses DCR with unsafe redirect URIs', async () => {
    const r = await req('/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'], token_endpoint_auth_method: 'none' }),
    });
    expect(r.status).toBe(400);
  });

  it('runs the OAuth code flow with PKCE, rejects a bad verifier and code replay', async () => {
    const clientId = await registerClient();
    // Bad verifier.
    const p1 = pkce();
    const code1 = await authorizeCode(clientId, p1.challenge, ownerCookie);
    const bad = await token({ grant_type: 'authorization_code', client_id: clientId, code: code1, code_verifier: pkce().verifier, redirect_uri: REDIRECT });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_grant');
    // Good exchange, then replay revokes the family.
    const p2 = pkce();
    const code2 = await authorizeCode(clientId, p2.challenge, ownerCookie);
    const good = await token({ grant_type: 'authorization_code', client_id: clientId, code: code2, code_verifier: p2.verifier, redirect_uri: REDIRECT, resource: `${base}/mcp` });
    expect(good.status).toBe(200);
    expect(good.body.token_type).toBe('Bearer');
    const replay = await token({ grant_type: 'authorization_code', client_id: clientId, code: code2, code_verifier: p2.verifier, redirect_uri: REDIRECT });
    expect(replay.body.error).toBe('invalid_grant');
    const after = await req('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${good.body.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(after.status).toBe(401);

    // Fresh grant for the rest of the suite.
    const p3 = pkce();
    const code3 = await authorizeCode(clientId, p3.challenge, ownerCookie);
    const t = await token({ grant_type: 'authorization_code', client_id: clientId, code: code3, code_verifier: p3.verifier, redirect_uri: REDIRECT });
    expect(t.status).toBe(200);
    tokens = t.body;
    (globalThis as any).__clientId = clientId;
  });

  it('rejects a resource that is not this server', async () => {
    const clientId = (globalThis as any).__clientId as string;
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      resource: 'https://other.example/mcp',
    });
    const a = await req(`/authorize?${q}`);
    expect(a.status).toBe(302);
    expect(new URL(a.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
  });
});

describe('connecting Instagram via Facebook Login', () => {
  it('only lets owners start the connection', async () => {
    const r = await req(`/app/w/${wsId}/connect/instagram`, { cookie: memberCookie });
    expect(r.status).toBe(403);
  });

  it('redirects to the Meta dialog and stores the accounts on callback', async () => {
    const r = await req(`/app/w/${wsId}/connect/instagram`, { cookie: ownerCookie });
    expect(r.status).toBe(303);
    const dialog = new URL(r.headers.get('location')!);
    expect(dialog.origin + dialog.pathname).toBe('https://www.facebook.com/v27.0/dialog/oauth');
    expect(dialog.searchParams.get('client_id')).toBe(APP_ID);
    expect(dialog.searchParams.get('redirect_uri')).toBe(`${base}/connect/meta/callback`);
    expect(dialog.searchParams.get('scope')!.split(',')).toEqual(
      expect.arrayContaining(['instagram_basic', 'instagram_manage_insights', 'instagram_manage_comments', 'instagram_content_publish', 'pages_show_list', 'pages_read_engagement']),
    );
    const state = dialog.searchParams.get('state')!;

    // Another user cannot finish this owner's flow.
    const stolen = await req(`/connect/meta/callback?code=good-code&state=${state}x`, { cookie: memberCookie });
    expect(stolen.status).toBe(400);

    const cb = await req(`/connect/meta/callback?code=good-code&state=${state}`, { cookie: ownerCookie });
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe(`/app/w/${wsId}?msg=connected`);
    // Single-use state.
    const again = await req(`/connect/meta/callback?code=good-code&state=${state}`, { cookie: ownerCookie });
    expect(again.status).toBe(400);

    const rows = ctx.db.all<any>('SELECT * FROM ig_accounts WHERE workspace_id = ? ORDER BY username', wsId);
    expect(rows.map((x) => x.username)).toEqual(['bakery', 'florist']);
    expect(rows.every((x) => x.page_token_enc && !String(x.page_token_enc).includes('PAGE_TOKEN'))).toBe(true);
    const raw = fs.readFileSync(path.join(dataDir, 'tern.db'));
    expect(raw.includes(Buffer.from(PAGE_TOKEN))).toBe(false);

    const page = await (await req(`/app/w/${wsId}`, { cookie: ownerCookie })).text();
    expect(page).toContain('@florist');
    expect(page).toContain('@bakery');
  });
});

describe('MCP tools', () => {
  it('connects an MCP client with the bearer token and lists the tools', async () => {
    client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'ad_library_find_advertisers',
        'ad_library_list_ads',
        'ad_library_search',
        'channel_submit_plan',
        'media_complete',
        'media_create_upload',
        'media_delete',
        'media_get',
        'media_list',
        'meta_ig_account_insights',
        'meta_ig_business_discovery',
        'meta_ig_delete_comment',
        'meta_ig_list_comments',
        'meta_ig_list_media',
        'meta_ig_list_stories',
        'meta_ig_media_insights',
        'meta_ig_publish_carousel',
        'meta_ig_publish_image',
        'meta_ig_publish_reel',
        'meta_ig_publish_story',
        'meta_ig_reply_comment',
        'meta_ig_set_comment_hidden',
        'meta_page_create_post',
        'meta_page_delete_comment',
        'meta_page_delete_post',
        'meta_page_insights',
        'meta_page_list',
        'meta_page_list_comments',
        'meta_page_post_insights',
        'meta_page_posts',
        'meta_page_publish_story',
        'meta_page_publish_video',
        'meta_page_reply_comment',
        'meta_page_set_comment_hidden',
        'meta_page_update_post',
        'pagespeed_analyze',
        'tern_connect_link',
        'tern_health',
        'tern_list_connections',
        'tern_list_workspaces',
        'tern_publish_status',
        'tern_schedule_cancel',
        'tern_schedule_list',
        'tern_schedule_move',
        'voc_fetch_url',
      ].sort(),
    );
    expect(client.getInstructions()).toContain('tern_list_workspaces');
  });

  it('lists workspaces, connections and accounts', async () => {
    const w = await call('tern_list_workspaces');
    expect(w.data.workspaces).toEqual([{ id: wsId, name: 'Florist', role: 'owner' }]);
    const c = await call('tern_list_connections');
    expect(c.data.connections[0].provider).toBe('meta_ig');
    expect(c.data.connections[0].status).toBe('connected');
    expect(c.data.notConnected).toEqual(['meta_pages', 'chatgpt_ads', 'wordpress', 'shopify', 'github', 'vercel']);
    const p = await call('meta_page_list');
    expect(p.data.pages.map((x: any) => x.instagramBusinessAccountId).sort()).toEqual([IG_ID, IG_ID_2].sort());
    const h = await call('tern_health');
    expect(h.data.metaChecks.every((x: any) => x.ok)).toBe(true);
    const link = await call('tern_connect_link', { source: 'youtube' });
    expect(link.isError).toBe(true);
    expect(link.data.error).toBe('source_not_set_up');
    expect((await call('tern_connect_link', { source: 'pinterest' })).data.error).toBe('source_not_supported');
    expect((await call('tern_connect_link', { source: 'facebook' })).data.url).toBe(`${base}/app/w/${wsId}/connect/facebook`);
  });

  it('refuses another team\'s workspace and lists the real ones', async () => {
    const other = ctx.db.get<{ id: string }>("SELECT id FROM workspaces WHERE name = 'Someone else'")!.id;
    const r = await call('meta_page_list', { workspaceId: other });
    expect(r.isError).toBe(true);
    expect(r.data.error).toBe('workspace_forbidden');
    expect(r.data.workspaces).toEqual([{ id: wsId, name: 'Florist', role: 'owner' }]);
  });

  it('asks which account when several exist, then lists media', async () => {
    const amb = await call('meta_ig_list_media');
    expect(amb.data.error).toBe('account_required');
    const m = await call('meta_ig_list_media', { igAccountId: IG_ID, rowLimit: 10 });
    expect(m.isError).toBe(false);
    expect(m.data.media).toHaveLength(3);
    const reel = m.data.media.find((x: any) => x.id === '9001');
    expect(reel.durationSec).toBe(14.6);
    expect(reel.mediaProductType).toBe('REELS');
    expect(reel.mediaUrl).toContain('efg=');
    const compact = await call('meta_ig_list_media', { igAccountId: IG_ID, rowLimit: 1, includeMediaUrl: false });
    expect(compact.data.media).toHaveLength(1);
    expect(compact.data.media[0].mediaUrl).toBeUndefined();
    const bad = await call('meta_ig_list_media', { igAccountId: '../me' });
    expect(bad.isError).toBe(true);
    expect(bad.data.raw).toMatch(/igAccountId is the numeric Instagram account id/);
    expect(mock.state.calls.some((c) => c.path.includes('..'))).toBe(false);
  });

  it('filters reel-only metrics per post and isolates bad ids', async () => {
    const r = await call('meta_ig_media_insights', {
      igAccountId: IG_ID,
      mediaIds: ['9001', '9002', '9003', '123'],
      metrics: ['views', 'reach', 'ig_reels_avg_watch_time', 'reels_skip_rate'],
    });
    expect(r.isError).toBe(false);
    const byId = Object.fromEntries(r.data.results.map((x: any) => [x.mediaId, x]));
    expect(byId['9001'].metrics).toEqual({ views: 10, reach: 10, ig_reels_avg_watch_time: 6543, reels_skip_rate: 41.5 });
    expect(byId['9002'].metrics).toEqual({ views: 10, reach: 10 });
    expect(byId['9002'].skippedMetrics.map((s: any) => s.metric)).toEqual(['ig_reels_avg_watch_time', 'reels_skip_rate']);
    expect(r.data.errors.map((e: any) => e.mediaId)).toEqual(['123']);
    expect(r.data.units.ig_reels_avg_watch_time).toBe('milliseconds');
  });

  it('splits long account-insight windows and reports metrics Meta refuses', async () => {
    mock.state.followers = 80;
    const before = mock.state.calls.length;
    const r = await call('meta_ig_account_insights', {
      igAccountId: IG_ID,
      startDate: '2026-10-01',
      endDate: '2026-11-15',
      metrics: ['reach', 'follower_count'],
    });
    mock.state.followers = 1500;
    expect(r.isError).toBe(false);
    expect(r.data.series.reach).toHaveLength(45);
    expect(r.data.series.follower_count).toBeUndefined();
    expect(r.data.errors.follower_count.message).toMatch(/fewer than 100 followers/);
    expect(r.data.profile.followersCount).toBe(80);
    expect(r.data.endDateExclusive).toBe(true);
    const insightCalls = mock.state.calls.slice(before).filter((c) => c.path.endsWith('/insights'));
    for (const c of insightCalls) expect(Number(c.params['until']) - Number(c.params['since'])).toBeLessThanOrEqual(30 * 86400);
    const wrong = await call('meta_ig_account_insights', { igAccountId: IG_ID, startDate: '2026-10-05', endDate: '2026-10-05' });
    expect(wrong.data.error).toBe('invalid_argument');
  });

  it('lists comments with replies and null texts', async () => {
    const r = await call('meta_ig_list_comments', { igAccountId: IG_ID, mediaId: '9001' });
    expect(r.data.count).toBe(2);
    expect(r.data.comments[0].replies[0].text).toBe('DM us!');
    expect(r.data.comments[1].text).toBeNull();
  });

  it('requires confirm: true before replying or hiding', async () => {
    const no = await call('meta_ig_reply_comment', { igAccountId: IG_ID, commentId: '5001', message: 'Thanks! Prices in bio.' });
    expect(no.data.error).toBe('confirmation_required');
    expect(mock.state.replies).toHaveLength(0);
    const yes = await call('meta_ig_reply_comment', { igAccountId: IG_ID, commentId: '5001', message: 'Thanks! Prices in bio.', confirm: true });
    expect(yes.data.replied).toBe(true);
    expect(mock.state.replies).toEqual([{ commentId: '5001', message: 'Thanks! Prices in bio.' }]);
    const hide = await call('meta_ig_set_comment_hidden', { igAccountId: IG_ID, commentId: '5002', hidden: true, confirm: true });
    expect(hide.data.success).toBe(true);
    expect(mock.state.hidden).toEqual([{ commentId: '5002', hide: 'true' }]);
  });

  it('looks up other business accounts and rejects field injection', async () => {
    const r = await call('meta_ig_business_discovery', { igAccountId: IG_ID, username: '@rival.shop', rowLimit: 2 });
    expect(r.data.account.username).toBe('rival.shop');
    expect(r.data.account.media).toHaveLength(2);
    const inj = await call('meta_ig_business_discovery', { igAccountId: IG_ID, username: 'x){id},media{' });
    expect(inj.data.error).toBe('invalid_argument');
  });
});

describe('media library and publishing', () => {
  let pngId = '';
  let jpgId = '';
  let videoId = '';
  let coverId = '';

  it('converts an uploaded PNG to an Instagram-ready JPEG', async () => {
    const png = await sharp({ create: { width: 1080, height: 1350, channels: 4, background: { r: 200, g: 50, b: 80, alpha: 0.5 } } }).png().toBuffer();
    const r = await upload(png, 'slide-01.png', 'image/png');
    expect(r.isError).toBe(false);
    expect(r.data.media.mimeType).toBe('image/jpeg');
    expect(r.data.media.convertedFrom).toBe('image/png');
    expect(r.data.media.width).toBe(1080);
    expect(r.data.warnings[0]).toMatch(/JPEG/);
    pngId = r.data.media.mediaId;
    const got = await call('media_get', { mediaId: pngId });
    const file = await fetch(got.data.media.url);
    expect(file.headers.get('content-type')).toBe('image/jpeg');
    const buf = Buffer.from(await file.arrayBuffer());
    expect(buf[0]).toBe(0xff);
    expect(buf[1]).toBe(0xd8);
    expect(crypto.createHash('sha256').update(buf).digest('hex')).toBe(got.data.media.sha256);
  });

  it('keeps a compliant JPEG as is and downsizes a wide one', async () => {
    const jpg = await sharp({ create: { width: 1080, height: 1080, channels: 3, background: '#336699' } }).jpeg().toBuffer();
    const a = await upload(jpg, 'square.jpg', 'image/jpeg');
    expect(a.data.media.convertedFrom).toBeNull();
    expect(a.data.media.sha256).toBe(crypto.createHash('sha256').update(jpg).digest('hex'));
    jpgId = a.data.media.mediaId;
    const wide = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#000' } }).jpeg().toBuffer();
    const b = await upload(wide, 'wide.jpg', 'image/jpeg');
    expect(b.data.media.width).toBe(1440);
    const cover = await sharp({ create: { width: 1080, height: 1920, channels: 3, background: '#ffcc00' } }).png().toBuffer();
    const c = await upload(cover, 'cover.png', 'image/png');
    expect(c.data.warnings.join(' ')).toMatch(/Reel cover/);
    coverId = c.data.media.mediaId;
  });

  it('rejects lies about type and size, bad signatures and wrong part sizes', async () => {
    const c = await call('media_create_upload', { filename: 'fake.jpg', mimeType: 'image/jpeg', byteSize: 10 });
    const short = await fetch(c.data.uploadUrl, { method: 'PUT', body: Buffer.alloc(5) });
    expect(short.status).toBe(400);
    const forged = await fetch(c.data.uploadUrl.replace(/sig=[^&]+/, 'sig=forged'), { method: 'PUT', body: Buffer.alloc(10) });
    expect(forged.status).toBe(403);
    const ok = await fetch(c.data.uploadUrl, { method: 'PUT', body: Buffer.from('not a jpeg') });
    expect(ok.status).toBe(200);
    const done = await call('media_complete', { mediaId: c.data.mediaId });
    expect(done.data.error).toBe('unrecognized_file');
    const gif = await call('media_create_upload', { filename: 'a.gif', mimeType: 'image/gif', byteSize: 10 });
    expect(gif.data.error).toBe('unsupported_type');
    const huge = await call('media_create_upload', { filename: 'a.mp4', mimeType: 'video/mp4', byteSize: 1025 * 1024 * 1024 });
    expect(huge.data.error).toBe('too_large');
  });

  it('uploads a large video in parts and verifies ETags', async () => {
    const size = 33 * 1024 * 1024 + 7;
    const video = Buffer.alloc(size, 1);
    Buffer.from('0000001c667479706d703432', 'hex').copy(video, 0);
    const r = await upload(video, 'reel.mp4', 'video/mp4');
    expect(r.isError).toBe(false);
    expect(r.data.media.kind).toBe('video');
    expect(r.data.media.byteSize).toBe(size);
    videoId = r.data.media.mediaId;
    const list = await call('media_list', { kind: 'video' });
    expect(list.data.media.map((m: any) => m.mediaId)).toContain(videoId);
  });

  it('publishes an image now: Meta downloads a JPEG from the signed URL', async () => {
    const no = await call('meta_ig_publish_image', { igAccountId: IG_ID, mediaId: pngId, caption: 'Fresh tulips' });
    expect(no.data.error).toBe('confirmation_required');
    const r = await call('meta_ig_publish_image', { igAccountId: IG_ID, mediaId: pngId, caption: 'Fresh tulips #flowers', altText: 'Pink tulips', confirm: true });
    expect(r.isError).toBe(false);
    expect(r.data.published).toBe(true);
    expect(r.data.permalink).toMatch(/^https:\/\/www\.instagram\.com\/p\/pub\d+\/$/);
    const container = [...mock.state.containers.values()].find((c) => c.params['caption'] === 'Fresh tulips #flowers')!;
    expect(container.params['alt_text']).toBe('Pink tulips');
    expect(container.fetched[0]!.type).toBe('image/jpeg');
    expect(container.fetched[0]!.magic.startsWith('ffd8ff')).toBe(true);
  });

  it('refuses a 9:16 image as a feed post', async () => {
    const r = await call('meta_ig_publish_image', { igAccountId: IG_ID, mediaId: coverId, confirm: true });
    expect(r.data.error).toBe('bad_aspect_ratio');
  });

  it('publishes a reel with a cover after processing finishes', async () => {
    const r = await call('meta_ig_publish_reel', { igAccountId: IG_ID, mediaId: videoId, coverMediaId: coverId, caption: 'Behind the scenes', confirm: true });
    expect(r.isError).toBe(false);
    expect(r.data.published).toBe(true);
    const c = [...mock.state.containers.values()].find((x) => x.params['caption'] === 'Behind the scenes')!;
    expect(c.params['media_type']).toBe('REELS');
    expect(c.params['share_to_feed']).toBe('true');
    expect(c.params['thumb_offset']).toBeUndefined();
    expect(c.polls).toBeGreaterThanOrEqual(2);
    expect(c.fetched.map((f) => f.type)).toEqual(['video/mp4', 'image/jpeg']);
    const both = await call('meta_ig_publish_reel', { igAccountId: IG_ID, mediaId: videoId, coverMediaId: coverId, thumbOffsetMs: 1000, confirm: true });
    expect(both.data.error).toBe('invalid_args');
    const wrongKind = await call('meta_ig_publish_reel', { igAccountId: IG_ID, mediaId: jpgId, confirm: true });
    expect(wrongKind.data.error).toBe('wrong_media_kind');
  });

  it('publishes a carousel with image and video slides', async () => {
    const r = await call('meta_ig_publish_carousel', { igAccountId: IG_ID, mediaIds: [jpgId, pngId, videoId], caption: 'Three looks', confirm: true });
    expect(r.isError).toBe(false);
    expect(r.data.published).toBe(true);
    const parent = [...mock.state.containers.values()].find((x) => x.params['media_type'] === 'CAROUSEL')!;
    expect(parent.params['children']!.split(',')).toHaveLength(3);
    for (const id of parent.params['children']!.split(',')) {
      const child = mock.state.containers.get(id)!;
      expect(child.params['is_carousel_item']).toBe('true');
      expect(child.params['caption']).toBeUndefined();
    }
  });

  it('never reports a false failure when media_publish times out but went through', async () => {
    mock.state.failPublishWithNetworkError = true;
    const r = await call('meta_ig_publish_image', { igAccountId: IG_ID, mediaId: jpgId, caption: 'Uncertain one', confirm: true });
    mock.state.failPublishWithNetworkError = false;
    expect(r.isError).toBe(false);
    expect(r.data.published).toBe(true);
    expect(r.data.mediaId).toBe(mock.state.published.at(-1)!.mediaId);
  });

  it('refuses to publish from a private media URL unless allowed', async () => {
    (ctx.cfg as any).allowPrivateMediaUrls = false;
    const r = await call('meta_ig_publish_image', { igAccountId: IG_ID, mediaId: jpgId, caption: 'x', confirm: true });
    (ctx.cfg as any).allowPrivateMediaUrls = true;
    expect(r.isError).toBe(true);
    expect(r.data.message).toMatch(/not reachable from the internet/);
  });

  it('schedules with owner approval, then the scheduler publishes', async () => {
    const at = new Date(Date.now() + 3 * 3600_000).toISOString();
    const r = await call('channel_submit_plan', {
      provider: 'meta_ig',
      steps: [{ id: 's1', op: 'ig_publish_carousel', args: { igAccountId: IG_ID, mediaIds: [jpgId, pngId], caption: 'Weekend set' } }],
      publishAt: at,
      timeZone: 'Europe/Warsaw',
      summary: 'Weekend carousel',
    });
    expect(r.isError).toBe(false);
    expect(r.data.scheduled).toBe(false);
    expect(r.data.status).toBe('pending_approval');
    expect(r.data.approveUrl).toBe(`${base}/app/plans/${r.data.planId}`);
    expect(r.data.publishAt).toMatch(/\+01:00$/);
    const planId = r.data.planId as string;

    const view = await csrfFrom(`/app/plans/${planId}`, memberCookie);
    expect(view.html).toContain('An owner of this workspace needs to approve this.');
    const memberTry = await req(`/app/plans/${planId}/approve`, { method: 'POST', cookie: memberCookie, form: { _csrf: view.csrf } });
    expect(memberTry.status).toBe(409);

    const ownerView = await csrfFrom(`/app/plans/${planId}`, ownerCookie);
    expect(ownerView.html).toContain('Weekend set');
    const noCsrf = await req(`/app/plans/${planId}/approve`, { method: 'POST', cookie: ownerCookie, form: { _csrf: 'nope' } });
    expect(noCsrf.status).toBe(403);
    const crossSite = await req(`/app/plans/${planId}/approve`, { method: 'POST', cookie: ownerCookie, headers: { origin: 'https://evil.example' }, form: { _csrf: ownerView.csrf } });
    expect(crossSite.status).toBe(403);
    const approve = await req(`/app/plans/${planId}/approve`, { method: 'POST', cookie: ownerCookie, headers: { origin: base }, form: { _csrf: ownerView.csrf, version: versionIn(ownerView.html) } });
    expect(approve.status).toBe(303);

    const listed = await call('tern_schedule_list', { status: 'upcoming' });
    expect(listed.data.plans.find((p: any) => p.planId === planId).status).toBe('scheduled');

    // Not due yet: nothing happens.
    await tern.scheduler.tick();
    expect(tern.plans.get(planId)!.status).toBe('approved');
    // Make it due.
    ctx.db.run('UPDATE plans SET publish_at = ? WHERE id = ?', Date.now() - 1000, planId);
    await tern.scheduler.tick();
    const done = tern.plans.get(planId)!;
    expect(done.status).toBe('published');
    expect(done.results[0]!.permalink).toMatch(/instagram\.com/);
    const st = await call('tern_publish_status', { jobId: planId });
    expect(st.data.published).toBe(true);
    const past = await call('tern_schedule_list', { status: 'past' });
    expect(past.data.plans.some((p: any) => p.planId === planId)).toBe(true);
  });

  it('replaces a pending plan unless additional: true', async () => {
    const mk = (caption: string, additional?: boolean) =>
      call('channel_submit_plan', {
        provider: 'meta_ig',
        steps: [{ op: 'ig_publish_image', args: { igAccountId: IG_ID, mediaId: jpgId, caption } }],
        publishAt: '2027-01-05T09:00',
        timeZone: 'America/Chicago',
        ...(additional ? { additional: true } : {}),
      });
    const a = await mk('A');
    expect(a.data.publishAt).toBe('2027-01-05T09:00:00-06:00');
    const b = await mk('B');
    expect(b.data.replacedPlanId).toBe(a.data.planId);
    expect(tern.plans.get(a.data.planId)!.status).toBe('superseded');
    const c = await mk('C', true);
    expect(c.data.replacedPlanId).toBeUndefined();
    expect(tern.plans.get(b.data.planId)!.status).toBe('pending_approval');

    const unsupported = await call('channel_submit_plan', {
      provider: 'linkedin_pages',
      steps: [{ op: 'linkedin_create_post', args: {} }],
      publishAt: '2027-01-05T09:00',
      timeZone: 'UTC',
    });
    expect(unsupported.data.error).toBe('provider_not_supported');
    const past = await call('channel_submit_plan', {
      provider: 'meta_ig',
      steps: [{ op: 'ig_publish_image', args: { igAccountId: IG_ID, mediaId: jpgId } }],
      publishAt: '2020-01-01T00:00:00Z',
      timeZone: 'UTC',
      additional: true,
    });
    expect(past.data.error).toBe('publish_at_in_past');
  });

  it('cancels and moves: pending at once, scheduled only after owner confirmation', async () => {
    const pending = (await call('tern_schedule_list', { status: 'upcoming' })).data.plans.find((p: any) => p.status === 'pending_approval');
    const cancel = await call('tern_schedule_cancel', { planId: pending.planId });
    expect(cancel.data.applied).toBe(true);
    expect(tern.plans.get(pending.planId)!.status).toBe('canceled');

    const s = await call('channel_submit_plan', {
      provider: 'meta_ig',
      steps: [{ op: 'ig_publish_image', args: { igAccountId: IG_ID, mediaId: jpgId, caption: 'Move me' } }],
      publishAt: '2027-02-01T10:00',
      timeZone: 'UTC',
      additional: true,
    });
    const ownerId = ctx.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'owner@example.test'")!.id;
    tern.plans.decide(s.data.planId, ownerId, 'approve', tern.plans.get(s.data.planId)!.updatedAt);
    const move = await call('tern_schedule_move', { planId: s.data.planId, publishAt: '2027-02-02T11:30', timeZone: 'UTC' });
    expect(move.data.applied).toBe(false);
    expect(move.data.confirmUrl).toMatch(/\/app\/changes\/chg_/);
    expect(tern.plans.get(s.data.planId)!.publishAt).toBe(Date.parse('2027-02-01T10:00:00Z'));
    const changePath = new URL(move.data.confirmUrl).pathname;
    const { csrf } = await csrfFrom(changePath, ownerCookie);
    const confirm = await req(`${changePath}/confirm`, { method: 'POST', cookie: ownerCookie, form: { _csrf: csrf } });
    expect(confirm.status).toBe(303);
    expect(tern.plans.get(s.data.planId)!.publishAt).toBe(Date.parse('2027-02-02T11:30:00Z'));

    const cancel2 = await call('tern_schedule_cancel', { planId: s.data.planId });
    expect(cancel2.data.applied).toBe(false);
    const p2 = new URL(cancel2.data.confirmUrl).pathname;
    const c2 = await csrfFrom(p2, ownerCookie);
    await req(`${p2}/reject`, { method: 'POST', cookie: ownerCookie, form: { _csrf: c2.csrf } });
    expect(tern.plans.get(s.data.planId)!.status).toBe('approved');
  });

  it('auto-approve workspaces schedule at once', async () => {
    const { csrf } = await csrfFrom(`/app/w/${wsId}`, ownerCookie);
    const save = await req(`/app/w/${wsId}/settings`, { method: 'POST', cookie: ownerCookie, form: { _csrf: csrf, auto_approve: '1' } });
    expect(save.status).toBe(303);
    const r = await call('channel_submit_plan', {
      provider: 'meta_ig',
      steps: [{ op: 'ig_publish_reel', args: { igAccountId: IG_ID, mediaId: videoId, caption: 'Auto' } }],
      publishAt: '2027-03-01T08:00',
      timeZone: 'UTC',
      additional: true,
    });
    expect(r.data.scheduled).toBe(true);
    expect(r.data.approveUrl).toBeUndefined();
    const { csrf: csrf2 } = await csrfFrom(`/app/w/${wsId}`, ownerCookie);
    await req(`/app/w/${wsId}/settings`, { method: 'POST', cookie: ownerCookie, form: { _csrf: csrf2 } });
    expect(ctx.db.get<any>('SELECT auto_approve FROM workspaces WHERE id = ?', wsId).auto_approve).toBe(0);
  });

  it('fails interrupted publishes instead of retrying them', () => {
    const plan = tern.plans.createDirect({
      workspaceId: wsId,
      userId: ctx.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'owner@example.test'")!.id,
      clientId: null,
      steps: [{ id: 'x', op: 'ig_publish_image', args: { igAccountId: IG_ID, mediaId: jpgId } }],
      summary: 'crash test',
    });
    ctx.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", plan.id);
    expect(tern.scheduler.recoverInterrupted()).toBe(1);
    expect(tern.plans.get(plan.id)!.status).toBe('failed');
  });
});

describe('token lifecycle', () => {
  it('flags the connection when Meta rejects the token and asks for a reconnect', async () => {
    mock.state.expireTokens = true;
    const r = await call('meta_ig_list_media', { igAccountId: IG_ID });
    mock.state.expireTokens = false;
    expect(r.data.error).toBe('meta_api_error');
    expect(r.data.meta.code).toBe(190);
    expect(r.data.hint).toMatch(/reconnect/);
    const again = await call('meta_ig_list_media', { igAccountId: IG_ID });
    expect(again.data.error).toBe('reconnect_required');
    expect(again.data.connectLink).toBe(`${base}/app/w/${wsId}/connect/instagram`);
    // Reconnect clears the flag.
    const start = await req(`/app/w/${wsId}/connect/instagram`, { cookie: ownerCookie });
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    await req(`/connect/meta/callback?code=good-code&state=${state}`, { cookie: ownerCookie });
    const ok = await call('meta_ig_list_media', { igAccountId: IG_ID });
    expect(ok.isError).toBe(false);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const clientId = (globalThis as any).__clientId as string;
    const r1 = await token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token });
    expect(r1.status).toBe(200);
    expect(r1.body.access_token).not.toBe(tokens.access_token);
    const reuse = await token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token });
    expect(reuse.body.error).toBe('invalid_grant');
    const r2 = await token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: r1.body.refresh_token });
    expect(r2.body.error).toBe('invalid_grant');
    const dead = await req('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${r1.body.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(dead.status).toBe(401);
  });
});

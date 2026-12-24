/** Facebook Pages, X, YouTube, LinkedIn and Google Business Profile: logging in, reading and posting. */
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import type { Charge, Extension } from '../src/extension.js';
import { PAGE_SCOPES } from '../src/meta/oauth.js';
import { plainText, toLittleText } from '../src/networks/linkedin.js';
import { listChannels, listNetworkConnections } from '../src/networks/store.js';
import { SOURCES, type NetworkId } from '../src/networks/types.js';
import { xLength } from '../src/networks/x-text.js';
import { ENV, fakeNetworks } from './mock-networks.js';
import { DAY, IG_A, json, rawServer, startTern } from './support.js';

type Net = ReturnType<typeof fakeNetworks>;
const OTHERS = ['meta_pages', 'threads', 'tiktok', 'x', 'youtube', 'linkedin_pages', 'linkedin_profile', 'gbp'] as const;

async function start(o: { connect?: readonly NetworkId[]; env?: Record<string, string>; timeout?: number; extensions?: Extension[] } = {}) {
  const net: Net = fakeNetworks();
  const t = await startTern({ net: net.net, env: { ...ENV, ...o.env }, containerTimeoutSeconds: o.timeout ?? 5, extensions: o.extensions });
  t.meta.state.override = net.facebook;
  const cookie = await t.login();
  const get = (url: string) => fetch(new URL(url, t.base), { redirect: 'manual', headers: { cookie } });
  /** Goes to the network's login page and comes back with `answer`. */
  const connect = async (network: NetworkId, answer: Record<string, string> = { code: 'good' }) => {
    const r = await get(`/app/w/${t.a}/connect/${SOURCES[network]}`);
    expect([network, r.status]).toEqual([network, 303]);
    const login = new URL(r.headers.get('location')!);
    net.state.challenge = login.searchParams.get('code_challenge') ?? '';
    const back = new URL(login.searchParams.get('redirect_uri')!);
    for (const [k, v] of Object.entries({ ...answer, state: login.searchParams.get('state')! })) back.searchParams.set(k, v);
    const res = await get(back.toString());
    return { login, back, res, to: res.headers.get('location'), html: await res.text() };
  };
  for (const n of o.connect ?? []) expect((await connect(n)).to).toBe(`/app/w/${t.a}?msg=connected`);
  const call = await t.tools(t.owner.id);
  net.state.calls.length = 0;
  return { t, net, get, connect, call, cookie, ws: t.a };
}

const ok = (r: any) => {
  if (r.ok === false || r.error) throw new Error(JSON.stringify(r));
  return r;
};

describe('logging in at a network', () => {
  const EXPECTED: Record<(typeof OTHERS)[number], { host: string; id: string; name: string; expires: boolean; refresh: boolean }> = {
    meta_pages: { host: 'www.facebook.com', id: '700', name: 'Tennis Page', expires: false, refresh: false },
    threads: { host: 'threads.com', id: '26300000000000001', name: 'Coach Threads', expires: true, refresh: true },
    tiktok: { host: 'www.tiktok.com', id: '-000Coach_1', name: 'Coach on TikTok', expires: true, refresh: true },
    x: { host: 'x.com', id: '900', name: 'Coach', expires: true, refresh: true },
    youtube: { host: 'accounts.google.com', id: 'UCcoach', name: 'Coach TV', expires: true, refresh: true },
    linkedin_pages: { host: 'www.linkedin.com', id: '55', name: 'Tennis GmbH', expires: true, refresh: false },
    linkedin_profile: { host: 'www.linkedin.com', id: 'pErSon', name: 'Eva Example', expires: true, refresh: false },
    gbp: { host: 'accounts.google.com', id: '22', name: 'Tennis Hall', expires: true, refresh: true },
  };

  it.each(OTHERS)('connects %s, keeps its tokens encrypted and shows it', async (network) => {
    const { t, connect, get, ws, call } = await start();
    const want = EXPECTED[network];
    const { login, to } = await connect(network);
    expect(login.hostname).toBe(want.host);
    expect(login.searchParams.get('response_type')).toBe('code');
    expect(login.toString()).not.toContain('+');
    expect(to).toBe(`/app/w/${ws}?msg=connected`);
    const [conn] = listNetworkConnections(t.ctx.db, ws);
    expect([conn!.network, conn!.status, conn!.tokenExpiresAt !== null, conn!.refreshEnc !== null]).toEqual([network, 'connected', want.expires, want.refresh]);
    expect(listChannels(t.ctx.db, ws).map((c) => [c.network, c.id, c.name])).toEqual([[network, want.id, want.name]]);
    // Nothing in the database gives a token away.
    expect(JSON.stringify([t.ctx.db.all('SELECT * FROM connections'), t.ctx.db.all('SELECT * FROM channels'), t.ctx.db.all('SELECT * FROM audit_log')])).not.toMatch(/at-|rt-|PAGE|LONG/);
    const html = await (await get(`/app/w/${ws}`)).text();
    expect(html).toContain(network === 'x' ? '@coach' : network === 'tiktok' ? '@coach.tok' : want.name);
    const list = ok(await call('tern_list_connections'));
    expect(list.notConnected).not.toContain(network);
    expect(list.connections.find((c: any) => c.provider === network)).toMatchObject({ status: 'connected', selectedIds: [want.id] });
  });

  it('asks each network for exactly what it needs', async () => {
    const { connect, t } = await start();
    const scopes = async (n: NetworkId) => {
      const { login } = await connect(n);
      return { p: login.searchParams, scopes: login.searchParams.get('scope')!.split(/[ ,]/) };
    };
    expect((await scopes('meta_pages')).scopes.sort()).toEqual([...PAGE_SCOPES].sort());
    const threads = await scopes('threads');
    expect(threads.p.get('scope')!.split(',')).toEqual(['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies', 'threads_manage_insights', 'threads_delete']);
    expect([threads.p.get('client_id'), threads.p.get('redirect_uri')]).toEqual(['4400', `${t.base}/connect/threads/callback`]);
    const tiktok = await scopes('tiktok');
    expect(tiktok.p.get('scope')).toBe('user.info.basic,user.info.profile,user.info.stats,video.list,video.publish,video.upload');
    expect([tiktok.p.get('client_key'), tiktok.p.get('client_id'), tiktok.p.get('redirect_uri')]).toEqual(['tt-key', null, `${t.base}/connect/tiktok/callback`]);
    const x = await scopes('x');
    expect(x.scopes).toContain('offline.access');
    expect([x.p.get('code_challenge_method'), x.p.get('client_id'), x.p.get('redirect_uri')]).toEqual(['S256', 'x-id', `${t.base}/connect/x/callback`]);
    const google = await scopes('gbp');
    expect(google.scopes).toEqual(['https://www.googleapis.com/auth/business.manage']);
    expect([google.p.get('access_type'), google.p.get('prompt')]).toEqual(['offline', 'consent']);
    expect((await scopes('linkedin_pages')).p.get('client_id')).toBe('lip-id');
    expect((await scopes('linkedin_profile')).p.get('client_id')).toBe('li-id');
  });

  it('goes back without a connection when the person cancels, and passes on any other reason', async () => {
    const { t, connect, ws } = await start();
    for (const [network, error] of [['x', 'access_denied'], ['youtube', 'access_denied'], ['linkedin_profile', 'user_cancelled_login'], ['linkedin_pages', 'user_cancelled_authorize'], ['meta_pages', 'access_denied']] as const) {
      expect([network, (await connect(network, { error })).to]).toEqual([network, `/app/w/${ws}?msg=connect_canceled`]);
    }
    const refused = await connect('linkedin_pages', { error: 'unauthorized_scope_error', error_description: 'Scope <b>r_organization_social</b> is not authorized' });
    expect(refused.res.status).toBe(502);
    expect(refused.html).toContain('Scope &lt;b&gt;r_organization_social&lt;/b&gt; is not authorized');
    expect(refused.html).toContain(`${t.base}/connect/linkedin/callback`);
    expect(listNetworkConnections(t.ctx.db, ws)).toEqual([]);
  });

  it('says what went wrong when the network refuses the code or the app', async () => {
    const { t, connect, ws } = await start();
    const bad = await connect('x', { code: 'bad' });
    expect([bad.res.status, bad.html.includes('Value passed for the authorization code was invalid')]).toEqual([502, true]);
    t.ctx.cfg.google.clientSecret = 'wrong';
    const wrong = await connect('youtube');
    expect([wrong.res.status, wrong.html.includes('Unauthorized')]).toEqual([502, true]);
    expect(listNetworkConnections(t.ctx.db, ws)).toEqual([]);
  });

  it('needs every box ticked at Google, and warns when another network leaves one out', async () => {
    const { t, connect, ws, net } = await start();
    net.state.scopes.google = 'https://www.googleapis.com/auth/youtube.readonly';
    expect((await connect('youtube')).to).toBe(`/app/w/${ws}?msg=connect_missing_scopes`);
    expect(listNetworkConnections(t.ctx.db, ws)).toEqual([]);
    net.state.scopes.linkedin_pages = 'r_organization_social,rw_organization_admin';
    expect((await connect('linkedin_pages')).to).toBe(`/app/w/${ws}?msg=connected_missing_scopes`);
    // The older name of one of X's permissions is as good as the new one.
    net.state.scopes.x = net.state.scopes.x.replace('media ', 'media.write ');
    expect((await connect('x')).to).toBe(`/app/w/${ws}?msg=connected`);
  });

  it('explains a login that has nothing to connect', async () => {
    const { t, connect, ws, net } = await start();
    net.state.override = (c) => (c.at.endsWith('/youtube/v3/channels') || c.at.endsWith('/organizationAcls') ? json({}) : undefined);
    for (const n of ['youtube', 'linkedin_pages'] as const) {
      const r = await connect(n);
      expect([n, r.res.status]).toEqual([n, 422]);
    }
    expect(listNetworkConnections(t.ctx.db, ws)).toEqual([]);
  });

  it('accepts each way back once, at its own address, for the person who started it', async () => {
    const { t, connect, get, ws, net } = await start();
    const { back } = await connect('x');
    expect((await get(back.toString())).status).toBe(400);
    const r = await get(`/app/w/${ws}/connect/x`);
    const login = new URL(r.headers.get('location')!);
    net.state.challenge = login.searchParams.get('code_challenge')!;
    const state = login.searchParams.get('state')!;
    const member = await t.login('member@example.test');
    expect((await fetch(`${t.base}/connect/x/callback?code=good&state=${state}`, { redirect: 'manual', headers: { cookie: member } })).status).toBe(400);
    const again = new URL((await get(`/app/w/${ws}/connect/x`)).headers.get('location')!).searchParams.get('state')!;
    expect((await get(`/connect/google/callback?code=good&state=${again}`)).status).toBe(400);
    expect((await fetch(`${t.base}/app/w/${ws}/connect/x`, { redirect: 'manual', headers: { cookie: member } })).status).toBe(403);
  });

  it('replaces the tokens and the accounts when the same person logs in again', async () => {
    const { t, connect, ws, net } = await start({ connect: ['meta_pages'] });
    const [before] = listNetworkConnections(t.ctx.db, ws);
    net.state.metaOverride = (c) => (c.path === 'me/accounts' ? json({ data: [{ id: '705', name: 'New Page', access_token: 'PAGE' }] }) : undefined);
    await connect('meta_pages');
    const after = listNetworkConnections(t.ctx.db, ws);
    expect(after.map((c) => c.id)).toEqual([before!.id]);
    expect(listChannels(t.ctx.db, ws).map((c) => c.id)).toEqual(['705']);
  });

  it('offers only the networks the server is set up for', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const page = (await t.open(`/app/w/${t.a}`, cookie)).html;
    expect(page).toContain('/connect/facebook');
    for (const s of ['threads', 'tiktok', 'x', 'youtube', 'linkedin_pages', 'linkedin_profile', 'business_profile']) {
      expect([s, page.includes(`/connect/${s}"`)]).toEqual([s, false]);
      expect([s, (await fetch(`${t.base}/app/w/${t.a}/connect/${s}`, { redirect: 'manual', headers: { cookie } })).status]).toEqual([s, 500]);
    }
    const call = await t.tools(t.owner.id);
    expect(await call('tern_list_connections')).toMatchObject({
      notConnected: ['meta_pages', 'chatgpt_ads', 'wordpress', 'shopify', 'github', 'vercel'],
      notAvailable: ['threads', 'tiktok', 'x', 'youtube', 'linkedin_pages', 'linkedin_profile', 'gbp', 'ga4', 'gsc', 'gtm', 'sheets', 'meta_ads', 'google_ads', 'linkedin_ads', 'x_ads'],
    });
    expect((await call('channel_submit_plan', { provider: 'x', steps: [{ op: 'x_create_post', args: { text: 'x' } }], publishAt: '2027-01-01T10:00', timeZone: 'UTC' })).error).toBe('provider_not_supported');
  });
});

describe('keeping a login alive', () => {
  const expire = (t: any, ws: string) => t.ctx.db.run('UPDATE connections SET token_expires_at = 1 WHERE workspace_id = ?', ws);
  const refreshes = (net: Net) => net.state.calls.filter((c) => c.form['grant_type'] === 'refresh_token').length;

  it('renews a token once, also when several calls need it at the same time', async () => {
    const { t, net, call, ws } = await start({ connect: ['x'] });
    expire(t, ws);
    const lists = await Promise.all([call('x_list_accounts'), call('x_list_posts'), call('x_list_mentions')]);
    for (const r of lists) ok(r);
    expect(refreshes(net)).toBe(1);
    // X handed out a new refresh token with it, which the next renewal needs.
    expire(t, ws);
    ok(await call('x_list_accounts'));
    expect(refreshes(net)).toBe(2);
    expect(listNetworkConnections(t.ctx.db, ws)[0]!.status).toBe('connected');
  });

  it('renews a token that the network refuses before its time, and repeats the call', async () => {
    const { net, call } = await start({ connect: ['youtube'] });
    net.state.access.google = 'replaced';
    const r = ok(await call('youtube_list_channels'));
    expect(r.channels[0].error).toBeUndefined();
    expect(refreshes(net)).toBe(1);
    // Google keeps the same refresh token.
    net.state.access.google = 'replaced again';
    expect(ok(await call('youtube_list_channels')).channels[0].error).toBeUndefined();
  });

  it('asks for a new login when renewing is refused, in tools and on the web', async () => {
    const { t, net, call, ws, get, connect } = await start({ connect: ['x'] });
    expire(t, ws);
    net.state.refresh.x = 'somewhere else';
    const r = await call('x_list_posts');
    expect(r).toMatchObject({ error: 'reconnect_required', connectLink: `${t.base}/app/w/${ws}/connect/x` });
    const n = net.state.calls.length;
    expect((await call('x_list_posts')).error).toBe('reconnect_required');
    expect(net.state.calls.length).toBe(n);
    expect(await (await get(`/app/w/${ws}`)).text()).toContain(`<a href="/app/w/${ws}/connect/x">Reconnect now</a>`);
    expect((await call('tern_list_connections')).notConnected).toContain('x');
    await connect('x');
    ok(await call('x_list_posts'));
  });

  it('does not blame the login for a problem with the server or the network', async () => {
    const { t, net, call, ws } = await start({ connect: ['x'] });
    expire(t, ws);
    t.ctx.cfg.x.clientSecret = 'wrong';
    const r = await call('x_list_posts');
    expect(r.hint).toContain('client id and secret');
    t.ctx.cfg.x.clientSecret = ENV.X_CLIENT_SECRET;
    net.state.override = (c) => (c.at.endsWith('/token') ? json({}, 503) : undefined);
    expect((await call('x_list_posts')).error).toMatch(/^x_api/);
    net.state.override = undefined;
    expect(listNetworkConnections(t.ctx.db, ws)[0]!.status).toBe('connected');
    ok(await call('x_list_posts'));
  });

  it('warns when a LinkedIn login ends before a post is due, and says so when it has ended', async () => {
    const { t, call, ws } = await start({ connect: ['linkedin_pages'] });
    const submit = (days: number) =>
      call('channel_submit_plan', {
        provider: 'linkedin_pages', additional: true, timeZone: 'UTC', publishAt: new Date(Date.now() + days * DAY).toISOString(),
        steps: [{ op: 'linkedin_create_post', args: { text: 'Hello' } }],
      });
    expect(ok(await submit(10)).warning).toBeUndefined();
    expect(ok(await submit(70)).warning).toContain('LinkedIn');
    expect((await call('tern_list_connections')).connections.find((c: any) => c.provider === 'linkedin_pages').loginEndsAt).toMatch(/^202\d-/);
    expire(t, ws);
    expect((await call('linkedin_page_posts')).error).toBe('reconnect_required');
  });

  it('flags a Facebook Page whose token is dead', async () => {
    const { t, net, call, ws } = await start({ connect: ['meta_pages'] });
    net.state.metaOverride = (c) => (c.path.startsWith('700/') ? json({ error: { code: 190, message: 'Session has expired', type: 'OAuthException' } }, 400) : undefined);
    expect((await call('meta_page_posts')).error).toBe('reconnect_required');
    expect(listNetworkConnections(t.ctx.db, ws)[0]).toMatchObject({ status: 'needs_reconnect', statusDetail: 'Session has expired' });
  });
});

describe('reading', () => {
  it('names its tools after what is set up', async () => {
    const { call } = await start();
    for (const [name, source] of [['meta_page_posts', 'facebook'], ['x_list_posts', 'x'], ['x_list_accounts', 'x'], ['youtube_list_channels', 'youtube'], ['linkedin_page_list', 'linkedin_pages'], ['gbp_list_locations', 'business_profile']]) {
      const r = await call(name!);
      expect([name, r.error, r.connectLink?.split('/').pop()]).toEqual([name, 'not_connected', source]);
    }
  });

  it('reads a Facebook Page', async () => {
    const { call } = await start({ connect: ['meta_pages'] });
    const list = ok(await call('meta_page_list'));
    expect(list.pages.find((p: any) => p.pageId === '700')).toMatchObject({ facebookConnected: true, facebookFollowersCount: 250 });
    const { posts } = ok(await call('meta_page_posts', { since: '2026-12-01' }));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ id: '700_801', message: 'Hello', reactionsCount: 5, commentsCount: 2, sharesCount: 0 });
    const insights = ok(await call('meta_page_insights', { startDate: '2026-12-01', endDate: '2026-12-08' }));
    expect(insights.series.page_media_view.map((r: any) => r.date)).toEqual(['01', '02', '03', '04', '05', '06', '07'].map((d) => `2026-12-${d}`));
    expect(insights.kpis).toEqual({ followers: 260, page_media_view: 14, page_post_engagements: 14 });
    const post = ok(await call('meta_page_post_insights', { postIds: ['700_801', '700_999'] }));
    expect(post.results).toEqual([{ postId: '700_801', metrics: { post_media_view: 11, post_total_media_view_unique: 11, post_reactions_by_type_total: 11 }, skippedMetrics: ['post_clicks'] }]);
    expect(post.errors.map((e: any) => e.postId)).toEqual(['700_999']);
    const { comments } = ok(await call('meta_page_list_comments', { postId: '700_801' }));
    expect(comments[0]).toMatchObject({ id: '700_801_5', authorName: null, byPage: false, repliesTruncated: true });
    expect(comments[0].replies[0]).toMatchObject({ byPage: true, text: 'Soon' });
    expect((await call('meta_page_reply_comment', { commentId: '700_801_5', message: 'Tomorrow' })).error).toBe('confirmation_required');
    expect(ok(await call('meta_page_reply_comment', { commentId: '700_801_5', message: 'Tomorrow', confirm: true })).replyId).toBe('700_801_9');
    expect(ok(await call('meta_page_set_comment_hidden', { commentId: '700_801_5', hidden: true, confirm: true })).success).toBe(true);
  });

  it('tells extensions what X charges for', async () => {
    const charges: Charge[] = [];
    const { t, net, call } = await start({ connect: ['x'], extensions: [{ name: 'broken', onCharge: () => { throw new Error('no'); } }, { name: 'meter', onCharge: (c) => void charges.push(c) }] });
    const cost = async (work: Promise<any>) => {
      charges.length = 0;
      await work;
      expect(charges.every((c) => c.network === 'x' && c.workspaceId === t.a)).toBe(true);
      const sum: Record<string, number> = {};
      for (const c of charges) sum[c.what] = (sum[c.what] ?? 0) + c.count;
      return sum;
    };
    expect(await cost(call('x_list_accounts'))).toEqual({ profileRead: 1 });
    // X charges for what it sends, and it never sends fewer than five posts.
    expect(await cost(call('x_list_posts', { rowLimit: 2 }))).toEqual({ postRead: 5 });
    expect(await cost(call('x_list_posts', { rowLimit: 6 }))).toEqual({ postRead: 6 });
    expect(await cost(call('x_list_mentions', { rowLimit: 5 }))).toEqual({ postRead: 5, profileRead: 1 });
    expect(await cost(call('x_reply_post', { postId: '502', text: 'Thanks', confirm: true }))).toEqual({ post: 1 });
    expect(await cost(call('x_set_reply_hidden', { replyId: '503', hidden: true, confirm: true }))).toEqual({ change: 1 });
    expect(await cost(call('x_create_post', { text: 'See https://a.example/b', confirm: true }))).toEqual({ linkPost: 1 });
    const photo = await t.image();
    expect(await cost(call('x_create_post', { text: 'Photo', mediaIds: [photo.id], altTexts: ['A court'], confirm: true }))).toEqual({ change: 1, post: 1 });

    // Without https://, only X knows whether it is a link.
    const answer = (text: string) => { net.state.override = (c) => (c.at === 'api.x.com/2/tweets' ? json({ data: { id: '777', text } }, 201) : undefined); };
    answer('Try https://t.co/a');
    expect(await cost(call('x_create_post', { text: 'Try shop.example', confirm: true }))).toEqual({ linkPost: 1 });
    answer('Node.js');
    expect(await cost(call('x_create_post', { text: 'Node.js', confirm: true }))).toEqual({ post: 1 });
    answer('Node.js https://t.co/photo');
    expect(await cost(call('x_create_post', { text: 'Node.js', mediaIds: [photo.id], confirm: true }))).toEqual({ post: 1 });

    // Nothing for what X refuses.
    net.state.override = (c) => (c.at.startsWith('api.x.com') ? json({ title: 'Forbidden', detail: 'No.' }, 403) : undefined);
    expect(await cost(Promise.all([call('x_reply_post', { postId: '1', text: 'Hi', confirm: true }), call('x_create_post', { text: 'Hi', confirm: true }), call('x_list_mentions'), call('x_list_accounts')]))).toEqual({});
  });

  it('reads X, also when X only knows the old field names', async () => {
    const { call, net } = await start({ connect: ['x'] });
    expect(ok(await call('x_list_accounts')).accounts[0]).toMatchObject({ xAccountId: '900', username: 'coach', followersCount: 12, postCount: 44 });
    const six = ok(await call('x_list_posts', { rowLimit: 6 })).posts;
    expect(six.map((p: any) => p.id)).toEqual(['501', '502', '503', '504', '505', '506']);
    expect(six[1].text).toBe('the whole long post');
    expect(six[0]).toMatchObject({ impressions: 90, likes: 2, reposts: 4, permalink: 'https://x.com/coach/status/501' });
    // X refuses to send fewer than five.
    expect(ok(await call('x_list_posts', { rowLimit: 2 })).posts).toHaveLength(2);
    const clicks = ok(await call('x_list_posts', { includeClicks: true, since: '2020-01-01' })).posts;
    expect(clicks[0].linkClicks).toBe(7);
    expect(Date.now() - Date.parse(net.state.calls.at(-1)!.query['start_time']!)).toBeLessThan(30 * DAY);
    expect(ok(await call('x_list_mentions')).mentions[0]).toMatchObject({ authorUsername: 'ada', permalink: 'https://x.com/ada/status/501' });
    expect(ok(await call('x_list_replies', { postId: '501' })).replies.map((r: any) => r.id)).not.toContain('501');
    expect(ok(await call('x_reply_post', { postId: '502', text: 'Thanks', confirm: true })).permalink).toBe('https://x.com/coach/status/777');
    expect(net.state.posts.at(-1)!.body).toEqual({ text: 'Thanks', reply: { in_reply_to_tweet_id: '502' } });
    const refused = await call('x_reply_post', { postId: '999', text: 'Hi', confirm: true });
    expect([refused.error, refused.message]).toEqual(['x_api_403', 'You are not permitted to reply to this post.']);
    expect(ok(await call('x_set_reply_hidden', { replyId: '503', hidden: true, confirm: true })).success).toBe(true);
    expect((await call('x_reply_post', { postId: '502', text: 'x'.repeat(281), confirm: true })).error).toBe('text_too_long');
    net.state.override = (c) => (c.query['post.fields'] ? json({ errors: [{ message: 'The query parameter [post.fields] is not one of [tweet.fields]' }], title: 'Invalid Request' }, 400) : c.query['tweet.fields'] ? json({ data: [{ id: '1', note_tweet: { text: 'old' } }], meta: {} }) : undefined);
    expect(ok(await call('x_list_posts')).posts[0].text).toBe('old');
    expect(net.state.calls.at(-1)!.query['tweet.fields']).toContain('note_tweet');
  });

  it('reads YouTube', async () => {
    const { call } = await start({ connect: ['youtube'] });
    expect(ok(await call('youtube_list_channels')).channels[0]).toMatchObject({ channelId: 'UCcoach', handle: 'coachtv', subscriberCount: 321, viewCount: 5000, videoCount: 9 });
    expect(ok(await call('youtube_list_recent_videos')).videos).toEqual([
      { videoId: 'vid-1', title: 'Serve <em>', publishedAt: '2026-12-01T10:00:00Z', durationSec: 65, privacyStatus: 'public', views: 1200, likes: 30, comments: null, url: 'https://www.youtube.com/watch?v=vid-1' },
    ]);
    const range = { startDate: '2026-12-01', endDate: '2026-12-20' };
    expect(ok(await call('youtube_top_videos', range)).videos[0]).toMatchObject({ videoId: 'vid-1', title: 'Serve <em>', durationSec: 65, views: 1 });
    expect(ok(await call('youtube_channel_analytics', { ...range, metrics: ['views'], dimensions: ['day'] })).rows).toEqual([{ day: '2026-12-01', views: 1 }]);
    for (const name of ['youtube_traffic_sources', 'youtube_demographics', 'youtube_geo_countries']) expect([name, ok(await call(name, range)).count]).toEqual([name, 1]);
    expect((await call('youtube_channel_analytics', { startDate: '2026-12-02', endDate: '2026-12-01', metrics: ['views'] })).error).toBe('invalid_argument');
    const { comments } = ok(await call('youtube_list_comments'));
    expect(comments[0]).toMatchObject({ id: 'Ugx1', byChannel: false, canReply: true, totalReplies: 3 });
    expect(comments[0].replies[0]).toMatchObject({ byChannel: true });
    ok(await call('youtube_list_comments', { videoId: 'vid-0001', heldForReview: true }));
    // A reply to a reply goes to the same thread.
    expect(ok(await call('youtube_reply_comment', { commentId: 'Ugx1.r1', text: 'Thanks', confirm: true })).replyId).toBe('Ugx1.new');
    ok(await call('youtube_set_comment_hidden', { commentId: 'Ugx1', hidden: true, confirm: true }));
  });

  it('reads a LinkedIn Page', async () => {
    const { call, net } = await start({ connect: ['linkedin_pages'] });
    expect(ok(await call('linkedin_page_list')).pages).toEqual([{ organizationId: '55', name: 'Tennis GmbH', vanityName: 'tennis-gmbh', url: 'https://www.linkedin.com/company/tennis-gmbh/', role: 'ADMINISTRATOR' }]);
    expect(ok(await call('linkedin_page_posts')).posts[0]).toMatchObject({ text: 'We (Tern) #tennis', type: 'article', link: 'https://a.example', permalink: 'https://www.linkedin.com/feed/update/urn:li:share:1/' });
    const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
    const r = ok(await call('linkedin_page_insights', { startDate: day(-10), endDate: day(0) }));
    expect(r.days).toHaveLength(10);
    expect(r.days[0]).toMatchObject({ date: day(-10), impressions: 100, pageViews: 9, organicFollowersGained: 6 });
    expect(r.kpis).toMatchObject({ followers: 1500, impressions: 100, clicks: 4, pageViews: 9 });
    const gains = net.state.calls.find((c) => c.at.endsWith('FollowerStatistics'))!;
    expect(Number(/end:(\d+)/.exec(gains.url.search)![1])).toBeLessThanOrEqual(Date.now() - DAY);
    // For the last day alone LinkedIn has no follower numbers yet, and refuses to be asked.
    net.state.calls.length = 0;
    ok(await call('linkedin_page_insights', { startDate: day(-1), endDate: day(0) }));
    expect(net.state.calls.some((c) => c.at.endsWith('FollowerStatistics'))).toBe(false);
    const { comments } = ok(await call('linkedin_page_list_comments', { postId: 'urn:li:share:1' }));
    expect(comments[0]).toMatchObject({ id: 'urn:li:comment:(urn:li:activity:1,5)', text: 'Nice', byPage: false, likeCount: 1 });
    expect(comments[0].replies).toMatchObject([{ text: 'Thanks', byPage: true }]);
    // Without a count nobody can tell whether there are replies, and Tern must not claim that there are none.
    net.state.override = (c) => (decodeURIComponent(c.url.pathname).endsWith('share:1/comments') ? json({ elements: [{ id: '5', commentUrn: 'urn:li:comment:(urn:li:activity:1,5)', actor: 'urn:li:person:x', message: { text: 'Nice' } }] }) : undefined);
    expect(ok(await call('linkedin_page_list_comments', { postId: 'urn:li:share:1' })).comments[0].replies).toBeNull();
    expect(ok(await call('linkedin_page_list_comments', { postId: 'urn:li:comment:(urn:li:activity:1,5)' })).comments[0]).toMatchObject({ byPage: true });
    expect(ok(await call('linkedin_page_reply_comment', { commentId: comments[0].id, message: 'Hi', confirm: true })).replyId).toBe('urn:li:comment:(urn:li:activity:1,7)');
    expect((await call('linkedin_page_list_comments', { postId: 'urn:li:share:1/../x' }).catch((e) => e)).ok).not.toBe(true);
  });

  it('reads a Google Business Profile', async () => {
    const { call, net } = await start({ connect: ['gbp'] });
    expect(ok(await call('gbp_list_locations')).locations).toEqual([{ locationId: '22', name: 'Tennis Hall', address: 'Court Street 1, Linz', mapsUrl: 'https://maps.google.com/?cid=22', verified: true }]);
    const m = ok(await call('gbp_daily_metrics', { startDate: '2026-12-01', endDate: '2026-12-02' }));
    expect(m.days.map((d: any) => [d.date, d.websiteClicks, d.mapsImpressionsMobile])).toEqual([['2026-12-01', 5, 5], ['2026-12-02', 0, 0]]);
    expect(m.totals.callClicks).toBe(5);
    expect(ok(await call('gbp_search_keywords')).keywords).toEqual([{ keyword: 'tennis linz', impressions: 40 }, { keyword: 'padel', impressions: null, fewerThan: 15 }]);
    const r = ok(await call('gbp_list_reviews'));
    expect([r.averageRating, r.totalReviewCount, r.reviews.map((x: any) => [x.reviewId, x.stars, x.text, x.reply])]).toEqual([4.5, 2, [['rev-1', 5, 'Great', null], ['rev-2', 4, null, null]]]);
    expect((await call('gbp_reply_review', { reviewId: 'rev-1', text: 'Thanks' })).error).toBe('confirmation_required');
    expect(ok(await call('gbp_reply_review', { reviewId: 'rev-1', text: 'Thanks', confirm: true })).state).toBe('PENDING');
    expect(ok(await call('gbp_list_local_posts')).posts[0]).toMatchObject({ postId: '33', state: 'LIVE', type: 'STANDARD', text: 'Open day' });
    expect(net.state.posts).toEqual([]);
  });

  it('repeats a read after a passing error, but never a reply', async () => {
    const { call, net } = await start({ connect: ['youtube'] });
    let failures = 1;
    net.state.override = (c) => ((c.at.endsWith('/channels') || c.method === 'POST') && failures-- > 0 ? json({ error: { code: 503, message: 'backend' } }, 503) : undefined);
    expect(ok(await call('youtube_list_channels')).channels[0].error).toBeUndefined();
    failures = 1;
    net.state.calls.length = 0;
    const r = await call('youtube_reply_comment', { commentId: 'Ugx1', text: 'Thanks', confirm: true });
    expect([r.error, r.uncertain, net.state.calls.filter((c) => c.method === 'POST').length]).toEqual(['youtube_api_503', true, 1]);
  });
});

describe('posting', () => {
  it('posts text, links and photos on Facebook', async () => {
    const { t, call, net } = await start({ connect: ['meta_pages'] });
    const [a, b] = [await t.image(), await t.image()];
    expect((await call('meta_page_create_post', { message: 'Hi' })).error).toBe('confirmation_required');
    const text = ok(await call('meta_page_create_post', { message: 'Hi', link: 'https://a.example', confirm: true }));
    expect(text).toMatchObject({ provider: 'meta_pages', published: true, postId: '700_802', permalink: 'https://www.facebook.com/700/posts/802' });
    expect(net.state.pagePost).toMatchObject({ message: 'Hi', link: 'https://a.example' });
    expect(ok(await call('meta_page_create_post', { message: 'One', mediaIds: [a.id], altTexts: ['A court'], confirm: true })).postId).toBe('700_801');
    expect(net.state.pagePost).toMatchObject({ caption: 'One', alt_text_custom: 'A court', published: 'true' });
    ok(await call('meta_page_create_post', { message: 'Two', mediaIds: [a.id, b.id], confirm: true }));
    expect(Object.keys(net.state.pagePost!).filter((k) => k.startsWith('attached_media'))).toEqual(['attached_media[0]', 'attached_media[1]']);
  });

  it('posts reels and videos on Facebook, with a cover', async () => {
    const { t, call, net } = await start({ connect: ['meta_pages'] });
    const { rec } = await t.video();
    const cover = await t.image();
    const reel = ok(await call('meta_page_publish_video', { mediaId: rec.id, description: 'Serve', coverMediaId: cover.id, confirm: true }));
    expect(reel).toMatchObject({ published: true, postId: '70900', permalink: 'https://www.facebook.com/reel/70900/' });
    expect(net.state.pagePost).toMatchObject({ description: 'Serve', video_state: 'PUBLISHED' });
    expect(net.state.thumbnails).toEqual(['70900/thumbnails']);
    net.state.reel = { video_status: 'ready' };
    expect(ok(await call('meta_page_publish_video', { mediaId: rec.id, format: 'video', confirm: true })).postId).toBe('70901');
    net.state.reel = { video_status: 'error', processing_phase: { status: 'error', errors: [{ message: 'The aspect ratio is not supported' }] } };
    const bad = await call('meta_page_publish_video', { mediaId: rec.id, confirm: true });
    expect([bad.error, bad.message.includes('aspect ratio is not supported'), bad.message.includes('9:16')]).toEqual(['publish_failed', true, true]);
  });

  it('posts text, photos and videos on X', async () => {
    const { t, call, net } = await start({ connect: ['x'] });
    const photo = await t.image();
    const { rec, bytes } = await t.video(4 * 1024 * 1024 + 11);
    expect(ok(await call('x_create_post', { text: 'Hello', confirm: true }))).toMatchObject({ postId: '777', permalink: 'https://x.com/coach/status/777' });
    expect(net.state.posts.at(-1)!.body).toEqual({ text: 'Hello' });
    ok(await call('x_create_post', { text: 'Photo', mediaIds: [photo.id], altTexts: ['A court'], madeWithAi: true, confirm: true }));
    const { media, ...rest } = net.state.posts.at(-1)!.body;
    expect(rest).toEqual({ text: 'Photo', made_with_ai: true });
    expect(net.state.media.get(media.media_ids[0])!.alt).toBe('A court');
    net.state.xVideo = ['pending', 'in_progress', 'succeeded'];
    ok(await call('x_create_post', { mediaIds: [rec.id], confirm: true }));
    const sent = net.state.media.get(net.state.posts.at(-1)!.body.media.media_ids[0])!;
    expect([sent.bytes.length, Buffer.concat(sent.bytes).equals(bytes)]).toEqual([2, true]);
    net.state.xVideo = ['failed'];
    const n = net.state.posts.length;
    expect((await call('x_create_post', { mediaIds: [rec.id], confirm: true })).message).toContain('unsupported codec');
    expect(net.state.posts.length).toBe(n);
  });

  it('posts on LinkedIn, as a Page and as a person', async () => {
    const { t, call, net } = await start({ connect: ['linkedin_pages', 'linkedin_profile'] });
    const [a, b] = [await t.image(), await t.image()];
    const { rec, bytes } = await t.video(4 * 1024 * 1024 + 11);
    const page = ok(await call('linkedin_page_create_post', { text: 'We (all) #tennis', link: 'https://a.example', linkTitle: 'Title', confirm: true }));
    expect(page).toMatchObject({ postId: 'urn:li:share:88', permalink: 'https://www.linkedin.com/feed/update/urn:li:share:88/' });
    expect(net.state.posts.at(-1)!.body).toMatchObject({ author: 'urn:li:organization:55', commentary: 'We \\(all\\) {hashtag|\\#|tennis}', content: { article: { source: 'https://a.example', title: 'Title' } } });
    ok(await call('linkedin_page_create_post', { text: 'Two', mediaIds: [a.id, b.id], altTexts: ['', 'Second'], confirm: true }));
    const images = net.state.posts.at(-1)!.body.content.multiImage.images;
    expect(images.map((i: any) => i.altText)).toEqual([undefined, 'Second']);
    ok(await call('linkedin_page_create_post', { text: 'Video', mediaIds: [rec.id], videoTitle: 'Serve', confirm: true }));
    const { media } = net.state.posts.at(-1)!.body.content;
    expect(media.title).toBe('Serve');
    expect(Buffer.concat(net.state.media.get(media.id.split(':').pop())!.bytes).equals(bytes)).toBe(true);
    // LinkedIn doesn't let the app for personal profiles look at a file's state; the post goes out all the same.
    ok(await call('linkedin_profile_create_post', { text: 'Me', mediaIds: [a.id], confirm: true }));
    expect(net.state.posts.at(-1)!.body).toMatchObject({ author: 'urn:li:person:pErSon', content: { media: { id: expect.stringMatching(/^urn:li:image:/) } } });
    net.state.linkedInStatus = ['PROCESSING_FAILED'];
    const n = net.state.posts.length;
    expect((await call('linkedin_page_create_post', { text: 'Bad', mediaIds: [a.id], confirm: true })).error).toBe('publish_failed');
    expect(net.state.posts.length).toBe(n);
  });

  it('posts on Google Business Profile and waits for the check', async () => {
    const { t, call, net } = await start({ connect: ['gbp'], timeout: 1 });
    const photo = await t.image();
    expect((await call('gbp_create_local_post', { text: 'Open day', mediaId: photo.id, confirm: true })).error).toBe('image_too_small');
    t.ctx.db.run('UPDATE media SET byte_size = 20000 WHERE id = ?', photo.id);
    const post = ok(await call('gbp_create_local_post', { text: 'Open day', mediaId: photo.id, button: { type: 'LEARN_MORE', url: 'https://a.example' }, confirm: true }));
    expect(post).toMatchObject({ published: true, postId: '33', permalink: 'https://local.google.com/place?p=33' });
    expect(net.state.posts.at(-1)!.body).toMatchObject({ languageCode: 'de', topicType: 'STANDARD', summary: 'Open day', media: [{ mediaFormat: 'PHOTO', sourceUrl: expect.stringContaining(`/m/${photo.id}/`) }] });
    net.state.localPost = ['LIVE'];
    ok(await call('gbp_create_local_post', { text: '20 % off', event: { title: 'Sale', start: '2027-01-01T09:00', end: '2027-01-31T18:30' }, offer: { couponCode: 'T20' }, confirm: true }));
    expect(net.state.posts.at(-1)!.body).toMatchObject({
      topicType: 'OFFER', offer: { couponCode: 'T20' },
      event: { title: 'Sale', schedule: { startDate: { year: 2027, month: 1, day: 1 }, startTime: { hours: 9, minutes: 0 }, endDate: { year: 2027, month: 1, day: 31 }, endTime: { hours: 18, minutes: 30 } } },
    });
    net.state.localPost = ['PROCESSING'];
    const slow = ok(await call('gbp_create_local_post', { text: 'Slow', confirm: true }).then((r) => ((net.state.localPost = ['PROCESSING']), r)));
    expect(slow.results[0].note).toContain('still checking');
    net.state.localPost = ['PROCESSING', 'REJECTED'];
    const rejected = await call('gbp_create_local_post', { text: 'Call 0123', confirm: true });
    expect([rejected.error, rejected.results[0].postId]).toEqual(['publish_failed', '33']);
  });

  it('never repeats a post whose outcome is unknown', async () => {
    const { call, net } = await start({ connect: ['meta_pages', 'x', 'linkedin_pages', 'gbp'], timeout: 1 });
    let hits = 0;
    const isPost = (c: { method: string; at: string }) => c.method === 'POST' && /\/(tweets|rest\/posts|localPosts)$/.test(c.at);
    net.state.override = (c) => (isPost(c) ? (hits++, new Response('gateway', { status: 502 })) : undefined);
    net.state.metaOverride = (c) => (c.path === '700/feed' ? (hits++, json({ error: { code: 2, message: 'busy' } }, 500)) : undefined);
    for (const [name, args] of [['x_create_post', { text: 'a' }], ['linkedin_page_create_post', { text: 'a' }], ['gbp_create_local_post', { text: 'a' }], ['meta_page_create_post', { message: 'a' }]] as const) {
      hits = 0;
      const r = await call(name, { ...args, confirm: true });
      expect([name, r.error, /check there before trying again/.test(r.message), hits]).toEqual([name, 'publish_failed', true, 1]);
    }
    net.state.override = (c) => {
      if (isPost(c)) throw new Error('socket hang up');
      return undefined;
    };
    expect((await call('x_create_post', { text: 'a', confirm: true })).message).toContain('socket hang up');
    // A clear refusal is no reason to go looking.
    net.state.override = (c) => (isPost(c) ? json({ title: 'Forbidden', detail: 'You already said that.', status: 403 }, 403) : undefined);
    const refused = (await call('x_create_post', { text: 'a', confirm: true })).message;
    expect([refused.includes('You already said that'), refused.includes('check there')]).toEqual([true, false]);
  });

  it('publishes a planned post to its network when it is due', async () => {
    const { t, call, net, ws } = await start({ connect: ['x'] });
    const plan = ok(await call('channel_submit_plan', { provider: 'x', steps: [{ op: 'x_create_post', args: { text: 'Planned' } }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'Europe/Vienna' }));
    expect(plan.scheduled).not.toBe(true);
    expect(plan.approveUrl).toContain('/app/plans/');
    const { updatedAt, steps } = t.tern.plans.get(plan.planId, ws)!;
    expect(steps[0]!.args).toEqual({ text: 'Planned', xAccountId: '900' });
    t.tern.plans.decide(plan.planId, t.owner.id, 'approve', updatedAt);
    t.ctx.db.run('UPDATE plans SET publish_at = ? WHERE id = ?', Date.now() - 1000, plan.planId);
    await t.tern.scheduler.tick();
    expect(net.state.posts.map((p) => p.body)).toEqual([{ text: 'Planned' }]);
    expect(ok(await call('tern_publish_status', { jobId: plan.planId }))).toMatchObject({ published: true, postId: '777' });
  });

  it('refuses what the network would refuse, before anyone approves it', async () => {
    const { t, call } = await start({ connect: OTHERS });
    const photo = await t.image();
    const { rec: video } = await t.video();
    const huge = await t.image();
    t.ctx.db.run('UPDATE media SET byte_size = ? WHERE id = ?', 6 * 1024 * 1024, huge.id);
    const submit = async (provider: string, op: string, args: Record<string, unknown>) =>
      (await call('channel_submit_plan', { provider, steps: [{ op, args }], publishAt: '2027-03-01T10:00', timeZone: 'UTC', additional: true })).error;
    const cases: Array<[string, string, Record<string, unknown>, string | undefined]> = [
      ['meta_pages', 'page_create_post', {}, 'invalid_args'],
      ['meta_pages', 'page_create_post', { message: 'a', link: 'javascript:alert(1)' }, 'invalid_args'],
      ['meta_pages', 'page_create_post', { mediaIds: [video.id] }, 'wrong_media_kind'],
      ['meta_pages', 'page_create_post', { mediaIds: [huge.id] }, 'file_too_big'],
      ['meta_pages', 'page_create_post', { message: 'a', pageId: '999' }, 'account_not_found'],
      ['meta_pages', 'page_publish_video', { mediaId: photo.id }, 'wrong_media_kind'],
      ['threads', 'threads_create_post', {}, 'invalid_args'],
      ['threads', 'threads_create_post', { text: 'x'.repeat(501) }, 'text_too_long'],
      ['threads', 'threads_create_post', { text: `${'x'.repeat(496)}😀` }, undefined],
      ['threads', 'threads_create_post', { text: `${'x'.repeat(497)}😀` }, 'text_too_long'],
      ['threads', 'threads_create_post', { text: 'a', link: 'https://a.example', mediaIds: [photo.id] }, 'invalid_args'],
      ['threads', 'threads_create_post', { text: 'a', altTexts: ['b'] }, 'invalid_args'],
      ['threads', 'threads_create_post', { text: 'a', topicTag: 'a.b' }, 'invalid_args'],
      ['threads', 'threads_create_post', { text: [1, 2, 3, 4, 5].map((i) => `https://a.example/${i}`).join(' '), link: 'https://a.example/6' }, 'too_many_links'],
      ['threads', 'threads_create_post', { text: [1, 2, 3, 4, 5].map((i) => `https://a.example/${i}`).join(' '), link: 'https://a.example/5' }, undefined],
      ['threads', 'threads_create_post', { mediaIds: [photo.id, photo.id] }, 'duplicate_media'],
      ['threads', 'threads_create_post', { mediaIds: [photo.id, video.id] }, undefined],
      ['x', 'x_create_post', {}, 'invalid_args'],
      ['x', 'x_create_post', { text: 'x'.repeat(281) }, 'text_too_long'],
      ['x', 'x_create_post', { text: `${'x'.repeat(256)} https://a.example/${'y'.repeat(100)}` }, undefined],
      ['x', 'x_create_post', { mediaIds: [photo.id, video.id] }, 'wrong_media_kind'],
      ['x', 'x_create_post', { mediaIds: [photo.id, photo.id] }, 'duplicate_media'],
      ['youtube', 'youtube_upload_video', { mediaId: video.id, title: 'a' }, 'invalid_args'],
      ['youtube', 'youtube_upload_video', { mediaId: video.id, title: 'a <b>', madeForKids: false }, 'invalid_args'],
      ['youtube', 'youtube_upload_video', { mediaId: video.id, title: 'a', madeForKids: false, tags: Array(6).fill('x'.repeat(100)) }, 'text_too_long'],
      ['youtube', 'youtube_upload_video', { mediaId: video.id, title: 'a', madeForKids: false }, undefined],
      ['linkedin_pages', 'linkedin_create_post', { text: 'x'.repeat(3001) }, 'text_too_long'],
      ['linkedin_pages', 'linkedin_create_post', { text: 'a', link: 'https://a.example' }, 'invalid_args'],
      ['linkedin_profile', 'linkedin_profile_create_post', { text: 'a', videoTitle: 'b' }, 'invalid_args'],
      ['linkedin_profile', 'linkedin_create_post', { text: 'a' }, 'unsupported_op'],
      ['gbp', 'gbp_create_local_post', { text: 'x'.repeat(1501) }, 'invalid_args'],
      ['gbp', 'gbp_create_local_post', { text: 'a', button: { type: 'BOOK' } }, 'invalid_args'],
      ['gbp', 'gbp_create_local_post', { text: 'a', offer: {} }, 'invalid_args'],
      ['gbp', 'gbp_create_local_post', { text: 'a', event: { title: 'E', start: '2027-01-02T10:00', end: '2027-01-02T09:00' } }, 'invalid_args'],
      ['meta_ig', 'x_create_post', { text: 'a' }, 'unsupported_op'],
    ];
    for (const [i, [provider, op, args, want]] of cases.entries()) expect([i, op, await submit(provider, op, args)]).toEqual([i, op, want]);
    const big = await t.video();
    t.ctx.db.run('UPDATE media SET byte_size = ? WHERE id = ?', 301 * 1024 * 1024, big.rec.id);
    expect(await submit('meta_ig', 'ig_publish_reel', { igAccountId: IG_A, mediaId: big.rec.id })).toBe('file_too_big');
    expect(await submit('meta_pages', 'page_publish_video', { mediaId: big.rec.id })).toBeUndefined();
  });
});

describe('changing and deleting what is out', () => {
  it('deletes and edits only after a yes, and lets only owners take posts away', async () => {
    const { t, net, call } = await start({ connect: ['meta_pages', 'linkedin_pages', 'gbp'], env: { INSTAGRAM_DELETE_POSTS: 'true' } });
    const member = await t.tools(t.member.id);
    const changes: string[] = [];
    const v4 = 'mybusiness.googleapis.com/v4/accounts/11/locations/22';
    t.meta.state.override = (c) => {
      if (/^(700_80|1790)/.test(c.path) && (c.method === 'DELETE' || (c.method === 'POST' && c.params['message']))) {
        changes.push(`${c.method} ${c.path} ${c.params['message'] ?? ''}`.trim());
        return c.params['access_token'] === (c.path.startsWith('700') ? 'PAGE' : 'token') ? json({ success: true }) : json({ error: { code: 190, message: 'token' } }, 400);
      }
      return net.facebook(c);
    };
    net.state.override = (c) => {
      if (c.method !== 'DELETE' && c.method !== 'PATCH') return undefined;
      changes.push(`${c.method} ${decodeURIComponent(c.at)}`);
      if (c.method === 'PATCH') return json({ name: 'accounts/11/locations/22/localPosts/33', state: 'PROCESSING', summary: c.json.summary, topicType: 'STANDARD' });
      return c.at.startsWith('api.linkedin.com') ? new Response(null, { status: c.headers.get('x-restli-method') === 'DELETE' ? 204 : 400 }) : json({});
    };
    const urn = 'urn:li:share:1';
    const cases: Array<[string, Record<string, unknown>, 'owner' | 'publisher' | 'anyone', string]> = [
      ['meta_ig_delete_comment', { igAccountId: IG_A, commentId: '17901' }, 'anyone', 'DELETE 17901'],
      ['meta_ig_delete_media', { igAccountId: IG_A, mediaId: '17902' }, 'owner', 'DELETE 17902'],
      ['meta_page_delete_comment', { commentId: '700_801_5' }, 'anyone', 'DELETE 700_801_5'],
      ['meta_page_update_post', { postId: '700_801', message: 'Better' }, 'publisher', 'POST 700_801 Better'],
      ['meta_page_delete_post', { postId: '700_801' }, 'owner', 'DELETE 700_801'],
      ['linkedin_page_delete_post', { postId: urn }, 'owner', `DELETE api.linkedin.com/rest/posts/${urn}`],
      ['gbp_delete_review_reply', { reviewId: 'rev-1' }, 'anyone', `DELETE ${v4}/reviews/rev-1/reply`],
      ['gbp_update_local_post', { postId: '33', text: 'New' }, 'publisher', `PATCH ${v4}/localPosts/33`],
      ['gbp_delete_local_post', { postId: '33' }, 'owner', `DELETE ${v4}/localPosts/33`],
    ];
    for (const [tool, args, who, did] of cases) {
      expect([tool, (await call(tool, args)).error, changes]).toEqual([tool, 'confirmation_required', []]);
      const theirs = await member(tool, { ...args, confirm: true });
      expect([tool, theirs.error]).toEqual([tool, who === 'anyone' ? undefined : 'owner_required']);
      expect(changes.splice(0)).toEqual(who === 'anyone' ? [did] : []);
      ok(await call(tool, { ...args, confirm: true }));
      expect(changes.splice(0)).toEqual([did]);
    }
    // Auto-approval is about publishing. It never lets a member delete a post.
    t.ctx.db.run('UPDATE workspaces SET auto_approve = 1');
    for (const [tool, args, who] of cases) {
      expect([tool, (await member(tool, { ...args, confirm: true })).error]).toEqual([tool, who === 'owner' ? 'owner_required' : undefined]);
    }
    expect((await call('gbp_update_local_post', { postId: '33', confirm: true })).error).toBe('invalid_argument');
    expect(net.state.calls.filter((c) => c.method === 'PATCH').map((c) => [c.query['updateMask'], c.json])).toEqual(Array(2).fill(['summary', { summary: 'New' }]));
  });

  it('reads the profile of a business and the rest of the YouTube reports', async () => {
    const { net, call } = await start({ connect: ['gbp', 'youtube'] });
    net.state.override = (c) =>
      c.at.endsWith('/v1/locations/22') && c.query['readMask']
        ? json({
            title: 'Tennis Hall', phoneNumbers: { primaryPhone: '+43 1' }, storefrontAddress: { addressLines: ['Court Street 1'], postalCode: '4020', locality: 'Linz', regionCode: 'AT' },
            regularHours: { periods: [{ openDay: 'MONDAY', openTime: { hours: 9 }, closeDay: 'MONDAY', closeTime: { hours: 18, minutes: 30 } }] },
            specialHours: { specialHourPeriods: [{ startDate: { year: 2026, month: 12, day: 24 }, closed: true }] }, metadata: { newReviewUri: 'https://g.example/r', hasVoiceOfMerchant: true },
          })
        : undefined;
    expect(ok(await call('gbp_location_details'))).toMatchObject({
      locationId: '22', phone: '+43 1', address: 'Court Street 1, 4020, Linz, AT', hours: [{ day: 'MONDAY', opens: '09:00', closes: '18:30' }], specialHours: [{ date: '2026-12-24', closed: true }], reviewUrl: 'https://g.example/r', verified: true,
    });
    const reports = { youtube_daily_overview: 'day', youtube_devices: 'deviceType', youtube_playback_locations: 'insightPlaybackLocationType', youtube_subscriber_status: 'subscribedStatus' };
    for (const [tool, dimension] of Object.entries(reports)) {
      const { rows } = ok(await call(tool, { startDate: '2026-12-01', endDate: '2026-12-07' }));
      expect([tool, Object.keys(rows[0])[0]]).toEqual([tool, dimension]);
    }
  });
});

describe('uploading to YouTube', () => {
  const MB = 1024 * 1024;

  /** YouTube's upload address, played by a real HTTP server: status 308 behaves differently below `fetch`. */
  async function youtube(size: number, answer: (part: number, req: http.IncomingMessage) => 'ok' | 'drop' | 'lose' | 'silent' | number) {
    const s = await start({ connect: ['youtube'], timeout: 2 });
    const stored: Buffer[] = [];
    const have = () => stored.reduce((n, b) => n + b.length, 0);
    let parts = 0;
    let done = false;
    const video = { id: 'new-video', status: { privacyStatus: 'public' } };
    const address = await rawServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const range = req.headers['content-range'] ?? '';
        const reply = () => {
          if (have() === size) done = true;
          if (done) return res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(video));
          res.writeHead(308, have() > 0 ? { range: `bytes=0-${have() - 1}` } : {}).end();
        };
        if (range === `bytes */${size}`) return reply();
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        const what = answer(parts++, req);
        if (typeof what === 'number') return res.writeHead(what, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: what, message: 'no' } }));
        const body = Buffer.concat(chunks);
        if (!m || Number(m[1]) !== have() || Number(m[2]) - Number(m[1]) + 1 !== body.length || (Number(m[2]) + 1 !== size && body.length % (256 * 1024) !== 0)) return res.writeHead(400).end();
        if (what === 'drop') return req.socket.destroy(); // Nothing of this part arrived.
        stored.push(body);
        if (what === 'lose') return req.socket.destroy(); // It arrived, but the answer got lost.
        if (what === 'silent') return res.writeHead(308, {}).end();
        reply();
      });
    });
    const starts: any[] = [];
    s.net.state.override = async (c) => {
      if (c.at === 'www.googleapis.com/upload/youtube/v3/videos' && c.method === 'POST') {
        starts.push({ query: c.query, json: c.json, size: c.headers.get('x-upload-content-length') });
        return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=1' } });
      }
      if (c.query['upload_id'] !== '1') return undefined;
      const { authorization, ...headers } = Object.fromEntries(c.headers);
      expect(authorization).toBe(`Bearer ${s.net.state.access.google}`);
      return fetch(address, { method: c.method, headers, body: c.bytes as any, redirect: 'manual' });
    };
    const { rec, bytes } = await s.t.video(size);
    const publish = (args: Record<string, unknown> = {}) => s.call('youtube_upload_video', { mediaId: rec.id, title: 'Serve', madeForKids: false, confirm: true, ...args });
    return { ...s, publish, starts, whole: () => Buffer.concat(stored).equals(bytes), parts: () => parts };
  }

  it('sends a long video in parts, with everything the user chose', async () => {
    const y = await youtube(17 * MB + 5, () => 'ok');
    const thumb = await y.t.image();
    const r = ok(await y.publish({ description: 'How to', tags: ['tennis'], containsSyntheticMedia: true, thumbnailMediaId: thumb.id, notifySubscribers: false }));
    expect(r).toMatchObject({ published: true, postId: 'new-video', permalink: 'https://www.youtube.com/watch?v=new-video' });
    expect(r.results[0].note).toBeUndefined();
    expect([y.parts(), y.whole()]).toEqual([3, true]);
    expect(y.net.state.thumbnails).toEqual(['new-video']);
    expect(y.starts).toEqual([
      {
        query: { uploadType: 'resumable', part: 'snippet,status', notifySubscribers: 'false' },
        size: String(17 * MB + 5),
        json: { snippet: { title: 'Serve', description: 'How to', tags: ['tennis'], categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false, containsSyntheticMedia: true } },
      },
    ]);
  });

  it.each([
    ['a part that got lost', (n: number) => (n === 1 ? 'drop' : 'ok')],
    ['a lost answer in the middle', (n: number) => (n === 0 ? 'lose' : 'ok')],
    ['a lost answer at the end', (n: number) => (n === 1 ? 'lose' : 'ok')],
    ['a passing error', (n: number) => (n === 0 ? 503 : 'ok')],
    ['an answer that leaves out how much has arrived', (n: number) => (n === 0 ? 'silent' : 'ok')],
  ] as const)('carries on after %s without sending anything twice', async (_, answer) => {
    const y = await youtube(9 * MB, answer as any);
    ok(await y.publish());
    expect([y.whole(), y.starts.length]).toEqual([true, 1]);
  });

  it('renews the login in the middle of a long upload', async () => {
    const y = await youtube(9 * MB, () => 'ok');
    let first = true;
    const inner = y.net.state.override!;
    y.net.state.override = (c) => {
      if (first && c.bytes) {
        first = false;
        y.net.state.access.google = 'ended';
        return json({ error: { code: 401, message: 'Invalid Credentials' } }, 401);
      }
      return inner(c);
    };
    ok(await y.publish());
    expect(y.whole()).toBe(true);
  });

  it('says that nothing went out when the upload stops early, and to look when it stops at the end', async () => {
    const early = await youtube(9 * MB, () => 503);
    expect((await early.publish()).message).toContain('Nothing was published');
    const late = await youtube(1 * MB, () => 503);
    expect((await late.publish()).message).toContain('check there before trying again');
    const refused = await youtube(9 * MB, () => 400);
    const r = await refused.publish();
    expect([r.error, refused.parts()]).toEqual(['publish_failed', 1]);
  }, 30_000);

  it('reports a video YouTube refuses, a thumbnail it does not take and a changed visibility', async () => {
    const y = await youtube(1 * MB, () => 'ok');
    const thumb = await y.t.image();
    const inner = y.net.state.override!;
    y.net.state.override = (c) => (c.at.endsWith('/thumbnails/set') ? json({ error: { code: 403, message: 'No custom thumbnails for this channel', errors: [{ reason: 'forbidden' }] } }, 403) : inner(c));
    const r = ok(await y.publish({ thumbnailMediaId: thumb.id, privacyStatus: 'unlisted' }));
    expect(r.results[0].note).toContain('did not take the thumbnail (No custom thumbnails for this channel)');
    expect(r.results[0].note).toContain('"public" instead of "unlisted"');
    const z = await youtube(1 * MB, () => 'ok');
    const innerZ = z.net.state.override!;
    z.net.state.override = (c) => (c.at.endsWith('/v3/videos') && c.method === 'GET' ? json({ items: [{ id: 'new-video', status: { uploadStatus: 'rejected', rejectionReason: 'duplicate' } }] }) : innerZ(c));
    const bad = await z.publish();
    expect([bad.error, bad.message.includes('duplicate'), bad.results[0].postId]).toEqual(['publish_failed', true, 'new-video']);
  });

  it('sends the file only to Google', async () => {
    const y = await youtube(1 * MB, () => 'ok');
    y.net.state.override = (c) => (c.at.endsWith('/upload/youtube/v3/videos') ? new Response(null, { headers: { location: 'https://googleapis.com.evil.example/x' } }) : undefined);
    expect((await y.publish()).message).toContain('no usable upload address');
    expect(y.parts()).toBe(0);
  });
});

describe('texts for the networks', () => {
  it('counts like X', () => {
    for (const [text, length] of [['', 0], ['Hello', 5], ['Grüße', 5], ['日本', 4], ['👍', 2], ['👨‍👩‍👧‍👦', 2], ['🇩🇪', 2], ['©', 1], ['a https://example.com/a/very/long/path?with=query b', 27], ['é', 1], ['„Zitat“ – ja', 12]] as const) {
      expect([text, xLength(text)]).toEqual([text, length]);
    }
  });

  it('writes the text format of LinkedIn and reads it back', () => {
    const text = 'Save 20% (today) on #Tennis_x & C#1 [a|b] {c} <d> *e* ~f~ me@a.example \\o/ https://a.example/#top #Grüße';
    const little = toLittleText(text);
    expect(little).toContain('\\(today\\) on {hashtag|\\#|Tennis}\\_x');
    expect(little).toContain('{hashtag|\\#|Grüße}');
    expect(little).toContain('C\\#1');
    expect(little).toContain('/\\#top');
    expect(little.replace(/\{hashtag\|\\#\|[^}]*\}/g, '').replace(/\\[|{}@[\]()<>#\\*_~]/g, '')).not.toMatch(/[|{}@[\]()<>#\\*_~]/);
    expect(plainText(little)).toBe(text);
    expect(plainText('Hi @[Tennis GmbH](urn:li:organization:55)!')).toBe('Hi @Tennis GmbH!');
  });
});

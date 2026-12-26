/** TikTok: posts whose audience only the owner chooses, drafts for the app, files, numbers, and what becomes of a post later. */
import fs from 'node:fs';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepLogins } from '../src/networks/session.js';
import { listChannels, listNetworkConnections, loginEndsAt } from '../src/networks/store.js';
import { ApiError, callApi } from '../src/networks/http.js';
import { DRAFT_BUSY, DRAFT_READY, TIKTOK_BUSY, tooLongText } from '../src/networks/tiktok-text.js';
import { followTikTok } from '../src/plans/tiktok-later.js';
import { ENV, TIKTOK_ME, fakeNetworks } from './mock-networks.js';
import { DAY, HOUR, json, startTern } from './support.js';

const SITE = 'https://tern.example';
const POST_ID = '7580000000000000123';

async function start(o: { timeout?: number; env?: Record<string, string>; scopes?: string } = {}) {
  const net = fakeNetworks();
  if (o.scopes) net.state.scopes.tiktok = o.scopes;
  const t = await startTern({ net: net.net, env: { ...ENV, TIKTOK_AUDITED: 'true', MEDIA_PUBLIC_BASE_URL: SITE, ...o.env }, containerTimeoutSeconds: o.timeout ?? 2 });
  const cookie = await t.login();
  const connect = async (code = 'good') => {
    const get = (url: string) => fetch(new URL(url, t.base), { redirect: 'manual', headers: { cookie } });
    const login = new URL((await get(`/app/w/${t.a}/connect/tiktok`)).headers.get('location')!);
    // TikTok shows its page every time, also to somebody who has allowed Tern before.
    expect(login.searchParams.get('disable_auto_auth')).toBe('1');
    const back = new URL(login.searchParams.get('redirect_uri')!);
    back.search = new URLSearchParams({ code, state: login.searchParams.get('state')! }).toString();
    return get(back.toString());
  };
  const connected = (await connect()).headers.get('location');
  net.state.calls.length = 0;
  const call = await t.tools(t.owner.id);
  const submit = async (args: Record<string, unknown>, op = 'tiktok_create_post', o: Record<string, unknown> = {}) =>
    call('channel_submit_plan', { provider: 'tiktok', steps: [{ op, args }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true, ...o });
  const form = async (id: string, who = cookie) => t.open(`/app/plans/${id}/edit`, who);
  /** Sends the edit form like a browser: an empty box says "false", a ticked one also "true". */
  const save = async (id: string, fields: Record<string, string>, who = cookie, then = 'approve') => {
    const { html, _csrf, version } = await form(id, who);
    const day = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)![1]!;
    const body = new URLSearchParams({ _csrf, version, day: day('day'), time: day('time'), ...(then ? { then } : {}) });
    for (const [, name] of html.matchAll(/type="hidden" name="(s\d\.\w+)" value="false"/g)) body.append(name!, 'false');
    for (const [k, v] of Object.entries(fields)) body.append(`s0.${k}`, v);
    const r = await fetch(`${t.base}/app/plans/${id}/edit`, { method: 'POST', redirect: 'manual', headers: { cookie: who, origin: t.base }, body });
    return { status: r.status, to: r.headers.get('location'), html: await r.text() };
  };
  const plan = (id: string) => t.tern.plans.get(id)!;
  /** Submits a post, lets the owner choose and approve it, and publishes it. */
  const publish = async (args: Record<string, unknown>, choices: Record<string, string> = { visibility: 'everyone' }) => {
    const { planId } = ok(await submit(args));
    const saved = await save(planId, choices);
    expect([saved.status, saved.to]).toEqual([303, `/app/plans/${planId}?msg=approved`]);
    net.state.calls.length = 0;
    await t.tern.executor.run(planId);
    return plan(planId);
  };
  const started = () => [...net.state.tiktok.started.values()];
  return { t, net, call, cookie, connect, connected, submit, form, save, plan, publish, started, tiktok: net.state.tiktok, conn: () => listNetworkConnections(t.ctx.db, t.a)[0]! };
}

const ok = (r: any) => {
  expect(r.error).toBeUndefined();
  return r;
};
afterEach(() => void vi.useRealTimers());
const done = (id = POST_ID) => ({ status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [`#${id}`] });

describe('the login', () => {
  it('knows the account, renews its token and tells when it ends for good', async () => {
    const { t, net, conn, call, connected } = await start();
    expect(connected).toBe(`/app/w/${t.a}?msg=connected`);
    expect(listChannels(t.ctx.db, t.a, 'tiktok')).toMatchObject([{ id: TIKTOK_ME, name: 'Coach on TikTok', handle: 'coach.tok', url: 'https://www.tiktok.com/@coach.tok' }]);
    expect(Math.round((loginEndsAt(conn())! - Date.now()) / DAY)).toBe(180);
    // TikTok gives a new refresh token with every answer, and the old one is worthless then.
    for (let i = 0; i < 2; i++) {
      const before = net.state.refresh.tiktok;
      t.ctx.db.run('UPDATE connections SET token_expires_at = 1');
      ok(await call('tiktok_list_posts'));
      expect(net.state.refresh.tiktok).not.toBe(before);
      expect(t.ctx.keys.decrypt(conn().refreshEnc!)).toBe(net.state.refresh.tiktok);
    }
    expect(net.state.calls.filter((c) => c.form['grant_type'] === 'refresh_token').map((c) => c.form['client_key'])).toEqual(['tt-key', 'tt-key']);
    // A refusal comes with status 200, and still counts as one.
    t.ctx.db.run('UPDATE connections SET token_expires_at = 1');
    net.state.refresh.tiktok = 'another';
    expect((await call('tiktok_list_posts')).error).toBe('reconnect_required');
    expect(conn().status).toBe('needs_reconnect');
  });

  it('is renewed in time even when nobody uses it, but not over and over', async () => {
    const { t, net, conn } = await start();
    const keep = () => keepLogins(t.ctx, { stopping: () => false });
    const renewed = () => net.state.calls.splice(0).filter((c) => c.form['grant_type'] === 'refresh_token').length;
    const ends = (login: number, access: number) => t.ctx.db.run('UPDATE connections SET refresh_expires_at = ?, token_expires_at = ?', Date.now() + login, Date.now() + access);
    ends(31 * DAY, -HOUR);
    await keep();
    expect(renewed()).toBe(0);
    // While the last access token still works, Tern has asked today already.
    ends(29 * DAY, HOUR);
    await keep();
    expect(renewed()).toBe(0);
    ends(29 * DAY, -HOUR);
    await keep();
    await keep();
    expect(renewed()).toBe(1);
    expect(Math.round((loginEndsAt(conn())! - Date.now()) / DAY)).toBe(180);
  });

  it('works without the profile, and says why it could not be made', async () => {
    const { t, connected, connect } = await start({ scopes: 'user.info.basic,video.upload' });
    expect(connected).toBe(`/app/w/${t.a}?msg=connected_missing_scopes`);
    expect(listChannels(t.ctx.db, t.a, 'tiktok')).toMatchObject([{ id: TIKTOK_ME, name: 'Coach on TikTok', handle: null, url: null }]);
    const bad = await connect('used');
    expect([bad.status, (await bad.text()).includes('Authorization code is expired')]).toEqual([502, true]);
  });
});

describe('who sees a post', () => {
  it('is never taken from an AI app, and nothing is approved without it', async () => {
    const { t, call, submit, plan, cookie, net } = await start();
    const { rec } = await t.video();
    for (const choice of [{ visibility: 'everyone' }, { allowComments: true }, { allowDuet: false }, { allowStitch: true }, { advertises: 'no' }]) {
      expect([choice, (await submit({ mediaIds: [rec.id], ...choice })).error]).toEqual([choice, 'owner_chooses']);
    }
    // Not even in a workspace that approves everything by itself.
    t.ctx.db.run('UPDATE workspaces SET auto_approve = 1 WHERE id = ?', t.a);
    const r = ok(await submit({ mediaIds: [rec.id], text: 'Hi' }));
    expect(r).toMatchObject({ status: 'pending_approval', scheduled: false, approveUrl: expect.stringContaining(r.planId), message: expect.stringContaining('choose who can see the post') });
    expect(plan(r.planId).approvedBy).toBeNull();
    // A draft shows nothing to anybody, so it can go on.
    expect(ok(await submit({ mediaIds: [rec.id] }, 'tiktok_send_draft'))).toMatchObject({ status: 'scheduled', scheduled: true });
    const page = await t.open(`/app/plans/${r.planId}`, cookie);
    expect(page.html).toContain('Still to be chosen');
    expect(page.html).toContain(`href="/app/plans/${r.planId}/edit">Choose and approve</a>`);
    expect(page.html).not.toContain(`/app/plans/${r.planId}/approve"`);
    const forced = await t.post(`/app/plans/${r.planId}/approve`, { _csrf: page._csrf, version: page.version }, cookie);
    expect([forced.status, (await forced.text()).includes('somebody has to choose who can see it')]).toEqual([409, true]);
    // Rejecting needs no choice.
    expect((await t.post(`/app/plans/${r.planId}/reject`, { _csrf: page._csrf, version: page.version }, cookie)).status).toBe(303);
    expect(net.state.posts).toEqual([]);
    expect(await call('tern_schedule_list')).toMatchObject({ plans: [{ status: 'scheduled' }] });
  });

  it('is chosen in the form, which suggests nothing and offers what TikTok allows right now', async () => {
    const { t, submit, form, save, plan, tiktok, net } = await start();
    const { rec } = await t.video();
    const { planId } = ok(await submit({ mediaIds: [rec.id], text: 'Hi' }));
    net.state.calls.length = 0;
    const { html } = await form(planId);
    expect(net.state.calls.map((c) => c.at)).toEqual(['open.tiktokapis.com/v2/post/publish/creator_info/query/']);
    expect(html).toContain('Coach on TikTok');
    const options = (h: string) => [.../name="s0\.visibility"[^>]*>(.*?)<\/select>/.exec(h)![1]!.matchAll(/value="(\w*)"( selected)?/g)].map((m) => m[1] + (m[2] ?? ''));
    expect(options(html)).toEqual([' selected', 'everyone', 'friends', 'only_me']);
    expect([html.match(/type="checkbox"/g)!.length, /type="checkbox"[^>]*(checked|disabled)/.test(html)]).toEqual([3, false]);
    expect(html).toContain('value="no" selected');
    for (const rule of ['music-usage-confirmation', 'bc-policy', 'It can take a few minutes']) expect([rule, html.includes(rule)]).toEqual([rule, true]);

    // Without a choice, the text can be saved, but not approved.
    const none = await save(planId, { text: 'Hello', visibility: '' });
    expect([none.status, none.html.includes('id="s0.visibility-problem"'), plan(planId).status]).toEqual([422, true, 'pending_approval']);
    expect((await save(planId, { text: 'Hello', visibility: '' }, undefined, '')).status).toBe(303);
    expect(plan(planId).steps[0]!.args).toMatchObject({ text: 'Hello' });
    expect(plan(planId).steps[0]!.args).not.toHaveProperty('visibility');

    // What the account has switched off can't be ticked, and forging it is of no use either.
    Object.assign(tiktok.creator, { duet_disabled: true, privacy_level_options: ['FOLLOWER_OF_CREATOR', 'SELF_ONLY'] });
    const now = (await form(planId)).html;
    expect(options(now)).toEqual([' selected', 'followers', 'only_me']);
    expect(/name="s0\.allowDuet"[^>]*disabled/.test(now)).toBe(true);
    expect((await save(planId, { text: 'Hello', visibility: 'everyone' })).status).toBe(422);
    const paid = await save(planId, { text: 'Hello', visibility: 'only_me', advertises: 'both' });
    expect([paid.status, paid.html.includes('id="s0.advertises-problem"')]).toEqual([422, true]);
    expect((await save(planId, { text: 'Hello', visibility: 'followers', allowComments: 'true', advertises: 'paid_partnership' })).to).toBe(`/app/plans/${planId}?msg=approved`);
    expect(plan(planId)).toMatchObject({ status: 'approved', approvedBy: t.owner.id });
    expect(plan(planId).steps[0]!.args).toMatchObject({ visibility: 'followers', allowComments: true, allowDuet: false, allowStitch: false, advertises: 'paid_partnership' });
  });

  it('can be prepared by a member, and the owner approves it with the rules in view', async () => {
    const { t, submit, save, plan, cookie } = await start();
    const { rec } = await t.video();
    const { planId } = ok(await submit({ mediaIds: [rec.id] }));
    const member = await t.login('member@example.test');
    expect((await t.open(`/app/plans/${planId}`, member)).html).not.toContain('Choose and approve');
    expect((await save(planId, { visibility: 'friends', advertises: 'both' }, member, '')).status).toBe(303);
    expect(plan(planId).status).toBe('pending_approval');
    const page = await t.open(`/app/plans/${planId}`, cookie);
    for (const s of ['Friends', 'Paid partnership', 'bc-policy', 'music-usage-confirmation', `/app/plans/${planId}/approve"`]) expect([s, page.html.includes(s)]).toEqual([s, true]);
    expect((await t.post(`/app/plans/${planId}/approve`, { _csrf: page._csrf, version: page.version }, cookie)).status).toBe(303);
    expect(plan(planId).status).toBe('approved');
    // A scheduled post can't lose its choice again.
    expect((await save(planId, { visibility: '' }, cookie, '')).status).toBe(422);
    expect(plan(planId).steps[0]!.args).toMatchObject({ visibility: 'friends' });
  });

  it('is only the account itself until TikTok has checked the app', async () => {
    const { t, call, submit, form } = await start({ env: { TIKTOK_AUDITED: 'false' } });
    expect(await call('tiktok_posting_options')).toMatchObject({ visibility: ['only_me'], appChecked: false, maxVideoSeconds: 600 });
    const { rec } = await t.video();
    const { planId } = ok(await submit({ mediaIds: [rec.id] }));
    const { html } = await form(planId);
    expect(html).toContain('TikTok has not checked the app of this server yet');
    expect(html).not.toContain('value="everyone"');
  });

  it('waits when TikTok gives no answer, or does not allow the video', async () => {
    const { t, net, submit, form, save, plan, tiktok, publish } = await start();
    const rec = await t.clip({ seconds: 61.2 });
    const { planId } = ok(await submit({ mediaIds: [rec.id] }));
    tiktok.creator['max_video_post_duration_sec'] = 60;
    expect((await form(planId)).html).toContain('This video is 62 seconds long, and TikTok lets this account post up to 60 seconds');
    const long = await save(planId, { visibility: 'everyone' });
    expect([long.status, plan(planId).status]).toEqual([422, 'pending_approval']);
    tiktok.creator['max_video_post_duration_sec'] = 62;
    net.state.override = (c) => (c.at.endsWith('/creator_info/query/') ? json({ data: {}, error: { code: 'spam_risk_too_many_posts', message: 'zzz' } }) : undefined);
    const { html } = await form(planId);
    expect(html).toContain('TikTok does not say at the moment');
    expect(html).toContain('takes no more posts from apps for this account today');
    expect((await save(planId, { visibility: 'everyone' })).status).toBe(422);
    net.state.override = undefined;
    tiktok.creator['privacy_level_options'] = [];
    expect((await form(planId)).html).toContain('can not post through Tern at the moment');
    // The same is checked again when the post is due.
    tiktok.creator['privacy_level_options'] = ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'];
    const due = async (change: () => void) => {
      const id = ok(await submit({ mediaIds: [rec.id] })).planId;
      expect((await save(id, { visibility: 'everyone' })).status).toBe(303);
      change();
      await t.tern.executor.run(id);
      return plan(id);
    };
    expect(await due(() => (tiktok.creator['privacy_level_options'] = ['SELF_ONLY']))).toMatchObject({ status: 'failed', error: expect.stringContaining('can no longer post for the people who were chosen') });
    tiktok.creator['privacy_level_options'] = ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'];
    expect((await due(() => (tiktok.creator['max_video_post_duration_sec'] = 60))).error).toBe(tooLongText(62, 60));
    expect(tiktok.started.size).toBe(0);
    tiktok.creator['max_video_post_duration_sec'] = 62;
    expect((await publish({ mediaIds: [rec.id] })).status).toBe('published');
  });
});

describe('publishing', () => {
  it('lets TikTok fetch a video, with every choice, and links to it', async () => {
    const { t, publish, started, tiktok, net } = await start();
    const { rec } = await t.video();
    tiktok.status = ['PROCESSING_DOWNLOAD', 'PROCESSING_DOWNLOAD', done()];
    const plan = await publish({ mediaIds: [rec.id], text: 'New court 🎾', coverMs: 1500, madeWithAi: true }, { visibility: 'everyone', allowComments: 'true', allowStitch: 'true', advertises: 'own_brand', madeWithAi: 'true' });
    expect(plan).toMatchObject({ status: 'published', error: null, results: [{ status: 'published', postId: POST_ID, permalink: `https://www.tiktok.com/@coach.tok/video/${POST_ID}` }] });
    expect(plan.results[0]).not.toHaveProperty('publishId');
    expect(started()).toHaveLength(1);
    const { path, body } = started()[0]!;
    expect([path, body]).toEqual([
      'video/init/',
      {
        post_info: { title: 'New court 🎾', privacy_level: 'PUBLIC_TO_EVERYONE', disable_comment: false, disable_duet: true, disable_stitch: false, brand_organic_toggle: true, brand_content_toggle: false, video_cover_timestamp_ms: 1500, is_aigc: true },
        source_info: { source: 'PULL_FROM_URL', video_url: expect.stringContaining(`${SITE}/m/${rec.id}/`) },
      },
    ]);
    // TikTok wants to be asked right before.
    expect(net.state.calls.map((c) => c.at.split('/publish/')[1])).toEqual(['creator_info/query/', 'video/init/', 'status/fetch/', 'status/fetch/', 'status/fetch/']);
  });

  it('switches off what the account does not allow any more, and keeps a private post without a link', async () => {
    const { t, publish, started, tiktok, submit, save, plan } = await start();
    const { rec } = await t.video();
    const { planId } = ok(await submit({ mediaIds: [rec.id] }));
    expect((await save(planId, { visibility: 'only_me', allowComments: 'true', allowDuet: 'true', allowStitch: 'true' })).status).toBe(303);
    Object.assign(tiktok.creator, { comment_disabled: true, duet_disabled: true, stitch_disabled: true });
    await t.tern.executor.run(planId);
    expect(started()[0]!.body.post_info).toEqual({ privacy_level: 'SELF_ONLY', disable_comment: true, disable_duet: true, disable_stitch: true, brand_organic_toggle: false, brand_content_toggle: false, is_aigc: false });
    expect(plan(planId)).toMatchObject({ status: 'published', results: [{ postId: null, permalink: null }] });
    expect(plan(planId).results[0]).not.toHaveProperty('publishId');
    await publish({ mediaIds: [rec.id] }, { visibility: 'everyone', advertises: 'both' });
    expect(started()[1]!.body.post_info).toMatchObject({ brand_organic_toggle: true, brand_content_toggle: true });
  });

  it('gives TikTok photos in the size it takes', async () => {
    const { t, publish, started, tiktok } = await start();
    const [big, wide, small] = [await t.image(1440, 1800), await t.image(1440, 810), await t.image()];
    tiktok.status = [done()];
    const plan = await publish({ mediaIds: [big.id, wide.id, small.id], title: 'Courts', text: 'Three of them', addMusic: true, madeWithAi: true }, { visibility: 'friends', addMusic: 'true', madeWithAi: 'true' });
    expect(plan.results[0]).toMatchObject({ permalink: `https://www.tiktok.com/@coach.tok/photo/${POST_ID}` });
    const { body } = started()[0]!;
    expect(body).toMatchObject({ media_type: 'PHOTO', post_mode: 'DIRECT_POST', is_aigc: true, post_info: { title: 'Courts', description: 'Three of them', privacy_level: 'MUTUAL_FOLLOW_FRIENDS', disable_comment: true, auto_add_music: true, brand_content_toggle: false, brand_organic_toggle: false } });
    const urls: string[] = body.source_info.photo_images;
    expect(urls.map((u) => u.includes('/1080/'))).toEqual([true, false, false]);
    const sizes = [];
    for (const u of urls) {
      const r = await fetch(u.replace(SITE, t.base));
      expect([r.status, r.headers.get('content-type')]).toEqual([200, 'image/jpeg']);
      const { width, height } = await sharp(Buffer.from(await r.arrayBuffer())).metadata();
      sizes.push([width, height]);
    }
    expect(sizes.slice(0, 2)).toEqual([[1080, 1350], [1440, 810]]);
    // Each link is good for its own size and time only.
    const own = urls[0]!.replace(SITE, t.base);
    expect((await fetch(own.replace('/1080/', '/'))).status).toBe(403);
    expect((await fetch(urls[2]!.replace(SITE, t.base).replace(/\/([^/]+)$/, '/1080/$1'))).status).toBe(403);
    expect((await fetch(own)).status).toBe(200);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 7 * DAY });
    expect((await fetch(own)).status).toBe(403);
  });

  it('sends the file itself, in parts, if TikTok may not fetch it', async () => {
    const { t, publish, started, tiktok, net } = await start();
    tiktok.domain = false;
    const { rec: big } = await t.video();
    // No byte repeats at a round distance, so a part in the wrong place shows.
    const bytes = Buffer.alloc(40 * 1024 * 1024 + 5, Buffer.from(Array.from({ length: 251 }, (_, i) => i)));
    fs.writeFileSync(t.ctx.media.filePath(big), bytes);
    t.ctx.db.run('UPDATE media SET byte_size = ? WHERE id = ?', bytes.length, big.id);
    expect((await publish({ mediaIds: [big.id], text: 'Big' })).status).toBe('published');
    const [it] = started();
    const MB = 1024 * 1024;
    expect(it!.body).toMatchObject({ post_info: { title: 'Big', privacy_level: 'PUBLIC_TO_EVERYONE' }, source_info: { source: 'FILE_UPLOAD', video_size: bytes.length, chunk_size: 16 * MB, total_chunk_count: 2 } });
    expect(it!.ranges).toEqual([`bytes 0-${16 * MB - 1}/${bytes.length}`, `bytes ${16 * MB}-${bytes.length - 1}/${bytes.length}`]);
    expect(Buffer.concat(it!.bytes!).equals(bytes)).toBe(true);
    const puts = net.state.calls.filter((c) => c.method === 'PUT');
    expect(puts.every((c) => c.headers.get('authorization') === null)).toBe(true);
    // A small one goes in one piece.
    const { rec } = await t.video();
    expect((await publish({ mediaIds: [rec.id] })).status).toBe('published');
    expect(started()[1]!.body.source_info).toEqual({ source: 'FILE_UPLOAD', video_size: rec.byteSize, chunk_size: rec.byteSize, total_chunk_count: 1 });
  });

  it('sends the file at once from a server that TikTok can not reach', async () => {
    for (const env of <Array<Record<string, string>>>[{ MEDIA_PUBLIC_BASE_URL: 'http://tern.example' }, { MEDIA_PUBLIC_BASE_URL: 'https://localhost:9', ALLOW_PRIVATE_MEDIA_URLS: 'false' }]) {
      const { t, publish, net } = await start({ env });
      const { rec } = await t.video();
      expect((await publish({ mediaIds: [rec.id] })).status).toBe('published');
      expect(net.state.calls.filter((c) => c.at.endsWith('/init/'))).toHaveLength(1);
    }
  });

  it('never starts a post twice, and says when it is unclear what became of it', async () => {
    const { t, publish, net, tiktok } = await start();
    const { rec } = await t.video();
    const failing = async (path: string, answer: () => Response) => {
      net.state.override = (c) => (c.at.endsWith(path) || c.method === path ? answer() : undefined);
      const plan = await publish({ mediaIds: [rec.id] });
      net.state.override = undefined;
      return { error: plan.error, tries: net.state.calls.filter((c) => c.at.endsWith(path) || c.method === path).length };
    };
    const unclear = expect.stringContaining('The post may be on TikTok all the same');
    expect(await failing('/video/init/', () => json({}, 502))).toEqual({ error: unclear, tries: 1 });
    // TikTok has it by then, so losing touch doesn't mean that nothing was posted.
    expect(await failing('/status/fetch/', () => json({ data: {}, error: { code: 'invalid_params', message: 'zzz' } }, 400))).toEqual({ error: unclear, tries: 1 });
    expect(await failing('/status/fetch/', () => json({ data: {}, error: { code: 'access_token_invalid', message: 'zzz' } }, 401))).toMatchObject({ error: unclear });
    t.ctx.db.run("UPDATE connections SET status = 'connected'");
    tiktok.domain = false;
    expect((await failing('PUT', () => json({ error: { code: 'x', message: 'zzz' } }, 400))).error).toMatch(/^The upload to TikTok broke off \(.*zzz.*\)\. Nothing was published\.$/);
    // After the last part TikTok may have everything, so its status decides.
    tiktok.status = ['PUBLISH_COMPLETE'];
    let n = 0;
    net.state.override = (c) => (c.method === 'PUT' && ++n ? json({}, 503) : undefined);
    expect((await publish({ mediaIds: [rec.id] })).status).toBe('published');
    expect(n).toBe(1);
    net.state.override = (c) => (c.at.endsWith('/video/init/') && c.json.source_info.source === 'FILE_UPLOAD' ? json({ data: { publish_id: 'v', upload_url: 'https://tiktokapis.com.evil.example/x' }, error: { code: 'ok' } }) : undefined);
    expect((await publish({ mediaIds: [rec.id] })).error).toContain('gave no usable upload address');
  });

  it('waits through a short break of TikTok', async () => {
    const { t, net, publish, tiktok } = await start();
    const { rec } = await t.video();
    tiktok.status = [done()];
    let broken = 2;
    net.state.override = ({ at }) => (at.endsWith('/status/fetch/') && broken-- > 0 ? json({}, 503) : undefined);
    expect((await publish({ mediaIds: [rec.id] })).results).toMatchObject([{ status: 'published', postId: POST_ID }]);
    expect(broken).toBeLessThan(1);
  });

  it('knows what a refusal means, whatever the HTTP status says', async () => {
    const kinds = async (code: string, status: number) => {
      const err = await callApi(async () => json({ data: {}, error: { code, message: 'm', log_id: 'l' } }, status), 'tiktok', { url: 'https://open.tiktokapis.com/v2/x/' }).catch((e: unknown) => e);
      return err instanceof ApiError ? err.kind : err;
    };
    for (const [code, status, kind] of [
      ['access_token_invalid', 401, 'auth'],
      ['scope_not_authorized', 401, 'permission'],
      ['scope_permission_missed', 400, 'permission'],
      ['url_ownership_unverified', 403, 'rejected'],
      ['unaudited_client_can_only_post_to_private_accounts', 403, 'rejected'],
      ['spam_risk_user_banned_from_posting', 200, 'rejected'],
      ['spam_risk_too_many_posts', 200, 'rate_limit'],
      ['reached_active_user_cap', 200, 'rate_limit'],
      ['internal_error', 500, 'transient'],
    ] as const) {
      expect([code, await kinds(code, status)]).toEqual([code, kind]);
    }
  });

  it('checks the files and texts before anybody has to approve them', async () => {
    const { t, submit, call } = await start();
    const photo = await t.image();
    const { rec: video } = await t.video();
    const cases: Array<[string, Record<string, unknown>, string | undefined]> = [
      ['tiktok_create_post', { mediaIds: [video.id], text: 'x'.repeat(2200) }, undefined],
      ['tiktok_create_post', { mediaIds: [video.id], text: `${'x'.repeat(2199)}😀` }, 'text_too_long'],
      ['tiktok_create_post', { mediaIds: [photo.id], text: 'x'.repeat(4000), title: 'x'.repeat(90) }, undefined],
      ['tiktok_create_post', { mediaIds: [photo.id], text: 'x'.repeat(4001) }, 'text_too_long'],
      ['tiktok_create_post', { mediaIds: [photo.id], title: 'x'.repeat(91) }, 'text_too_long'],
      ['tiktok_create_post', { mediaIds: [video.id], title: 'x' }, 'invalid_args'],
      ['tiktok_create_post', { mediaIds: [video.id], addMusic: true }, 'invalid_args'],
      ['tiktok_create_post', { mediaIds: [photo.id], coverMs: 1 }, 'invalid_args'],
      ['tiktok_create_post', { text: 'no file' }, 'invalid_args'],
      ['tiktok_send_draft', { mediaIds: [video.id], text: 'x' }, 'invalid_args'],
      ['tiktok_send_draft', { mediaIds: [photo.id], text: 'x', title: 'y' }, undefined],
    ];
    for (const [op, args, error] of cases) expect([args, (await submit(args, op)).error]).toEqual([args, error]);
    expect((await submit({ mediaIds: [photo.id, video.id] })).error).toEqual(expect.any(String));
    t.ctx.db.run('UPDATE media SET byte_size = ? WHERE id = ?', 21 * 1024 * 1024, photo.id);
    expect((await submit({ mediaIds: [photo.id] })).error).toBe('file_too_big');
    expect((await call('channel_submit_plan', { provider: 'tiktok', steps: [{ op: 'tiktok_create_post', args: { mediaIds: [video.id], tiktokAccountId: 'other' } }], publishAt: '2027-01-01T10:00', timeZone: 'UTC' })).error).toEqual(expect.any(String));
  });
});

describe('drafts', () => {
  it('go to the TikTok app and are not called published', async () => {
    const { t, call, started, tiktok, cookie } = await start();
    const photo = await t.image();
    const { rec: video } = await t.video();
    tiktok.status = ['PROCESSING_DOWNLOAD', 'SEND_TO_USER_INBOX'];
    expect((await call('tiktok_send_draft', { mediaIds: [video.id] })).error).toBe('confirmation_required');
    const r = ok(await call('tiktok_send_draft', { mediaIds: [video.id], confirm: true }));
    expect(r).toMatchObject({ status: 'draft_sent', published: false, permalink: null, results: [{ note: expect.stringContaining('inbox of the TikTok app') }] });
    expect(started()[0]).toMatchObject({ path: 'inbox/video/init/', body: { source_info: { source: 'PULL_FROM_URL' } } });
    ok(await call('tiktok_send_draft', { mediaIds: [photo.id], title: 'T', text: 'D', confirm: true }));
    expect(started()[1]).toMatchObject({ path: 'content/init/', body: { post_mode: 'MEDIA_UPLOAD', post_info: { title: 'T', description: 'D' } } });
    expect(await call('tern_publish_status', { jobId: r.jobId })).toMatchObject({ status: 'draft_sent' });
    const plan = await t.open(`/app/plans/${r.jobId}`, cookie);
    expect([plan.html.match(/draft sent</g)!.length, plan.html.includes('>published<')]).toEqual([2, false]);
    for (const page of [`/app/w/${t.a}`, `/app/w/${t.a}/calendar`]) expect([page, (await t.open(page, cookie)).html.includes('draft sent<')]).toEqual([page, true]);
    // Members send none by themselves.
    const member = await t.tools(t.member.id);
    expect((await member('tiktok_send_draft', { mediaIds: [video.id], confirm: true })).error).toBe('owner_required');
  });

  it('says what is wrong when a draft without any texts can not be saved', async () => {
    const { t, submit, save } = await start();
    const { rec } = await t.video();
    const { planId } = ok(await submit({ mediaIds: [rec.id] }, 'tiktok_send_draft'));
    t.ctx.db.run('DELETE FROM channels');
    const r = await save(planId, {});
    expect([r.status, /class="flash error" role="alert">([^<]*)/.exec(r.html)?.[1]]).toEqual([422, 'This TikTok account is no longer connected.']);
  });

  it('explains on the approval page what still has to be done', async () => {
    const { t, submit, cookie, form, net } = await start();
    const { rec } = await t.video();
    const { planId } = ok(await submit({ mediaIds: [rec.id] }, 'tiktok_send_draft'));
    net.state.calls.length = 0;
    for (const page of [await t.open(`/app/plans/${planId}`, cookie), await form(planId)]) {
      expect(page.html).toContain('Somebody has to open it there, finish it and post it.');
      expect(page.html).toContain('TikTok takes no text with the draft of a video');
    }
    expect((await t.open(`/app/plans/${planId}`, cookie)).html).toContain(`/app/plans/${planId}/approve"`);
    // Nothing to choose, so TikTok isn't asked.
    expect(net.state.calls).toEqual([]);
  });
});

describe('what becomes of a post later', () => {
  const slow = async (status: string, choices?: Record<string, string>) => {
    const s = await start({ timeout: 1 });
    const { rec } = await s.t.video();
    s.tiktok.status = [status];
    const plan = await s.publish({ mediaIds: [rec.id] }, choices);
    const [it] = s.started();
    const later = async (next: string | Record<string, unknown>) => {
      it!.status = [next];
      s.net.state.calls.length = 0;
      await followTikTok(s.t.ctx, { stopping: () => false });
      return s.plan(plan.id);
    };
    return { ...s, first: plan, later };
  };

  it('looks again until the post has its address', async () => {
    const { t, first, later, net, plan } = await slow('PROCESSING_DOWNLOAD');
    expect(first).toMatchObject({ status: 'published', results: [{ postId: null, note: TIKTOK_BUSY, publishId: expect.any(String) }] });
    expect(await later('PROCESSING_DOWNLOAD')).toEqual(first);
    // Out, but TikTok is still checking it: nothing is left to wait for except the address.
    const out = await later('PUBLISH_COMPLETE');
    expect(out.results[0]).toMatchObject({ postId: null, publishId: expect.any(String) });
    expect(out.results[0]).not.toHaveProperty('note');
    expect(await later('PUBLISH_COMPLETE')).toEqual(out);
    // The server does it every hour.
    net.state.tiktok.started.values().next().value!.status = [done()];
    (t.tern.scheduler as unknown as { lastCleanup: number }).lastCleanup = 0;
    await t.tern.scheduler.tick();
    expect(plan(first.id).results).toEqual([expect.objectContaining({ postId: POST_ID, permalink: `https://www.tiktok.com/@coach.tok/video/${POST_ID}` })]);
    expect(plan(first.id).results[0]).not.toHaveProperty('publishId');
    await later('PUBLISH_COMPLETE');
    expect(net.state.calls).toEqual([]);
  });

  it('knows that a public post without an address is out, and gives up when TikTok does not know it', async () => {
    const { first, later, net, t } = await slow('PUBLISH_COMPLETE');
    expect(first.results[0]).toMatchObject({ status: 'published', postId: null, publishId: expect.any(String) });
    expect(first.results[0]).not.toHaveProperty('note');
    net.state.override = ({ at }) => (at.endsWith('/status/fetch/') ? json({ data: {}, error: { code: 'invalid_publish_id', message: 'No such post.' } }, 400) : undefined);
    const now = await later('PUBLISH_COMPLETE');
    expect([now.status, now.results[0]!.publishId, t.ctx.db.all("SELECT * FROM audit_log WHERE action = 'plan.failed'")]).toEqual(['published', undefined, []]);
  });

  it('also follows a draft until it is in the inbox', async () => {
    const { t, call, tiktok, started, plan } = await start({ timeout: 1 });
    const { rec } = await t.video();
    tiktok.status = ['PROCESSING_UPLOAD'];
    const { jobId } = ok(await call('tiktok_send_draft', { mediaIds: [rec.id], confirm: true }));
    expect(plan(jobId).results[0]).toMatchObject({ note: DRAFT_BUSY, publishId: expect.any(String) });
    started()[0]!.status = ['SEND_TO_USER_INBOX'];
    await followTikTok(t.ctx, { stopping: () => false });
    expect(plan(jobId).results[0]).toMatchObject({ note: DRAFT_READY });
    expect(plan(jobId).results[0]).not.toHaveProperty('publishId');
  });

  it('says so when TikTok refuses it after all, also by email', async () => {
    const { t, first, later } = await slow('PROCESSING_DOWNLOAD');
    const now = await later({ status: 'FAILED', fail_reason: 'frame_rate_check_failed' });
    expect(now).toMatchObject({ status: 'failed', error: 'TikTok did not take the post: the frame rate of the video is not supported. Nothing was published.', results: [{ status: 'failed' }] });
    expect(now.results[0]).not.toHaveProperty('publishId');
    expect(now.results[0]).not.toHaveProperty('note');
    expect(t.ctx.db.all("SELECT * FROM audit_log WHERE action = 'plan.failed'")).toHaveLength(1);
    expect(now.updatedAt).toBeGreaterThan(first.updatedAt);
  });

  it('stops asking after two days, about private posts, and without the account', async () => {
    const mine = await slow('PROCESSING_DOWNLOAD', { visibility: 'only_me' });
    expect((await mine.later('PUBLISH_COMPLETE')).results[0]).not.toHaveProperty('publishId');
    const { t, first, later, net, plan } = await slow('PROCESSING_DOWNLOAD');
    net.state.override = () => json({}, 503);
    expect(await later('PROCESSING_DOWNLOAD')).toEqual(first);
    net.state.override = undefined;
    t.ctx.db.run('UPDATE plans SET finished_at = ? WHERE id = ?', Date.now() - 47 * HOUR, first.id);
    expect((await later('PROCESSING_DOWNLOAD')).results[0]).toHaveProperty('publishId');
    await followTikTok(t.ctx, { stopping: () => true });
    expect(net.state.calls).toHaveLength(1);
    t.ctx.db.run('UPDATE plans SET finished_at = ? WHERE id = ?', Date.now() - 49 * HOUR, first.id);
    const last = await later('PROCESSING_DOWNLOAD');
    expect(last.results[0]).toMatchObject({ note: TIKTOK_BUSY });
    expect(last.results[0]).not.toHaveProperty('publishId');
    expect(plan(first.id).status).toBe('published');
    const gone = await slow('PROCESSING_DOWNLOAD');
    gone.t.ctx.db.run('DELETE FROM connections');
    expect(await gone.later(done())).toEqual(gone.first);
    expect(gone.net.state.calls).toEqual([]);
  });
});

describe('reading', () => {
  it('lists accounts and posts with their numbers', async () => {
    const { call, net } = await start();
    expect(ok(await call('tiktok_list_accounts')).accounts).toEqual([
      { tiktokAccountId: TIKTOK_ME, username: 'coach.tok', name: 'Coach on TikTok', url: 'https://www.tiktok.com/@coach.tok', biography: 'Tennis for everyone', verified: false, followersCount: 1200, followingCount: 30, likesCount: 45_000, postCount: 77 },
    ]);
    const first = ok(await call('tiktok_list_posts', { rowLimit: 2 }));
    expect(first).toMatchObject({ tiktokAccountId: TIKTOK_ME, count: 2, complete: false });
    expect(first.posts[0]).toEqual({ id: '7580000000000000025', text: 'post 0 #tennis', createdTime: '2026-12-20T12:00:00.000Z', permalink: 'https://www.tiktok.com/@coach.tok/video/7580000000000000025', durationSeconds: 20, width: 1080, height: 1920, views: 1000, likes: 10, comments: 2, shares: 1, madeWithAi: true });
    expect(first.posts[1].text).toBe('post 1');
    // 25 posts need two pages.
    expect(ok(await call('tiktok_list_posts', { rowLimit: 200 }))).toMatchObject({ count: 25, complete: true });
    expect(ok(await call('tiktok_list_posts', { rowLimit: 25 }))).toMatchObject({ count: 25, complete: true });
    expect(ok(await call('tiktok_list_posts', { rowLimit: 22 }))).toMatchObject({ count: 22, complete: false });
    net.state.calls.length = 0;
    const days = ok(await call('tiktok_list_posts', { rowLimit: 50, since: '2026-12-10', until: '2026-12-13' }));
    expect([days.posts.map((p: any) => p.createdTime.slice(0, 10)), days.complete]).toEqual([['2026-12-12', '2026-12-11', '2026-12-10'], true]);
    // It starts at the later date instead of reading everything since then.
    expect(net.state.calls.map((c) => c.json.cursor)).toEqual([Date.parse('2026-12-13')]);
    net.state.calls.length = 0;
    expect(ok(await call('tiktok_list_posts', { rowLimit: 50, since: '2026-12-10' }))).toMatchObject({ count: 11, complete: true });
    expect(net.state.calls).toHaveLength(1);
    // Even if TikTok took the date differently, nothing from after it is listed.
    const video = (id: string, day: string) => ({ id, create_time: Date.parse(day) / 1000 });
    net.state.override = () => json({ data: { videos: [video('2', '2026-12-13'), video('1', '2026-12-12')], has_more: false }, error: { code: 'ok' } });
    expect(ok(await call('tiktok_list_posts', { until: '2026-12-13' })).posts.map((p: any) => p.id)).toEqual(['1']);
    net.state.override = undefined;
    const ids = ok(await call('tiktok_list_posts', { postIds: ['7580000000000000025', '1'] }));
    expect(ids).toMatchObject({ count: 1, notFound: ['1'], posts: [{ id: '7580000000000000025' }] });
    expect((await call('tiktok_list_posts', { postIds: ['1'], since: '2026-12-10' })).error).toBe('invalid_args');
  });

  it('says what the account may post, and still names it when TikTok is silent', async () => {
    const { call, net } = await start();
    expect(ok(await call('tiktok_posting_options'))).toEqual({ ok: true, tiktokAccountId: TIKTOK_ME, username: 'coach.tok', nickname: 'Coach on TikTok', visibility: ['everyone', 'friends', 'only_me'], comments: true, duet: true, stitch: true, maxVideoSeconds: 600, appChecked: true });
    net.state.override = () => json({ data: {}, error: { code: 'rate_limit_exceeded', message: 'zzz' } }, 429);
    expect((await call('tiktok_list_accounts')).accounts).toMatchObject([{ username: 'coach.tok', error: expect.stringContaining('zzz') }]);
  });
});

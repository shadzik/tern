/** Threads: logins that Tern keeps alive, posts, replies, numbers, and people who want their data deleted. */
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { listChannels, listNetworkConnections } from '../src/networks/store.js';
import { threadsLength, threadsLinks } from '../src/networks/threads-text.js';
import { keepThreads } from '../src/networks/threads.js';
import { signedUser } from '../src/web/data-deletion.js';
import { ENV, fakeNetworks } from './mock-networks.js';
import { DAY, json, startTern } from './support.js';

const ME = '26300000000000001';

async function start(o: { timeout?: number } = {}) {
  const net = fakeNetworks();
  const t = await startTern({ net: net.net, env: ENV, containerTimeoutSeconds: o.timeout ?? 5 });
  const cookie = await t.login();
  const connect = async (ws = t.a) => {
    const get = (url: string) => fetch(new URL(url, t.base), { redirect: 'manual', headers: { cookie } });
    const login = new URL((await get(`/app/w/${ws}/connect/threads`)).headers.get('location')!);
    const back = new URL(login.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', 'good');
    back.searchParams.set('state', login.searchParams.get('state')!);
    return (await get(back.toString())).headers.get('location');
  };
  expect(await connect()).toBe(`/app/w/${t.a}?msg=connected`);
  net.state.calls.length = 0;
  return { t, net, connect, cookie, call: await t.tools(t.owner.id), conn: () => listNetworkConnections(t.ctx.db, t.a)[0]! };
}

const publish = (args: Record<string, unknown>) => ({ ...args, confirm: true });
const ok = (r: any) => {
  expect(r.error).toBeUndefined();
  return r;
};

describe('the text', () => {
  it('counts like Threads', () => {
    expect(threadsLength('Grüße, świat')).toBe(12);
    // An emoji counts by its bytes, whatever it is put together from.
    expect(['😀', '👍🏽', '🇵🇱', '❤️', '👩‍👩‍👧'].map(threadsLength)).toEqual([4, 8, 8, 6, 18]);
    expect(threadsLength('1️⃣')).toBe(7);
    expect(threadsLength('line\nbreak 1 # *')).toBe(16);
  });

  it('counts different links, and the card only if it is another one', () => {
    expect(threadsLinks('a https://a.example/x, http://b.example. (www.c.example)', undefined)).toBe(3);
    expect(threadsLinks('https://a.example/ and https://a.example', 'https://a.example/')).toBe(1);
    expect(threadsLinks('https://a.example', 'https://b.example')).toBe(2);
    expect(threadsLinks(undefined, undefined)).toBe(0);
  });
});

describe('the login', () => {
  it('is the long one, and knows what was allowed', async () => {
    const { t, conn, net, connect } = await start();
    expect(conn()).toMatchObject({ externalId: ME, name: 'Coach Threads', status: 'connected' });
    expect(Math.round((conn().tokenExpiresAt! - Date.now()) / DAY)).toBe(60);
    expect(t.ctx.keys.decrypt(conn().tokenEnc)).toBe(net.state.access.threads);
    expect(conn().scopes).toContain('threads_delete');
    // Without one permission it still connects, and says so.
    net.state.scopes.threads = 'threads_basic threads_content_publish';
    expect(await connect()).toBe(`/app/w/${t.a}?msg=connected_missing_scopes`);
    // Not knowing it is no reason to refuse the login, or to worry anyone.
    net.state.override = (c) => (c.at.endsWith('/debug_token') ? json({}, 500) : undefined);
    expect(await connect()).toBe(`/app/w/${t.a}?msg=connected`);
  });

  it('says in the words of Threads why it could not be made', async () => {
    const { t, net, cookie } = await start();
    const get = (url: string) => fetch(new URL(url, t.base), { redirect: 'manual', headers: { cookie } });
    const login = new URL((await get(`/app/w/${t.a}/connect/threads`)).headers.get('location')!);
    const back = new URL(login.searchParams.get('redirect_uri')!);
    back.search = new URLSearchParams({ code: 'used', state: login.searchParams.get('state')! }).toString();
    const answer = await get(back.toString());
    expect([answer.status, (await answer.text()).includes('This authorization code has been used')]).toEqual([502, true]);
    expect(net.state.calls.map((c) => c.at)).toEqual(['graph.threads.com/oauth/access_token']);
  });

  it('is renewed by itself once less than half of its time is left', async () => {
    const { t, net, conn } = await start();
    const keep = () => keepThreads(t.ctx, { stopping: () => false });
    const first = net.state.access.threads;
    await keep();
    expect(net.state.calls).toEqual([]);
    const ends = (at: number) => t.ctx.db.run('UPDATE connections SET token_expires_at = ?', at);
    ends(Date.now() + 29 * DAY);
    await keepThreads(t.ctx, { stopping: () => true });
    expect(net.state.calls).toEqual([]);
    await keep();
    expect(net.state.calls.map((c) => c.at)).toEqual(['graph.threads.com/refresh_access_token']);
    expect(net.state.access.threads).not.toBe(first);
    expect(t.ctx.keys.decrypt(conn().tokenEnc)).toBe(net.state.access.threads);
    expect(Math.round((conn().tokenExpiresAt! - Date.now()) / DAY)).toBe(60);
    // The permissions are only known from the login itself.
    expect(conn().scopes).toContain('threads_delete');
    await keep();
    expect(net.state.calls).toHaveLength(1);
    // The server does it every hour.
    ends(Date.now() + 29 * DAY);
    (t.tern.scheduler as unknown as { lastCleanup: number }).lastCleanup = 0;
    await t.tern.scheduler.tick();
    expect(net.state.calls).toHaveLength(2);
  });

  it('counts as over only when Threads says so, or when its time is up', async () => {
    const { t, net, conn, call } = await start();
    const keep = () => keepThreads(t.ctx, { stopping: () => false });
    const ends = (at: number) => t.ctx.db.run('UPDATE connections SET token_expires_at = ?', at);
    ends(Date.now() + 9 * DAY);
    for (const answer of [json({}, 503), json({ error: { code: 4, message: 'zzz' } }, 400), json({ error: { code: 100, message: 'zzz' } }, 400)]) {
      net.state.override = (c) => (c.at.endsWith('/refresh_access_token') ? answer.clone() : undefined);
      await keep();
      expect(conn().status).toBe('connected');
    }
    ok(await call('threads_list_posts'));
    ends(Date.now() - 1);
    await keep();
    expect(conn()).toMatchObject({ status: 'needs_reconnect', statusDetail: 'zzz' });
    t.ctx.db.run("UPDATE connections SET status = 'connected'");
    ends(Date.now() + 9 * DAY);
    net.state.override = (c) => (c.at.endsWith('/refresh_access_token') ? json({ error: { code: 190, message: 'gone' } }, 400) : undefined);
    await keep();
    expect(conn()).toMatchObject({ status: 'needs_reconnect', statusDetail: 'gone' });
    expect((await call('threads_list_posts')).error).toBe('reconnect_required');
  });
});

describe('publishing', () => {
  it('posts text with everything the user chose', async () => {
    const { net, call, t } = await start();
    const r = ok(await call('threads_create_post', publish({ text: 'New court', link: 'https://a.example', topicTag: '#Tennis', replyControl: 'followers_only', madeWithAi: true })));
    expect(net.state.posts).toEqual([{ network: 'threads', body: { media_type: 'TEXT', text: 'New court', link_attachment: 'https://a.example', topic_tag: 'Tennis', reply_control: 'followers_only', is_made_with_ai: 'true' } }]);
    expect(r).toMatchObject({ status: 'published', results: [{ postId: expect.stringMatching(/^80/), permalink: expect.stringContaining('/@coach/post/80') }] });
    // Nothing is said about AI unless it was used.
    ok(await call('threads_create_post', publish({ text: 'Plain', madeWithAi: false })));
    expect(net.state.posts[1]!.body).toEqual({ media_type: 'TEXT', text: 'Plain' });
    expect(t.ctx.db.get("SELECT COUNT(*) AS n FROM plans WHERE provider = 'threads' AND status = 'published'")).toEqual({ n: 2 });
  });

  it('posts one photo or video, and several of both in order', async () => {
    const { net, call, t } = await start();
    const photo = await t.image();
    const video = await t.clip({ seconds: 20 });
    ok(await call('threads_create_post', publish({ mediaIds: [photo.id], altTexts: ['A court'] })));
    expect(net.state.posts[0]!.body).toMatchObject({ media_type: 'IMAGE', image_url: expect.stringContaining(photo.id), alt_text: 'A court' });
    ok(await call('threads_create_post', publish({ text: 'Serve', mediaIds: [video.id] })));
    expect(net.state.posts[1]!.body).toMatchObject({ media_type: 'VIDEO', video_url: expect.stringContaining(video.id), text: 'Serve' });
    ok(await call('threads_create_post', publish({ text: 'Both', topicTag: 'Tennis', mediaIds: [video.id, photo.id], altTexts: ['', 'A court'], madeWithAi: true })));
    const { children, ...post } = net.state.posts[2]!.body;
    expect(post).toEqual({ media_type: 'CAROUSEL', text: 'Both', topic_tag: 'Tennis', is_made_with_ai: 'true' });
    const items = children.split(',').map((id: string) => net.state.threads.get(id)!.args);
    expect(items).toEqual([{ media_type: 'VIDEO', video_url: expect.stringContaining(video.id), is_carousel_item: 'true' }, { media_type: 'IMAGE', image_url: expect.stringContaining(photo.id), alt_text: 'A court', is_carousel_item: 'true' }]);
  });

  it('refuses files that Threads would refuse', async () => {
    const { call, t } = await start();
    const narrow = await t.image(300, 600);
    const long = await t.clip({ seconds: 302 });
    const five = await t.clip({ seconds: 300 });
    const big = await t.image();
    t.ctx.db.run('UPDATE media SET byte_size = ? WHERE id = ?', 9 * 1024 * 1024, big.id);
    for (const [id, error] of [[narrow.id, 'image_too_small'], [long.id, 'wrong_length'], [big.id, 'file_too_big'], [five.id, undefined]]) {
      expect([error, (await call('threads_create_post', publish({ mediaIds: [id] }))).error]).toEqual([error, error]);
    }
  });

  it('never posts twice, and finds out what became of a post', async () => {
    const { net, call } = await start({ timeout: 1 });
    // The answer got lost after the post was out: asking again only gives its id.
    let lost = 0;
    net.state.override = async (c) => {
      if (!c.at.endsWith('/threads_publish') || lost++ > 0) return undefined;
      const it = net.state.threads.get(c.form['creation_id']!)!;
      Object.assign(it, { id: '8099', status: ['PUBLISHED'] });
      net.state.posts.push({ network: 'threads', body: it.args });
      return json({}, 502);
    };
    const r = ok(await call('threads_create_post', publish({ text: 'Once' })));
    expect(r).toMatchObject({ status: 'published', results: [{ postId: '8099' }] });
    expect([net.state.posts.length, lost]).toEqual([1, 2]);

    // It didn't get out as far as anyone can tell: then a person has to look, and nothing is sent again.
    lost = 0;
    net.state.override = (c) => (c.at.endsWith('/threads_publish') && ++lost ? json({}, 502) : undefined);
    const unclear = await call('threads_create_post', publish({ text: 'Perhaps' }));
    expect(unclear).toMatchObject({ ok: false, error: 'publish_failed', message: expect.stringContaining('may be on Threads all the same') });
    expect([net.state.posts.length, lost]).toEqual([1, 1]);

    // A plain refusal is one, and nothing is asked again.
    net.state.override = (c) => (c.at.endsWith('/threads_publish') ? json({ error: { code: 100, message: 'zzz' } }, 400) : undefined);
    const no = await call('threads_create_post', publish({ text: 'No' }));
    expect(no.message).toContain('zzz');
    expect(no.message).not.toContain('all the same');
  });

  it('does not publish media that Threads could not read', async () => {
    const { net, call, t } = await start({ timeout: 1 });
    const video = await t.clip();
    net.state.threadsStatus = ['IN_PROGRESS', 'ERROR'];
    expect((await call('threads_create_post', publish({ mediaIds: [video.id] }))).message).toMatch(/could not process the video \(INVALID_DURATION\)/);
    net.state.threadsStatus = ['EXPIRED'];
    expect((await call('threads_create_post', publish({ mediaIds: [video.id] }))).message).toMatch(/could not process/);
    net.state.threadsStatus = ['IN_PROGRESS'];
    expect((await call('threads_create_post', publish({ mediaIds: [video.id] }))).message).toMatch(/still processing the video after 1 s/);
    expect(net.state.posts).toEqual([]);
  });
});

describe('reading and answering', () => {
  it('reads accounts, posts and numbers', async () => {
    const { call, net, t } = await start();
    expect(ok(await call('threads_list_accounts')).accounts).toEqual([{ threadsAccountId: ME, username: 'coach', name: 'Coach Threads', url: 'https://www.threads.com/@coach', biography: 'Tennis', verified: true, followersCount: 410 }]);
    expect(listChannels(t.ctx.db, t.a, 'threads')[0]!.followers).toBe(410);
    const { posts } = ok(await call('threads_list_posts', { rowLimit: 5, since: '2026-12-01' }));
    // The repost of somebody else's post is not one of theirs.
    expect(posts.map((p: any) => [p.id, p.mediaType, p.topicTag])).toEqual([['601', 'TEXT_POST', null], ['603', 'IMAGE', 'Tennis']]);
    expect(ok(await call('threads_list_posts', { rowLimit: 1 })).posts).toHaveLength(1);
    const numbers = ok(await call('threads_post_insights', { postIds: ['601', '999', '603'] }));
    expect(numbers.results.map((r: any) => [r.postId, r.metrics])).toEqual(['601', '603'].map((id) => [id, { views: 90, likes: 2, replies: 2, reposts: 2, quotes: 2, shares: 2 }]));
    expect(numbers.errors).toEqual([{ postId: '999', error: 'Unsupported get request' }]);
    const account = ok(await call('threads_account_insights', { startDate: '2024-01-01', endDate: new Date().toISOString().slice(0, 10) }));
    expect(account).toMatchObject({ startDate: '2024-04-13', followersCount: 410, totals: { views: 42, likes: 3, replies: 3, reposts: 3, quotes: 3, linkClicks: 7 }, clicksByLink: [{ url: 'https://a.example', clicks: 5 }, { url: 'https://b.example', clicks: 2 }] });
    expect(account.viewsByDay).toHaveLength(2);
    const { query } = net.state.calls.find((c) => c.query['metric']?.startsWith('views,likes,replies,reposts,quotes,clicks'))!;
    expect(query['since']).toBe('1712991600');
    ok(await call('threads_account_insights', { startDate: '2026-12-01', endDate: '2026-12-03' }));
    const window = net.state.calls.filter((c) => c.query['since']).at(-1)!.query;
    expect([window['since'], window['until']].map((s) => new Date(Number(s) * 1000).toISOString().slice(0, 13))).toEqual(['2026-12-01T00', '2026-12-04T00']);
    // Without the permission for numbers, the profile still comes.
    net.state.override = (c) => (c.at.endsWith('/threads_insights') ? json({ error: { code: 10, message: 'zzz' } }, 400) : undefined);
    expect(ok(await call('threads_list_accounts')).accounts[0]).toMatchObject({ username: 'coach', followersCount: null });
  });

  it('knows from the number of an error what it means', async () => {
    const { call, net } = await start();
    const refuse = (code: number) => (net.state.override = (c) => (c.at.endsWith('/insights') ? json({ error: { code, message: 'zzz', error_user_msg: 'For people' } }, 400) : undefined));
    refuse(613);
    // The next post would fail the same way.
    expect(await call('threads_post_insights', { postIds: ['601', '603'] })).toMatchObject({ error: 'threads_api_400', message: 'For people', hint: 'Threads limit reached; try later.' });
    expect(net.state.calls.filter((c) => c.at.endsWith('/insights'))).toHaveLength(1);
    refuse(10);
    expect(ok(await call('threads_post_insights', { postIds: ['601', '603'] })).errors).toHaveLength(2);
    net.state.override = (c) => (c.at.endsWith('/threads') ? json({ error: { code: 200, message: 'zzz' } }, 400) : undefined);
    expect((await call('threads_list_posts')).hint).toContain('may lack a permission');
  });

  it('stops at the end of a list, even if Threads still names a next page there', async () => {
    const { call, net } = await start();
    let asked = 0;
    net.state.override = (c) => {
      if (!c.at.endsWith('/threads')) return undefined;
      if (++asked > 5) throw new Error('asks forever');
      return json({ data: asked === 1 ? [{ id: '1', text: 'a', media_type: 'TEXT_POST' }] : [], paging: { cursors: { after: `n${asked}` } } });
    };
    expect(ok(await call('threads_list_posts')).count).toBe(1);
    expect(asked).toBe(2);
  });

  it('shows which replies are still waiting for an answer, answers and hides them', async () => {
    const { call, net, t } = await start();
    const list = ok(await call('threads_list_replies', { postId: '601' }));
    expect(list.complete).toBe(true);
    expect(list.replies.map((r: any) => [r.id, r.byMe, r.answered, r.repliedTo])).toEqual([['613', true, null, '611'], ['612', false, false, null], ['611', false, true, null]]);
    expect((await call('threads_reply_post', { postId: '612', text: 'Thanks' })).error).toBe('confirmation_required');
    expect((await call('threads_reply_post', publish({ postId: '612', text: 'x'.repeat(501) }))).error).toBe('text_too_long');
    const r = ok(await call('threads_reply_post', publish({ postId: '612', text: 'Thanks' })));
    expect(net.state.posts).toEqual([{ network: 'threads', body: { media_type: 'TEXT', text: 'Thanks', reply_to_id: '612' } }]);
    expect(r).toMatchObject({ replied: true, replyId: expect.stringMatching(/^80/), permalink: expect.stringContaining('threads.com') });
    expect((await call('threads_set_reply_hidden', { replyId: '611', hidden: true })).error).toBe('confirmation_required');
    expect(ok(await call('threads_set_reply_hidden', publish({ replyId: '611', hidden: true }))).success).toBe(true);
    expect(net.state.calls.at(-1)!.form).toEqual({ hide: 'true' });
    const member = await t.tools(t.member.id);
    expect((await member('threads_delete_post', publish({ postId: '601' }))).error).toBe('owner_required');
    expect((await call('threads_delete_post', { postId: '601' })).error).toBe('confirmation_required');
    expect(ok(await call('threads_delete_post', publish({ postId: '601' }))).deleted).toBe(true);
    expect(net.state.calls.at(-1)!.method).toBe('DELETE');
  });

  it('says that an answer may be missing when the list was cut off', async () => {
    const { call, net } = await start();
    const more = (id: string, after?: string) => json({ data: [{ id, text: 'a', replied_to: { id: '601' }, is_reply_owned_by_me: false }], ...(after ? { paging: { cursors: { after } } } : {}) });
    net.state.override = (c) => (c.at.endsWith('/conversation') ? (c.query['after'] ? more('2') : more('1', 'n')) : undefined);
    expect(ok(await call('threads_list_replies', { postId: '601', rowLimit: 1 }))).toMatchObject({ complete: false, replies: [{ id: '1', answered: null }] });
    expect(ok(await call('threads_list_replies', { postId: '601', rowLimit: 5 }))).toMatchObject({ complete: true, count: 2 });
  });
});

describe('changing a post on the website', () => {
  it('has every text and choice, and says what Threads would refuse', async () => {
    const { t, call, cookie } = await start();
    const mediaIds = [(await t.image()).id, (await t.clip()).id];
    const plan = async (args: Record<string, unknown>) => ok(await call('channel_submit_plan', { provider: 'threads', steps: [{ op: 'threads_create_post', args }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true })).planId;
    const save = async (id: string, change: Record<string, string>) => {
      const { _csrf, version } = await t.open(`/app/plans/${id}/edit`, cookie);
      const r = await t.post(`/app/plans/${id}/edit`, { _csrf, version, ...change }, cookie);
      return { status: r.status, html: await r.text() };
    };
    const args = (id: string) => t.tern.plans.get(id)!.steps[0]!.args;
    const both = await plan({ text: 'Both', mediaIds });
    const { html } = await t.open(`/app/plans/${both}/edit`, cookie);
    expect([...html.matchAll(/<label for="s0\.[^"]+">([^<]+)</g)].map((m) => m[1])).toEqual(['Text', 'Description of picture 1', 'Description of video 2', 'Topic', 'Who can reply', 'Labeled as made with AI']);
    expect((await save(both, { 's0.altTexts.1': 'A serve', 's0.topicTag': '#Tennis', 's0.replyControl': 'mentioned_only', 's0.madeWithAi': 'true' })).status).toBe(303);
    expect(args(both)).toEqual({ threadsAccountId: ME, text: 'Both', mediaIds, altTexts: ['', 'A serve'], topicTag: 'Tennis', replyControl: 'mentioned_only', madeWithAi: true });

    const text = await plan({ text: 'Hello' });
    for (const [change, answer] of [
      [{ 's0.topicTag': 'a.b' }, 'A topic must not contain a period or &amp;.'],
      [{ 's0.text': '😀'.repeat(126) }, 'This is too long: 504 characters, and 500 are allowed.'],
      [{ 's0.text': [1, 2, 3, 4, 5, 6].map((n) => `https://a.example/${n}`).join(' ') }, 'Threads allows 5 different links in a post, and these are 6.'],
      [{ 's0.text': '' }, 'A post needs a text, a link or a picture.'],
    ] as Array<[Record<string, string>, string]>) {
      const r = await save(text, change);
      expect([answer, r.status, r.html.includes(answer)]).toEqual([answer, 422, true]);
    }
    expect((await save(text, { 's0.text': '😀'.repeat(125), 's0.link': 'https://a.example' })).status).toBe(303);
    expect(args(text)).toEqual({ threadsAccountId: ME, text: '😀'.repeat(125), link: 'https://a.example' });
  });
});

describe('people who take Tern away on Threads', () => {
  const signed = (payload: string, secret = ENV.THREADS_APP_SECRET) => {
    const body = Buffer.from(payload).toString('base64url');
    return `${crypto.createHmac('sha256', secret).update(body).digest('base64url')}.${body}`;
  };
  const about = (user: string) => signed(`{"algorithm":"HMAC-SHA256","issued_at":1,"user_id":${user}}`);

  it('are believed only with the signature of the app', () => {
    const secret = ENV.THREADS_APP_SECRET;
    expect(signedUser(about(`"${ME}"`), secret)).toBe(ME);
    // As a number, too, and then to the last digit.
    expect(signedUser(about(ME), secret)).toBe(ME);
    expect(signedUser(signed(`{"user_id":"${ME}"}`, 'other'), secret)).toBeUndefined();
    expect(signedUser(signed(`{"user_id":"${ME}"}`, ''), '')).toBeUndefined();
    const [signature, body] = about(`"${ME}"`).split('.') as [string, string];
    expect(signedUser(`${signature}.${Buffer.from('{"user_id":"1"}').toString('base64url')}`, secret)).toBeUndefined();
    expect([undefined, '', 'a', `.${body}`, `${signature.slice(0, 8)}.${body}`, [signature], signed('{}')].map((r) => signedUser(r, secret))).toEqual(Array(7).fill(undefined));
  });

  it('end their login everywhere', async () => {
    const { t, conn, connect } = await start();
    await connect(t.b);
    const post = (what: string, request: string) => fetch(`${t.base}/connect/threads/${what}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ signed_request: request }) });
    expect((await post('deauthorize', `x${about(ME)}`)).status).toBe(400);
    expect((await post('deauthorize', about('1'))).status).toBe(200);
    expect(conn().status).toBe('connected');
    expect((await post('deauthorize', about(ME))).status).toBe(200);
    expect([t.a, t.b].map((w) => listNetworkConnections(t.ctx.db, w)[0]!.status)).toEqual(['needs_reconnect', 'needs_reconnect']);
  });

  it('have everything about their account deleted', async () => {
    const { t, call, connect, cookie } = await start();
    ok(await call('threads_create_post', publish({ text: 'Out already' })));
    ok(await call('threads_reply_post', publish({ postId: '612', text: 'Thanks' })));
    const plan = ok(await call('channel_submit_plan', { provider: 'threads', steps: [{ op: 'threads_create_post', args: { text: 'Still waiting' } }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC' }));
    const post = (request: string) => fetch(`${t.base}/connect/threads/delete`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ signed_request: request }) });
    const stored = () => JSON.stringify(['connections', 'channels', 'plans', 'audit_log'].map((table) => t.ctx.db.all(`SELECT * FROM ${table}`)));
    expect((await post(about(ME).slice(1))).status).toBe(400);
    expect(stored()).toContain(ME);
    const other = await post(about('5'));
    expect([other.status, stored().includes(ME)]).toEqual([200, true]);
    const answer = (await (await post(about(ME))).json()) as { url: string; confirmation_code: string };
    expect(answer).toEqual({ url: `${t.base}/data-deletion?code=${answer.confirmation_code}`, confirmation_code: expect.stringMatching(/^[\w-]{12,}$/) });
    expect(stored()).not.toMatch(new RegExp(`${ME}|threads\\.com|Coach Threads|"80\\d`));
    // What they wrote stays, and the post that was waiting is canceled.
    expect(stored()).toContain('Out already');
    expect(t.tern.plans.get(plan.planId)!.status).toBe('canceled');
    expect(await connect()).toBe(`/app/w/${t.a}?msg=connected`);

    for (const [lang, title] of [['en', 'Deleting your Threads data'], ['de', 'Löschung deiner Daten aus Threads'], ['pl', 'Usuwanie Twoich danych z Threads']]) {
      const html = await (await fetch(answer.url, { headers: { 'accept-language': lang! } })).text();
      expect([lang, html.includes(`<h1>${title}</h1>`), html.includes(answer.confirmation_code)]).toEqual([lang, true, true]);
    }
    expect(await (await fetch(`${t.base}/data-deletion?code=%3Cb%3Eaaaaaaaa`)).text()).not.toContain('aaaaaaaa</code>');
    // The pages of what is left still open.
    for (const { id } of t.ctx.db.all<{ id: string }>("SELECT id FROM plans WHERE provider = 'threads'")) expect((await fetch(`${t.base}/app/plans/${id}`, { headers: { cookie } })).status).toBe(200);
  });
});

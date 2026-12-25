/** What the web app shows for the networks besides Instagram, in every language, and what the tools tell Claude about them. */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { Db } from '../src/db.js';
import { createMcpServer } from '../src/mcp/tools.js';
import { OPS } from '../src/networks/ops.js';
import { saveConnection } from '../src/networks/store.js';
import { CHOICE_GONE, TIKTOK_BUSY, TIKTOK_REASONS, tooLongText } from '../src/networks/tiktok-text.js';
import { NETWORKS, SOURCES, type OtherNetwork } from '../src/networks/types.js';
import { MediaError } from '../src/media/store.js';
import { translation } from '../src/web/i18n/index.js';
import { ENV, fakeNetworks } from './mock-networks.js';
import { DAY, dropNewIndexes, json, startTern, tmpDir } from './support.js';

const ACCOUNTS: Record<OtherNetwork, { id: string; name: string; handle?: string; data?: Record<string, unknown> }> = {
  meta_pages: { id: '700', name: 'Tennis Page' },
  threads: { id: '26300000000000001', name: 'Coach Threads', handle: 'coachthreads' },
  tiktok: { id: '-000Coach_1', name: 'Coach on TikTok', handle: 'coach.tok' },
  x: { id: '900', name: 'Coach', handle: 'coach', data: { subscription: 'None' } },
  youtube: { id: 'UCcoach', name: 'Coach TV', handle: 'coachtv', data: { uploads: 'UU' } },
  linkedin_pages: { id: '55', name: 'Tennis GmbH', data: { role: 'ADMINISTRATOR' } },
  linkedin_profile: { id: 'pErSon', name: 'Eva Example' },
  gbp: { id: '22', name: 'Tennis Hall', data: { account: 'accounts/11', language: 'de', verified: true } },
};

/** All networks connected, without going through their logins. */
async function start(o: { timeout?: number } = {}) {
  const net = fakeNetworks();
  const t = await startTern({ net: net.net, env: ENV, containerTimeoutSeconds: o.timeout ?? 5 });
  t.meta.state.override = net.facebook;
  for (const [network, c] of Object.entries(ACCOUNTS) as Array<[OtherNetwork, (typeof ACCOUNTS)['x']]>) {
    const app = network === 'threads' || network === 'tiktok' ? network : network === 'youtube' || network === 'gbp' ? 'google' : network === 'linkedin_profile' ? 'linkedin' : network === 'linkedin_pages' ? 'linkedin_pages' : 'x';
    const accessToken = (net.state.access[app] ||= `at-${app}`);
    saveConnection(t.ctx.db, t.ctx.keys, {
      workspaceId: t.a, userId: t.owner.id, network,
      tokens: { accessToken, expiresAt: Date.now() + 5 * DAY, refreshToken: null, refreshExpiresAt: null, scopes: [] },
      found: { account: { id: `login-${network}`, name: 'zzz' }, channels: [{ ...c, followers: 1234, token: network === 'meta_pages' ? 'PAGE' : undefined }] },
    });
  }
  const call = await t.tools(t.owner.id);
  const page = async (p: string, lang: string, cookie: string) => (await fetch(`${t.base}${p}`, { headers: { cookie, 'accept-language': lang } })).text();
  return { t, net, call, page };
}

const strip = (html: string) => html.replace(/<style>[^]*?<\/style>/, '');

describe('the review page', () => {
  it('shows an owner all of a post before it goes out, in every language', async () => {
    const { t, call, page } = await start();
    const cookie = await t.login();
    const [photo, cover] = [await t.image(), await t.image()];
    const { rec: video } = await t.video();
    t.ctx.db.run('UPDATE media SET byte_size = 20000 WHERE id = ?', photo.id);
    const posts: Array<[OtherNetwork, string, Record<string, unknown>, string[]]> = [
      ['meta_pages', 'page_create_post', { message: 'mmm-1', link: 'https://a.example/1' }, ['mmm-1', 'https://a.example/1']],
      ['meta_pages', 'page_create_post', { message: 'mmm-2', mediaIds: [photo.id, cover.id], altTexts: ['alt-1', 'alt-2'] }, ['mmm-2', 'alt-1 / alt-2', photo.id, cover.id]],
      ['meta_pages', 'page_publish_video', { mediaId: video.id, description: 'mmm-3', title: 'ttt-3', coverMediaId: cover.id, format: 'video' }, ['mmm-3', 'ttt-3', video.id, cover.id]],
      ['threads', 'threads_create_post', { text: 'mmm-t', link: 'https://a.example/t', topicTag: '#ooo-t', replyControl: 'followers_only', madeWithAi: true }, ['mmm-t', 'https://a.example/t', 'ooo-t']],
      ['threads', 'threads_create_post', { mediaIds: [photo.id, video.id], altTexts: ['alt-3', 'alt-4'] }, ['alt-3 / alt-4', photo.id, video.id]],
      ['tiktok', 'tiktok_create_post', { mediaIds: [video.id], text: 'mmm-k', coverMs: 1500, madeWithAi: true }, ['mmm-k', '1500 ms', video.id]],
      ['tiktok', 'tiktok_create_post', { mediaIds: [photo.id, cover.id], title: 'ttt-k', text: 'mmm-l', addMusic: true }, ['ttt-k', 'mmm-l', photo.id, cover.id]],
      ['tiktok', 'tiktok_send_draft', { mediaIds: [video.id] }, [video.id]],
      ['x', 'x_create_post', { text: 'mmm-4 https://a.example', mediaIds: [photo.id], madeWithAi: true }, ['mmm-4 https://a.example', photo.id]],
      [
        'youtube', 'youtube_upload_video',
        { mediaId: video.id, title: 'ttt-5', description: 'mmm-5', tags: ['t-1', 't-2'], categoryId: '17', privacyStatus: 'unlisted', madeForKids: false, containsSyntheticMedia: true, notifySubscribers: false, thumbnailMediaId: cover.id },
        ['ttt-5', 'mmm-5', 't-1, t-2', '17', video.id, cover.id],
      ],
      ['linkedin_pages', 'linkedin_create_post', { text: 'mmm-6', link: 'https://a.example/6', linkTitle: 'ttt-6', linkDescription: 'ddd-6' }, ['mmm-6', 'https://a.example/6', 'ttt-6', 'ddd-6']],
      ['linkedin_profile', 'linkedin_profile_create_post', { text: 'mmm-7', mediaIds: [video.id], videoTitle: 'ttt-7' }, ['mmm-7', 'ttt-7', video.id]],
      [
        'gbp', 'gbp_create_local_post',
        { text: 'mmm-8', mediaId: photo.id, event: { title: 'eee-8', start: '2027-01-01T09:00', end: '2027-01-31T18:30' }, offer: { couponCode: 'ccc-8', redeemUrl: 'https://a.example/8', terms: 'rrr-8' } },
        ['mmm-8', 'eee-8', '09:00', '18:30', 'ccc-8', 'https://a.example/8', 'rrr-8', photo.id],
      ],
      ['gbp', 'gbp_create_local_post', { text: 'mmm-9', button: { type: 'BOOK', url: 'https://a.example/9' } }, ['mmm-9', 'https://a.example/9']],
    ];
    const plans: Array<[string, OtherNetwork, string[]]> = [];
    for (const [provider, op, args, shown] of posts) {
      const r = await call('channel_submit_plan', { provider, steps: [{ op, args }], publishAt: new Date(Date.now() + 9 * DAY).toISOString(), timeZone: 'UTC', additional: true });
      expect([op, r.error]).toEqual([op, undefined]);
      // Each login in this test ends before the post is due.
      expect([op, typeof r.warning]).toEqual([op, 'string']);
      plans.push([r.planId, provider, shown]);
    }
    const words = (s: string) => [...s.matchAll(/>([^<>]+)</g)].map((m) => m[1]!.trim()).filter(Boolean);
    const english = new Map<string, string[]>();
    for (const lang of ['en', 'de', 'pl'] as const) {
      const workspace = strip(await page(`/app/w/${t.a}`, lang, cookie));
      for (const [id, network, shown] of plans) {
        const html = strip(await page(`/app/plans/${id}`, lang, cookie));
        for (const s of [...shown, network === 'x' ? '@coach' : network === 'threads' ? '@coachthreads' : network === 'tiktok' ? '@coach.tok' : ACCOUNTS[network].name]) expect([lang, network, s, html.includes(s)]).toEqual([lang, network, s, true]);
        expect([lang, network, /undefined|\[object|null/.test(html)]).toEqual([lang, network, false]);
        expect([lang, network, workspace.includes(id)]).toEqual([lang, network, true]);
        if (lang === 'en') english.set(id, words(html));
        else {
          // What is the same in both languages is what the user wrote, or a name.
          const same = words(html).filter((w) => english.get(id)!.includes(w));
          const known = [...shown, ...Object.values(ACCOUNTS).map((a) => a.name), '@coach', '@coachthreads', '@coach.tok', 'Threads', 'TikTok', 'YouTube', 'Facebook', 'X', 'Tern', 'Deutsch', 'English', 'Polski', 'owner@example.test', 'Brand A', 'Link', 'Tags', 'Format', 'Text', 'Google Business Profile', 'Video'];
          expect([lang, id, network, same.filter((w) => !known.some((k) => w === k || k.includes(w) || w.includes(k)))]).toEqual([lang, id, network, []]);
        }
      }
      expect([lang, /undefined|\[object/.test(workspace)]).toEqual([lang, false]);
    }
  });

  it('gives every connection a card with its accounts and lets owners disconnect it', async () => {
    const { t, page, call } = await start();
    const cookie = await t.login();
    const html = strip(await page(`/app/w/${t.a}`, 'en', cookie));
    for (const [network, a] of Object.entries(ACCOUNTS)) expect([network, html.includes(network === 'x' ? '@coach' : network === 'threads' ? '@coachthreads' : network === 'tiktok' ? '@coach.tok' : a.name)]).toEqual([network, true]);
    const { connections } = await call('tern_list_connections');
    const { id } = t.ctx.db.get<{ id: string }>("SELECT id FROM connections WHERE network = 'youtube'")!;
    expect(connections).toHaveLength(10);
    const { _csrf } = await t.open(`/app/w/${t.a}`, cookie);
    const other = await t.login('member@example.test');
    const theirs = await t.open(`/app/w/${t.a}`, other);
    expect((await t.post(`/app/w/${t.a}/connections/${id}/delete`, { _csrf: theirs._csrf }, other)).status).toBe(403);
    // Through another workspace nothing happens, and the log doesn't claim otherwise.
    await t.post(`/app/w/${t.b}/connections/${id}/delete`, { _csrf }, cookie);
    const log = () => t.ctx.db.all("SELECT action FROM audit_log WHERE action LIKE '%disconnect'").length;
    expect([t.ctx.db.all("SELECT * FROM channels WHERE network = 'youtube'").length, log()]).toEqual([1, 0]);
    expect((await t.post(`/app/w/${t.a}/connections/${id}/delete`, { _csrf, asked: '1' }, cookie)).status).toBe(303);
    expect([t.ctx.db.all("SELECT * FROM channels WHERE network = 'youtube'"), log()]).toEqual([[], 1]);
    expect((await call('tern_list_connections')).notConnected).toEqual(['youtube', 'chatgpt_ads', 'wordpress', 'shopify', 'github', 'vercel']);
  });
});

describe('messages in the language of the visitor', () => {
  it('translates what goes wrong while posting on any network', async () => {
    const { t, net, call } = await start({ timeout: 1 });
    const photo = await t.image();
    const { rec: video } = await t.video();
    t.ctx.db.run('UPDATE media SET byte_size = 20000 WHERE id = ?', photo.id);
    const texts: Array<[string, string]> = [];
    type Override = NonNullable<typeof net.state.override>;
    const run = async (name: string, tool: string, args: Record<string, unknown>, override?: Override, prepare?: () => void) => {
      net.state.override = override;
      net.state.localPost = ['LIVE'];
      net.state.linkedInStatus = ['AVAILABLE'];
      net.state.xVideo = ['succeeded'];
      prepare?.();
      const r = await call(tool, { ...args, confirm: true });
      net.state.override = undefined;
      const plan = t.tern.plans.get(r.jobId ?? '');
      const text = plan?.error ?? plan?.results[0]?.note;
      expect([name, typeof text]).toEqual([name, 'string']);
      texts.push([name, text!]);
      t.ctx.db.run("UPDATE connections SET status = 'connected', status_detail = NULL");
    };
    const at = (end: string, status: number, body: unknown): Override => (c) => (c.at.endsWith(end) && c.method === 'POST' ? json(body, status) : undefined);
    const google = (status: number, reason: string) => ({ error: { code: status, message: 'zzz', errors: [{ reason, message: 'zzz' }] } });
    const x = { text: 'a' };
    await run('x refuses', 'x_create_post', x, at('/tweets', 400, { title: 'Bad', detail: 'zzz' }));
    await run('x permission', 'x_create_post', x, at('/tweets', 403, { title: 'Forbidden', detail: 'zzz' }));
    await run('x limit', 'x_create_post', x, at('/tweets', 429, { title: 'Too Many Requests', detail: 'zzz' }));
    await run('x credits', 'x_create_post', x, at('/tweets', 402, { title: 'CreditsDepleted', detail: 'zzz' }));
    await run('x unclear', 'x_create_post', x, at('/tweets', 502, {}));
    await run('x login', 'x_create_post', x, () => json({ title: 'Unauthorized', detail: 'zzz' }, 401));
    await run('x video', 'x_create_post', { mediaIds: [video.id] }, undefined, () => (net.state.xVideo = ['failed']));
    await run('x slow', 'x_create_post', { mediaIds: [video.id] }, undefined, () => (net.state.xVideo = ['pending']));
    const threads = { text: 'a' };
    await run('threads permission', 'threads_create_post', threads, at('/threads', 400, { error: { code: 200, message: 'zzz' } }));
    await run('threads limit', 'threads_create_post', threads, at('/threads', 400, { error: { code: 613, message: 'zzz' } }));
    await run('threads login', 'threads_create_post', threads, () => json({ error: { code: 190, message: 'zzz' } }, 400));
    await run('threads unclear', 'threads_create_post', threads, at('/threads_publish', 500, { error: { code: 2, message: 'zzz' } }));
    await run('threads photo', 'threads_create_post', { mediaIds: [photo.id] }, undefined, () => (net.state.threadsStatus = ['ERROR']));
    await run('threads slow', 'threads_create_post', { mediaIds: [video.id] }, undefined, () => (net.state.threadsStatus = ['IN_PROGRESS']));
    await run('threads post', 'threads_create_post', threads, (c) => (/\/c\d+$/.test(c.at) ? json({ status: 'ERROR', error_message: 'zzz' }) : undefined));
    let sent = 0;
    await run('threads id', 'threads_create_post', threads, (c) => (c.at.endsWith('/threads_publish') && ++sent ? json({}, 500) : /\/c\d+$/.test(c.at) && sent ? json({ status: 'PUBLISHED' }) : undefined));
    const draft = { mediaIds: [video.id] };
    const says = (status: number, code: string): Override => (c) => (c.at.endsWith('/video/init/') ? json({ data: {}, error: { code, message: 'zzz' } }, status) : undefined);
    await run('tiktok drafts', 'tiktok_send_draft', draft, says(403, 'spam_risk_too_many_pending_share'));
    await run('tiktok today', 'tiktok_send_draft', draft, says(200, 'spam_risk_too_many_posts'));
    await run('tiktok banned', 'tiktok_send_draft', draft, says(200, 'spam_risk_user_banned_from_posting'));
    await run('tiktok people', 'tiktok_send_draft', draft, says(200, 'reached_active_user_cap'));
    await run('tiktok app', 'tiktok_send_draft', draft, says(400, 'app_version_check_failed'));
    await run('tiktok private', 'tiktok_send_draft', draft, says(403, 'unaudited_client_can_only_post_to_private_accounts'));
    await run('tiktok domain', 'tiktok_send_draft', { mediaIds: [photo.id] }, (c) => (c.at.endsWith('/content/init/') ? json({ data: {}, error: { code: 'url_ownership_unverified', message: 'zzz' } }, 403) : undefined));
    await run('tiktok permission', 'tiktok_send_draft', draft, says(401, 'scope_not_authorized'));
    await run('tiktok login', 'tiktok_send_draft', draft, says(401, 'access_token_invalid'));
    await run('tiktok unclear', 'tiktok_send_draft', draft, (c) => (c.at.endsWith('/status/fetch/') ? json({ data: {}, error: { code: 'invalid_params', message: 'zzz' } }, 400) : undefined));
    await run('tiktok upload', 'tiktok_send_draft', draft, (c) => (c.method === 'PUT' ? json({ error: { code: 'x', message: 'zzz' } }, 400) : undefined));
    await run('tiktok id', 'tiktok_send_draft', draft, (c) => (c.at.endsWith('/video/init/') ? json({ data: {}, error: { code: 'ok' } }) : undefined));
    await run('tiktok ready', 'tiktok_send_draft', draft, undefined, () => (net.state.tiktok.status = ['SEND_TO_USER_INBOX']));
    await run('tiktok slow', 'tiktok_send_draft', draft, undefined, () => (net.state.tiktok.status = ['PROCESSING_UPLOAD']));
    for (const why of [...Object.keys(TIKTOK_REASONS), 'zzz', undefined]) await run(`tiktok ${why}`, 'tiktok_send_draft', draft, undefined, () => (net.state.tiktok.status = [{ status: 'FAILED', fail_reason: why }]));
    texts.push(['tiktok choice', CHOICE_GONE], ['tiktok busy', TIKTOK_BUSY], ['tiktok long', tooLongText(700, 600)]);
    await run('linkedin photo', 'linkedin_page_create_post', { text: 'a', mediaIds: [photo.id] }, undefined, () => (net.state.linkedInStatus = ['PROCESSING_FAILED']));
    await run('linkedin address', 'linkedin_page_create_post', { text: 'a', mediaIds: [photo.id] }, at('/images', 200, { value: { uploadUrl: 'http://a.example' } }));
    await run('linkedin permission', 'linkedin_profile_create_post', { text: 'a' }, at('/posts', 403, { code: 'ACCESS_DENIED', message: 'zzz' }));
    await run('google rejects', 'gbp_create_local_post', { text: 'a' }, undefined, () => (net.state.localPost = ['REJECTED']));
    await run('google checks', 'gbp_create_local_post', { text: 'a' }, undefined, () => (net.state.localPost = ['PROCESSING', 'PROCESSING']));
    await run('google quota', 'gbp_create_local_post', { text: 'a' }, at('/localPosts', 429, google(429, 'rateLimitExceeded')));
    const upload = { mediaId: video.id, title: 'a', madeForKids: false };
    const youtube = (second: Override): Override => (c) =>
      c.at.endsWith('/upload/youtube/v3/videos') && c.method === 'POST' ? new Response(null, { headers: { location: 'https://www.googleapis.com/u' } })
      : c.at.endsWith('.com/u') ? (second(c) ?? json({ id: 'new-video', status: { privacyStatus: 'private' } }))
      : second(c);
    const state = (status: Record<string, unknown>, processing?: string): Override => youtube((c) => (c.at.endsWith('/v3/videos') && c.method === 'GET' ? json({ items: [{ id: 'new-video', status, processingDetails: { processingStatus: processing } }] }) : undefined));
    await run('youtube private', 'youtube_upload_video', upload, youtube(() => undefined));
    await run('youtube slow', 'youtube_upload_video', { ...upload, privacyStatus: 'private' }, state({ uploadStatus: 'uploaded' }, 'processing'));
    await run('youtube thumbnail', 'youtube_upload_video', { ...upload, privacyStatus: 'private', thumbnailMediaId: photo.id }, youtube((c) => (c.at.endsWith('/set') ? json(google(403, 'forbidden'), 403) : undefined)));
    await run('youtube refuses', 'youtube_upload_video', upload, state({ uploadStatus: 'rejected', rejectionReason: 'zzz' }));
    await run('youtube unplayable', 'youtube_upload_video', upload, state({ uploadStatus: 'uploaded' }, 'failed'));
    await run('youtube quota', 'youtube_upload_video', upload, at('/upload/youtube/v3/videos', 403, google(403, 'quotaExceeded')));
    await run('youtube unclear', 'youtube_upload_video', upload, youtube((c) => (c.at.endsWith('.com/u') ? json({}, 503) : undefined)));
    const reel = { mediaId: video.id };
    await run('facebook reel', 'meta_page_publish_video', reel, undefined, () => (net.state.reel = { video_status: 'error', processing_phase: { status: 'error', errors: [{ message: 'zzz' }] } }));
    await run('facebook slow', 'meta_page_publish_video', reel, undefined, () => (net.state.reel = { video_status: 'processing' }));
    net.state.reel = { video_status: 'ready', publishing_phase: { status: 'complete' } };
    const meta = (path: string, code: number, status = 400) => () => void (net.state.metaOverride = (c) => (c.path === path && c.method === 'POST' ? json({ error: { code, message: 'zzz' } }, status) : undefined));
    await run('facebook cover', 'meta_page_publish_video', { ...reel, coverMediaId: photo.id }, undefined, meta('70900/thumbnails', 100));
    await run('facebook permission', 'meta_page_create_post', { message: 'a' }, undefined, meta('700/feed', 200, 403));
    await run('facebook unclear', 'meta_page_create_post', { message: 'a' }, undefined, meta('700/feed', 2, 500));
    await run('facebook login', 'meta_page_create_post', { message: 'a' }, undefined, meta('700/feed', 190));
    net.state.metaOverride = undefined;
    for (const lang of ['de', 'pl'] as const) {
      for (const [name, text] of texts) {
        const shown = translation(lang).problem(text);
        expect([lang, name, shown === text, /undefined|null/.test(shown)]).toEqual([lang, name, false, false]);
        // Names of formats and the network's own words may stay; whole English sentences may not.
        expect([lang, name, /\b(the|and|was|not|could|check|may|must|nothing)\b/i.exec(shown.replace(/zzz/g, ''))?.[0]]).toEqual([lang, name, undefined]);
        if (text.includes('zzz')) expect([lang, name, shown.includes('zzz')]).toEqual([lang, name, true]);
      }
    }
    // In English they stay as they are.
    for (const [, text] of texts) expect(translation('en').problem(text)).toBe(text);
  }, 30_000);

  it('has texts for every way a connection can fail', async () => {
    const { t, page } = await start();
    const cookie = await t.login();
    for (const lang of ['en', 'de', 'pl'] as const) {
      const texts = translation(lang).t;
      for (const n of NETWORKS) {
        expect([lang, n, typeof texts.network[n], typeof texts.error.nothingFoundHelp[n as OtherNetwork]]).toEqual([lang, n, 'string', n === 'meta_ig' ? 'undefined' : 'string']);
      }
      t.ctx.db.run("UPDATE connections SET status = 'needs_reconnect', status_detail = 'the login has ended'");
      const html = strip(await page(`/app/w/${t.a}`, lang, cookie));
      expect([lang, html.match(/class="flash error"/g)?.length]).toEqual([lang, Object.keys(ACCOUNTS).length]);
      expect([lang, html.includes('the login has ended')]).toEqual([lang, lang === 'en']);
      expect((await fetch(`${t.base}/app/w/${t.a}/connect/nowhere`, { headers: { cookie } })).status).toBe(404);
    }
  });
});

describe('what Claude is told', () => {
  const listed = async (env: Record<string, string>) => {
    const t = await startTern({ env });
    const mcp = createMcpServer({ ctx: t.ctx, plans: t.tern.plans, executor: t.tern.executor }, { userId: t.owner.id, workspaceId: t.a, allWorkspaces: false, clientId: 'c' });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await mcp.connect(x);
    const client = new Client({ name: 't', version: '1' });
    await client.connect(y);
    return { tools: (await client.listTools()).tools, instructions: client.getInstructions()! };
  };

  it('lists the tools of the networks that are set up, and no others', async () => {
    const all = await listed(ENV);
    const count = (tools: Array<{ name: string }>, prefix: string) => tools.filter((x) => x.name.startsWith(prefix)).length;
    expect(['meta_page_', 'threads_', 'tiktok_', 'x_', 'youtube_', 'linkedin_page_', 'linkedin_profile_', 'gbp_'].map((p) => count(all.tools, p))).toEqual([13, 9, 4, 7, 15, 7, 1, 11]);
    const { X_CLIENT_ID, X_CLIENT_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = ENV;
    const some = await listed({ X_CLIENT_ID, X_CLIENT_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET });
    expect(['x_', 'youtube_', 'linkedin_', 'gbp_'].map((p) => count(some.tools, p))).toEqual([7, 15, 0, 0]);
    // Deleting posts on Instagram takes a permission that has to be asked for on its own.
    expect([all, await listed({ ...ENV, INSTAGRAM_DELETE_POSTS: 'true' })].map((l) => count(l.tools, 'meta_ig_delete_media'))).toEqual([0, 1]);
    expect(some.instructions).toContain('YouTube');
    expect(some.instructions).not.toContain('LinkedIn profile');
    // How to schedule for each of them stands at the steps, because clients cut off long descriptions of tools.
    const plan = (l: typeof all) => {
      const { description, inputSchema } = l.tools.find((x) => x.name === 'channel_submit_plan')!;
      return { networks: description!, ops: (inputSchema.properties!['steps'] as { description: string }).description };
    };
    for (const op of ['ig_publish_image', 'ig_publish_story', ...Object.keys(OPS)]) expect(plan(all).ops).toContain(`${op} (`);
    expect(plan(all).networks).toContain('gbp');
    expect(plan(some).ops).toContain('youtube_upload_video');
    expect(plan(some).ops + plan(some).networks).not.toContain('linkedin');
  });

  it('asks for a yes before it acts in public or deletes something', async () => {
    const { tools } = await listed(ENV);
    for (const tool of tools) {
      expect([tool.name, tool.description!.length < 2000]).toEqual([tool.name, true]);
      const writes = !tool.annotations?.readOnlyHint;
      const needsYes = /_(create_post|publish_\w+|upload_video|reply_\w+|set_\w+_hidden|create_local_post|send_draft|delete|(delete|update)_\w+)$/.test(tool.name) && tool.name !== 'tern_publish_status';
      expect([tool.name, writes && 'confirm' in tool.inputSchema.properties!]).toEqual([tool.name, needsYes]);
      if (needsYes) expect([tool.name, tool.description!.includes('confirm: true')]).toEqual([tool.name, true]);
    }
  });

  it('gives a link for every network', async () => {
    const { t, call } = await start();
    for (const n of NETWORKS) expect([n, (await call('tern_connect_link', { source: SOURCES[n] })).url]).toEqual([n, `${t.base}/app/w/${t.a}/connect/${SOURCES[n]}`]);
    expect((await call('tern_health')).networks).toHaveLength(8);
  });
});

describe('upgrading', () => {
  it('keeps Instagram connected, and forgets only logins that were under way', async () => {
    const dataDir = tmpDir();
    const file = path.join(dataDir, 'tern.db');
    new Db(file).close();
    const old = new DatabaseSync(file);
    old.exec(`${dropNewIndexes()} ALTER TABLE oauth_clients DROP COLUMN used_at; ALTER TABLE web_sessions DROP COLUMN passkey_id; DROP TABLE passkeys; ALTER TABLE media DROP COLUMN ai_model; ALTER TABLE media DROP COLUMN used_at; ALTER TABLE media DROP COLUMN keep; DROP TABLE file_rule; DROP TABLE reports; ALTER TABLE workspaces DROP COLUMN reported_week; ALTER TABLE users DROP COLUMN mail_report; DROP TABLE notices; ALTER TABLE users DROP COLUMN lang; ALTER TABLE users DROP COLUMN mail_posts; ALTER TABLE users DROP COLUMN mail_logins; DROP TABLE revocations; DROP TABLE backup_codes; DROP TABLE two_factor; ALTER TABLE web_sessions DROP COLUMN two_factor_enc; DROP TABLE invitations; DROP TABLE deleted_media; DROP TABLE channels; DROP TABLE connections; DROP TABLE connect_states;
      CREATE TABLE meta_oauth_states (state_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
      INSERT INTO users (id, email, password_hash, created_at) VALUES ('usr_old', 'old@example.test', 'x', 1);
      INSERT INTO workspaces (id, name, created_at) VALUES ('ws_old', 'Old', 1);
      INSERT INTO meta_oauth_states VALUES ('h', 'usr_old', 'ws_old', 5);
      INSERT INTO meta_connections (id, workspace_id, fb_user_id, user_token_enc, status, created_at, updated_at) VALUES ('conn_old', 'ws_old', 'fb', 'enc', 'connected', 1, 1);
      INSERT INTO ig_accounts (workspace_id, ig_user_id, connection_id, page_id, username, updated_at) VALUES ('ws_old', '1', 'conn_old', 'p', 'old', 1);
      PRAGMA user_version = 2;`);
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = new Db(file);
      expect(db.get('SELECT username FROM ig_accounts')).toEqual({ username: 'old' });
      expect(db.all('SELECT * FROM connections')).toEqual([]);
      expect(db.get("SELECT name FROM sqlite_master WHERE name = 'meta_oauth_states'")).toBeUndefined();
      db.close();
    }
  });

  it('takes videos up to 1 GB into the library', async () => {
    const t = await startTern();
    const create = (byteSize: number) => () => t.ctx.media.createUpload({ workspaceId: t.a, userId: t.owner.id, filename: 'a.mp4', mimeType: 'video/mp4', byteSize, purposes: [] });
    expect(create(1024 ** 3)()).toMatchObject({ mediaId: expect.stringMatching(/^med_/) });
    expect(create(1024 ** 3 + 1)).toThrow(MediaError);
  });
});

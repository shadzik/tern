/** Stories on Instagram and Facebook: checks, publishing in order, and their numbers. */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { videoFacts } from '../src/media/mp4.js';
import { saveConnection } from '../src/networks/store.js';
import { keepStoryNumbers } from '../src/plans/story-numbers.js';
import { ENV, fakeNetworks } from './mock-networks.js';
import { DAY, HOUR, IG_A, IG_A2, json, mp4, startTern, tmpDir } from './support.js';

type Tern = Awaited<ReturnType<typeof startTern>>;

describe('the header of a video', () => {
  const facts = (bytes: Buffer) => {
    const file = path.join(tmpDir(), 'x.mp4');
    fs.writeFileSync(file, bytes);
    return videoFacts(file);
  };

  it('tells its length and size', () => {
    expect(facts(mp4({ seconds: 12.5, width: 1080, height: 1920 }))).toEqual({ seconds: 12.5, width: 1080, height: 1920 });
    expect(facts(mp4({ seconds: 61, long: true }))).toEqual({ seconds: 61, width: 1080, height: 1920 });
    // Phones store a video lying down and note that it has to be turned.
    expect(facts(mp4({ width: 1920, height: 1080, turned: true }))).toEqual({ seconds: 10, width: 1080, height: 1920 });
  });

  it('is left alone when it makes no sense', () => {
    const good = mp4();
    const moov = good.indexOf('moov');
    const broken = (change: (b: Buffer) => void) => {
      const b = Buffer.from(good);
      change(b);
      return facts(b);
    };
    expect(facts(Buffer.alloc(0))).toBeUndefined();
    expect(facts(good.subarray(0, moov + 40))).toBeUndefined();
    expect(broken((b) => b.writeUInt32BE(3, moov - 4))).toBeUndefined();
    expect(broken((b) => b.writeUInt32BE(0xffffffff, moov - 4))).toBeUndefined();
    // No time scale, an unknown length, or none, as in videos that come in fragments.
    const mvhd = good.indexOf('mvhd') + 4;
    expect(broken((b) => b.writeUInt32BE(0, mvhd + 12))).toBeUndefined();
    expect(broken((b) => b.writeUInt32BE(0xffffffff, mvhd + 16))).toBeUndefined();
    expect(broken((b) => b.writeUInt32BE(0, mvhd + 16))).toBeUndefined();
    expect(videoFacts('/nowhere/x.mp4')).toBeUndefined();
    // A box that is as long as its own head goes on forever; a file full of them must not keep the server busy.
    const tiny = Buffer.from('0000000866726565', 'hex');
    expect(facts(Buffer.concat([...Array.from({ length: 50_000 }, () => tiny), good]))).toBeUndefined();
  });
});

const submit = (t: Tern, provider: string, steps: Array<{ op: string; args: Record<string, unknown> }>) =>
  t.tern.plans.submit({ workspaceId: t.a, userId: t.owner.id, clientId: null, provider, steps, publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true });
const ig = (mediaId: string, more = {}) => ({ op: 'ig_publish_story', args: { igAccountId: IG_A, mediaId, ...more } });

describe('stories on Instagram', () => {
  it('publishes a sequence in order, after the owner has seen every frame', async () => {
    const t = await startTern();
    const frames = [await t.image(1080, 1920), await t.clip({ seconds: 15 }), await t.image(1080, 1920)];
    const call = await t.tools(t.owner.id);
    const planned = await call('channel_submit_plan', {
      provider: 'meta_ig', summary: 'Launch', timeZone: 'UTC', publishAt: new Date(Date.now() + DAY).toISOString(),
      steps: frames.map((f, i) => ({ id: `f${i}`, ...ig(f.id) })),
    });
    expect(planned.steps[0]).toEqual({ id: 'f0', op: 'ig_publish_story', igAccountId: IG_A, mediaId: frames[0]!.id });
    expect(planned.warning).toBeUndefined();

    const cookie = await t.login();
    const review = (await t.open(`/app/plans/${planned.planId}`, cookie)).html;
    // The whole sequence at once, side by side and numbered.
    expect(review).toContain('3 × Instagram story <span class="muted">to @u101');
    expect([...review.matchAll(/<li><strong>(\d)<\/strong><div class="media frame"><(?:img|video) src="[^"]*\/m\/([^"/?]+)/g)].map((m) => [m[1], m[2]])).toEqual(frames.map((f, i) => [`${i + 1}`, f.id]));
    expect(review).not.toContain('Caption');
    expect((await t.open(`/app/w/${t.a}`, cookie)).html).toContain('3 × Instagram story');
    // There is nothing to edit but the time.
    const edit = (await t.open(`/app/plans/${planned.planId}/edit`, cookie)).html;
    expect(edit).toContain('name="day"');
    expect(edit).not.toContain('name="s0.');

    // Frames for different accounts are not one sequence.
    const two = await submit(t, 'meta_ig', [ig(frames[0]!.id), { op: 'ig_publish_story', args: { igAccountId: IG_A2, mediaId: frames[2]!.id } }]);
    const both = (await t.open(`/app/plans/${two.plan.id}`, cookie)).html;
    expect(both).toContain('1/2 Instagram story');
    expect(both).toContain('2/2 Instagram story');

    const plan = t.tern.plans.get(planned.planId)!;
    t.tern.plans.decide(plan.id, t.owner.id, 'approve', plan.updatedAt);
    let n = 0;
    t.meta.state.override = (c) => (c.path.endsWith('/media_publish') ? json({ id: `90${n++}` }) : undefined);
    const done = await t.tern.executor.run(plan.id)!;
    expect(done.status).toBe('published');
    expect(done.results.map((r) => r.mediaId)).toEqual(['900', '901', '902']);
    const made = t.meta.state.calls.filter((c) => c.path === `${IG_A}/media` && c.method === 'POST').map((c) => c.params);
    expect(made.map((p) => [p['media_type'], 'image_url' in p, 'video_url' in p])).toEqual([['STORIES', true, false], ['STORIES', false, true], ['STORIES', true, false]]);
    expect(made.map((p) => [p['image_url'] ?? p['video_url']].map((u) => frames.findIndex((f) => u!.includes(f.id)))[0])).toEqual([0, 1, 2]);
    // Nothing else goes along: Instagram takes neither a caption nor an alt text.
    for (const p of made) expect(Object.keys(p).sort()).toEqual(['access_token', 'appsecret_proof', p['image_url'] ? 'image_url' : 'video_url', 'media_type'].sort());
  });

  it('refuses what Instagram would refuse, and says when a frame will not fill the screen', async () => {
    const t = await startTern();
    const photo = await t.image(1080, 1920);
    const why = async (...steps: Parameters<typeof submit>[2]) => submit(t, 'meta_ig', steps).then(() => 'ok', (e) => `${e.code}: ${e.message}`);
    expect(await why(ig((await t.clip({ seconds: 61 })).id))).toBe('wrong_length: Step step-1: the video is 61 s long; Instagram takes stories of 3 to 60 s.');
    expect(await why(ig((await t.clip({ seconds: 2 })).id))).toMatch(/^wrong_length/);
    expect(await why(ig((await t.clip({ seconds: 60.04 })).id))).toBe('ok');
    // A file that doesn't tell its length is left to Instagram.
    expect(await why(ig((await t.video()).rec.id))).toBe('ok');
    const big = await t.clip();
    t.ctx.db.run('UPDATE media SET byte_size = ? WHERE id = ?', 101 * 1024 * 1024, big.id);
    expect(await why(ig(big.id))).toBe('file_too_big: Step step-1: the video is 101 MB; Instagram takes stories up to 100 MB.');
    expect(await why(ig(photo.id, { caption: 'Hello' }))).toMatch(/^invalid_args: .*caption/);
    expect(await why({ op: 'ig_publish_story', args: { igAccountId: IG_A } })).toMatch(/^invalid_args: .*mediaId/);
    expect(await why(ig('med_none'))).toMatch(/^media_not_found/);

    const call = await t.tools(t.owner.id);
    const lying = await t.clip({ width: 1920, height: 1080 });
    const square = await t.image();
    const r = await call('channel_submit_plan', {
      provider: 'meta_ig', timeZone: 'UTC', publishAt: new Date(Date.now() + DAY).toISOString(),
      steps: [{ id: 'a', ...ig(photo.id) }, { id: 'b', ...ig(lying.id) }, { id: 'c', ...ig(square.id) }],
    });
    expect(r.warning).toContain('b is 1920x1080, c is 1080x1080.');
    expect(r.warning).not.toContain('a is');
  });

  it('stops a sequence at the frame that fails, and says in the language of the visitor what a story needs', async () => {
    const t = await startTern();
    const frames = [await t.image(1080, 1920), await t.clip(), await t.image(1080, 1920)];
    const { plan } = await submit(t, 'meta_ig', frames.map((f) => ig(f.id)));
    t.tern.plans.decide(plan.id, t.owner.id, 'approve', plan.updatedAt);
    t.meta.state.override = (c) => (c.path === '71' ? json({ status_code: 'ERROR', status: 'Error: 2207026' }) : undefined);
    const done = await t.tern.executor.run(plan.id)!;
    expect([done.status, ...done.results.map((r) => r.status)]).toEqual(['failed', 'published', 'failed', 'skipped']);
    expect(done.error).toContain('3 to 60 s, up to 100 MB');
    const cookie = await t.login();
    const read = async (lang: string) => (await fetch(`${t.base}/app/plans/${plan.id}`, { headers: { cookie: `${cookie}; tern_lang=${lang}` } })).text();
    expect(await read('de')).toContain('3 bis 60 Sekunden lang, höchstens 100 MB');
    expect(await read('pl')).toContain('od 3 do 60 sekund, najwyżej 100 MB');
  });

  it('finds a story again whose publishing got no answer, but never takes another one for it', async () => {
    const t = await startTern();
    const run = async (stories: Array<{ id: string; timestamp: string }>) => {
      const { plan } = await submit(t, 'meta_ig', [ig((await t.image(1080, 1920)).id), ig((await t.image(1080, 1920)).id)]);
      t.tern.plans.decide(plan.id, t.owner.id, 'approve', plan.updatedAt);
      let n = 0;
      t.meta.state.override = (c) => {
        if (c.path.endsWith('/media_publish')) return ++n === 1 ? json({ id: '501' }) : json({ error: { message: 'busy', code: 2 } }, 500);
        if (c.params['fields'] === 'status_code' && n === 2) return json({ status_code: 'PUBLISHED' });
        if (c.path === `${IG_A}/stories`) return json({ data: stories });
        // A feed post without a caption must not be mistaken for the story.
        if (c.path === `${IG_A}/media` && c.method === 'GET') return json({ data: [{ id: '333', timestamp: new Date().toISOString() }] });
        return undefined;
      };
      const done = await t.tern.executor.run(plan.id)!;
      return [done.status, done.results[1]!.mediaId, done.results[1]!.note?.includes('could not be matched') ?? false];
    };
    const now = new Date().toISOString();
    const old = new Date(Date.now() - HOUR).toISOString();
    expect(await run([{ id: '502', timestamp: now }, { id: '501', timestamp: now }, { id: '400', timestamp: old }])).toEqual(['published', '502', false]);
    expect(await run([{ id: '501', timestamp: now }, { id: '400', timestamp: old }])).toEqual(['published', null, true]);
    expect(await run([{ id: '502', timestamp: now }, { id: '503', timestamp: now }, { id: '501', timestamp: now }])).toEqual(['published', null, true]);
  });

  it('publishes several right away from the chat, for owners who said yes', async () => {
    const t = await startTern();
    const ids = [(await t.image(1080, 1920)).id, (await t.clip()).id];
    const args = { igAccountId: IG_A, mediaIds: ids };
    expect((await (await t.tools(t.member.id))('meta_ig_publish_story', { ...args, confirm: true })).error).toBe('owner_required');
    const call = await t.tools(t.owner.id);
    expect((await call('meta_ig_publish_story', args)).error).toBe('confirmation_required');
    expect(t.meta.published()).toHaveLength(0);
    // The second frame is checked before the first one goes out.
    expect((await call('meta_ig_publish_story', { ...args, mediaIds: [ids[0], (await t.clip({ seconds: 90 })).id], confirm: true })).error).toBe('wrong_length');
    expect(t.meta.published()).toHaveLength(0);
    const r = await call('meta_ig_publish_story', { ...args, confirm: true });
    expect([r.status, r.results.length]).toEqual(['published', 2]);
    expect(t.meta.published()).toHaveLength(2);
    expect(t.tern.plans.get(r.jobId)!.summary).toBe('2 Instagram stories (published from chat)');
    expect((await call('tern_health')).capabilities).toMatchObject({ stories: true, storyStickers: false });
  });

  it('lists the stories that are up, and reads their numbers', async () => {
    const t = await startTern();
    t.meta.state.override = (c) => {
      if (c.path === `${IG_A}/stories`) return json({ data: [{ id: '601', media_type: 'IMAGE', media_product_type: 'STORY', timestamp: '2026-12-24T10:00:00+0000', permalink: 'https://www.instagram.com/stories/u/601' }] });
      if (c.path !== '601/insights') return undefined;
      if (c.params['breakdown'] === 'story_navigation_action_type') return json({ data: [{ name: 'navigation', total_value: { value: 9, breakdowns: [{ results: [{ dimension_values: ['tap_forward'], value: 7 }, { dimension_values: ['tap_exit'], value: 2 }] }] } }] });
      // Instagram refuses the whole question when one of the numbers doesn't exist for stories.
      if (/likes|comments|saved/.test(c.params['metric']!)) return json({ error: { message: 'no such metric', code: 100 } }, 400);
      return json({ data: c.params['metric']!.split(',').map((name) => ({ name, values: [{ value: 40 }] })) });
    };
    const call = await t.tools(t.member.id);
    const list = await call('meta_ig_list_stories', { igAccountId: IG_A });
    expect(list.stories).toEqual([{ id: '601', mediaType: 'IMAGE', timestamp: '2026-12-24T10:00:00+0000', goneAt: '2026-12-25T10:00:00.000Z', permalink: 'https://www.instagram.com/stories/u/601', mediaUrl: null, thumbnailUrl: null }]);
    const { results } = await call('meta_ig_media_insights', { igAccountId: IG_A, mediaIds: ['601'] });
    expect(results[0].mediaProductType).toBe('STORY');
    expect(results[0].metrics).toMatchObject({ views: 40, replies: 40, navigation: { value: 9, breakdown: [{ keys: ['tap_forward'], value: 7 }, { keys: ['tap_exit'], value: 2 }] } });
  });
});

describe('the numbers of a story', () => {
  it('are read before Instagram drops them, and kept with the post', async () => {
    const t = await startTern();
    const published = async (hoursAgo: number, id: string, status = 'published') => {
      const { plan } = await submit(t, 'meta_ig', [ig((await t.image(1080, 1920)).id)]);
      const at = Date.now() - hoursAgo * HOUR;
      const result = [{ stepId: 'step-1', op: 'ig_publish_story', igAccountId: IG_A, status: 'published', mediaId: id, timestamp: new Date(at).toISOString() }];
      t.ctx.db.run('UPDATE plans SET status = ?, started_at = ?, finished_at = ?, updated_at = 5, result = ? WHERE id = ?', status, at, at, JSON.stringify(result), plan.id);
      return plan.id;
    };
    const [early, due, broken, few, gone] = [await published(19, '701'), await published(23, '702'), await published(21, '703', 'failed'), await published(22, '704'), await published(24.5, '705')];
    let views = 11;
    t.meta.state.override = (c) => {
      if (c.path === '704/insights') return json({ error: { message: '(#10) Not enough viewers for the media to show insights', code: 10 } }, 400);
      if (c.path.endsWith('/insights')) return json({ data: c.params['metric']!.split(',').map((name) => ({ name, values: [{ value: name === 'views' ? views : 3 }] })) });
      if (/^70\d$/.test(c.path)) return json({ id: c.path, media_type: 'IMAGE', media_product_type: 'STORY' });
      return undefined;
    };
    const result = (id: string) => t.tern.plans.get(id)!.results[0]!;
    await keepStoryNumbers(t.ctx, { stopping: () => true });
    expect(result(due).insights).toBeUndefined();
    await keepStoryNumbers(t.ctx, { stopping: () => false });
    expect(result(due).insights).toMatchObject({ views: 11, reach: 3 });
    expect(result(due).insightsAt).toMatch(/^20/);
    expect(result(broken).insights).toMatchObject({ views: 11 });
    expect(result(few)).toMatchObject({ insightsNote: 'Fewer than 5 people saw it, so Instagram tells no numbers.' });
    for (const id of [early, gone]) expect(result(id)).not.toHaveProperty('insights');
    // The last reading counts. It doesn't change what the post itself is.
    views = 20;
    await t.tern.scheduler.tick();
    expect(result(due).insights).toMatchObject({ views: 20 });
    expect(t.tern.plans.get(due)!.updatedAt).toBe(5);
    const past = await (await t.tools(t.member.id))('tern_schedule_list', { status: 'past' });
    expect(past.plans.find((p: any) => p.planId === due).results[0].insights.views).toBe(20);
  });
});

describe('stories on a Facebook Page', () => {
  async function start() {
    const net = fakeNetworks();
    const t = await startTern({ net: net.net, env: ENV, containerTimeoutSeconds: 1 });
    t.meta.state.override = net.facebook;
    saveConnection(t.ctx.db, t.ctx.keys, {
      workspaceId: t.a, userId: t.owner.id, network: 'meta_pages',
      tokens: { accessToken: 'LONG', expiresAt: null, refreshToken: null, refreshExpiresAt: null, scopes: [] },
      found: { account: { id: 'f', name: 'Eva' }, channels: [{ id: '700', name: 'Tennis Page', handle: null, url: null, followers: null, token: 'PAGE' }] },
    });
    return { t, net, call: await t.tools(t.owner.id) };
  }

  it('publishes a photo and a video, and finds their address', async () => {
    const { t, call } = await start();
    const r = await call('meta_page_publish_story', { mediaIds: [(await t.image(1080, 1920)).id, (await t.clip()).id], confirm: true });
    expect(r.error).toBeUndefined();
    expect(r.results.map((x: any) => [x.op, x.status, x.postId, x.permalink])).toEqual([
      ['page_publish_story', 'published', '811', 'https://facebook.com/stories/700/811'],
      ['page_publish_story', 'published', '812', 'https://facebook.com/stories/700/812'],
    ]);
    const photo = t.meta.state.calls.find((c) => c.path === '700/photos')!;
    // Otherwise the photo would also stand on the Page as a post.
    expect(photo.params['published']).toBe('false');
    const review = (await t.open(`/app/plans/${r.jobId}`, await t.login())).html;
    expect(review).toContain('Facebook story <span class="muted">to Tennis Page</span>');
  });

  it('refuses what Facebook would refuse, and reports a video that Facebook can not use', async () => {
    const { t, net } = await start();
    const why = async (mediaId: string) => submit(t, 'meta_pages', [{ op: 'page_publish_story', args: { mediaId } }]).then(() => 'ok', (e) => `${e.code}: ${e.message}`);
    expect(await why((await t.clip({ seconds: 75 })).id)).toBe('wrong_length: Step step-1: the video is 75 s long; Facebook takes stories of 3 to 60 s.');
    expect(await why((await t.clip({ width: 480, height: 854 })).id)).toBe('video_too_small: Step step-1: the video is 480x854; Facebook needs at least 540x960 for a story.');
    expect(await why((await t.clip({ width: 540, height: 960 })).id)).toBe('ok');
    const big = await t.image(1080, 1920);
    t.ctx.db.run('UPDATE media SET byte_size = ? WHERE id = ?', 5 * 1024 * 1024, big.id);
    expect(await why(big.id)).toMatch(/^file_too_big/);

    const publish = async () => {
      const { plan } = await submit(t, 'meta_pages', [{ op: 'page_publish_story', args: { mediaId: (await t.clip()).id } }]);
      t.tern.plans.decide(plan.id, t.owner.id, 'approve', plan.updatedAt);
      return t.tern.executor.run(plan.id)!;
    };
    net.state.reel = { video_status: 'processing', publishing_phase: { status: 'not_started' } };
    const slow = await publish();
    expect([slow.status, slow.results[0]!.note]).toEqual(['published', 'Facebook accepted the video and is still processing it: it appears on the Page when that is done.']);
    net.state.reel = { video_status: 'error', processing_phase: { status: 'error', error: { message: 'Resolution too low' } } };
    const bad = await publish();
    expect([bad.status, bad.error]).toEqual(['failed', 'Facebook could not process the video (Resolution too low). A story needs 9:16, 3 to 60 seconds and at least 540x960 pixels.']);
  });

  it('never publishes a second time when Facebook gives no answer', async () => {
    const { t, net } = await start();
    const { plan } = await submit(t, 'meta_pages', [{ op: 'page_publish_story', args: { mediaId: (await t.image(1080, 1920)).id } }]);
    t.tern.plans.decide(plan.id, t.owner.id, 'approve', plan.updatedAt);
    t.meta.state.override = (c) => (c.path === '700/photo_stories' ? json({ error: { message: 'busy', code: 2 } }, 500) : net.facebook(c));
    const done = await t.tern.executor.run(plan.id)!;
    expect(done.error).toContain('The post may be on Facebook all the same');
    expect(t.meta.state.calls.filter((c) => c.path === '700/photo_stories')).toHaveLength(1);
  });
});

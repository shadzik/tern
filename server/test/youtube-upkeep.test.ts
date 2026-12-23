/** YouTube's rules for as long as a login exists: confirm it, refresh what is stored, and forget what can't be confirmed. */
import { describe, expect, it } from 'vitest';
import { getNetworkConnection, listChannels, saveConnection } from '../src/networks/store.js';
import { DAY, HOUR, json, startTern, type NetHandler } from './support.js';

async function open() {
  const google = {
    calls: [] as string[],
    /** What the channel looks like by now. Undefined: this Google account has none. */
    channel: { id: 'UCone', snippet: { title: 'New name', customUrl: '@new' }, statistics: { subscriberCount: '12' }, contentDetails: { relatedPlaylists: { uploads: 'UUone' } } } as Record<string, unknown> | undefined,
    videos: ['vid-old'],
    refused: false,
    broken: undefined as (() => Response) | undefined,
  };
  const net: NetHandler = async (url, init) => {
    const form = new URLSearchParams(String(init.body ?? ''));
    if (url.host + url.pathname === 'oauth2.googleapis.com/token') {
      google.calls.push('token');
      return google.refused ? json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400) : json({ access_token: `fresh-${form.get('refresh_token')}`, expires_in: 3599 });
    }
    if (url.host !== 'www.googleapis.com' || init.method === 'POST') throw new Error(`unexpected call: ${url}`);
    const token = new Headers(init.headers).get('authorization')!.replace('Bearer ', '');
    google.calls.push(`${url.pathname.split('/').at(-1)} ${url.searchParams.get('part')} ${url.searchParams.get('id') ?? 'mine'} ${token}`);
    if (google.broken) return google.broken();
    if (url.pathname.endsWith('/channels')) return json({ items: google.channel ? [google.channel] : [] });
    return json({ items: url.searchParams.get('id')!.split(',').filter((id) => google.videos.includes(id)).map((id) => ({ id })) });
  };
  const lines: string[] = [];
  const t = await startTern({ net, log: { debug() {}, info() {}, warn: (m: string) => void lines.push(m), error: (m: string) => void lines.push(m) }, env: { GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' } });
  const { db } = t.ctx;
  const connect = (workspaceId: string, id = 'UCone') =>
    saveConnection(db, t.ctx.keys, {
      workspaceId, userId: t.owner.id, network: 'youtube',
      tokens: { accessToken: 'at', expiresAt: Date.now() + HOUR, refreshToken: `rt-${id}`, refreshExpiresAt: null, scopes: [] },
      found: { account: { id, name: 'Old name' }, channels: [{ id, name: 'Old name', handle: 'old', followers: 7, data: { uploads: 'UUone' } }] },
    });
  const scheduler = t.tern.scheduler as unknown as { lastCleanup: number; runningSince: number };
  return {
    ...t, db, google, lines, connect,
    /** Moves the last answer from YouTube into the past. */
    confirmed: (days: number, id = 'UCone') => db.run('UPDATE channels SET checked_at = ?, updated_at = ? WHERE external_id = ?', Date.now() - days * DAY, Date.now() - days * DAY, id),
    hourly: async (runningDays = 0) => {
      scheduler.lastCleanup = 0;
      scheduler.runningSince = Date.now() - runningDays * DAY;
      google.calls.length = 0;
      await t.tern.scheduler.tick();
      return google.calls;
    },
    video: (id: string, ageDays: number, o: { ws?: string; video?: string; note?: string } = {}) => {
      const at = Date.now() - ageDays * DAY;
      const results = [{ stepId: 's', op: 'youtube_upload_video', accountId: 'UCone', status: 'published', postId: o.video ?? id, permalink: `https://www.youtube.com/watch?v=${o.video ?? id}`, timestamp: '2026-12-01', ...(o.note ? { note: o.note } : {}) }];
      const steps = [{ id: 's', op: 'youtube_upload_video', args: { channelId: 'UCone', mediaId: 'med_1', title: 'T', madeForKids: false } }];
      db.run(
        `INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, result, finished_at, created_at, updated_at) VALUES (?, ?, 'youtube', ?, 'Sum', ?, 'UTC', 'published', 'plan', ?, ?, 1, ?)`,
        `plan_${id}`, o.ws ?? t.a, JSON.stringify(steps), at, JSON.stringify(results), at, at,
      );
      db.audit(o.ws ?? t.a, t.owner.id, 'plan.published', { planId: `plan_${id}`, results });
    },
    result: (id: string) => JSON.parse(db.get<{ result: string }>('SELECT result FROM plans WHERE id = ?', `plan_${id}`)!.result)[0],
    logged: (id: string) => JSON.parse(db.get<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'plan.published' AND json_extract(detail, '$.planId') = ?", `plan_${id}`)!.detail).results[0],
  };
}

describe('a YouTube login that works', () => {
  it('is confirmed once a day, and everything stored about the channel is replaced', async () => {
    const t = await open();
    const id = t.connect(t.a);
    expect(await t.hourly()).toEqual([]);
    t.confirmed(0.9);
    expect(await t.hourly()).toEqual([]);
    t.confirmed(1.1);
    expect(await t.hourly()).toEqual(['channels snippet,statistics,contentDetails mine at']);
    const [c] = listChannels(t.db, t.a);
    expect(c).toMatchObject({ name: 'New name', handle: 'new', followers: 12, data: { uploads: 'UUone' }, url: 'https://www.youtube.com/channel/UCone' });
    expect(Date.now() - c!.checkedAt).toBeLessThan(10_000);
    expect(getNetworkConnection(t.db, id)).toMatchObject({ name: 'New name', status: 'connected' });
    expect(await t.hourly()).toEqual([]);
    // The number of subscribers is hidden now, so the old one has to go.
    t.google.channel = { id: 'UCone', snippet: { title: 'New name' }, statistics: { hiddenSubscriberCount: true, subscriberCount: '12' } };
    t.confirmed(2);
    await t.hourly();
    expect(listChannels(t.db, t.a)[0]).toMatchObject({ followers: null, handle: null });
  });

  it('keeps the links to videos that still exist, and forgets the others', async () => {
    const t = await open();
    t.connect(t.a);
    t.connect(t.b);
    t.video('vid-old', 3);
    t.video('vid-gone', 3, { note: 'YouTube has the video and is still processing it.' });
    // YouTube can need a moment before it lists a new video.
    t.video('vid-new', 0.5);
    t.video('elsewhere', 3, { ws: t.b, video: 'vid-gone' });
    const [old, fresh, elsewhere] = [t.result('vid-old'), t.result('vid-new'), t.result('elsewhere')];
    t.db.run('UPDATE channels SET checked_at = 0 WHERE workspace_id = ?', t.a);
    expect(await t.hourly()).toEqual(['channels snippet,statistics,contentDetails mine at', 'videos id vid-old,vid-gone at']);
    expect([t.result('vid-old'), t.result('vid-new'), t.result('elsewhere')]).toEqual([old, fresh, elsewhere]);
    const gone = { stepId: 's', op: 'youtube_upload_video', accountId: 'UCone', status: 'published', timestamp: '2026-12-01', note: 'YouTube has the video and is still processing it.\nThe video is no longer on YouTube.' };
    expect([t.result('vid-gone'), t.logged('vid-gone'), t.logged('vid-old')]).toEqual([gone, gone, old]);
    const cookie = await t.login();
    for (const [lang, words] of [['en', 'The video is no longer on YouTube.'], ['de', 'Das Video ist nicht mehr auf YouTube.'], ['pl', 'Tego filmu nie ma już na YouTube.']] as const) {
      const html = await (await fetch(`${t.base}/app/plans/plan_vid-gone`, { headers: { cookie, 'accept-language': lang } })).text();
      expect([lang, html.includes(words), html.includes('watch?v=')]).toEqual([lang, true, false]);
    }
    // It is not asked about again.
    t.db.run('UPDATE channels SET checked_at = 0 WHERE workspace_id = ?', t.a);
    expect((await t.hourly())[1]).toBe('videos id vid-old at');
  });

  it('asks about no more than 50 videos at a time', async () => {
    const t = await open();
    t.connect(t.a);
    t.google.videos = Array.from({ length: 51 }, (_, i) => `v${i}`);
    for (const v of t.google.videos) t.video(v, 3);
    t.confirmed(2);
    expect((await t.hourly()).map((c) => c.split(' ')[2]!.split(',').length)).toEqual([1, 50, 1]);
    expect(t.db.get("SELECT COUNT(*) AS n FROM plans WHERE result LIKE '%no longer%'")).toEqual({ n: 0 });
  });

  it('forgets the ids of comments after four weeks', async () => {
    const t = await open();
    t.connect(t.a);
    for (const days of [27, 29]) {
      t.db.audit(t.a, t.owner.id, 'youtube.reply', { account: 'UCone', commentId: `Ugx${days}`, replyId: 'r' });
      t.db.run('UPDATE audit_log SET created_at = ? WHERE id = last_insert_rowid()', Date.now() - days * DAY);
    }
    t.db.audit(t.a, t.owner.id, 'x.reply', { commentId: 'not-youtube' });
    t.db.run('UPDATE audit_log SET created_at = 1 WHERE id = last_insert_rowid()');
    await t.hourly();
    expect(t.db.all("SELECT detail FROM audit_log WHERE action LIKE '%.reply' ORDER BY id").map((r: any) => JSON.parse(r.detail))).toEqual([{ account: 'UCone', commentId: 'Ugx27', replyId: 'r' }, { account: 'UCone' }, { commentId: 'not-youtube' }]);
  });
});

describe('a YouTube login that stopped working', () => {
  it('is noticed within a day, announced, and forgotten after four weeks', async () => {
    const t = await open();
    const id = t.connect(t.a);
    t.video('vid-old', 3);
    t.google.refused = true;
    // The access token is over, so Google is asked for a new one.
    t.db.run('UPDATE connections SET token_expires_at = 1');
    t.confirmed(2);
    expect(await t.hourly()).toEqual(['token']);
    expect(getNetworkConnection(t.db, id)!.status).toBe('needs_reconnect');
    // It isn't asked about again until somebody reconnects it.
    t.lines.length = 0;
    expect([await t.hourly(), t.lines]).toEqual([[], []]);
    const cookie = await t.login();
    for (const [lang, words] of [['en', 'If nobody reconnects it by '], ['de', 'Wenn sie bis zum '], ['pl', 'Jeśli do ']] as const) {
      const html = await (await fetch(`${t.base}/app/w/${t.a}`, { headers: { cookie, 'accept-language': lang } })).text();
      expect([lang, html.includes(words)]).toEqual([lang, true]);
      expect(html.slice(html.indexOf(words) + words.length, html.indexOf(words) + words.length + 40)).toContain(String(new Date(Date.now() + 26 * DAY).getFullYear()));
    }
    t.confirmed(27.9);
    await t.hourly();
    expect(getNetworkConnection(t.db, id)).toBeDefined();
    t.confirmed(28.1);
    expect(await t.hourly()).toEqual([]);
    expect([getNetworkConnection(t.db, id), listChannels(t.db, t.a)]).toEqual([undefined, []]);
    expect([t.result('vid-old').permalink, t.logged('vid-old').accountId, t.result('vid-old').status]).toEqual([undefined, undefined, 'published']);
    expect(t.db.all("SELECT workspace_id, user_id, detail FROM audit_log WHERE action = 'network.disconnect'")).toEqual([{ workspace_id: t.a, user_id: null, detail: JSON.stringify({ connectionId: id, network: 'youtube', expired: true }) }]);
    // There is nothing left that could be withdrawn.
    expect(t.db.all('SELECT * FROM revocations')).toEqual([]);
  });

  it('is also one without its channel', async () => {
    const t = await open();
    const id = t.connect(t.a);
    t.google.channel = undefined;
    t.confirmed(2);
    await t.hourly();
    expect(getNetworkConnection(t.db, id)).toMatchObject({ status: 'needs_reconnect', statusDetail: 'the channel no longer exists or belongs to another Google account' });
    const cookie = await t.login();
    for (const [lang, words] of [['en', 'the channel no longer exists'], ['de', 'den Kanal gibt es nicht mehr'], ['pl', 'kanał już nie istnieje']] as const) {
      expect(await (await fetch(`${t.base}/app/w/${t.a}`, { headers: { cookie, 'accept-language': lang } })).text()).toContain(words);
    }
  });

  it('is not one that only could not be reached', async () => {
    const t = await open();
    const id = t.connect(t.a);
    t.google.broken = () => json({ error: { code: 403, message: 'not enabled', errors: [{ reason: 'accessNotConfigured' }] } }, 403);
    t.confirmed(40);
    // The server was off for a long time, and Google does not answer properly right after the start.
    await t.hourly(0.5);
    expect(getNetworkConnection(t.db, id)!.status).toBe('connected');
    t.google.broken = undefined;
    await t.hourly(0.6);
    expect(listChannels(t.db, t.a)[0]!.name).toBe('New name');
    // If that doesn't get better, the rule about 30 days counts.
    t.google.broken = () => json({ error: { code: 403, message: 'not enabled', errors: [{ reason: 'accessNotConfigured' }] } }, 403);
    t.confirmed(27);
    await t.hourly(30);
    expect(getNetworkConnection(t.db, id)).toBeDefined();
    t.confirmed(29);
    await t.hourly(30);
    expect(getNetworkConnection(t.db, id)).toBeUndefined();
  });

  it('does not use up what is left when the daily quota is gone', async () => {
    const t = await open();
    t.connect(t.a);
    t.connect(t.b, 'UCtwo');
    t.google.broken = () => json({ error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded' }] } }, 403);
    t.confirmed(2);
    t.confirmed(3, 'UCtwo');
    expect(await t.hourly()).toHaveLength(1);
    t.google.broken = () => json({ error: { code: 403, message: 'no', errors: [{ reason: 'forbidden' }] } }, 403);
    expect(await t.hourly()).toHaveLength(2);
    expect(t.lines.filter((l) => l === 'YouTube channel not refreshed')).toHaveLength(3);
  });

  it('counts from the last answer again once it is reconnected', async () => {
    const t = await open();
    const id = t.connect(t.a);
    t.db.run("UPDATE connections SET status = 'needs_reconnect'");
    t.confirmed(27);
    expect(t.connect(t.a)).toBe(id);
    expect(Date.now() - listChannels(t.db, t.a)[0]!.checkedAt).toBeLessThan(10_000);
  });
});

/** The weekly report by email. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Extension } from '../src/extension.js';
import { letterHtml, letterText, type Letter } from '../src/mail.js';
import { chooseEmails, emailChoice } from '../src/notices.js';
import { saveConnection } from '../src/networks/store.js';
import type { LoginId } from '../src/networks/types.js';
import { PlanError } from '../src/plans/common.js';
import { stopUrl } from '../src/report/letter.js';
import type { AccountReport } from '../src/report/numbers.js';
import { lastWeek } from '../src/report/weekly.js';
import { getUserById, removeMembership } from '../src/repo.js';
import { plusDays } from '../src/time.js';
import { DAY, HOUR, IG_A, IG_A2, json, startTern, type NetHandler } from './support.js';

const MINUTE = 60_000;
/** A Wednesday, half past seven. The report is about December 14 to 20, compared with December 7 to 13. */
const NOW = Date.parse('2026-12-23T07:30:00Z');
const [OWNER, MEMBER] = ['owner@example.test', 'member@example.test'];
const setClock = (at: number) => vi.useFakeTimers({ toFake: ['Date'], now: at });
afterEach(() => void vi.useRealTimers());

/** What happened on a day: ten in the week of the report, four in the week before. On other days so much that one day too many shows in every sum. */
const on = (date: string) => (date >= '2026-12-14' && date <= '2026-12-20' ? 10 : date >= '2026-12-07' && date <= '2026-12-13' ? 4 : 5000);
const days = (from: string, until: string) => Array.from({ length: Math.round((Date.parse(until) - Date.parse(from)) / DAY) }, (_, i) => plusDays(from, i));
const dateOf = (seconds: string | undefined) => (seconds ? new Date(Number(seconds) * 1000).toISOString().slice(0, 10) : '');
const sum = (from: string, until: string, by = 1) => days(from, until).reduce((n, d) => n + on(d) * by, 0);
/** Posts on four days. The second is the one that most people saw. */
const POSTS = [['4', '2026-12-21', 9000], ['3', '2026-12-18', 300], ['2', '2026-12-14', 700], ['1', '2026-12-13', 8000]] as const;

function networks() {
  const state = {
    /** Up to which day YouTube and Google have counted. */
    counted: '2026-12-22',
    asked: [] as string[],
    /** Answers first, by a part of the address. */
    instead: {} as Record<string, () => Response>,
  };
  const net: NetHandler = async (url) => {
    const q = Object.fromEntries(url.searchParams);
    const at = `${url.hostname}${url.pathname}`;
    state.asked.push(at);
    for (const [part, answer] of Object.entries(state.instead)) if (at.includes(part)) return answer();
    if (at.endsWith('/threads_insights')) {
      if (q['metric'] === 'followers_count') return json({ data: [{ name: 'followers_count', total_value: { value: 410 } }] });
      const [from, until] = [dateOf(q['since']), dateOf(q['until'])];
      return json({ data: q['metric']!.split(',').map((name) => (name === 'views' ? { name, values: days(from, until).map((d) => ({ value: on(d), end_time: `${plusDays(d, 1)}T08:00:00+0000` })) } : name === 'clicks' ? { name, link_total_values: [] } : { name, total_value: { value: sum(from, until) } })) });
    }
    if (at.endsWith('/threads')) return json({ data: POSTS.map(([id, d]) => ({ id: `6${id}`, text: `Thread ${id}`, permalink: `https://www.threads.com/t/${id}`, timestamp: `${d}T10:00:00+0000`, media_type: 'TEXT_POST' })) });
    if (/\/6\d\/insights$/.test(at)) return json({ data: [{ name: 'views', values: [{ value: POSTS.find(([id]) => at.includes(`/6${id}/`))![2] }] }] });
    if (at.endsWith('/v2/user/info/')) return json({ data: { user: { display_name: 'Coach', username: 'coach', follower_count: 5120 } }, error: { code: 'ok' } });
    if (at.endsWith('/v2/video/list/')) return json({ data: { videos: POSTS.map(([id, d, views]) => ({ id, create_time: Date.parse(`${d}T10:00:00Z`) / 1000, share_url: `https://www.tiktok.com/v/${id}`, video_description: `Clip ${id}`, view_count: views })), has_more: false }, error: { code: 'ok' } });
    if (at.endsWith('/v2/reports')) {
      const names = q['metrics']!.split(',');
      if (q['dimensions'] === 'video') return json({ columnHeaders: [{ name: 'video' }, ...names.map((name) => ({ name }))], rows: [['vid-1', ...names.map((n) => (n === 'views' ? sum(q['startDate']!, plusDays(q['endDate']!, 1)) - 1 : 1))]] });
      return json({ columnHeaders: [{ name: 'day' }, ...names.map((name) => ({ name }))], rows: days(q['startDate']!, plusDays(q['endDate']!, 1)).filter((d) => d <= state.counted).map((d) => [d, ...names.map((n) => (n === 'estimatedMinutesWatched' ? on(d) * 3 : on(d)))]) });
    }
    if (at.endsWith('/youtube/v3/channels')) return json({ items: [{ id: 'UC1', snippet: { title: 'Coach TV' }, statistics: { subscriberCount: '321' }, contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] });
    if (at.endsWith('/youtube/v3/playlistItems')) return json({ items: ['vid-1', 'vid-2', 'vid-3', 'vid-4'].map((videoId) => ({ contentDetails: { videoId } })) });
    if (at.endsWith('/youtube/v3/videos')) {
      const video = (id: string, day: string, privacyStatus = 'public') => ({ id, snippet: { title: `Video ${id}`, publishedAt: `${day}T10:00:00Z` }, status: { privacyStatus }, contentDetails: {}, statistics: {} });
      return json({ items: [video('vid-1', '2026-12-15'), video('vid-2', '2026-12-16', 'private'), video('vid-3', '2026-12-12'), video('vid-4', '2026-12-13')].filter((v) => q['id']!.split(',').includes(v.id)) });
    }
    if (at.endsWith(':fetchMultiDailyMetricsTimeSeries')) {
      const part = (p: string) => [q[`dailyRange.${p}.year`], q[`dailyRange.${p}.month`]!.padStart(2, '0'), q[`dailyRange.${p}.day`]!.padStart(2, '0')].join('-');
      const datedValues = days(part('start_date'), plusDays(part('end_date'), 1)).map((d) => ({ date: { year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)), day: Number(d.slice(8)) }, ...(d <= state.counted ? { value: String(on(d)) } : {}) }));
      return json({ multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: url.searchParams.getAll('dailyMetrics').map((dailyMetric) => ({ dailyMetric, timeSeries: { datedValues } })) }] });
    }
    if (at.endsWith('/reviews')) return json({ averageRating: 4.6666, totalReviewCount: 1234, reviews: ['2026-12-20', '2026-12-14', '2026-12-13'].map((d, i) => ({ reviewId: `r${i}`, starRating: 'FIVE', createTime: `${d}T23:00:00Z` })) });
    if (at.includes('linkedin.com/')) {
      const { pathname } = url;
      const [, start, end] = /start:(\d+),end:(\d+)/.exec(decodeURIComponent(url.search)) ?? [];
      const rows = (value: (n: number) => object) => json({ elements: days(dateOf(String(Number(start) / 1000)), dateOf(String(Number(end) / 1000))).map((d) => ({ timeRange: { start: Date.parse(d), end: Date.parse(plusDays(d, 1)) }, ...value(on(d)) })) });
      if (pathname.endsWith('ShareStatistics')) return rows((n) => ({ totalShareStatistics: { impressionCount: n, likeCount: n, commentCount: n, shareCount: n, clickCount: 1000 } }));
      if (pathname.endsWith('FollowerStatistics')) return rows((n) => ({ followerGains: { organicFollowerGain: n, paidFollowerGain: n } }));
      if (pathname.endsWith('PageStatistics')) return rows(() => ({}));
      if (pathname.includes('/networkSizes/')) return json({ firstDegreeSize: 1500 });
      if (pathname.endsWith('/posts')) return json({ elements: POSTS.map(([id, d]) => ({ id: `urn:li:share:${id}`, publishedAt: Date.parse(`${d}T10:00:00Z`) })) });
    }
    throw new Error(`nobody answers at ${at}`);
  };
  return { state, net };
}

/** What Meta says about Instagram account 101 and Page 700. */
function meta({ path, params: p }: { path: string; params: Record<string, string> }): Response | undefined {
  const [from, until] = [dateOf(p['since']), dateOf(p['until'])];
  if (path === `${IG_A}/insights`) {
    if (p['metric'] === 'follower_count') return json({ data: [{ name: 'follower_count', values: days(from, until).map((d) => ({ value: on(d), end_time: `${plusDays(d, 1)}T08:00:00+0000` })) }] });
    return json({ data: p['metric']!.split(',').map((name) => ({ name, total_value: { value: sum(from, until, { views: 100, reach: 50, total_interactions: 1 }[name]) } })) });
  }
  if (path === IG_A) return json({ id: IG_A, username: 'coach', followers_count: 4812 });
  if (path === `${IG_A}/media`) return json({ data: POSTS.map(([id, d]) => ({ id: `8${id}`, caption: `Photo ${id}\n#tennis`, media_type: 'IMAGE', media_product_type: 'FEED', permalink: `https://www.instagram.com/p/${id}/`, timestamp: `${d}T10:00:00+0000` })) });
  const post = /^(?:8|700_)(\d)\/insights$/.exec(path);
  if (post) return json({ data: [{ name: p['metric'], values: [{ value: POSTS.find(([id]) => id === post[1])![2] }] }] });
  if (path === '700/insights') return json({ data: p['metric']!.split(',').map((name) => ({ name, values: days(from, until).map((d) => ({ value: on(d), end_time: `${plusDays(d, 1)}T08:00:00+0000` })) })) });
  if (path === '700') return json({ id: '700', name: 'Tennis Page', followers_count: 260 });
  if (path === '700/published_posts') return json({ data: POSTS.map(([id, d]) => ({ id: `700_${id}`, message: `News ${id}`, permalink_url: `https://www.facebook.com/${id}`, created_time: `${d}T10:00:00+0000` })) });
  return undefined;
}

const CHANNELS: Partial<Record<LoginId, { id: string; name: string; data?: Record<string, unknown> }>> = {
  meta_pages: { id: '700', name: 'Tennis Page' },
  threads: { id: '26', name: 'Coach' },
  tiktok: { id: '-0', name: 'Coach' },
  x: { id: '9', name: 'Coach' },
  youtube: { id: 'UC1', name: 'Coach TV', data: { uploads: 'UU1' } },
  linkedin_pages: { id: '55', name: 'Tennis GmbH' },
  linkedin_profile: { id: 'me', name: 'Eva' },
  gbp: { id: '22', name: 'Tennis Hall', data: { account: 'accounts/11' } },
  wordpress: { id: 'blog', name: 'Blog' },
};

async function open(o: { networks?: LoginId[]; at?: number; since?: number; extensions?: Extension[]; mail?: false } = {}) {
  setClock(o.since ?? NOW - 30 * DAY);
  const nets = networks();
  const sent: Array<Letter & { to: string }> = [];
  const lines: string[] = [];
  const refuse = { mail: undefined as Error | undefined };
  const log = { debug() {}, info() {}, warn: (m: string, d?: object) => void lines.push(`${m} ${JSON.stringify(d ?? {})}`), error: (m: string, d?: object) => void lines.push(`ERROR ${m} ${JSON.stringify(d ?? {})}`) };
  const t = await startTern({
    log, net: nets.net, extensions: o.extensions, env: { SCHEDULER_INTERVAL_MS: '60000' },
    mail: o.mail === false ? undefined : { send: async (to, letter) => { if (refuse.mail) throw refuse.mail; sent.push({ to, ...letter }); } },
  });
  const { db, reports, notices } = t.ctx;
  // Instagram account 102 and the workspace "Brand B" are for others.
  db.run('DELETE FROM meta_connections WHERE id <> ?', `conn_${IG_A}`);
  t.meta.state.override = meta;
  const connect = (network: LoginId) =>
    saveConnection(db, t.ctx.keys, { workspaceId: t.a, userId: t.owner.id, network, tokens: { accessToken: 'at', expiresAt: null, refreshToken: null, refreshExpiresAt: null, scopes: [] }, found: { account: { id: network, name: 'Coach' }, channels: [CHANNELS[network]!] } });
  for (const n of o.networks ?? []) connect(n);
  setClock(o.at ?? NOW);
  const stored = (): AccountReport[] | undefined => {
    const r = db.get<{ data: string }>('SELECT data FROM reports WHERE workspace_id = ?', t.a);
    return r && JSON.parse(r.data);
  };
  /** What the scheduler does, once the emails have waited for long enough. */
  const run = async (at?: number) => {
    if (at !== undefined) setClock(at);
    await reports.run();
    db.run('UPDATE notices SET created_at = created_at - ?', 3 * MINUTE);
    await notices.send();
    return sent.splice(0);
  };
  return { ...t, db, sent, lines, refuse, nets: nets.state, connect, stored, run, zone: (tz: string) => db.run('UPDATE plans SET time_zone = ?', tz) };
}

/** With ordinary spaces: dates and percentages have thin ones and some that don't break. */
const plain = (text: string) => text.replace(/[\u2009\u00a0\u202f]/g, ' ');
const rows = (a: AccountReport | undefined) => Object.fromEntries(a!.rows.map((r) => [r.name, [r.now, r.before]]));

describe('the numbers', () => {
  it('are those of Monday to Sunday and of the week before, for every network that has any', async () => {
    const t = await open({ networks: ['meta_pages', 'threads', 'tiktok', 'x', 'youtube', 'linkedin_pages', 'linkedin_profile', 'gbp', 'wordpress'] });
    await t.ctx.reports.run();
    const found = Object.fromEntries(t.stored()!.map((a) => [a.network, a]));
    // X would charge for them, a personal LinkedIn profile has none, and a website is not a network.
    expect(Object.keys(found).sort()).toEqual(['gbp', 'linkedin_pages', 'meta_ig', 'meta_pages', 'threads', 'tiktok', 'youtube']);
    expect(t.nets.asked.filter((at) => at.includes('api.x.com'))).toEqual([]);
    expect(rows(found['meta_ig'])).toEqual({ views: [7000, 2800], reach: [3500, 1400], interactions: [70, 28], newFollowers: [70, 28], posts: [2, 1] });
    expect(found['meta_ig']).toMatchObject({ name: '@u101', followers: 4812, best: { title: 'Photo 2\n#tennis', href: 'https://www.instagram.com/p/2/', views: 700 } });
    expect(rows(found['meta_pages'])).toEqual({ views: [70, 28], interactions: [70, 28], newFollowers: [70, 28], posts: [2, 1] });
    expect(found['meta_pages']).toMatchObject({ name: 'Tennis Page', followers: 260, best: { title: 'News 2', views: 700 } });
    expect(rows(found['threads'])).toEqual({ views: [70, 28], interactions: [280, 112], posts: [2, 1] });
    expect(found['threads']).toMatchObject({ followers: 410, best: { title: 'Thread 2', href: 'https://www.threads.com/t/2', views: 700 } });
    // TikTok only knows posts, and those of the week before had longer to be seen.
    expect(rows(found['tiktok'])).toEqual({ postViews: [1000, null], posts: [2, 1] });
    expect(found['tiktok']).toMatchObject({ followers: 5120, best: { title: 'Clip 2', views: 700 } });
    // The private video doesn't count.
    expect(rows(found['youtube'])).toEqual({ views: [70, 28], minutesWatched: [210, 84], interactions: [210, 84], newSubscribers: [70, 28], videos: [1, 2] });
    expect(found['youtube']).toMatchObject({ followers: 321, week: { from: '2026-12-14', to: '2026-12-20' }, best: { title: 'Video vid-1', href: 'https://www.youtube.com/watch?v=vid-1', views: 69 } });
    expect(rows(found['linkedin_pages'])).toEqual({ impressions: [70, 28], interactions: [210, 84], newFollowers: [140, 56], posts: [2, 1] });
    expect(found['linkedin_pages']!.followers).toBe(1500);
    expect(rows(found['gbp'])).toEqual({ views: [280, 112], websiteClicks: [70, 28], calls: [70, 28], directions: [70, 28], newReviews: [2, 1] });
    expect(found['gbp']!.rating).toEqual({ stars: 4.6666, count: 1234 });
    // The website shows the new number too.
    expect(t.db.get('SELECT followers_count AS n FROM ig_accounts WHERE ig_user_id = ?', IG_A)).toEqual({ n: 4812 });
    expect(t.lines).toEqual([]);
  });

  it('are of the last seven days that YouTube and Google have counted, if they are late', async () => {
    const t = await open({ networks: ['youtube', 'gbp'] });
    t.nets.counted = '2026-12-18';
    const [mail] = await t.run();
    const [, youtube, google] = mail!.items!;
    // Four days of ten and three of four, against seven of four.
    for (const [item, label] of [[youtube, 'Views'], [google, 'Calls']] as const) {
      expect(plain(item!.text)).toContain('Numbers for December 12 – 18, 2026, because this network takes longer to count');
      expect(item!.rows!.find((r) => r.label === label)).toEqual({ label, value: '58', note: expect.stringMatching(/^\+|^-/) });
    }
    expect(mail!.items![0]!.text).toBe('4,812 followers');
  });

  it('stay with the week if YouTube has none for longer than it can be late', async () => {
    const t = await open({ networks: ['youtube'] });
    t.nets.counted = '2026-12-15';
    const [mail] = await t.run();
    expect(mail!.items![1]!.text).toBe('321 subscribers');
    expect(mail!.items![1]!.rows![0]).toEqual({ label: 'Views', value: '20', note: '-29%' });
  });

  it('do without what a network refuses to tell', async () => {
    const t = await open({ networks: ['meta_pages', 'threads', 'tiktok', 'youtube', 'linkedin_pages', 'gbp'] });
    t.meta.state.override = (call) => (/\/media$|published_posts$|^700$/.test(call.path) || call.params['metric'] === 'follower_count' ? json({ error: { message: 'not for you', code: 100 } }, 400) : meta(call));
    const no = () => json({ error: { message: 'no', code: 100, errors: [{ reason: 'no' }] } }, 400);
    t.nets.instead = { '/62/insights': no, '/63/insights': no, '/user/info': no, '/youtube/v3/': no, '/rest/posts': no, '/reviews': no };
    await t.ctx.reports.run();
    const found = Object.fromEntries(t.stored()!.map((a) => [a.network, a]));
    expect(Object.values(found).filter((a) => a.problem)).toEqual([]);
    expect(rows(found['meta_ig'])).toEqual({ views: [7000, 2800], reach: [3500, 1400], interactions: [70, 28] });
    expect(rows(found['meta_pages'])).toEqual({ views: [70, 28], interactions: [70, 28], newFollowers: [70, 28] });
    expect(Object.keys(rows(found['youtube']))).toEqual(['views', 'minutesWatched', 'interactions', 'newSubscribers']);
    expect(Object.keys(rows(found['linkedin_pages']))).toEqual(['impressions', 'interactions', 'newFollowers']);
    expect(Object.keys(rows(found['gbp']))).toEqual(['views', 'websiteClicks', 'calls', 'directions']);
    expect(rows(found['tiktok'])).toEqual({ postViews: [1000, null], posts: [2, 1] });
    expect(found['threads']).toMatchObject({ rows: [{ name: 'views' }, { name: 'interactions' }, { name: 'posts', now: 2, before: 1 }] });
    expect(found['threads']!.best).toBeUndefined();
  });
});

describe('when it goes out', () => {
  it('is Wednesday morning at seven, in the time zone that the team plans in', async () => {
    const at = (now: string, zone: string) => {
      const { due, ...week } = lastWeek(Date.parse(now), zone);
      return [week.from, week.to, new Date(due).toISOString()];
    };
    const [older, newer] = [['2026-12-07', '2026-12-13'], ['2026-12-14', '2026-12-20']];
    expect(at('2026-12-23T06:59:59Z', 'UTC')).toEqual([...older, '2026-12-16T07:00:00.000Z']);
    expect(at('2026-12-23T07:00:00Z', 'UTC')).toEqual([...newer, '2026-12-23T07:00:00.000Z']);
    expect(at('2026-12-23T06:00:00Z', 'Europe/Berlin')).toEqual([...newer, '2026-12-23T06:00:00.000Z']);
    expect(at('2026-12-23T14:59:00Z', 'America/Los_Angeles')).toEqual([...older, '2026-12-16T15:00:00.000Z']);
    // Already Wednesday in Auckland.
    expect(at('2026-12-22T18:00:00Z', 'Pacific/Auckland')).toEqual([...newer, '2026-12-22T18:00:00.000Z']);
    for (const day of ['2026-12-24', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29']) expect(at(`${day}T12:00:00Z`, 'UTC').slice(0, 2)).toEqual(newer);
    // The clocks went forward on the Sunday before.
    expect(at('2026-03-31T12:00:00Z', 'Europe/Berlin')).toEqual(['2026-03-16', '2026-03-22', '2026-03-25T06:00:00.000Z']);
    expect(at('2026-04-01T05:00:00Z', 'Europe/Berlin')).toEqual(['2026-03-23', '2026-03-29', '2026-04-01T05:00:00.000Z']);
  });

  it('is once a week, and not if the server was off for too long', async () => {
    const t = await open({ at: NOW - HOUR });
    expect(await t.run()).toEqual([]);
    expect(t.meta.state.calls).toEqual([]);
    expect((await t.run(NOW)).map((m) => m.to).sort()).toEqual([MEMBER, OWNER]);
    t.meta.state.calls.length = 0;
    for (const later of [HOUR, DAY, 6 * DAY]) expect(await t.run(NOW + later)).toEqual([]);
    expect(t.meta.state.calls).toEqual([]);
    const [next] = await t.run(NOW + 7 * DAY);
    expect(plain(next!.paragraphs[0]!)).toBe('December 21 – 27, 2026, compared with the week before.');
    // Back on Friday morning is too late, on Thursday night it isn't.
    expect(await t.run(NOW + 16 * DAY)).toEqual([]);
    expect(await t.run(NOW + 23 * DAY - 2 * HOUR)).toHaveLength(2);
  });

  it('follows the time zone of the team', async () => {
    const t = await open({ at: NOW - 90 * MINUTE });
    expect(await t.run()).toEqual([]);
    await t.plan((await t.image()).id);
    t.zone('Europe/Berlin');
    expect(await t.run()).toHaveLength(2);
  });

  it('waits a week with an account that was connected after seven', async () => {
    const t = await open({ since: NOW - 10 * MINUTE });
    expect(await t.run()).toEqual([]);
    expect(t.meta.state.calls).toEqual([]);
    expect(await t.run(NOW + 7 * DAY)).toHaveLength(2);
  });

  it('is asked for again every hour while a network is out of order, but only until ten', async () => {
    const t = await open({ networks: ['threads', 'meta_pages'] });
    t.nets.instead = { 'graph.threads.com': () => json({ error: { message: 'Please try again later', code: 2 } }, 500) };
    expect(await t.run()).toEqual([]);
    expect(await t.run(NOW + 2 * HOUR)).toEqual([]);
    t.nets.instead = {};
    const [good] = await t.run(NOW + 2 * HOUR + MINUTE);
    expect(good!.items!.map((i) => [i.title, i.rows?.length])).toEqual([['Instagram: @u101', 5], ['Facebook: Tennis Page', 4], ['Threads: Coach', 3]]);

    t.meta.state.override = (call) => (call.path.startsWith('700') ? json({ error: { message: 'Too many calls', code: 32 } }, 400) : meta(call));
    expect(await t.run(NOW + 7 * DAY)).toEqual([]);
    const [late] = await t.run(NOW + 7 * DAY + 3 * HOUR);
    expect(late!.items![1]).toEqual({ title: 'Facebook: Tennis Page', text: 'The network gave no numbers this time.' });
    expect(late!.items![2]!.rows).toHaveLength(3);
  });

  it('does not wait for a network that refuses for good, and says when a login has to be renewed', async () => {
    const t = await open({ networks: ['threads', 'meta_pages'] });
    t.nets.instead = { 'graph.threads.com': () => json({ error: { message: 'not for you', code: 10 } }, 400) };
    t.meta.state.override = (call) => (call.path.startsWith('700') ? json({ error: { message: 'Session expired', code: 190 } }, 400) : meta(call));
    const mails = await t.run();
    const report = mails.find((m) => m.subject.startsWith('Weekly report'))!;
    const login = 'This login no longer works, so there are no numbers. An owner can connect it again in the workspace.';
    expect(report.items!.slice(1)).toEqual([{ title: 'Facebook: Tennis Page', text: login }, { title: 'Threads: Coach', text: 'The network gave no numbers this time.' }]);
    // The next time it is known already, so nobody asks.
    t.meta.state.calls.length = 0;
    const [next] = await t.run(NOW + 7 * DAY);
    expect(next!.items![1]!.text).toBe(login);
    expect(t.meta.state.calls.filter((c) => c.path.startsWith('700'))).toEqual([]);
  });

  it('notes a broken Instagram login like every other use of it', async () => {
    const t = await open();
    t.meta.state.override = () => json({ error: { message: 'Session expired', code: 190 } }, 400);
    // Nothing but a broken login is no news: the email about that says it already.
    expect((await t.run()).map((m) => [m.to, m.subject])).toEqual([[OWNER, 'Instagram has to be connected again']]);
    expect(t.db.get('SELECT status FROM meta_connections')).toEqual({ status: 'needs_reconnect' });
  });
});

describe('who gets it', () => {
  it('is everybody in the workspace who wants it, in their language', async () => {
    const t = await open();
    t.db.run("UPDATE users SET lang = 'pl' WHERE id = ?", t.member.id);
    const mails = await t.run();
    expect(mails.map((m) => [m.to, m.lang, m.subject]).sort()).toEqual([[MEMBER, 'pl', 'Raport tygodniowy: Brand A'], [OWNER, 'en', 'Weekly report: Brand A']]);
    // The numbers are gone with the last email.
    expect(t.stored()).toBeDefined();
    await t.run();
    expect(t.stored()).toBeUndefined();

    chooseEmails(t.ctx, t.member.id, { posts: true, logins: true, report: false });
    expect((await t.run(NOW + 7 * DAY)).map((m) => m.to)).toEqual([OWNER]);
    // If nobody wants it, no network is asked.
    chooseEmails(t.ctx, t.owner.id, { posts: true, logins: true, report: false });
    t.meta.state.calls.length = 0;
    expect(await t.run(NOW + 14 * DAY)).toEqual([]);
    expect(t.meta.state.calls).toEqual([]);
  });

  it('is not whoever has left or changed their mind before it went out', async () => {
    const t = await open({ networks: ['threads'] });
    await t.ctx.reports.run();
    expect(t.stored()).toHaveLength(2);
    removeMembership(t.db, t.a, t.member.id);
    // An account that was disconnected meanwhile is left out.
    t.db.run('DELETE FROM connections');
    const mails = await t.run();
    expect(mails.map((m) => [m.to, m.items!.map((i) => i.title)])).toEqual([[OWNER, ['Instagram: @u101']]]);

    setClock(NOW + 7 * DAY);
    await t.ctx.reports.run();
    chooseEmails(t.ctx, t.owner.id, { posts: true, logins: true, report: false });
    expect(await t.run()).toEqual([]);

    // And without any account there is nothing to report.
    chooseEmails(t.ctx, t.owner.id, { posts: true, logins: true, report: true });
    setClock(NOW + 14 * DAY);
    await t.ctx.reports.run();
    t.db.run('DELETE FROM meta_connections');
    expect(await t.run()).toEqual([]);
  });

  it('is nobody if nothing happened and nothing is planned', async () => {
    const t = await open();
    t.meta.state.override = (call) => (call.path === IG_A ? json({ id: IG_A, followers_count: 12 }) : json({ data: [] }));
    expect(await t.run()).toEqual([]);
    expect(await t.run()).toEqual([]);
    // A post that is planned is worth an email.
    await t.plan((await t.image()).id, { dueInMs: 2 * DAY, approve: false });
    t.db.run('UPDATE notices SET created_at = 0');
    const mails = (await t.run(NOW + 7 * DAY)).filter((m) => m.subject.startsWith('Weekly'));
    expect(mails).toEqual([]);
    t.db.run('UPDATE plans SET publish_at = ?', Date.now() + DAY);
    t.db.run('UPDATE workspaces SET reported_week = NULL');
    expect((await t.run()).filter((m) => m.subject.startsWith('Weekly')).map((m) => m.closing![0])).toEqual(Array(2).fill('One post is planned for the next seven days. It is waiting for approval.'));
  });

  it('is decided by extensions too', async () => {
    const asked: string[] = [];
    let error: Error | undefined = new PlanError('plan_needed', 'Your plan has ended.');
    const t = await open({ extensions: [{ name: 'plans', beforeReport: (workspaceId) => { asked.push(workspaceId); if (error) throw error; } }] });
    expect(await t.run()).toEqual([]);
    expect([asked, t.meta.state.calls, t.lines]).toEqual([[t.a], [], []]);
    // Not a refusal but a mistake: nobody gets an email, and it is in the log.
    error = new Error('oops');
    expect(await t.run()).toEqual([]);
    expect(t.lines).toEqual([expect.stringMatching(/^ERROR weekly report not made .*oops/)]);
    // Whoever takes a plan the same day gets the report.
    error = undefined;
    expect(await t.run(NOW + 4 * HOUR)).toHaveLength(2);

    const owners = await open({ extensions: [{ name: 'blocks', mayEmail: (userId, { db }) => getUserById(db, userId)!.email === OWNER }] });
    expect((await owners.run()).map((m) => m.to)).toEqual([OWNER]);
  });

  it('is nobody without a mail server', async () => {
    const t = await open({ mail: false });
    await t.ctx.reports.run();
    expect([t.stored(), t.meta.state.calls]).toEqual([undefined, []]);
    expect((await t.open(`/app/w/${t.a}`, await t.login())).html).not.toContain('Weekly report');
  });
});

describe('the email', () => {
  it('has the numbers, what changed, the best post, what is planned and a way out', async () => {
    const t = await open({ networks: ['youtube', 'gbp'] });
    const id = (await t.image()).id;
    for (const [day, approve] of [[1, true], [6, false], [8, false], [-1, false]] as const) await t.plan(id, { dueInMs: day * DAY, approve });
    t.db.run("UPDATE users SET lang = 'en'");
    const mails = await t.run();
    const mail = mails.find((m) => m.to === OWNER && m.subject.startsWith('Weekly'))!;
    expect(plain(mail.paragraphs.join())).toBe('December 14 – 20, 2026, compared with the week before.');
    expect(mail.items![0]).toEqual({
      title: 'Instagram: @u101',
      text: '4,812 followers',
      rows: [
        { label: 'Views', value: '7,000', note: '+150%' },
        { label: 'Reach', value: '3,500', note: '+150%' },
        { label: 'Interactions', value: '70', note: '+150%' },
        { label: 'New followers', value: '70', note: '+150%' },
        // Of so few, a percentage would only sound like much.
        { label: 'Posts published', value: '2', note: 'before: 1' },
      ],
      link: { before: 'Most views (700):', label: 'Photo 2 #tennis', href: 'https://www.instagram.com/p/2/' },
    });
    expect(mail.items![2]!.text).toBe('4.7 stars from 1,234 reviews');
    expect(mail.closing).toEqual(['2 posts are planned for the next seven days. One of them is waiting for approval.', expect.stringContaining('Ask Claude')]);
    expect(mail.button).toEqual({ label: 'Open the calendar', href: `${t.base}/app/w/${t.a}/calendar` });
    expect(mail.stop).toEqual({ label: 'Switch off the weekly report', href: stopUrl(t.ctx, t.owner.id) });

    const text = plain(letterText(mail, t.base));
    expect(text).toContain('- Instagram: @u101\n  4,812 followers\n  Views: 7,000 (+150%)\n');
    expect(text).toContain('  Posts published: 2 (before: 1)\n  Most views (700): Photo 2 #tennis\n  https://www.instagram.com/p/2/\n\n');
    expect(text.indexOf('2 posts are planned')).toBeGreaterThan(text.indexOf('YouTube: Coach TV'));
    expect(text).toContain(`Switch off the weekly report:\n${mail.stop!.href}\n`);
    const page = letterHtml(mail, t.base);
    // As text, the long address would make the email wider than a phone.
    expect(page.replace(/<[^>]+>/g, ' ')).not.toContain('/emails/report/off');
    expect(page).toMatch(/<th scope="row"[^>]*>Views<\/th><td[^>]*>7,000<\/td><td[^>]*>\+150%<\/td>/);
    expect(page).toMatch(/Most views \(700\): <a href="https:\/\/www\.instagram\.com\/p\/2\/"[^>]*>Photo 2 #tennis<\/a>/);
  });

  it('keeps what people wrote harmless, and copes with posts that have no text or no link', async () => {
    const t = await open();
    t.meta.state.override = (call) => (call.path === `${IG_A}/media` ? json({ data: [{ id: '82', caption: '<b>Sale</b> & more '.repeat(10), media_type: 'IMAGE', media_product_type: 'FEED', timestamp: '2026-12-14T10:00:00+0000' }] }) : meta(call));
    const [long] = await t.run();
    expect(long!.items![0]!.link!.label).toBe(`${Array(4).fill('<b>Sale</b> & more').join(' ')} ...`);
    expect(letterHtml(long!, t.base)).toContain('Most views (700): &lt;b&gt;Sale&lt;/b&gt; &amp; more');
    expect(letterText(long!, t.base)).toMatch(/Most views \(700\): <b>Sale.*\n\n/);
    const caption = '\u{1F3BE}'.repeat(100);
    t.meta.state.override = (call) => (call.path === `${IG_A}/media` ? json({ data: [{ id: '82', caption, media_type: 'IMAGE', media_product_type: 'FEED', timestamp: '2026-12-21T10:00:00+0000' }] }) : meta(call));
    const [emoji] = await t.run(NOW + 7 * DAY);
    expect(emoji!.items![0]!.link!.label).toBe(`${'\u{1F3BE}'.repeat(77)} ...`);
    t.meta.state.override = (call) => (call.path === `${IG_A}/media` ? json({ data: [{ id: '82', caption: ' \n ', media_type: 'IMAGE', media_product_type: 'FEED', timestamp: '2026-12-28T10:00:00+0000' }] }) : meta(call));
    const [empty] = await t.run(NOW + 14 * DAY);
    expect(empty!.items![0]!.link!.label).toBe('a post without text');
  });

  it('counts down as well as up, and says nothing about what stayed the same', async () => {
    const t = await open();
    const said = async (now: number, before: number) => {
      t.meta.state.override = (call) => (call.path === `${IG_A}/insights` && call.params['metric'] !== 'follower_count' ? json({ data: [{ name: 'views', total_value: { value: dateOf(call.params['until']) === '2026-12-21' ? now : before } }] }) : call.path === IG_A ? meta(call) : json({ data: [] }));
      t.db.run('UPDATE workspaces SET reported_week = NULL');
      (t.ctx.notices as unknown as { next: Map<string, unknown> }).next.clear();
      const [mail] = await t.run();
      return mail!.items![0]!.rows![0]!.note;
    };
    expect([await said(50, 100), await said(100, 100), await said(5, 20), await said(5, 19), await said(5, 0), await said(0, 7)]).toEqual(['-50%', '0%', '-75%', 'before: 19', 'before: 0', 'before: 7']);
  });

  it('stays until the mail server takes it, and is not repeated', async () => {
    const t = await open();
    t.refuse.mail = new Error('greylisted');
    expect(await t.run()).toEqual([]);
    expect(t.stored()).toBeDefined();
    t.refuse.mail = undefined;
    // The next hour doesn't throw the numbers away, and doesn't read them again.
    t.meta.state.calls.length = 0;
    expect(await t.run(NOW + HOUR)).toHaveLength(2);
    expect(t.meta.state.calls).toEqual([]);
    expect(await t.run(NOW + 2 * HOUR)).toEqual([]);
  });
});

describe('switching it off', () => {
  it('is a tick in the account', async () => {
    const t = await open();
    const cookie = await t.login();
    const { html, _csrf } = await t.open('/account', cookie);
    expect(html).toContain('<input type="checkbox" name="report" value="1" checked>');
    await t.post('/account/emails', { _csrf, posts: '1', logins: '1' }, cookie);
    expect(emailChoice(t.ctx, t.owner.id)).toEqual({ posts: true, logins: true, report: false });
    await t.post('/account/emails', { _csrf, report: '1' }, cookie);
    expect(emailChoice(t.ctx, t.owner.id)).toEqual({ posts: false, logins: false, report: true });
  });

  it('works from the email without signing in, but not by only opening the link', async () => {
    const t = await open();
    const link = stopUrl(t.ctx, t.owner.id);
    const page = await fetch(link);
    const html = await page.text();
    expect([page.status, emailChoice(t.ctx, t.owner.id).report]).toEqual([200, true]);
    const action = /<form method="post" action="([^"]+)"/.exec(html)![1]!.replaceAll('&amp;', '&');
    expect(`${t.base}${action}`).toBe(link);
    // What mail programs send when somebody uses their own button.
    const done = await fetch(link, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    expect([done.status, await done.text()]).toEqual([200, expect.stringContaining('The weekly report is off')]);
    expect([emailChoice(t.ctx, t.owner.id), emailChoice(t.ctx, t.member.id).report]).toEqual([{ posts: true, logins: true, report: false }, true]);
  });

  it('needs the key of that person', async () => {
    const t = await open();
    const key = new URL(stopUrl(t.ctx, t.owner.id)).searchParams.get('key')!;
    const gone = stopUrl(t.ctx, 'usr_gone');
    for (const url of [`${t.base}/emails/report/off`, `${t.base}/emails/report/off?user=${t.member.id}&key=${key}`, `${t.base}/emails/report/off?user=${t.member.id}&key=`, `${t.base}/emails/report/off?user=${t.member.id}&user=${t.owner.id}&key=${key}`, gone]) {
      for (const method of ['GET', 'POST']) expect([url, (await fetch(url, { method })).status]).toEqual([url, 404]);
    }
    expect([emailChoice(t.ctx, t.owner.id).report, emailChoice(t.ctx, t.member.id).report]).toEqual([true, true]);
  });
});

describe('asking for it now', () => {
  const ask = async (t: Awaited<ReturnType<typeof open>>, who = OWNER) => {
    const cookie = await t.login(who);
    const { html, _csrf } = await t.open(`/app/w/${t.a}`, cookie);
    const r = await t.post(`/app/w/${t.a}/report`, { _csrf }, cookie);
    return { html, status: r.status, to: r.headers.get('location'), text: await r.text() };
  };

  it('sends the latest one to whoever asked, on any day, in the language of the page', async () => {
    const t = await open({ at: NOW + 4 * DAY });
    chooseEmails(t.ctx, t.member.id, { posts: true, logins: true, report: false });
    const { html, status, to } = await ask(t, MEMBER);
    expect(html).toContain('You have switched off the weekly report.');
    expect([status, to]).toEqual([303, `/app/w/${t.a}?msg=report_coming`]);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.sent[0]).toMatchObject({ to: MEMBER, lang: 'en', subject: 'Weekly report: Brand A' });
    expect(plain(t.sent[0]!.paragraphs[0]!)).toContain('December 14 – 20, 2026');
    expect((await ask(t)).html).toContain('Every Wednesday by email');
    // The usual one still comes on Wednesday.
    await vi.waitFor(() => expect(t.sent).toHaveLength(2));
    t.sent.length = 0;
    expect((await t.run(NOW + 7 * DAY)).map((m) => m.to)).toEqual([OWNER]);
  });

  it('works three times an hour, and not without an account or against an extension', async () => {
    let refuse = false;
    const t = await open({ extensions: [{ name: 'plans', beforeReport: () => { if (refuse) throw new PlanError('plan_needed', 'Your plan has ended.'); } }] });
    for (let i = 0; i < 3; i++) expect((await ask(t)).status).toBe(303);
    expect(await ask(t)).toMatchObject({ status: 429, text: expect.stringContaining('three times an hour') });
    expect((await ask(t, MEMBER)).status).toBe(303);
    await vi.waitFor(() => expect(t.sent).toHaveLength(4));
    refuse = true;
    const refused = await ask(t);
    expect(refused).toMatchObject({ status: 403, text: expect.stringContaining('Your plan has ended.') });
    expect(refused.html).not.toContain(`/app/w/${t.a}/report`);
    refuse = false;
    t.db.run('DELETE FROM meta_connections');
    const none = await ask(t);
    expect([none.status, none.html.includes(`/app/w/${t.a}/report`)]).toEqual([409, false]);
    // Not in a workspace of others.
    const cookie = await t.login(MEMBER);
    const { _csrf } = await t.open('/account', cookie);
    expect((await t.post(`/app/w/${t.b}/report`, { _csrf }, cookie)).status).toBe(404);
    expect((await t.post(`/app/w/${t.a}/report`, {}, cookie)).status).toBe(403);
    expect(t.sent).toHaveLength(4);
  });

  it('does not reach somebody who left meanwhile, and says in the log if the mail server refuses', async () => {
    const t = await open();
    let go = () => {};
    const wait = new Promise<void>((r) => (go = r));
    t.meta.state.override = async (call) => (await wait, meta(call));
    await ask(t, MEMBER);
    removeMembership(t.db, t.a, t.member.id);
    t.refuse.mail = new Error('mailbox full');
    await ask(t);
    go();
    await vi.waitFor(() => expect(t.lines).toEqual([expect.stringMatching(/^ERROR weekly report not sent .*mailbox full/)]));
    expect(t.sent).toEqual([]);
  });

  it('is finished before the server stops, as far as a login could get lost', async () => {
    const t = await open({ networks: ['threads'] });
    let go = () => {};
    const wait = new Promise<void>((r) => (go = r));
    t.meta.state.override = async (call) => (await wait, meta(call));
    await ask(t);
    let stopped = false;
    const stop = t.tern.scheduler.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(stopped).toBe(false);
    go();
    await stop;
    // The next account is not even started, and nothing goes out.
    expect([t.nets.asked, t.sent, t.lines]).toEqual([[], [], []]);
  });
});

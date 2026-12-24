import { noteMetaError, tokenForAccount, type AppContext } from '../context.js';
import { MetaApiError } from '../meta/graph.js';
import { accountInsights, getProfile, listMedia, mediaInsights, num } from '../meta/instagram.js';
import { businessMetrics, reviews } from '../networks/business.js';
import { pageInsights, pagePosts, pageProfile, postInsights } from '../networks/facebook.js';
import { ApiError } from '../networks/http.js';
import { linkedInInsights, linkedInPosts } from '../networks/linkedin.js';
import { getNetworkConnection, listChannels, listNetworkConnections } from '../networks/store.js';
import { threadsInsights, threadsPostInsights, threadsPosts } from '../networks/threads.js';
import { tiktokPosts, tiktokProfile } from '../networks/tiktok.js';
import { NETWORKS, shownName, type Channel, type NetworkId, type OtherNetwork } from '../networks/types.js';
import { channelProfile, recentVideos, report, topVideos } from '../networks/youtube.js';
import { getConnection, listConnections, listIgAccounts, updateIgProfile, type IgAccount } from '../repo.js';
import { plusDays } from '../time.js';

/** What the accounts of a workspace did in a week and in the one before, for the weekly report. */

export type Measure =
  | 'views'
  | 'impressions'
  | 'postViews'
  | 'reach'
  | 'interactions'
  | 'minutesWatched'
  | 'newFollowers'
  | 'newSubscribers'
  | 'websiteClicks'
  | 'calls'
  | 'directions'
  | 'newReviews'
  | 'posts'
  | 'videos';

/** Plain dates. Both days are included. */
export interface Week {
  from: string;
  to: string;
}

export interface MeasuredRow {
  name: Measure;
  now: number;
  /** Null if the network can't tell or if it can't be compared. */
  before: number | null;
}

interface Found {
  rows: MeasuredRow[];
  followers?: number | null;
  /** The average of the reviews and how many there are. */
  rating?: { stars: number; count: number };
  best?: { title: string | null; href: string | null; views: number };
  /** The days that the numbers are about, if they aren't those that were asked for. */
  week?: Week;
}

export interface AccountReport extends Found {
  network: NetworkId;
  id: string;
  name: string;
  problem?: 'login' | 'unreadable';
}

const DAY = 86_400_000;
const MAX_POSTS = 50;
/** YouTube and Google can be this many days later than the others. */
const LATER_DAYS = 4;

const before = (w: Week): Week => ({ from: plusDays(w.from, -7), to: plusDays(w.to, -7) });
const within = (date: string, w: Week): boolean => date >= w.from && date <= w.to;
const dateOf = (at: string | null): string => (at && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString().slice(0, 10) : '');

type Day = { date: string } & Record<string, unknown>;

/** Adds up `keys` over the days of both weeks. No row at all if the network gave no number for any of them. */
function added(name: Measure, days: Day[], w: Week, keys: string[]): MeasuredRow[] {
  const of = (week: Week) => days.filter((d) => within(d.date, week)).flatMap((d) => keys.flatMap((k) => num(d[k]) ?? []));
  const [now, earlier] = [of(w), of(before(w))];
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  return now.length + earlier.length > 0 ? [{ name, now: sum(now), before: sum(earlier) }] : [];
}

const counted = (name: Measure, dates: string[], w: Week): MeasuredRow => ({ name, now: dates.filter((d) => within(d, w)).length, before: dates.filter((d) => within(d, before(w))).length });

/** The week, or the last seven days that `has` numbers if the network is late. */
function lastFull(days: Day[], w: Week, has: (d: Day) => boolean): Week {
  const last = days.filter(has).map((d) => d.date).sort().at(-1);
  // Nothing for longer than that means that nothing happened, not that the network is late.
  const to = last && last < w.to && last >= plusDays(w.to, -LATER_DAYS) ? last : w.to;
  return { from: plusDays(to, -6), to };
}

function most(posts: Array<{ title: string | null; href: string | null; views: number | null }>): Found['best'] {
  const best = posts.reduce<Found['best']>((a, p) => (p.views !== null && p.views > (a?.views ?? 0) ? { ...p, views: p.views } : a), undefined);
  return best;
}

/** For what is only an addition: without it, the rest is still worth sending. */
async function maybe<T>(ctx: AppContext, network: NetworkId, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (err) {
    ctx.log.info('part of the weekly report not read', { network, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

async function instagram(ctx: AppContext, account: IgAccount, w: Week): Promise<Found> {
  const token = tokenForAccount(ctx, account);
  const id = account.igUserId;
  const until = plusDays(w.to, 1);
  const totals = async (week: Week) =>
    (await accountInsights(ctx.graph, token, id, { metrics: ['views', 'reach', 'total_interactions'], metricType: 'total_value', period: 'day', startDate: week.from, endDate: plusDays(week.to, 1) })).totals;
  const [now, earlier, profile] = await Promise.all([totals(w), totals(before(w)), getProfile(ctx.graph, token, id)]);
  updateIgProfile(ctx.db, account.workspaceId, id, { followersCount: profile.followersCount, mediaCount: profile.mediaCount });
  // Only for accounts with 100 followers or more.
  const follows = await maybe(ctx, 'meta_ig', async () => {
    const { series } = await accountInsights(ctx.graph, token, id, { metrics: ['follower_count'], metricType: 'time_series', period: 'day', startDate: before(w).from, endDate: until });
    // Instagram labels a day with the moment it ends.
    return (series['follower_count'] ?? []).map((v): Day => ({ date: v.endTime ? dateOf(new Date(Date.parse(v.endTime) - DAY).toISOString()) : '', value: v.value }));
  });
  const posts = await maybe(ctx, 'meta_ig', async () => {
    const all = await listMedia(ctx.graph, token, id, { limit: MAX_POSTS * 2, since: before(w).from, until, includeMediaUrl: false });
    for (const m of all) ctx.productTypes.set(m.id, m.mediaProductType, m.mediaType);
    const fresh = all.filter((m) => within(dateOf(m.timestamp), w)).slice(0, MAX_POSTS);
    const { results } = await mediaInsights(ctx.graph, token, fresh.map((m) => m.id), ['views'], ctx.productTypes);
    return { dates: all.map((m) => dateOf(m.timestamp)), best: most(fresh.map((m) => ({ title: m.caption, href: m.permalink, views: num(results.find((r) => r.mediaId === m.id)?.metrics['views']) }))) };
  });
  const row = (name: Measure, metric: string): MeasuredRow[] => {
    const n = num(now[metric]);
    return n === null ? [] : [{ name, now: n, before: num(earlier[metric]) }];
  };
  return {
    followers: profile.followersCount,
    rows: [...row('views', 'views'), ...row('reach', 'reach'), ...row('interactions', 'total_interactions'), ...added('newFollowers', follows ?? [], w, ['value']), ...(posts ? [counted('posts', posts.dates, w)] : [])],
    best: posts?.best,
  };
}

const READERS: Partial<Record<OtherNetwork, (ctx: AppContext, c: Channel, w: Week) => Promise<Found>>> = {
  async meta_pages(ctx, c, w) {
    const names = { page_media_view: 'views', page_post_engagements: 'interactions', page_daily_follows_unique: 'newFollowers' } as const;
    const { series } = await pageInsights(ctx, c, { startDate: before(w).from, endDate: plusDays(w.to, 1), metrics: Object.keys(names) });
    const profile = await maybe(ctx, 'meta_pages', () => pageProfile(ctx, c));
    const posts = await maybe(ctx, 'meta_pages', async () => {
      const all = await pagePosts(ctx, c, { limit: MAX_POSTS * 2, since: before(w).from, until: plusDays(w.to, 1) });
      const fresh = all.filter((p) => within(dateOf(p.createdTime), w)).slice(0, MAX_POSTS);
      const { results } = await postInsights(ctx, c, fresh.map((p) => p.id), ['post_media_view']);
      return { dates: all.map((p) => dateOf(p.createdTime)), best: most(fresh.map((p) => ({ title: p.message, href: p.permalink, views: num(results.find((r) => r.postId === p.id)?.metrics['post_media_view']) }))) };
    });
    return {
      followers: profile?.followersCount ?? c.followers,
      rows: [...Object.entries(names).flatMap(([metric, name]) => added(name, series[metric] ?? [], w, ['value'])), ...(posts ? [counted('posts', posts.dates, w)] : [])],
      best: posts?.best,
    };
  },

  async threads(ctx, c, w) {
    const [now, earlier] = [await threadsInsights(ctx, c, { startDate: w.from, endDate: w.to }), await threadsInsights(ctx, c, { startDate: before(w).from, endDate: before(w).to })];
    const interactions = ({ totals: t }: { totals: Record<string, number | null> }) => ['likes', 'replies', 'reposts', 'quotes'].reduce((sum, m) => sum + (t[m] ?? 0), 0);
    const posts = await maybe(ctx, 'threads', async () => {
      const all = await threadsPosts(ctx, c, { limit: MAX_POSTS * 2, since: before(w).from, until: plusDays(w.to, 1) });
      const fresh = all.filter((p) => within(dateOf(p.createdTime), w)).slice(0, MAX_POSTS);
      const { results } = await threadsPostInsights(ctx, c, fresh.map((p) => p.id));
      return { dates: all.map((p) => dateOf(p.createdTime)), best: most(fresh.map((p) => ({ title: p.text, href: p.permalink, views: results.find((r) => r.postId === p.id)?.metrics['views'] ?? null }))) };
    });
    return {
      followers: now.followersCount,
      rows: [{ name: 'views', now: now.totals.views, before: earlier.totals.views }, { name: 'interactions', now: interactions(now), before: interactions(earlier) }, ...(posts ? [counted('posts', posts.dates, w)] : [])],
      best: posts?.best,
    };
  },

  /** TikTok only has numbers of posts, from the day they appeared until now. So those of an older week had more time. */
  async tiktok(ctx, c, w) {
    const { posts } = await tiktokPosts(ctx, c, { limit: MAX_POSTS * 2, since: before(w).from, until: plusDays(w.to, 1) });
    const profile = await maybe(ctx, 'tiktok', () => tiktokProfile(ctx, c));
    const fresh = posts.filter((p) => within(dateOf(p.createdTime), w));
    return {
      followers: profile?.followersCount ?? c.followers,
      rows: [{ name: 'postViews', now: fresh.reduce((sum, p) => sum + (p.views ?? 0), 0), before: null }, counted('posts', posts.map((p) => dateOf(p.createdTime)), w)],
      best: most(fresh.map((p) => ({ title: p.text, href: p.permalink, views: p.views }))),
    };
  },

  async youtube(ctx, c, asked) {
    const days = (await report(ctx, c, {
      startDate: plusDays(asked.from, -7 - LATER_DAYS),
      endDate: asked.to,
      dimensions: ['day'],
      sort: 'day',
      metrics: ['views', 'estimatedMinutesWatched', 'subscribersGained', 'likes', 'comments', 'shares'],
    })).map((r): Day => ({ ...r, date: String(r['day']) }));
    const w = lastFull(days, asked, () => true);
    const profile = await maybe(ctx, 'youtube', () => channelProfile(ctx, c));
    const [top] = (await maybe(ctx, 'youtube', () => topVideos(ctx, c, { startDate: w.from, endDate: w.to, rowLimit: 1 }))) ?? [];
    const videos = await maybe(ctx, 'youtube', () => recentVideos(ctx, c, MAX_POSTS));
    return {
      week: w,
      followers: profile?.subscriberCount ?? c.followers,
      rows: [
        ...added('views', days, w, ['views']),
        ...added('minutesWatched', days, w, ['estimatedMinutesWatched']),
        ...added('interactions', days, w, ['likes', 'comments', 'shares']),
        ...added('newSubscribers', days, w, ['subscribersGained']),
        ...(videos ? [counted('videos', videos.filter((v) => v.privacyStatus === 'public').map((v) => dateOf(v.publishedAt)), w)] : []),
      ],
      best: top && most([{ title: top.title, href: top.url, views: num((top as Record<string, unknown>)['views']) }]),
    };
  },

  async linkedin_pages(ctx, c, w) {
    const { followers, days } = await linkedInInsights(ctx, c, { startDate: before(w).from, endDate: plusDays(w.to, 1) });
    const posts = await maybe(ctx, 'linkedin_pages', () => linkedInPosts(ctx, c, MAX_POSTS));
    return {
      followers,
      rows: [
        ...added('impressions', days, w, ['impressions']),
        ...added('interactions', days, w, ['reactions', 'comments', 'shares']),
        ...added('newFollowers', days, w, ['organicFollowersGained', 'paidFollowersGained']),
        ...(posts ? [counted('posts', posts.map((p) => dateOf(p.publishedAt)), w)] : []),
      ],
    };
  },

  async gbp(ctx, c, asked) {
    const days: Day[] = await businessMetrics(ctx, c, { startDate: plusDays(asked.from, -7 - LATER_DAYS), endDate: asked.to });
    // Google gives a day that it hasn't counted yet the same way as one without any visitor.
    const w = lastFull(days, asked, (d) => Object.values(d).some((v) => typeof v === 'number' && v > 0));
    const told = await maybe(ctx, 'gbp', () => reviews(ctx, c, MAX_POSTS));
    return {
      week: w,
      rating: told && told.averageRating !== null && told.totalReviewCount > 0 ? { stars: told.averageRating, count: told.totalReviewCount } : undefined,
      rows: [
        ...added('views', days, w, ['mapsImpressionsDesktop', 'mapsImpressionsMobile', 'searchImpressionsDesktop', 'searchImpressionsMobile']),
        ...added('websiteClicks', days, w, ['websiteClicks']),
        ...added('calls', days, w, ['callClicks']),
        ...added('directions', days, w, ['directionRequests']),
        ...(told ? [counted('newReviews', told.reviews.map((r) => dateOf(r.createdTime)), w)] : []),
      ],
    };
  },
};

interface Source {
  network: NetworkId;
  id: string;
  name: string;
  since: number;
  /** Whether the login has stopped working, as it is stored right now. */
  broken(): boolean;
  read(w: Week): Promise<Found>;
}

/**
 * The accounts of a workspace that can be in its report. X is not among them, because it charges for every number, and neither are
 * personal LinkedIn profiles, which have none.
 */
export function sourcesOf(ctx: AppContext, workspaceId: string): Source[] {
  const { db } = ctx;
  const meta = new Map(listConnections(db, workspaceId).map((c) => [c.id, c]));
  const logins = new Map(listNetworkConnections(db, workspaceId).map((c) => [c.id, c]));
  const sources = [
    ...listIgAccounts(db, workspaceId).map((a): Source => ({
      network: 'meta_ig',
      id: a.igUserId,
      name: `@${a.username}`,
      since: meta.get(a.connectionId)!.createdAt,
      broken: () => getConnection(db, a.connectionId)?.status === 'needs_reconnect',
      read: (w) =>
        instagram(ctx, a, w).catch((err) => {
          noteMetaError(ctx, a, err);
          throw err;
        }),
    })),
    ...listChannels(db, workspaceId).flatMap((c): Source[] => {
      const read = READERS[c.network as OtherNetwork];
      return read ? [{ network: c.network as NetworkId, id: c.id, name: shownName(c), since: logins.get(c.connectionId)!.createdAt, broken: () => getNetworkConnection(db, c.connectionId)?.status === 'needs_reconnect', read: (w) => read(ctx, c, w) }] : [];
    }),
  ];
  // As everywhere in Tern, Instagram comes first.
  return sources.sort((a, b) => NETWORKS.indexOf(a.network) - NETWORKS.indexOf(b.network));
}

/** Whether it may work in an hour. */
const isPassing = (err: unknown): boolean => (err instanceof MetaApiError ? err.transient || err.isRateLimit : err instanceof ApiError && (err.kind === 'transient' || err.kind === 'rate_limit'));

/** Reads one account after another. `passing` says that asking again later may give more. */
export async function readWeek(ctx: AppContext, sources: Source[], w: Week, o: { stopping: () => boolean }): Promise<{ accounts: AccountReport[]; passing: boolean }> {
  const accounts: AccountReport[] = [];
  let passing = false;
  for (const s of sources) {
    if (o.stopping()) break;
    const account = { network: s.network, id: s.id, name: s.name };
    if (s.broken()) {
      accounts.push({ ...account, rows: [], problem: 'login' });
      continue;
    }
    try {
      accounts.push({ ...account, ...(await s.read(w)) });
    } catch (err) {
      if (o.stopping()) break;
      const broken = s.broken();
      if (!broken) {
        passing ||= isPassing(err);
        ctx.log.warn('numbers for the weekly report not read', { network: s.network, err: err instanceof Error ? err.message : String(err) });
      }
      accounts.push({ ...account, rows: [], problem: broken ? 'login' : 'unreadable' });
    }
  }
  return { accounts, passing };
}

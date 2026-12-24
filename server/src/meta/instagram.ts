import { GraphClient, MetaApiError } from './graph.js';
import {
  BREAKDOWN_FOR,
  DEFAULT_MEDIA_METRICS,
  normalizeProductType,
  splitMetrics,
  type ProductType,
} from './metrics.js';

export interface MediaRow {
  id: string;
  caption: string | null;
  mediaType: string | null;
  mediaProductType: string | null;
  permalink: string | null;
  shortcode: string | null;
  timestamp: string | null;
  commentsCount: number | null;
  likeCount: number | null;
  /** Reel length read from the video link's `efg` parameter; null when unavailable. */
  durationSec: number | null;
  mediaUrl?: string | null;
  thumbnailUrl?: string | null;
}

const MEDIA_FIELDS =
  'id,caption,media_type,media_product_type,permalink,shortcode,timestamp,comments_count,like_count,media_url,thumbnail_url';

/** Reads `duration_s` from the base64url JSON in an Instagram CDN link's `efg` query parameter. */
export function durationFromMediaUrl(mediaUrl: string | null | undefined): number | null {
  if (!mediaUrl) return null;
  try {
    const efg = new URL(mediaUrl).searchParams.get('efg');
    if (!efg) return null;
    const padded = efg.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (efg.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    const d = Number(json?.duration_s);
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

export function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export function toMediaRow(m: any, includeMediaUrl: boolean): MediaRow {
  const row: MediaRow = {
    id: String(m.id),
    caption: str(m.caption),
    mediaType: str(m.media_type),
    mediaProductType: str(m.media_product_type),
    permalink: str(m.permalink),
    shortcode: str(m.shortcode),
    timestamp: str(m.timestamp),
    commentsCount: num(m.comments_count),
    likeCount: num(m.like_count),
    durationSec: durationFromMediaUrl(str(m.media_url)),
  };
  if (includeMediaUrl) {
    row.mediaUrl = str(m.media_url);
    row.thumbnailUrl = str(m.thumbnail_url);
  }
  return row;
}

export function toUnixSeconds(value: string, field: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`${field} must be YYYY-MM-DD or an ISO 8601 date-time`);
  return Math.floor(ms / 1000);
}

export async function listMedia(
  graph: GraphClient,
  token: string,
  igUserId: string,
  opts: { limit: number; since?: string; until?: string; includeMediaUrl: boolean },
): Promise<MediaRow[]> {
  const params: Record<string, string | number> = { fields: MEDIA_FIELDS, limit: Math.min(opts.limit, 50) };
  if (opts.since) params['since'] = toUnixSeconds(opts.since, 'since');
  if (opts.until) params['until'] = toUnixSeconds(opts.until, 'until');
  const items = await graph.paginate<any>(`${igUserId}/media`, params, token, opts.limit);
  return items.map((m) => toMediaRow(m, opts.includeMediaUrl));
}

/** The stories that are up right now. Instagram leaves out live videos and stories that share somebody else's. */
export async function listStories(graph: GraphClient, token: string, igUserId: string) {
  const items = await graph.paginate<any>(`${igUserId}/stories`, { fields: 'id,media_type,media_product_type,permalink,timestamp,media_url,thumbnail_url', limit: 50 }, token, 200);
  return items.map((m) => {
    const at = Date.parse(m.timestamp);
    return {
      id: String(m.id),
      mediaType: str(m.media_type),
      timestamp: str(m.timestamp),
      goneAt: Number.isFinite(at) ? new Date(at + STORY_HOURS * 3600_000).toISOString() : null,
      permalink: str(m.permalink),
      mediaUrl: str(m.media_url),
      thumbnailUrl: str(m.thumbnail_url),
    };
  });
}

/** How long a story and its numbers last. */
export const STORY_HOURS = 24;

export interface Profile {
  igAccountId: string;
  username: string | null;
  name: string | null;
  followersCount: number | null;
  followsCount: number | null;
  mediaCount: number | null;
  profilePictureUrl: string | null;
  biography: string | null;
  website: string | null;
}

export async function getProfile(graph: GraphClient, token: string, igUserId: string): Promise<Profile> {
  const p = await graph.get<any>(
    igUserId,
    { fields: 'id,username,name,followers_count,follows_count,media_count,profile_picture_url,biography,website' },
    token,
  );
  return {
    igAccountId: String(p.id ?? igUserId),
    username: str(p.username),
    name: str(p.name),
    followersCount: num(p.followers_count),
    followsCount: num(p.follows_count),
    mediaCount: num(p.media_count),
    profilePictureUrl: str(p.profile_picture_url),
    biography: str(p.biography),
    website: str(p.website),
  };
}

/** Small in-process cache of media id → product type, filled by list calls, so insights need one call per item. */
export class ProductTypeCache {
  private readonly map = new Map<string, { type: ProductType; mediaType: string | null; at: number }>();
  constructor(private readonly max = 5000) {}

  set(id: string, mediaProductType: string | null, mediaType: string | null): void {
    if (this.map.size >= this.max) {
      const first = this.map.keys().next().value;
      if (first !== undefined) this.map.delete(first);
    }
    this.map.set(id, { type: normalizeProductType(mediaProductType ?? undefined, mediaType ?? undefined), mediaType, at: Date.now() });
  }

  get(id: string): { type: ProductType; mediaType: string | null } | undefined {
    return this.map.get(id);
  }
}

export function parseInsightValues(data: any[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of data ?? []) {
    const name = String(d?.name ?? '');
    if (!name) continue;
    if (d.total_value !== undefined) {
      const tv = d.total_value;
      if (Array.isArray(tv?.breakdowns) && tv.breakdowns.length > 0) {
        out[name] = {
          value: tv.value ?? null,
          breakdown: tv.breakdowns.flatMap((b: any) =>
            (b.results ?? []).map((r: any) => ({ keys: r.dimension_values ?? [], value: r.value ?? null })),
          ),
        };
      } else {
        out[name] = tv?.value ?? null;
      }
    } else if (Array.isArray(d.values) && d.values.length > 0) {
      out[name] = d.values[0]?.value ?? null;
    } else {
      out[name] = null;
    }
  }
  return out;
}

export interface MediaInsightResult {
  mediaId: string;
  mediaType: string | null;
  mediaProductType: ProductType;
  metrics: Record<string, unknown>;
  skippedMetrics?: Array<{ metric: string; reason: string }>;
}

export interface MediaInsightError {
  mediaId: string;
  error: string;
  code?: number;
  message: string;
}

export async function mediaInsights(
  graph: GraphClient,
  token: string,
  mediaIds: string[],
  requested: string[] | undefined,
  cache: ProductTypeCache,
  concurrency = 5,
): Promise<{ results: MediaInsightResult[]; errors: MediaInsightError[] }> {
  const results: MediaInsightResult[] = [];
  const errors: MediaInsightError[] = [];
  // Token and rate-limit errors concern the whole connection, not one post: surface them.
  let fatal: MetaApiError | undefined;

  const one = async (mediaId: string) => {
    try {
      let info = cache.get(mediaId);
      if (!info) {
        const m = await graph.get<any>(mediaId, { fields: 'id,media_type,media_product_type' }, token);
        cache.set(mediaId, str(m.media_product_type), str(m.media_type));
        info = cache.get(mediaId)!;
      }
      const wanted = requested && requested.length > 0 ? requested : DEFAULT_MEDIA_METRICS[info.type];
      const { send, skipped } = splitMetrics(wanted, info.type);
      const plain = send.filter((m) => !BREAKDOWN_FOR[m]);
      const withBreakdown = send.filter((m) => BREAKDOWN_FOR[m]);
      const metrics: Record<string, unknown> = {};
      if (plain.length > 0) {
        const r = await graph.get<any>(`${mediaId}/insights`, { metric: plain.join(',') }, token);
        Object.assign(metrics, parseInsightValues(r.data));
      }
      for (const m of withBreakdown) {
        const r = await graph.get<any>(`${mediaId}/insights`, { metric: m, breakdown: BREAKDOWN_FOR[m] }, token);
        Object.assign(metrics, parseInsightValues(r.data));
      }
      // Meta returns an empty data set instead of 0 for some metrics; make the absence explicit.
      for (const m of send) if (!(m in metrics)) metrics[m] = null;
      const res: MediaInsightResult = { mediaId, mediaType: info.mediaType, mediaProductType: info.type, metrics };
      if (skipped.length > 0) res.skippedMetrics = skipped;
      results.push(res);
    } catch (err) {
      if (err instanceof MetaApiError && (err.isAuthError || err.isRateLimit)) {
        fatal ??= err;
        return;
      }
      if (err instanceof MetaApiError && err.code === 10 && /not enough viewers/i.test(err.message)) {
        errors.push({ mediaId, error: 'not_enough_viewers', code: 10, message: 'Instagram tells no numbers for a story that fewer than 5 people have seen.' });
      } else if (err instanceof MetaApiError) {
        errors.push({ mediaId, error: 'meta_api_error', code: err.code, message: err.message });
      } else {
        errors.push({ mediaId, error: 'internal_error', message: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  const queue = [...mediaIds];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0 && !fatal) {
      const id = queue.shift()!;
      await one(id);
    }
  });
  await Promise.all(workers);
  if (fatal) throw fatal;
  const order = new Map(mediaIds.map((id, i) => [id, i]));
  results.sort((a, b) => order.get(a.mediaId)! - order.get(b.mediaId)!);
  errors.sort((a, b) => order.get(a.mediaId)! - order.get(b.mediaId)!);
  return { results, errors };
}

// ---------- Account insights ----------

export interface AccountInsightsOptions {
  metrics: string[];
  metricType: 'time_series' | 'total_value';
  period: 'day' | 'lifetime';
  startDate?: string;
  endDate?: string;
  breakdown?: string;
  timeframe?: string;
}

const DAY_MS = 86_400_000;

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function dateWindows(start: string, endExclusive: string, maxDays = 30): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let s = start;
  while (s < endExclusive) {
    const e = addDays(s, maxDays) < endExclusive ? addDays(s, maxDays) : endExclusive;
    out.push([s, e]);
    s = e;
  }
  return out;
}

export interface AccountInsightsResult {
  series: Record<string, Array<{ endTime: string | null; value: unknown }>>;
  totals: Record<string, unknown>;
  errors: Record<string, { code?: number; message: string }>;
}

function mergeAccountData(data: any[], into: AccountInsightsResult): void {
  for (const d of data ?? []) {
    const name = String(d?.name ?? '');
    if (!name) continue;
    if (Array.isArray(d.values)) {
      const arr = (into.series[name] ??= []);
      for (const v of d.values) arr.push({ endTime: str(v?.end_time), value: v?.value ?? null });
    }
    if (d.total_value !== undefined) {
      const tv = d.total_value;
      into.totals[name] =
        Array.isArray(tv?.breakdowns) && tv.breakdowns.length > 0
          ? {
              value: tv.value ?? null,
              breakdown: tv.breakdowns.flatMap((b: any) =>
                (b.results ?? []).map((r: any) => ({
                  dimensions: b.dimension_keys ?? [],
                  keys: r.dimension_values ?? [],
                  value: r.value ?? null,
                })),
              ),
            }
          : (tv?.value ?? null);
    }
  }
}

export async function accountInsights(
  graph: GraphClient,
  token: string,
  igUserId: string,
  o: AccountInsightsOptions,
): Promise<AccountInsightsResult> {
  // Time series can be split into ≤30-day windows and concatenated exactly; totals cannot be split.
  const windows: Array<[string | undefined, string | undefined]> =
    o.metricType === 'time_series' && o.startDate && o.endDate && !o.timeframe
      ? dateWindows(o.startDate, o.endDate)
      : [[o.startDate, o.endDate]];

  return collectInsights(o.metrics, windows, async (metrics, since, until) => {
    const params: Record<string, string | number | undefined> = {
      metric: metrics.join(','),
      period: o.period,
      metric_type: o.metricType,
      breakdown: o.breakdown,
      timeframe: o.timeframe,
    };
    if (since) params['since'] = toUnixSeconds(since, 'startDate');
    if (until) params['until'] = toUnixSeconds(until, 'endDate');
    return (await graph.get<any>(`${igUserId}/insights`, params, token)).data;
  });
}

/** Asks for all metrics window by window. A metric that Meta refuses ends up in `errors` and doesn't cost the others. */
export async function collectInsights(
  metrics: string[],
  windows: Array<[string | undefined, string | undefined]>,
  read: (metrics: string[], since?: string, until?: string) => Promise<any[]>,
): Promise<AccountInsightsResult> {
  const result: AccountInsightsResult = { series: {}, totals: {}, errors: {} };
  const fetchFor = async (names: string[], since?: string, until?: string) => mergeAccountData(await read(names, since, until), result);

  // Errors that say nothing about an individual metric must surface instead of being filed per metric.
  const isMetricLevel = (err: unknown): err is MetaApiError =>
    err instanceof MetaApiError && !err.isAuthError && !err.isRateLimit && !err.isPermissionError && err.httpStatus !== 0;

  for (const [since, until] of windows) {
    const active = metrics.filter((m) => !result.errors[m]);
    if (active.length === 0) break;
    try {
      await fetchFor(active, since, until);
    } catch (err) {
      if (!isMetricLevel(err)) throw err;
      if (active.length === 1) {
        result.errors[active[0]!] = { code: err.code, message: err.message };
        continue;
      }
      // One unsupported metric (e.g. follower_count under 100 followers) fails the batch: retry one by one.
      for (const m of active) {
        try {
          await fetchFor([m], since, until);
        } catch (inner) {
          if (!isMetricLevel(inner)) throw inner;
          result.errors[m] = { code: inner.code, message: inner.message };
        }
      }
    }
  }
  // A metric that failed in a later window may hold partial data from earlier windows; drop it to avoid gaps.
  for (const m of Object.keys(result.errors)) {
    delete result.series[m];
    delete result.totals[m];
  }
  return result;
}

// ---------- Comments ----------

export interface CommentRow {
  id: string;
  text: string | null;
  username: string | null;
  timestamp: string | null;
  likeCount: number | null;
  hidden: boolean | null;
  parentId?: string | null;
  replies?: CommentRow[];
  /** Present when the comment has more replies than are listed. */
  repliesTruncated?: true;
}

function toComment(c: any): CommentRow {
  return {
    id: String(c.id),
    text: str(c.text),
    username: str(c.username),
    timestamp: str(c.timestamp),
    likeCount: num(c.like_count),
    hidden: typeof c.hidden === 'boolean' ? c.hidden : null,
  };
}

/** Graph API's usual page size. A full page may be followed by another even when Meta sends no `next` link for nested lists. */
const REPLY_PAGE = 25;
const MAX_REPLIES = 200;
/** Long threads read in full per call; each costs extra requests against Meta's rate limit. */
const MAX_LONG_THREADS = 20;

export async function listComments(
  graph: GraphClient,
  token: string,
  mediaId: string,
  limit: number,
  includeReplies: boolean,
): Promise<CommentRow[]> {
  const base = 'id,text,username,timestamp,like_count,hidden';
  const fields = includeReplies ? `${base},replies{${base}}` : base;
  const items = await graph.paginate<any>(`${mediaId}/comments`, { fields, limit: Math.min(limit, 50) }, token, limit);
  const rows: CommentRow[] = [];
  let longThreads = 0;
  for (const c of items) {
    const row = toComment(c);
    if (includeReplies) {
      let replies: any[] = Array.isArray(c.replies?.data) ? c.replies.data : [];
      const more = c.replies?.paging?.next !== undefined || replies.length >= REPLY_PAGE;
      if (more && ++longThreads <= MAX_LONG_THREADS) {
        // The nested list holds only the first page, so read the thread itself from the start.
        try {
          replies = await graph.paginate<any>(`${row.id}/replies`, { fields: base, limit: 50 }, token, MAX_REPLIES + 1);
          if (replies.length > MAX_REPLIES) row.repliesTruncated = true;
        } catch (err) {
          // One thread that can't be read in full must not cost the whole list: keep its first page and say so.
          if (!(err instanceof MetaApiError) || err.isAuthError || err.isRateLimit) throw err;
          row.repliesTruncated = true;
        }
      } else if (more) {
        row.repliesTruncated = true;
      }
      row.replies = replies.slice(0, MAX_REPLIES).map(toComment);
    }
    rows.push(row);
  }
  return rows;
}

export async function replyToComment(graph: GraphClient, token: string, commentId: string, message: string): Promise<string> {
  const r = await graph.post<any>(`${commentId}/replies`, { message }, token);
  return String(r.id);
}

export async function setCommentHidden(graph: GraphClient, token: string, commentId: string, hide: boolean): Promise<boolean> {
  const r = await graph.post<any>(commentId, { hide }, token);
  return r.success === true;
}

/** Deletes a comment, or a post with everything on it, for good. */
export async function deleteOnInstagram(graph: GraphClient, token: string, id: string): Promise<boolean> {
  return (await graph.delete<any>(id, {}, token)).success === true;
}

export async function getComment(graph: GraphClient, token: string, commentId: string): Promise<any> {
  return graph.get<any>(commentId, { fields: 'id,text,username,timestamp,hidden,media{id},parent_id' }, token);
}

// ---------- Business discovery ----------

export const IG_USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/;

export async function businessDiscovery(
  graph: GraphClient,
  token: string,
  igUserId: string,
  username: string,
  mediaLimit: number,
): Promise<any> {
  const handle = username.trim().replace(/^@/, '');
  if (!IG_USERNAME_RE.test(handle)) throw new RangeError('username must be an Instagram handle (letters, digits, . and _)');
  const mediaFields = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count,view_count';
  const fields =
    `business_discovery.username(${handle})` +
    `{id,username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url,` +
    `media.limit(${Math.max(1, Math.min(mediaLimit, 50))}){${mediaFields}}}`;
  const r = await graph.get<any>(igUserId, { fields }, token);
  const bd = r.business_discovery ?? {};
  return {
    username: str(bd.username),
    name: str(bd.name),
    biography: str(bd.biography),
    website: str(bd.website),
    followersCount: num(bd.followers_count),
    followsCount: num(bd.follows_count),
    mediaCount: num(bd.media_count),
    media: (bd.media?.data ?? []).map((m: any) => ({
      id: String(m.id),
      caption: str(m.caption),
      mediaType: str(m.media_type),
      mediaProductType: str(m.media_product_type),
      permalink: str(m.permalink),
      timestamp: str(m.timestamp),
      likeCount: num(m.like_count),
      commentsCount: num(m.comments_count),
      viewCount: num(m.view_count),
    })),
  };
}

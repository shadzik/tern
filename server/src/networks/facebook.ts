import fsp from 'node:fs/promises';
import type { AppContext } from '../context.js';
import { MetaApiError, type GraphParams } from '../meta/graph.js';
import { collectInsights, dateWindows, num, parseInsightValues, str, toUnixSeconds } from '../meta/instagram.js';
import { callApi } from './http.js';
import type { OpArgsOf } from './ops.js';
import { goPublic, mediaRefused, poll, readyMedia } from './publishing.js';
import { connectionOf, loginFailed } from './session.js';
import type { Channel, Discovered, Published, Tokens } from './types.js';

/** Facebook Pages use the same app, login and Graph API as Instagram, so this goes through Tern's Graph client. */

const PAGE_FIELDS = 'id,name,access_token,username,link,followers_count';

/** The second half of a Meta login, for Pages. The Page tokens stay valid; the user token is only needed here. */
export async function finishFacebookLogin(ctx: AppContext, code: string): Promise<{ tokens: Tokens; found: Discovered }> {
  const short = await ctx.metaOAuth.exchangeCode(code);
  const long = await ctx.metaOAuth.exchangeForLongLived(short.accessToken);
  const [debug, me, pages] = await Promise.all([
    ctx.metaOAuth.debugToken(long.accessToken),
    ctx.metaOAuth.me(long.accessToken),
    ctx.graph.paginate<any>('me/accounts', { fields: PAGE_FIELDS, limit: 100 }, long.accessToken, 500),
  ]);
  return {
    // Page tokens from a long-lived user token don't expire with it, so there is no date to warn about.
    tokens: { accessToken: long.accessToken, expiresAt: null, refreshToken: null, refreshExpiresAt: null, scopes: debug.scopes },
    found: {
      account: me,
      // Without a Page token Tern could neither read nor post there.
      channels: pages
        .filter((p) => typeof p.access_token === 'string')
        .map((p) => ({
          id: String(p.id),
          name: str(p.name) ?? '',
          handle: str(p.username),
          url: str(p.link),
          followers: num(p.followers_count),
          token: p.access_token as string,
        })),
    },
  };
}

/** Runs Graph calls with a Page's token. A dead token flags the login for reconnecting. */
export async function withPage<T>(ctx: AppContext, page: Channel, fn: (token: string) => Promise<T>): Promise<T> {
  const conn = connectionOf(ctx, page);
  try {
    return await fn(ctx.keys.decrypt(page.tokenEnc ?? conn.tokenEnc));
  } catch (err) {
    if (err instanceof MetaApiError && err.isAuthError) throw loginFailed(ctx, conn, err.message);
    throw err;
  }
}

// ---------- Reading ----------

const COUNTS = 'reactions.limit(0).summary(total_count),comments.limit(0).summary(total_count),shares';
const total = (edge: any): number | null => num(edge?.summary?.total_count);

export async function pageProfile(ctx: AppContext, page: Channel) {
  const p = await withPage(ctx, page, (t) => ctx.graph.get<any>(page.id, { fields: 'id,name,username,link,followers_count' }, t));
  return { pageId: page.id, name: str(p.name), username: str(p.username), url: str(p.link), followersCount: num(p.followers_count) };
}

export async function pagePosts(ctx: AppContext, page: Channel, o: { limit: number; since?: string; until?: string }) {
  const params: GraphParams = {
    fields: `id,message,created_time,permalink_url,status_type,attachments{media_type,type,title,url},${COUNTS}`,
    limit: Math.min(o.limit, 100),
  };
  if (o.since) params['since'] = toUnixSeconds(o.since, 'since');
  if (o.until) params['until'] = toUnixSeconds(o.until, 'until');
  const rows = await withPage(ctx, page, (t) => ctx.graph.paginate<any>(`${page.id}/published_posts`, params, t, o.limit));
  // Facebook documents no since/until for this list, so don't rely on it having used them.
  const at = (p: any) => Date.parse(p.created_time) / 1000;
  const inRange = rows.filter((p) => !(at(p) < Number(params['since'] ?? 0)) && !(at(p) >= Number(params['until'] ?? Infinity)));
  return inRange.map((p) => {
    const a = p.attachments?.data?.[0];
    return {
      id: String(p.id),
      message: str(p.message),
      createdTime: str(p.created_time),
      permalink: str(p.permalink_url),
      type: str(a?.media_type) ?? str(a?.type) ?? str(p.status_type) ?? 'text',
      link: a?.type === 'share' ? str(a.url) : null,
      reactionsCount: total(p.reactions),
      commentsCount: total(p.comments),
      // Facebook leaves this out instead of sending 0.
      sharesCount: num(p.shares?.count) ?? 0,
    };
  });
}

export const DEFAULT_POST_METRICS = ['post_media_view', 'post_total_media_view_unique', 'post_clicks', 'post_reactions_by_type_total'];
export const DEFAULT_PAGE_METRICS = ['page_media_view', 'page_total_media_view_unique', 'page_post_engagements', 'page_daily_follows_unique'];

/** Errors that concern one post or one metric, not the whole connection. */
const isLocal = (err: unknown): err is MetaApiError => err instanceof MetaApiError && !err.isAuthError && !err.isRateLimit && err.httpStatus !== 0;

export async function postInsights(ctx: AppContext, page: Channel, postIds: string[], metrics: string[]) {
  const results: Array<{ postId: string; metrics: Record<string, unknown>; skippedMetrics?: string[] }> = [];
  const errors: Array<{ postId: string; code?: number; message: string }> = [];
  await withPage(ctx, page, async (token) => {
    const read = async (postId: string, names: string[]) =>
      parseInsightValues((await ctx.graph.get<any>(`${postId}/insights`, { metric: names.join(',') }, token)).data);
    const one = async (postId: string) => {
      try {
        results.push({ postId, metrics: await read(postId, metrics) });
      } catch (err) {
        if (!isLocal(err)) throw err;
        if (metrics.length === 1 || err.code !== 100) return void errors.push({ postId, code: err.code, message: err.message });
        // One metric that this post type doesn't have fails them all: ask for each on its own.
        const found: Record<string, unknown> = {};
        const skipped: string[] = [];
        let last = err;
        for (const m of metrics) {
          try {
            Object.assign(found, await read(postId, [m]));
          } catch (inner) {
            if (!isLocal(inner)) throw inner;
            last = inner;
            skipped.push(m);
          }
        }
        if (skipped.length === metrics.length) errors.push({ postId, code: last.code, message: last.message });
        else results.push({ postId, metrics: found, skippedMetrics: skipped });
      }
    };
    for (let i = 0; i < postIds.length; i += 5) await Promise.all(postIds.slice(i, i + 5).map(one));
  });
  const order = (x: { postId: string }) => postIds.indexOf(x.postId);
  return { results: results.sort((a, b) => order(a) - order(b)), errors: errors.sort((a, b) => order(a) - order(b)) };
}

const DAY_MS = 86_400_000;

/** Daily values for the days from `startDate` up to, not including, `endDate`. */
export async function pageInsights(ctx: AppContext, page: Channel, o: { startDate: string; endDate: string; metrics: string[] }) {
  // Facebook labels a day with the moment it ends, so the last day's value lies one day later.
  const until = new Date(Date.parse(`${o.endDate}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  const { series, errors } = await withPage(ctx, page, (token) =>
    collectInsights(o.metrics, dateWindows(o.startDate, until, 90), async (names, since, to) => {
      const params = { metric: names.join(','), period: 'day', since: toUnixSeconds(since!, 'startDate'), until: toUnixSeconds(to!, 'endDate') };
      return (await ctx.graph.get<any>(`${page.id}/insights`, params, token)).data;
    }),
  );
  const daily: Record<string, Array<{ date: string; value: unknown }>> = {};
  for (const [metric, rows] of Object.entries(series)) {
    const byDate = new Map<string, unknown>();
    for (const r of rows) {
      const end = Date.parse(r.endTime ?? '');
      if (!Number.isFinite(end)) continue;
      const date = new Date(end - DAY_MS).toISOString().slice(0, 10);
      if (date >= o.startDate && date < o.endDate) byDate.set(date, r.value);
    }
    daily[metric] = [...byDate].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, value]) => ({ date, value }));
  }
  return { series: daily, errors };
}

const COMMENT_FIELDS = 'id,message,created_time,from{id,name},like_count,comment_count,is_hidden,can_comment,permalink_url';

export async function pageComments(ctx: AppContext, page: Channel, postId: string, limit: number) {
  const row = (c: any) => ({
    id: String(c.id),
    text: str(c.message),
    authorName: str(c.from?.name),
    byPage: String(c.from?.id ?? '') === page.id,
    createdTime: str(c.created_time),
    likeCount: num(c.like_count),
    hidden: typeof c.is_hidden === 'boolean' ? c.is_hidden : null,
    permalink: str(c.permalink_url),
  });
  const params = {
    fields: `${COMMENT_FIELDS},comments.limit(25){${COMMENT_FIELDS}}`,
    filter: 'toplevel',
    order: 'reverse_chronological',
    limit: Math.min(limit, 50),
  };
  const items = await withPage(ctx, page, (t) => ctx.graph.paginate<any>(`${postId}/comments`, params, t, limit));
  return items.map((c) => {
    const replies = (c.comments?.data ?? []).map(row);
    return { ...row(c), replies, ...((num(c.comment_count) ?? 0) > replies.length ? { repliesTruncated: true } : {}) };
  });
}

export async function replyToPageComment(ctx: AppContext, page: Channel, commentId: string, message: string): Promise<string> {
  return String((await withPage(ctx, page, (t) => ctx.graph.post<any>(`${commentId}/comments`, { message }, t))).id);
}

export async function setPageCommentHidden(ctx: AppContext, page: Channel, commentId: string, hidden: boolean): Promise<boolean> {
  return (await withPage(ctx, page, (t) => ctx.graph.post<any>(commentId, { is_hidden: hidden }, t))).success === true;
}

/** Changes the text of a post that is already out. */
export async function editPagePost(ctx: AppContext, page: Channel, postId: string, message: string): Promise<boolean> {
  return (await withPage(ctx, page, (t) => ctx.graph.post<any>(postId, { message }, t, { retry: true }))).success === true;
}

/** Deletes a post or a comment for good. */
export async function deleteOnPage(ctx: AppContext, page: Channel, id: string): Promise<boolean> {
  return (await withPage(ctx, page, (t) => ctx.graph.delete<any>(id, {}, t))).success === true;
}

// ---------- Publishing ----------

const absolute = (link: unknown): string | null => (typeof link === 'string' && link ? new URL(link, 'https://www.facebook.com').toString() : null);

async function permalink(ctx: AppContext, token: string, id: string): Promise<string | null> {
  try {
    return absolute((await ctx.graph.get<any>(id, { fields: 'permalink_url' }, token)).permalink_url);
  } catch {
    return null; // The post is out; its link is a bonus.
  }
}

export async function publishPagePost(ctx: AppContext, page: Channel, a: OpArgsOf<'page_create_post'>): Promise<Published> {
  const photos = (a.mediaIds ?? []).map((id, i) => ({
    url: ctx.media.publishUrl(readyMedia(ctx, page.workspaceId, id)),
    alt_text_custom: a.altTexts?.[i] || undefined,
  }));
  return withPage(ctx, page, async (token) => {
    let postId: string | null;
    if (photos.length === 1) {
      const r = await goPublic('Facebook', () => ctx.graph.post<any>(`${page.id}/photos`, { ...photos[0], caption: a.message, published: true }, token, { timeoutMs: 120_000 }));
      postId = str(r.post_id) ?? str(r.id);
    } else {
      const attached: GraphParams = {};
      for (const [i, photo] of photos.entries()) {
        // Not public yet, and Facebook drops unused ones after a day, so asking twice does no harm.
        const r = await ctx.graph.post<any>(`${page.id}/photos`, { ...photo, published: false }, token, { retry: true, timeoutMs: 120_000 });
        attached[`attached_media[${i}]`] = JSON.stringify({ media_fbid: String(r.id) });
      }
      const r = await goPublic('Facebook', () => ctx.graph.post<any>(`${page.id}/feed`, { message: a.message, link: a.link, ...attached }, token));
      postId = str(r.id);
    }
    return { postId, permalink: postId ? ((await permalink(ctx, token, postId)) ?? `https://www.facebook.com/${postId}`) : null };
  });
}

/** The first two of three steps for reels and stories: Facebook opens a video and downloads the file. Nothing is public yet. */
async function sendVideo(ctx: AppContext, token: string, edge: string, url: string): Promise<string> {
  const id = String((await ctx.graph.post<any>(edge, { upload_phase: 'start' }, token, { retry: true })).video_id);
  // The address Facebook gives lacks the version that its documentation asks for.
  await callApi(ctx.fetch, 'meta_pages', {
    method: 'POST',
    url: `https://rupload.facebook.com/video-upload/${ctx.cfg.meta.graphVersion}/${encodeURIComponent(id)}`,
    headers: { authorization: `OAuth ${token}`, file_url: url },
    timeoutMs: 300_000,
  });
  return id;
}

export async function publishPageStory(ctx: AppContext, page: Channel, a: OpArgsOf<'page_publish_story'>): Promise<Published> {
  const rec = readyMedia(ctx, page.workspaceId, a.mediaId);
  const url = ctx.media.publishUrl(rec);
  return withPage(ctx, page, async (token) => {
    let answer: any;
    let note: string | undefined;
    if (rec.kind === 'image') {
      // Not public yet, and Facebook drops unused ones after a day, so asking twice does no harm.
      const photo = await ctx.graph.post<any>(`${page.id}/photos`, { url, published: false }, token, { retry: true, timeoutMs: 120_000 });
      answer = await goPublic('Facebook', () => ctx.graph.post<any>(`${page.id}/photo_stories`, { photo_id: String(photo.id) }, token));
    } else {
      const id = await sendVideo(ctx, token, `${page.id}/video_stories`, url);
      answer = await goPublic('Facebook', () => ctx.graph.post<any>(`${page.id}/video_stories`, { upload_phase: 'finish', video_id: id }, token, { timeoutMs: 120_000 }));
      if (!(await videoIsLive(ctx, token, id, 'story'))) note = STILL_PROCESSING;
    }
    const postId = str(answer.post_id) ?? (typeof answer.post_id === 'number' ? String(answer.post_id) : null);
    return { postId, permalink: postId ? await storyLink(ctx, token, page.id, postId) : null, ...(note ? { note } : {}) };
  });
}

/** The address of a story that is out. Only the Page's list of stories has it. */
async function storyLink(ctx: AppContext, token: string, pageId: string, postId: string): Promise<string | null> {
  try {
    const { data } = await ctx.graph.get<any>(`${pageId}/stories`, { limit: 25 }, token);
    return absolute((data ?? []).find((s: any) => String(s.post_id) === postId)?.url);
  } catch {
    return null; // The story is out; its link is a bonus.
  }
}

const STILL_PROCESSING = 'Facebook accepted the video and is still processing it: it appears on the Page when that is done.';

export async function publishPageVideo(ctx: AppContext, page: Channel, a: OpArgsOf<'page_publish_video'>): Promise<Published> {
  const url = ctx.media.publishUrl(readyMedia(ctx, page.workspaceId, a.mediaId));
  const asReel = a.format !== 'video';
  return withPage(ctx, page, async (token) => {
    let id: string;
    if (asReel) {
      id = await sendVideo(ctx, token, `${page.id}/video_reels`, url);
      await goPublic('Facebook', () =>
        ctx.graph.post<any>(
          `${page.id}/video_reels`,
          { upload_phase: 'finish', video_id: id, video_state: 'PUBLISHED', description: a.description, title: a.title },
          token,
          { timeoutMs: 120_000 },
        ),
      );
    } else {
      // Facebook downloads the file during this call.
      const r = await goPublic('Facebook', () =>
        ctx.graph.post<any>(`${page.id}/videos`, { file_url: url, description: a.description, title: a.title }, token, { timeoutMs: 300_000 }),
      );
      id = String(r.id);
    }
    const notes: string[] = [];
    if (!(await videoIsLive(ctx, token, id, asReel ? 'reel' : 'video'))) notes.push(STILL_PROCESSING);
    if (a.coverMediaId) {
      try {
        const cover = readyMedia(ctx, page.workspaceId, a.coverMediaId);
        const file = { field: 'source', bytes: await fsp.readFile(ctx.media.filePath(cover)), type: cover.mimeType ?? 'image/jpeg', name: 'cover.jpg' };
        await ctx.graph.post(`${id}/thumbnails`, { is_preferred: true }, token, { file, retry: true });
      } catch (err) {
        notes.push(`The video is out, but Facebook did not take the cover (${err instanceof Error ? err.message : String(err)}). Set it on Facebook.`);
      }
    }
    return {
      postId: id,
      permalink: (await permalink(ctx, token, id)) ?? `https://www.facebook.com/${asReel ? 'reel/' : 'watch/?v='}${id}`,
      ...(notes.length > 0 ? { note: notes.join('\n') } : {}),
    };
  });
}

/** Waits until Facebook has processed a video it accepted. False when it doesn't say so in time; an error when it refuses the file. */
function videoIsLive(ctx: AppContext, token: string, id: string, kind: 'reel' | 'story' | 'video'): Promise<boolean> {
  return poll(ctx, async () => {
    let s: any;
    try {
      s = (await ctx.graph.get<any>(id, { fields: 'status' }, token)).status ?? {};
    } catch (err) {
      if (!(err instanceof MetaApiError)) throw err;
      if (err.transient || err.isRateLimit) return undefined;
      // The status is only documented for reels and stories. Facebook not telling it doesn't undo the publishing.
      return kind === 'video';
    }
    const failed = [s.uploading_phase, s.processing_phase, s.publishing_phase].find((p) => p?.status === 'error');
    if (failed || ['error', 'upload_failed', 'expired'].includes(s.video_status)) {
      const why = failed?.error?.message ?? failed?.errors?.[0]?.message ?? s.video_status ?? 'error';
      const advice =
        kind === 'story'
          ? 'A story needs 9:16, 3 to 60 seconds and at least 540x960 pixels.'
          : 'A reel needs 9:16, 3 to 90 seconds and at least 540x960 pixels; pass format "video" for anything else.';
      throw mediaRefused('Facebook', 'video', String(why), advice, { postId: id });
    }
    // The documentation spells the last state both ways.
    const done = kind !== 'video' ? ['complete', 'completed'].includes(s.publishing_phase?.status) : s.video_status === 'ready';
    return done ? true : undefined;
  });
}

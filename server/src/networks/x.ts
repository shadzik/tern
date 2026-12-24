import fsp from 'node:fs/promises';
import type { AppContext } from '../context.js';
import type { XCharge } from '../extension.js';
import type { MediaRecord } from '../media/store.js';
import { num, str, toUnixSeconds } from '../meta/instagram.js';
import { ApiError, callApi } from './http.js';
import type { OpArgsOf } from './ops.js';
import { goPublic, isPassing, mediaRefused, poll, readPart, readyMedia, stillProcessing } from './publishing.js';
import { Session } from './session.js';
import { updateChannel } from './store.js';
import { hasLink } from './x-text.js';
import type { Channel, Discovered, Published } from './types.js';

const API = 'https://api.x.com/2';
const USER_FIELDS = 'id,name,username,public_metrics,subscription_type';

const toAccount = (u: any) => ({
  id: String(u.id),
  name: str(u.name) ?? '',
  handle: str(u.username),
  url: u.username ? `https://x.com/${u.username}` : null,
  followers: num(u.public_metrics?.followers_count),
  data: { subscription: str(u.subscription_type) },
});

/** X charges whoever runs the server, so extensions can count what each workspace uses. */
const charge = (ctx: AppContext, account: Channel, what: XCharge['what'], count = 1): void => ctx.extensions.charge({ network: 'x', what, count, workspaceId: account.workspaceId });

/** A post, by the answer to it. X writes links as t.co addresses, and gives one to the pictures or the video as well. */
function chargePost(ctx: AppContext, account: Channel, sent: string | undefined, answer: string | null, withMedia = false): void {
  const text = sent ?? '';
  const links = (answer?.match(/https:\/\/t\.co\//g) ?? []).length - (withMedia ? 1 : 0);
  charge(ctx, account, hasLink(text, false) || (links > 0 && hasLink(text)) ? 'linkPost' : 'post');
}

export async function discoverX(ctx: AppContext, token: string): Promise<Discovered> {
  const { body } = await callApi(ctx.fetch, 'x', { url: `${API}/users/me`, query: { 'user.fields': USER_FIELDS }, token });
  const me = toAccount(body.data);
  return { account: { id: me.id, name: `@${me.handle}` }, channels: [me] };
}

export async function xProfile(ctx: AppContext, account: Channel) {
  const { data } = await new Session(ctx, account).get(`${API}/users/me`, { 'user.fields': USER_FIELDS });
  charge(ctx, account, 'profileRead');
  const me = toAccount(data);
  updateChannel(ctx.db, account, me);
  const m = data.public_metrics ?? {};
  return { followersCount: me.followers, followingCount: num(m.following_count), postCount: num(m.post_count) ?? num(m.tweet_count), subscription: me.data.subscription };
}

// ---------- Reading ----------

/** X is renaming "tweets" to "posts" in its API. The documentation uses the new names; if X refuses them, the old ones are used from then on. */
let oldNames = false;
const OLD: Record<string, string> = { note_post: 'note_tweet' };

async function readPosts(ctx: AppContext, account: Channel, path: string, fields: string[], query: Record<string, string | number | undefined>, limit: number, pageSize: [min: number, max: number]) {
  const session = new Session(ctx, account);
  const rows: Array<{ post: any; author: any }> = [];
  const ask = (next: string | undefined) => {
    const names = oldNames ? fields.map((f) => OLD[f] ?? f) : fields;
    return session.get(`${API}${path}`, {
      ...query,
      [oldNames ? 'tweet.fields' : 'post.fields']: names.join(','),
      max_results: Math.min(pageSize[1], Math.max(pageSize[0], limit - rows.length)),
      pagination_token: next,
    });
  };
  for (let next: string | undefined; ; ) {
    let page: any;
    try {
      page = await ask(next);
    } catch (err) {
      if (oldNames || !(err instanceof ApiError) || err.httpStatus !== 400 || !/post\.fields|note_post/.test(err.message)) throw err;
      oldNames = true;
      page = await ask(next);
    }
    charge(ctx, account, 'postRead', page.data?.length ?? 0);
    charge(ctx, account, 'profileRead', page.includes?.users?.length ?? 0);
    const authors = new Map<string, any>((page.includes?.users ?? []).map((u: any) => [String(u.id), u]));
    for (const post of page.data ?? []) if (rows.length < limit) rows.push({ post, author: authors.get(String(post.author_id)) });
    next = page.meta?.next_token;
    if (!next || rows.length >= limit) return rows;
  }
}

const fullText = (p: any) => str(p.note_post?.text) ?? str(p.note_tweet?.text) ?? str(p.text);

const iso = (value: string, field: string) => `${new Date(toUnixSeconds(value, field) * 1000).toISOString().slice(0, 19)}Z`;
/** X tells clicks only for the last 30 days, and leaves older posts out altogether when asked for them. */
const CLICK_DAYS = 29;

export async function xPosts(ctx: AppContext, account: Channel, o: { limit: number; since?: string; until?: string; replies: boolean; clicks: boolean }) {
  let since = o.since && iso(o.since, 'since');
  if (o.clicks) {
    const earliest = iso(new Date(Date.now() - CLICK_DAYS * 86_400_000).toISOString(), 'since');
    if (!since || since < earliest) since = earliest;
  }
  const rows = await readPosts(
    ctx,
    account,
    `/users/${account.id}/tweets`,
    ['created_at', 'public_metrics', 'note_post', ...(o.clicks ? ['non_public_metrics'] : [])],
    { exclude: o.replies ? 'retweets' : 'retweets,replies', start_time: since, end_time: o.until && iso(o.until, 'until') },
    o.limit,
    [5, 100],
  );
  return rows.map(({ post: p }) => {
    const m = p.public_metrics ?? {};
    return {
      id: String(p.id),
      text: fullText(p),
      createdTime: str(p.created_at),
      permalink: `https://x.com/${account.handle ?? 'i'}/status/${p.id}`,
      impressions: num(m.impression_count),
      likes: num(m.like_count),
      replies: num(m.reply_count),
      reposts: num(m.repost_count) ?? num(m.retweet_count),
      quotes: num(m.quote_count),
      bookmarks: num(m.bookmark_count),
      ...(o.clicks
        ? { linkClicks: num(p.non_public_metrics?.url_link_clicks), profileClicks: num(p.non_public_metrics?.user_profile_clicks) }
        : {}),
    };
  });
}

const toMention = ({ post: p, author }: { post: any; author: any }) => ({
  id: String(p.id),
  text: fullText(p),
  authorUsername: str(author?.username),
  authorName: str(author?.name),
  createdTime: str(p.created_at),
  conversationId: str(p.conversation_id),
  likes: num(p.public_metrics?.like_count),
  permalink: `https://x.com/${author?.username ?? 'i'}/status/${p.id}`,
});
const MENTION_FIELDS = ['created_at', 'public_metrics', 'conversation_id', 'note_post'];
const WITH_AUTHOR = { expansions: 'author_id', 'user.fields': 'username,name' };

export async function xMentions(ctx: AppContext, account: Channel, o: { limit: number; since?: string }) {
  const query = { ...WITH_AUTHOR, start_time: o.since && iso(o.since, 'since') };
  return (await readPosts(ctx, account, `/users/${account.id}/mentions`, MENTION_FIELDS, query, o.limit, [5, 100])).map(toMention);
}

/** Replies under one post, from X's search, which covers the last 7 days. */
export async function xReplies(ctx: AppContext, account: Channel, postId: string, limit: number) {
  const query = { ...WITH_AUTHOR, query: `conversation_id:${postId}` };
  const rows = await readPosts(ctx, account, '/tweets/search/recent', MENTION_FIELDS, query, limit, [10, 100]);
  return rows.map(toMention).filter((r) => r.id !== postId);
}

// ---------- Writing ----------

export async function xReply(ctx: AppContext, account: Channel, postId: string, text: string): Promise<{ replyId: string; permalink: string }> {
  const json = { text, reply: { in_reply_to_tweet_id: postId } };
  const { body } = await new Session(ctx, account).call({ method: 'POST', url: `${API}/tweets`, json, publishes: true });
  chargePost(ctx, account, text, str(body.data?.text));
  return { replyId: String(body.data?.id), permalink: `https://x.com/${account.handle ?? 'i'}/status/${body.data?.id}` };
}

export async function setXReplyHidden(ctx: AppContext, account: Channel, replyId: string, hidden: boolean): Promise<boolean> {
  const { body } = await new Session(ctx, account).call({ method: 'PUT', url: `${API}/tweets/${replyId}/hidden`, json: { hidden } });
  charge(ctx, account, 'change');
  return body.data?.hidden === hidden;
}

export async function publishXPost(ctx: AppContext, account: Channel, a: OpArgsOf<'x_create_post'>): Promise<Published> {
  const session = new Session(ctx, account);
  const mediaIds: string[] = [];
  for (const [i, id] of (a.mediaIds ?? []).entries()) {
    const rec = readyMedia(ctx, account.workspaceId, id);
    const uploaded = rec.kind === 'image' ? await uploadImage(ctx, session, rec) : await uploadVideo(ctx, session, rec);
    const alt = a.altTexts?.[i];
    if (alt) {
      await session.call({ method: 'POST', url: `${API}/media/metadata`, json: { id: uploaded, metadata: { alt_text: { text: alt } } } });
      charge(ctx, account, 'change');
    }
    mediaIds.push(uploaded);
  }
  const json = {
    ...(a.text ? { text: a.text } : {}),
    ...(mediaIds.length > 0 ? { media: { media_ids: mediaIds } } : {}),
    ...(a.madeWithAi ? { made_with_ai: true } : {}),
  };
  const { body } = await goPublic('X', () => session.call({ method: 'POST', url: `${API}/tweets`, json, publishes: true }));
  chargePost(ctx, account, a.text, str(body.data?.text), mediaIds.length > 0);
  const postId = str(body.data?.id);
  if (!postId) return { postId: null, permalink: account.url, note: 'X accepted the post but did not say its id. Check the profile.' };
  return { postId, permalink: `https://x.com/${account.handle ?? 'i'}/status/${postId}` };
}

async function uploadImage(ctx: AppContext, session: Session, rec: MediaRecord): Promise<string> {
  const form = new FormData();
  form.set('media_category', 'tweet_image');
  form.set('media', new Blob([new Uint8Array(await fsp.readFile(ctx.media.filePath(rec)))], { type: rec.mimeType ?? 'image/jpeg' }), 'photo.jpg');
  const { body } = await session.call({ method: 'POST', url: `${API}/media/upload`, body: form, timeoutMs: 120_000 });
  return String(body.data.id);
}

/** X takes up to 8 MB per part. */
const PART = 4 * 1024 * 1024;

async function uploadVideo(ctx: AppContext, session: Session, rec: MediaRecord): Promise<string> {
  const total = rec.byteSize!;
  const start = await session.call({
    method: 'POST',
    url: `${API}/media/upload/initialize`,
    json: { media_type: rec.mimeType, total_bytes: total, media_category: 'tweet_video' },
  });
  const id = String(start.body.data.id);
  for (let i = 0; i * PART < total; i++) {
    const form = new FormData();
    form.set('segment_index', String(i));
    form.set('media', new Blob([new Uint8Array(await readPart(ctx, rec, i * PART, Math.min(PART, total - i * PART)))]), 'part');
    await session.call({ method: 'POST', url: `${API}/media/upload/${id}/append`, body: form, timeoutMs: 120_000 });
  }
  let info = (await session.call({ method: 'POST', url: `${API}/media/upload/${id}/finalize` })).body.data?.processing_info;
  const ready = await poll(ctx, async () => {
    if (!info || info.state === 'succeeded') return true;
    if (info.state === 'failed') {
      throw mediaRefused('X', 'video', str(info.error?.message) ?? 'no reason given', 'It takes MP4 or MOV with H.264, up to 60 fps.');
    }
    try {
      info = (await session.get(`${API}/media/upload`, { command: 'STATUS', media_id: id })).data?.processing_info;
    } catch (err) {
      if (!isPassing(err)) throw err;
    }
    return !info || info.state === 'succeeded' ? true : undefined;
  });
  if (!ready) throw stillProcessing(ctx, 'X', 'video');
  return id;
}

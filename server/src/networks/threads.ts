import type { AppContext } from '../context.js';
import { num, str, toUnixSeconds } from '../meta/instagram.js';
import { ApiError, callApi } from './http.js';
import type { OpArgsOf } from './ops.js';
import { isPassing, mediaRefused, poll, readyMedia, stillProcessing, uncertain } from './publishing.js';
import { checkLogin, Session } from './session.js';
import { toConnection, updateChannel } from './store.js';
import type { Channel, Discovered, Published } from './types.js';

const API = 'https://graph.threads.com/v1.0';
const PROFILE = 'id,username,name,threads_biography,is_verified';

const profileUrl = (username: string | null) => (username ? `https://www.threads.com/@${username}` : null);

export async function discoverThreads(ctx: AppContext, token: string): Promise<Discovered> {
  // The login names the account too, but as a number that JavaScript can't hold exactly.
  const { body: me } = await callApi(ctx.fetch, 'threads', { url: `${API}/me`, query: { fields: PROFILE }, token });
  if (!me.id) return { account: { id: '', name: '' }, channels: [] };
  const id = String(me.id);
  const username = str(me.username);
  const name = str(me.name) || username || id;
  return { account: { id, name }, channels: [{ id, name, handle: username, url: profileUrl(username) }] };
}

const DAY = 86_400_000;
/** Threads renews a login only while it is valid, so a workspace that rests for two months would lose it. */
const RENEW_WITH_DAYS_LEFT = 30;
const PER_RUN = 100;

/** Renews the logins that have less than half of their 60 days left. The scheduler calls this every hour. */
export async function keepThreads(ctx: AppContext, o: { stopping: () => boolean }): Promise<void> {
  const due = ctx.db.all(
    "SELECT * FROM connections WHERE network = 'threads' AND status = 'connected' AND token_expires_at < ? ORDER BY token_expires_at LIMIT ?",
    Date.now() + RENEW_WITH_DAYS_LEFT * DAY,
    PER_RUN,
  );
  for (const row of due) {
    if (o.stopping()) return;
    await checkLogin(ctx, toConnection(row));
  }
}

// ---------- Reading ----------

/** Follows the pages of a list until `limit` rows are there. */
async function pages(session: Session, path: string, query: Record<string, string | number | boolean | undefined>, limit: number): Promise<{ rows: any[]; complete: boolean }> {
  const rows: any[] = [];
  for (let after: string | undefined; ; ) {
    const page = await session.get(`${API}${path}`, { ...query, limit: Math.min(100, limit - rows.length), after });
    rows.push(...(page.data ?? []));
    const next = str(page.paging?.cursors?.after);
    if (!next || next === after || (page.data ?? []).length === 0) return { rows, complete: true };
    if (rows.length >= limit) return { rows: rows.slice(0, limit), complete: false };
    after = next;
  }
}

/** One number for the whole time, however the metric wraps it. */
const total = (m: any): number | null => num(m?.total_value?.value) ?? num(m?.values?.[0]?.value);
const byName = (data: any): Map<string, any> => new Map((data ?? []).map((m: any) => [String(m.name), m]));

export async function threadsProfile(ctx: AppContext, account: Channel) {
  const session = new Session(ctx, account);
  const me = await session.get(`${API}/me`, { fields: PROFILE });
  const username = str(me.username) ?? account.handle;
  let followersCount: number | null = null;
  try {
    followersCount = total(byName((await session.get(`${API}/${account.id}/threads_insights`, { metric: 'followers_count' })).data).get('followers_count'));
  } catch (err) {
    // Without the permission for numbers, the profile is still worth showing.
    if (!(err instanceof ApiError) || err.kind === 'auth') throw err;
  }
  updateChannel(ctx.db, account, { name: str(me.name) || username || undefined, handle: username, followers: followersCount });
  return { username, name: str(me.name), biography: str(me.threads_biography), verified: me.is_verified === true, followersCount };
}

const POST_FIELDS = 'id,text,media_type,permalink,timestamp,has_replies,is_quote_post,topic_tag,link_attachment_url';

export async function threadsPosts(ctx: AppContext, account: Channel, o: { limit: number; since?: string; until?: string }) {
  const query = { fields: POST_FIELDS, since: o.since && toUnixSeconds(o.since, 'since'), until: o.until && toUnixSeconds(o.until, 'until') };
  const { rows } = await pages(new Session(ctx, account), `/${account.id}/threads`, query, o.limit);
  // Reposts of somebody else's posts are in the list too. They have no text and no numbers.
  return rows
    .filter((p) => p.media_type !== 'REPOST_FACADE')
    .map((p) => ({
      id: String(p.id),
      text: str(p.text),
      mediaType: str(p.media_type),
      createdTime: str(p.timestamp),
      permalink: str(p.permalink),
      hasReplies: typeof p.has_replies === 'boolean' ? p.has_replies : null,
      isQuote: p.is_quote_post === true,
      topicTag: str(p.topic_tag),
      link: str(p.link_attachment_url),
    }));
}

export const THREADS_METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes', 'shares'] as const;

/** One call per post. A post that Threads refuses doesn't spoil the others. */
export async function threadsPostInsights(ctx: AppContext, account: Channel, postIds: string[]) {
  const session = new Session(ctx, account);
  const results: Array<{ postId: string; metrics: Record<string, number | null> }> = [];
  const errors: Array<{ postId: string; error: string }> = [];
  for (const postId of postIds) {
    try {
      const got = byName((await session.get(`${API}/${postId}/insights`, { metric: THREADS_METRICS.join(',') })).data);
      results.push({ postId, metrics: Object.fromEntries(THREADS_METRICS.map((m) => [m, total(got.get(m))])) });
    } catch (err) {
      // These concern the account, so the next post would fail the same way.
      if (!(err instanceof ApiError) || err.kind === 'auth' || err.kind === 'rate_limit') throw err;
      errors.push({ postId, error: err.message });
    }
  }
  return { results, errors };
}

/** Threads has no numbers of an account from before this moment, on April 13, 2024, and refuses to be asked about them. */
const NUMBERS_SINCE = 1_712_991_600;

/** `endDate` counts too. */
export async function threadsInsights(ctx: AppContext, account: Channel, o: { startDate: string; endDate: string }) {
  const session = new Session(ctx, account);
  const until = Math.min(toUnixSeconds(o.endDate, 'endDate') + DAY / 1000, Math.floor(Date.now() / 1000));
  const since = Math.max(toUnixSeconds(o.startDate, 'startDate'), NUMBERS_SINCE);
  const window = { since, until };
  const got = byName((await session.get(`${API}/${account.id}/threads_insights`, { metric: 'views,likes,replies,reposts,quotes,clicks', ...window })).data);
  const followers = byName((await session.get(`${API}/${account.id}/threads_insights`, { metric: 'followers_count' })).data);
  const views = (got.get('views')?.values ?? []).map((v: any) => ({ endTime: str(v.end_time), value: num(v.value) }));
  const links = (got.get('clicks')?.link_total_values ?? []).map((l: any) => ({ url: str(l.link_url), clicks: num(l.value) ?? 0 }));
  const sum = (list: Array<number | null>) => list.reduce<number>((a, b) => a + (b ?? 0), 0);
  return {
    startDate: new Date(since * 1000).toISOString().slice(0, 10),
    endDate: o.endDate,
    followersCount: total(followers.get('followers_count')),
    totals: {
      views: sum(views.map((v: { value: number | null }) => v.value)),
      ...Object.fromEntries(['likes', 'replies', 'reposts', 'quotes'].map((m) => [m, total(got.get(m))])),
      linkClicks: sum(links.map((l: { clicks: number }) => l.clicks)),
    },
    viewsByDay: views,
    clicksByLink: links,
  };
}

const REPLY_FIELDS = 'id,text,username,permalink,timestamp,media_type,replied_to,is_reply_owned_by_me,hide_status';

/** Everything that was said under a post, with replies to replies. */
export async function threadsReplies(ctx: AppContext, account: Channel, postId: string, limit: number) {
  const { rows, complete } = await pages(new Session(ctx, account), `/${postId}/conversation`, { fields: REPLY_FIELDS, reverse: true }, limit);
  const answered = new Set(rows.filter((r) => r.is_reply_owned_by_me === true).map((r) => String(r.replied_to?.id)));
  const replies = rows.map((r) => {
    const id = String(r.id);
    const byMe = r.is_reply_owned_by_me === true;
    const to = r.replied_to?.id === undefined ? null : String(r.replied_to.id);
    return {
      id,
      text: str(r.text),
      authorUsername: str(r.username),
      createdTime: str(r.timestamp),
      permalink: str(r.permalink),
      mediaType: str(r.media_type),
      byMe,
      // Null: the list was cut off, so an answer may stand in the part that is missing.
      answered: byMe ? null : answered.has(id) ? true : complete ? false : null,
      repliedTo: to === postId ? null : to,
      hideStatus: str(r.hide_status),
    };
  });
  return { replies, complete };
}

// ---------- Writing ----------

const form = (o: Record<string, string | boolean | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).flatMap(([k, v]) => (v === undefined || v === '' ? [] : [[k, String(v)]])));

/** The first of two steps. Nothing is public yet, and Threads drops what isn't published after a day. */
async function container(session: Session, o: Record<string, string | boolean | undefined>): Promise<string> {
  const { body } = await session.call({ method: 'POST', url: `${API}/${session.channel.id}/threads`, form: form(o), timeoutMs: 120_000 });
  return String(body.id);
}

const LIMITS = 'It takes JPEG and PNG photos at least 320 pixels wide, and MP4 or MOV videos of up to 5 minutes with 23 to 60 fps.';
const statusOf = async (session: Session, id: string) => session.get(`${API}/${id}`, { fields: 'status,error_message' });

async function ready(ctx: AppContext, session: Session, id: string, kind: 'photo' | 'video' | 'post'): Promise<void> {
  const done = await poll(ctx, async () => {
    let s: any;
    try {
      s = await statusOf(session, id);
    } catch (err) {
      if (!isPassing(err)) throw err;
      return undefined;
    }
    if (s.status === 'ERROR' || s.status === 'EXPIRED') throw mediaRefused('Threads', kind, str(s.error_message) ?? 'no reason given', kind === 'post' ? '' : LIMITS);
    return s.status === 'IN_PROGRESS' ? undefined : true;
  });
  if (!done) throw stillProcessing(ctx, 'Threads', kind);
}

/** The second step. Null: the post is out, but Threads doesn't say which one it is. */
async function publish(session: Session, creationId: string): Promise<string | null> {
  const send = () => session.call({ method: 'POST', url: `${API}/${session.channel.id}/threads_publish`, form: { creation_id: creationId }, publishes: true, timeoutMs: 60_000 });
  try {
    return str((await send()).body.id);
  } catch (err) {
    if (!(err instanceof ApiError) || !err.uncertain) throw err;
    const status = await statusOf(session, creationId).then((s) => s.status, () => undefined);
    if (status !== 'PUBLISHED') throw uncertain('Threads', err.message);
    // Once a post is out, asking again only gives its id. That is a bonus.
    return send().then((r) => str(r.body.id), () => null);
  }
}

const permalinkOf = (session: Session, id: string): Promise<string | null> => session.get(`${API}/${id}`, { fields: 'permalink' }).then((p) => str(p.permalink), () => null);

export async function publishThreadsPost(ctx: AppContext, account: Channel, a: OpArgsOf<'threads_create_post'>): Promise<Published> {
  const session = new Session(ctx, account);
  const media = (a.mediaIds ?? []).map((id, i) => {
    const rec = readyMedia(ctx, account.workspaceId, id);
    const kind = rec.kind === 'video' ? ('video' as const) : ('photo' as const);
    return { kind, item: { media_type: kind === 'video' ? 'VIDEO' : 'IMAGE', [kind === 'video' ? 'video_url' : 'image_url']: ctx.media.publishUrl(rec), alt_text: a.altTexts?.[i] } };
  });
  const post = {
    text: a.text,
    topic_tag: a.topicTag,
    reply_control: a.replyControl,
    is_made_with_ai: a.madeWithAi || undefined,
  };
  const slowest = media.length === 0 ? 'post' : media.some((m) => m.kind === 'video') ? 'video' : 'photo';
  let id: string;
  if (media.length > 1) {
    const children: string[] = [];
    for (const m of media) children.push(await container(session, { ...m.item, is_carousel_item: true }));
    for (const [i, child] of children.entries()) await ready(ctx, session, child, media[i]!.kind);
    id = await container(session, { media_type: 'CAROUSEL', children: children.join(','), ...post });
  } else {
    id = await container(session, media[0] ? { ...media[0].item, ...post } : { media_type: 'TEXT', link_attachment: a.link, ...post });
  }
  await ready(ctx, session, id, slowest);
  const postId = await publish(session, id);
  if (!postId) return { postId: null, permalink: account.url, note: 'Threads accepted the post but did not say its id. Check the profile.' };
  return { postId, permalink: await permalinkOf(session, postId) };
}

export async function threadsReply(ctx: AppContext, account: Channel, postId: string, text: string): Promise<{ replyId: string | null; permalink: string | null }> {
  const session = new Session(ctx, account);
  const id = await container(session, { media_type: 'TEXT', text, reply_to_id: postId });
  await ready(ctx, session, id, 'post');
  const replyId = await publish(session, id);
  return { replyId, permalink: replyId && (await permalinkOf(session, replyId)) };
}

export async function setThreadsReplyHidden(ctx: AppContext, account: Channel, replyId: string, hidden: boolean): Promise<boolean> {
  const { body } = await new Session(ctx, account).call({ method: 'POST', url: `${API}/${replyId}/manage_reply`, form: { hide: String(hidden) } });
  return body.success === true;
}

export async function deleteThreadsPost(ctx: AppContext, account: Channel, postId: string): Promise<boolean> {
  const { body } = await new Session(ctx, account).call({ method: 'DELETE', url: `${API}/${postId}` });
  return body.success === true;
}

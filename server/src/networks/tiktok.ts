import type { AppContext } from '../context.js';
import { videoFacts } from '../media/mp4.js';
import { MediaError, type MediaRecord } from '../media/store.js';
import { num, str, toUnixSeconds } from '../meta/instagram.js';
import { PublishError } from '../meta/publish.js';
import { PlanError } from '../plans/common.js';
import { ApiError, callApi } from './http.js';
import { TIKTOK_VISIBILITY, type NetworkStep, type OpArgsOf, type TikTokVisibility } from './ops.js';
import { goPublic, isPassing, poll, readPart, readyMedia, uncertain, uploadAddress } from './publishing.js';
import { Session } from './session.js';
import { updateChannel } from './store.js';
import { CHOICE_GONE, DRAFT_BUSY, DRAFT_READY, TIKTOK_BUSY, tiktokRefusal, tooLongText } from './tiktok-text.js';
import type { Channel, Discovered, Published } from './types.js';

const API = 'https://open.tiktokapis.com/v2';

const profileUrl = (username: string | null) => (username ? `https://www.tiktok.com/@${username}` : null);
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

export async function discoverTikTok(ctx: AppContext, token: string): Promise<Discovered> {
  const ask = async (fields: string) => (await callApi(ctx.fetch, 'tiktok', { url: `${API}/user/info/`, query: { fields }, token })).body.data?.user ?? {};
  let me: any;
  try {
    me = await ask('open_id,display_name,username');
  } catch (err) {
    // Without the permission for the profile, TikTok refuses the user name, but the account can still be connected.
    if (!(err instanceof ApiError) || err.kind !== 'permission') throw err;
    me = await ask('open_id,display_name');
  }
  if (!me.open_id) return { account: { id: '', name: '' }, channels: [] };
  const id = String(me.open_id);
  const username = str(me.username);
  const name = str(me.display_name) || username || id;
  return { account: { id, name }, channels: [{ id, name, handle: username, url: profileUrl(username) }] };
}

// ---------- Reading ----------

export async function tiktokProfile(ctx: AppContext, account: Channel) {
  const session = new Session(ctx, account);
  const fields = 'open_id,display_name,username,bio_description,is_verified,follower_count,following_count,likes_count,video_count';
  const me = (await session.get(`${API}/user/info/`, { fields })).data?.user ?? {};
  const username = str(me.username) ?? account.handle;
  const followersCount = num(me.follower_count);
  updateChannel(ctx.db, account, { name: str(me.display_name) || username || undefined, handle: username, followers: followersCount });
  return {
    username,
    name: str(me.display_name),
    biography: str(me.bio_description),
    verified: me.is_verified === true,
    followersCount,
    followingCount: num(me.following_count),
    likesCount: num(me.likes_count),
    postCount: num(me.video_count),
  };
}

const POST_FIELDS = 'id,create_time,share_url,title,video_description,duration,width,height,like_count,comment_count,share_count,view_count,is_aigc';
const PAGE = 20;

const toPost = (v: any) => ({
  id: String(v.id),
  // TikTok cuts both off after 150 characters.
  text: str(v.video_description) || str(v.title),
  createdTime: num(v.create_time) === null ? null : new Date(num(v.create_time)! * 1000).toISOString(),
  permalink: str(v.share_url),
  durationSeconds: num(v.duration),
  width: num(v.width),
  height: num(v.height),
  views: num(v.view_count),
  likes: num(v.like_count),
  comments: num(v.comment_count),
  shares: num(v.share_count),
  madeWithAi: v.is_aigc === true,
});

/** Public posts only, newest first: TikTok doesn't list any others. */
export async function tiktokPosts(ctx: AppContext, account: Channel, o: { limit: number; since?: string; until?: string }) {
  const session = new Session(ctx, account);
  const since = o.since === undefined ? -Infinity : toUnixSeconds(o.since, 'since');
  const until = o.until === undefined ? Infinity : toUnixSeconds(o.until, 'until');
  const found: any[] = [];
  for (let cursor = until === Infinity ? undefined : until * 1000; ; ) {
    const { data } = (await session.call({ method: 'POST', url: `${API}/video/list/`, query: { fields: POST_FIELDS }, json: { max_count: PAGE, ...(cursor === undefined ? {} : { cursor }) } })).body;
    const videos = list(data?.videos);
    const inTime = videos.filter((v) => Number(v.create_time) >= since && Number(v.create_time) < until);
    found.push(...inTime);
    const next = num(data?.cursor);
    const past = videos.some((v) => Number(v.create_time) < since);
    if (data?.has_more !== true || past || next === null || next === cursor || videos.length === 0 || found.length >= o.limit) {
      return { posts: found.slice(0, o.limit).map(toPost), complete: found.length <= o.limit && (data?.has_more !== true || past || videos.length === 0) };
    }
    cursor = next;
  }
}

export async function tiktokPostsById(ctx: AppContext, account: Channel, ids: string[]) {
  const { body } = await new Session(ctx, account).call({ method: 'POST', url: `${API}/video/query/`, query: { fields: POST_FIELDS }, json: { filters: { video_ids: ids } } });
  const posts = list(body.data?.videos).map(toPost);
  // Private posts, deleted ones and those of others are simply missing in the answer.
  return { posts, notFound: ids.filter((id) => !posts.some((p) => p.id === id)) };
}

// ---------- What the account may post ----------

const LEVELS: Record<TikTokVisibility, string> = { everyone: 'PUBLIC_TO_EVERYONE', friends: 'MUTUAL_FOLLOW_FRIENDS', followers: 'FOLLOWER_OF_CREATOR', only_me: 'SELF_ONLY' };

export interface Creator {
  nickname: string;
  /** Who a post can be shown to. The account and TikTok's check of the app decide that. */
  visibility: TikTokVisibility[];
  comments: boolean;
  duet: boolean;
  stitch: boolean;
  maxVideoSeconds: number | null;
}

/** TikTok wants to be asked before every post: what an account may do changes with its settings, and with how much it has posted. */
export async function creatorInfo(ctx: AppContext, account: Channel): Promise<Creator> {
  const { data } = (await new Session(ctx, account).call({ method: 'POST', url: `${API}/post/publish/creator_info/query/`, json: {} })).body;
  const allowed = list(data?.privacy_level_options);
  return {
    nickname: str(data?.creator_nickname) || account.name,
    visibility: TIKTOK_VISIBILITY.filter((v) => allowed.includes(LEVELS[v]) && (ctx.cfg.tiktok.audited || v === 'only_me')),
    comments: data?.comment_disabled !== true,
    duet: data?.duet_disabled !== true,
    stitch: data?.stitch_disabled !== true,
    maxVideoSeconds: num(data?.max_video_post_duration_sec),
  };
}

/** How long the video of a post is, if it is longer than this account may post. */
export function tooLong(ctx: AppContext, workspaceId: string, mediaIds: string[], creator: Creator): { seconds: number; max: number } | undefined {
  const rec = ctx.media.get(workspaceId, mediaIds[0]!);
  const seconds = rec?.status === 'ready' && rec.kind === 'video' ? videoFacts(ctx.media.filePath(rec))?.seconds : undefined;
  const max = creator.maxVideoSeconds;
  return seconds !== undefined && max !== null && seconds > max ? { seconds: Math.ceil(seconds), max } : undefined;
}

// ---------- Publishing ----------

const refused = (reason: string | null): PublishError => new PublishError('container_error', tiktokRefusal(reason));

/** TikTok takes up to 64 MB in one go, and any size up to that per part. */
const FILE_PART = 16 * 1024 * 1024;

/**
 * Starts a post. TikTok goes on by itself with one whose files it fetches, so such a call is made only once: a repeated one
 * could post twice. If Tern sends the file, nothing happens before that.
 */
const start = async (session: Session, path: string, json: unknown, publishes = true): Promise<any> =>
  (await goPublic('TikTok', () => session.call({ method: 'POST', url: `${API}/post/publish/${path}/init/`, json, publishes, timeoutMs: 60_000 }))).body.data ?? {};

const publishIdOf = (data: any): string => {
  if (typeof data.publish_id === 'string' && data.publish_id) return data.publish_id;
  throw new PublishError('publish_uncertain', 'TikTok took the post but did not say its id. Check the profile before trying again.');
};

/** Sends the parts one after another. The post starts with the last one. */
async function upload(ctx: AppContext, session: Session, rec: MediaRecord, address: string): Promise<void> {
  const size = rec.byteSize!;
  const parts = Math.max(1, Math.floor(size / FILE_PART));
  for (let i = 0; i < parts; i++) {
    const from = i * FILE_PART;
    const last = i === parts - 1;
    const length = last ? size - from : FILE_PART;
    const body = await readPart(ctx, rec, from, length);
    const headers = { 'content-type': rec.mimeType!, 'content-range': `bytes ${from}-${from + length - 1}/${size}` };
    try {
      await session.callOpen({ method: 'PUT', url: address, headers, body, publishes: last, timeoutMs: 600_000 });
    } catch (err) {
      // The file may have arrived all the same, and then TikTok goes on with it. Its status tells.
      if (last && err instanceof ApiError && err.uncertain) return;
      throw new PublishError('upload_failed', `The upload to TikTok broke off (${(err instanceof Error ? err.message : String(err)).replace(/\.$/, '')}). Nothing was published.`);
    }
  }
}

/** Hands a video over. TikTok fetches it from this server if its domain is confirmed there; otherwise Tern sends the file. */
async function sendVideo(ctx: AppContext, session: Session, rec: MediaRecord, path: string, post: Record<string, unknown>): Promise<string> {
  if (ctx.cfg.mediaPublicBaseUrl.startsWith('https:')) {
    try {
      return publishIdOf(await start(session, path, { ...post, source_info: { source: 'PULL_FROM_URL', video_url: ctx.media.publishUrl(rec) } }));
    } catch (err) {
      const notPublic = err instanceof MediaError && err.code === 'public_url_required';
      if (!notPublic && !(err instanceof ApiError && err.code === 'url_ownership_unverified')) throw err;
    }
  }
  const size = rec.byteSize!;
  const parts = Math.max(1, Math.floor(size / FILE_PART));
  const data = await start(session, path, { ...post, source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: parts === 1 ? size : FILE_PART, total_chunk_count: parts } }, false);
  const id = publishIdOf(data);
  await upload(ctx, session, rec, uploadAddress('TikTok', 'tiktokapis.com', data.upload_url));
  return id;
}

const sendPhotos = async (ctx: AppContext, session: Session, recs: MediaRecord[], mode: 'DIRECT_POST' | 'MEDIA_UPLOAD', post: Record<string, unknown>, madeWithAi = false): Promise<string> =>
  publishIdOf(
    await start(session, 'content', {
      media_type: 'PHOTO',
      post_mode: mode,
      post_info: post,
      source_info: { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: recs.map((rec) => ctx.media.publishUrl1080(rec)) },
      ...(madeWithAi ? { is_aigc: true } : {}),
    }),
  );

type Outcome = { state: 'busy' } | { state: 'inbox' } | { state: 'done'; postId: string | null };

/** What became of a post. Throws if TikTok refused it. */
async function outcomeOf(session: Session, publishId: string): Promise<Outcome> {
  const { data } = (await session.call({ method: 'POST', url: `${API}/post/publish/status/fetch/`, json: { publish_id: publishId } })).body;
  if (data?.status === 'FAILED') throw refused(str(data.fail_reason));
  if (data?.status === 'SEND_TO_USER_INBOX') return { state: 'inbox' };
  if (data?.status !== 'PUBLISH_COMPLETE') return { state: 'busy' };
  // TikTok really spells it like this. It only tells the id once it has checked a public post.
  const [id] = list(data.publicaly_available_post_id);
  return { state: 'done', postId: id === undefined ? null : String(id) };
}

/** Waits until TikTok has finished. False if that takes too long. TikTok has the post by now, so other problems leave open what became of it. */
const waitFor = (ctx: AppContext, session: Session, publishId: string): Promise<Exclude<Outcome, { state: 'busy' }> | false> =>
  poll(ctx, async () => {
    try {
      const now = await outcomeOf(session, publishId);
      return now.state === 'busy' ? undefined : now;
    } catch (err) {
      if (isPassing(err)) return undefined;
      throw err instanceof PublishError ? err : uncertain('TikTok', err instanceof Error ? err.message : String(err));
    }
  });

const linkTo = (account: Channel, postId: string, video: boolean): string | null => (account.handle ? `${profileUrl(account.handle)}/${video ? 'video' : 'photo'}/${postId}` : null);

export async function publishTikTokPost(ctx: AppContext, account: Channel, a: OpArgsOf<'tiktok_create_post'>): Promise<Published> {
  const session = new Session(ctx, account);
  const recs = a.mediaIds.map((id) => readyMedia(ctx, account.workspaceId, id));
  const video = recs[0]!.kind === 'video';
  const creator = await creatorInfo(ctx, account);
  if (!a.visibility || !creator.visibility.includes(a.visibility)) throw new PlanError('choice_not_allowed', CHOICE_GONE);
  const long = tooLong(ctx, account.workspaceId, a.mediaIds, creator);
  if (long) throw new PlanError('wrong_length', tooLongText(long.seconds, long.max));
  const post = {
    privacy_level: LEVELS[a.visibility],
    disable_comment: !(a.allowComments && creator.comments),
    brand_organic_toggle: a.advertises === 'own_brand' || a.advertises === 'both',
    brand_content_toggle: a.advertises === 'paid_partnership' || a.advertises === 'both',
  };
  const publishId = video
    ? await sendVideo(ctx, session, recs[0]!, 'video', {
        post_info: {
          ...post,
          title: a.text || undefined,
          disable_duet: !(a.allowDuet && creator.duet),
          disable_stitch: !(a.allowStitch && creator.stitch),
          video_cover_timestamp_ms: a.coverMs,
          is_aigc: a.madeWithAi === true,
        },
      })
    : await sendPhotos(ctx, session, recs, 'DIRECT_POST', { ...post, title: a.title || undefined, description: a.text || undefined, auto_add_music: a.addMusic === true }, a.madeWithAi);
  const done = await waitFor(ctx, session, publishId);
  if (!done) return { postId: null, permalink: null, note: TIKTOK_BUSY, publishId };
  if (done.state === 'done' && done.postId) return { postId: done.postId, permalink: linkTo(account, done.postId, video) };
  // TikTok checks public posts before it gives them an address, so the scheduler asks again later.
  return { postId: null, permalink: null, ...(a.visibility === 'everyone' ? { publishId } : {}) };
}

export async function sendTikTokDraft(ctx: AppContext, account: Channel, a: OpArgsOf<'tiktok_send_draft'>): Promise<Published> {
  const session = new Session(ctx, account);
  const recs = a.mediaIds.map((id) => readyMedia(ctx, account.workspaceId, id));
  const publishId =
    recs[0]!.kind === 'video'
      ? await sendVideo(ctx, session, recs[0]!, 'inbox/video', {})
      : await sendPhotos(ctx, session, recs, 'MEDIA_UPLOAD', { title: a.title || undefined, description: a.text || undefined });
  const done = await waitFor(ctx, session, publishId);
  return { postId: null, permalink: null, note: done ? DRAFT_READY : DRAFT_BUSY, ...(done ? {} : { publishId }) };
}

/** What is known by now about a post that TikTok hadn't finished with. With `publishId`, it is worth asking again later. */
export async function laterOutcome(ctx: AppContext, account: Channel, publishId: string, step: NetworkStep): Promise<Published | undefined> {
  if (step.op !== 'tiktok_create_post' && step.op !== 'tiktok_send_draft') return undefined;
  const now = await outcomeOf(new Session(ctx, account), publishId);
  const nothing = { postId: null, permalink: null };
  if (now.state === 'busy') return undefined;
  if (step.op === 'tiktok_send_draft') return { ...nothing, ...(now.state === 'inbox' ? { note: DRAFT_READY } : {}) };
  if (now.state === 'done' && now.postId) {
    const { mediaIds } = step.args;
    // The file may be gone from the library by now. A single one was most likely a video.
    return { postId: now.postId, permalink: linkTo(account, now.postId, mediaIds.length === 1 && ctx.media.get(account.workspaceId, mediaIds[0]!)?.kind !== 'image') };
  }
  return { ...nothing, ...(step.args.visibility === 'everyone' ? { publishId } : {}) };
}

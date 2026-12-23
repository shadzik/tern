import fsp from 'node:fs/promises';
import type { AppContext } from '../context.js';
import type { MediaRecord } from '../media/store.js';
import { str } from '../meta/instagram.js';
import { PublishError } from '../meta/publish.js';
import { ApiError, callApi, count, type ApiResponse } from './http.js';
import type { OpArgsOf } from './ops.js';
import { isPassing, mediaRefused, poll, readPart, readyMedia, uncertain, uploadAddress } from './publishing.js';
import { Session } from './session.js';
import { updateChannel } from './store.js';
import type { Channel, Discovered, Published } from './types.js';

const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3';
const REPORTS = 'https://youtubeanalytics.googleapis.com/v2/reports';
const CHANNEL_PARTS = 'snippet,statistics,contentDetails';

const toChannel = (c: any) => ({
  id: String(c.id),
  name: str(c.snippet?.title) ?? '',
  handle: str(c.snippet?.customUrl)?.replace(/^@/, '') ?? null,
  url: `https://www.youtube.com/channel/${c.id}`,
  followers: c.statistics?.hiddenSubscriberCount ? null : count(c.statistics?.subscriberCount),
  data: { uploads: str(c.contentDetails?.relatedPlaylists?.uploads) },
});

/** A Google login covers the one channel that was picked on Google's page. */
export async function discoverYouTube(ctx: AppContext, token: string): Promise<Discovered> {
  const { body } = await callApi(ctx.fetch, 'youtube', { url: `${API}/channels`, query: { part: CHANNEL_PARTS, mine: true }, token });
  const channels = (body.items ?? []).map(toChannel);
  return { account: { id: channels[0]?.id ?? '', name: channels[0]?.name ?? '' }, channels };
}

const readOwnChannel = async (session: Session, id: string): Promise<any> =>
  ((await session.get(`${API}/channels`, { part: CHANNEL_PARTS, mine: true })).items ?? []).find((c: any) => c.id === id);

/** The channel as it is on YouTube now. Undefined if the login no longer has it. */
export async function ownChannel(session: Session, id: string): Promise<Discovered['channels'][number] | undefined> {
  const item = await readOwnChannel(session, id);
  return item && toChannel(item);
}

export async function channelProfile(ctx: AppContext, channel: Channel) {
  const item = await readOwnChannel(new Session(ctx, channel), channel.id);
  if (!item) return {};
  const fresh = toChannel(item);
  updateChannel(ctx.db, channel, fresh);
  return { subscriberCount: fresh.followers, viewCount: count(item.statistics?.viewCount), videoCount: count(item.statistics?.videoCount) };
}

// ---------- Reading ----------

function seconds(duration: unknown): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(typeof duration === 'string' ? duration : '');
  return m ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0) : null;
}

/** Leaves out videos that don't exist any more. */
export async function videosById(session: Session, ids: string[], parts: string): Promise<Map<string, any>> {
  const found = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 50) {
    const body = await session.get(`${API}/videos`, { part: parts, id: ids.slice(i, i + 50).join(','), maxResults: 50 });
    for (const v of body.items ?? []) found.set(String(v.id), v);
  }
  return found;
}

export async function recentVideos(ctx: AppContext, channel: Channel, limit: number) {
  const session = new Session(ctx, channel);
  const uploads = str(channel.data['uploads']);
  if (!uploads) return [];
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    let body: any;
    try {
      body = await session.get(`${API}/playlistItems`, { part: 'contentDetails', playlistId: uploads, maxResults: Math.min(50, limit - ids.length), pageToken });
    } catch (err) {
      // A channel without any upload has no uploads playlist yet.
      if (err instanceof ApiError && err.httpStatus === 404) return [];
      throw err;
    }
    ids.push(...(body.items ?? []).map((i: any) => String(i.contentDetails?.videoId)));
    pageToken = body.nextPageToken;
  } while (pageToken && ids.length < limit);
  const videos = await videosById(session, ids, 'snippet,statistics,contentDetails,status');
  return ids.flatMap((id) => {
    const v = videos.get(id);
    if (!v) return [];
    return {
      videoId: id,
      title: str(v.snippet?.title),
      publishedAt: str(v.snippet?.publishedAt),
      durationSec: seconds(v.contentDetails?.duration),
      privacyStatus: str(v.status?.privacyStatus),
      views: count(v.statistics?.viewCount),
      likes: count(v.statistics?.likeCount),
      comments: count(v.statistics?.commentCount),
      url: `https://www.youtube.com/watch?v=${id}`,
    };
  });
}

export interface ReportQuery {
  startDate: string;
  endDate: string;
  metrics: string[];
  dimensions?: string[];
  filters?: string;
  sort?: string;
  rowLimit?: number;
}

/** A YouTube Analytics report, with each row as an object. Both dates are included. */
export async function report(ctx: AppContext, channel: Channel, q: ReportQuery): Promise<Array<Record<string, unknown>>> {
  const body = await new Session(ctx, channel).get(REPORTS, {
    // MINE is the channel that was picked at login, which is this one.
    ids: 'channel==MINE',
    startDate: q.startDate,
    endDate: q.endDate,
    metrics: q.metrics.join(','),
    dimensions: q.dimensions?.length ? q.dimensions.join(',') : undefined,
    filters: q.filters,
    sort: q.sort,
    maxResults: q.rowLimit,
  });
  const names: string[] = (body.columnHeaders ?? []).map((h: any) => String(h.name));
  return (body.rows ?? []).map((r: unknown[]) => Object.fromEntries(names.map((n, i) => [n, r[i] ?? null])));
}

export async function topVideos(ctx: AppContext, channel: Channel, q: { startDate: string; endDate: string; rowLimit: number }) {
  const rows = await report(ctx, channel, {
    ...q,
    dimensions: ['video'],
    sort: '-views',
    metrics: ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage', 'subscribersGained', 'likes', 'comments', 'shares'],
  });
  const videos = await videosById(new Session(ctx, channel), rows.map((r) => String(r['video'])), 'snippet,contentDetails');
  return rows.map(({ video, ...metrics }) => {
    const v = videos.get(String(video));
    return {
      videoId: video,
      // Deleted videos keep their numbers but have no title any more.
      title: str(v?.snippet?.title),
      publishedAt: str(v?.snippet?.publishedAt),
      durationSec: seconds(v?.contentDetails?.duration),
      url: `https://www.youtube.com/watch?v=${video}`,
      ...metrics,
    };
  });
}

export async function videoComments(ctx: AppContext, channel: Channel, o: { videoId?: string; limit: number; held: boolean }) {
  const session = new Session(ctx, channel);
  const row = (c: any) => ({
    id: String(c.id),
    text: str(c.snippet?.textOriginal) ?? str(c.snippet?.textDisplay),
    authorName: str(c.snippet?.authorDisplayName),
    byChannel: c.snippet?.authorChannelId?.value === channel.id,
    publishedAt: str(c.snippet?.publishedAt),
    likeCount: count(c.snippet?.likeCount),
  });
  const rows: Array<Record<string, unknown>> = [];
  let pageToken: string | undefined;
  do {
    const body = await session.get(`${API}/commentThreads`, {
      part: 'snippet,replies',
      ...(o.videoId ? { videoId: o.videoId } : { allThreadsRelatedToChannelId: channel.id }),
      moderationStatus: o.held ? 'heldForReview' : undefined,
      order: 'time',
      textFormat: 'plainText',
      maxResults: Math.min(100, o.limit - rows.length),
      pageToken,
    });
    for (const t of body.items ?? []) {
      const replies = (t.replies?.comments ?? []).map(row);
      const totalReplies = count(t.snippet?.totalReplyCount) ?? 0;
      rows.push({
        ...row(t.snippet?.topLevelComment ?? {}),
        videoId: str(t.snippet?.videoId),
        canReply: t.snippet?.canReply !== false,
        replies,
        // YouTube includes only a few replies in this list.
        ...(totalReplies > replies.length ? { totalReplies } : {}),
      });
    }
    pageToken = body.nextPageToken;
  } while (pageToken && rows.length < o.limit);
  return rows.slice(0, o.limit);
}

// ---------- Writing ----------

export async function replyToVideoComment(ctx: AppContext, channel: Channel, commentId: string, text: string): Promise<string> {
  const { body } = await new Session(ctx, channel).call({
    method: 'POST',
    url: `${API}/comments`,
    query: { part: 'snippet' },
    // Replies hang on the first comment of a thread; a reply's own id is "<thread>.<reply>".
    json: { snippet: { parentId: commentId.split('.')[0], textOriginal: text } },
    publishes: true,
  });
  return String(body.id);
}

/** Hiding sends a comment to the channel's "held for review" list. YouTube's "rejected" could not be undone. */
export async function setVideoCommentHidden(ctx: AppContext, channel: Channel, commentId: string, hidden: boolean): Promise<void> {
  await new Session(ctx, channel).call({
    method: 'POST',
    url: `${API}/comments/setModerationStatus`,
    query: { id: commentId, moderationStatus: hidden ? 'heldForReview' : 'published' },
  });
}

/** Parts of a video must be a multiple of 256 KB. */
const PART = 8 * 1024 * 1024;
const MAX_FAILURES = 6;

export async function publishYouTubeVideo(ctx: AppContext, channel: Channel, a: OpArgsOf<'youtube_upload_video'>): Promise<Published> {
  const session = new Session(ctx, channel);
  const rec = readyMedia(ctx, channel.workspaceId, a.mediaId);
  const privacy = a.privacyStatus ?? 'public';
  const start = await session.call({
    method: 'POST',
    url: `${UPLOAD}/videos`,
    query: { uploadType: 'resumable', part: 'snippet,status', notifySubscribers: a.notifySubscribers },
    headers: { 'x-upload-content-length': String(rec.byteSize), 'x-upload-content-type': rec.mimeType ?? 'video/mp4' },
    json: {
      snippet: { title: a.title, description: a.description ?? '', tags: a.tags, categoryId: a.categoryId ?? '22' },
      status: { privacyStatus: privacy, selfDeclaredMadeForKids: a.madeForKids, containsSyntheticMedia: a.containsSyntheticMedia },
    },
  });
  const address = uploadAddress('YouTube', 'googleapis.com', start.headers.get('location'));
  const video = await sendFile(ctx, session, address, rec);
  const id = str(video?.id);
  if (!id) throw uncertain('YouTube', 'YouTube confirmed the upload without a video id');

  const notes: string[] = [];
  const real = str(video.status?.privacyStatus);
  if (real && real !== privacy) notes.push(`YouTube set the video to "${real}" instead of "${privacy}". Check it in YouTube Studio.`);
  // YouTube takes the thumbnail of a Short only when the video is processed.
  if (!(await isProcessed(ctx, session, id))) notes.push('YouTube has the video and is still processing it.');
  if (a.thumbnailMediaId) {
    try {
      const image = readyMedia(ctx, channel.workspaceId, a.thumbnailMediaId);
      await session.call({
        method: 'POST',
        url: `${UPLOAD}/thumbnails/set`,
        query: { videoId: id },
        headers: { 'content-type': image.mimeType ?? 'image/jpeg' },
        body: new Uint8Array(await fsp.readFile(ctx.media.filePath(image))),
        timeoutMs: 120_000,
      });
    } catch (err) {
      notes.push(`The video is out, but YouTube did not take the thumbnail (${err instanceof Error ? err.message : String(err)}). Set it in YouTube Studio.`);
    }
  }
  return { postId: id, permalink: `https://www.youtube.com/watch?v=${id}`, ...(notes.length > 0 ? { note: notes.join('\n') } : {}) };
}

/** Sends the file in parts. After a break YouTube says how much it has, so nothing is sent, or published, twice. */
async function sendFile(ctx: AppContext, session: Session, url: string, rec: MediaRecord): Promise<any> {
  const size = rec.byteSize!;
  const wait = (n: number, res?: ApiResponse) => {
    const asked = Number(res?.headers.get('retry-after'));
    return new Promise((r) => setTimeout(r, asked > 0 ? Math.min(asked, 60) * 1000 : Math.min(ctx.cfg.containerPollMs * 2 ** n, 60_000)));
  };
  let offset = 0;
  /** Set after a break: ask what has arrived before sending more. */
  let ask = false;
  /** The last byte has been sent, so the video may exist whatever the answer was. */
  let complete = false;
  let failures = 0;
  const giveUp = (why: string) =>
    complete ? uncertain('YouTube', why) : new PublishError('container_error', `The upload to YouTube broke off (${why}). Nothing was published.`);
  for (;;) {
    let res: ApiResponse;
    try {
      if (ask) {
        res = await session.call({ method: 'PUT', url, headers: { 'content-range': `bytes */${size}` }, publishes: true, accept: [308] });
      } else {
        const end = Math.min(offset + PART, size);
        const body = await readPart(ctx, rec, offset, end - offset);
        complete ||= end === size;
        const headers = { 'content-type': rec.mimeType ?? 'video/mp4', 'content-range': `bytes ${offset}-${end - 1}/${size}` };
        res = await session.call({ method: 'PUT', url, headers, body, timeoutMs: 300_000, publishes: true, accept: [308] });
      }
    } catch (err) {
      if (isPassing(err) && ++failures <= MAX_FAILURES) {
        await wait(failures - 1);
        ask = true;
        continue;
      }
      if (complete || isPassing(err)) throw giveUp(err instanceof Error ? err.message : String(err));
      throw err;
    }
    if (res.status !== 308) return res.body;
    const stored = /^bytes=0-(\d+)$/.exec(res.headers.get('range') ?? '');
    const next = stored ? Number(stored[1]) + 1 : 0;
    if (next > offset && next < size) {
      offset = next;
      ask = false;
      failures = 0;
      continue;
    }
    // Either the last part got lost, or everything has arrived but the video isn't there yet.
    if (++failures > MAX_FAILURES) throw giveUp('YouTube did not confirm it');
    if (ask && next < size) {
      offset = next;
      ask = false;
    } else {
      ask = true;
      await wait(failures - 1, res);
    }
  }
}

/** False when YouTube needs longer than Tern waits; an error when it refuses the video. */
function isProcessed(ctx: AppContext, session: Session, id: string): Promise<boolean> {
  return poll(ctx, async () => {
    let v: any;
    try {
      v = (await videosById(session, [id], 'status,processingDetails')).get(id);
    } catch (err) {
      // The video is uploaded; not learning its state doesn't change that.
      if (isPassing(err)) return undefined;
      return true;
    }
    const upload = v?.status?.uploadStatus;
    if (upload === 'failed' || upload === 'rejected') {
      const why = v.status.failureReason ?? v.status.rejectionReason ?? upload;
      throw mediaRefused('YouTube', 'video', String(why), 'It is in YouTube Studio but not visible to anyone.', { postId: id });
    }
    const state = v?.processingDetails?.processingStatus;
    if (state === 'failed') {
      throw mediaRefused('YouTube', 'video', 'no reason given', 'It is in YouTube Studio but not playable.', { postId: id });
    }
    return upload === 'processed' || state === 'succeeded' ? true : undefined;
  });
}

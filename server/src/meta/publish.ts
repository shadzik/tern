import { GraphClient, MetaApiError, type GraphParams } from './graph.js';

export class PublishError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PublishError';
  }
}

export interface ContainerWaitOptions {
  pollMs: number;
  timeoutMs: number;
}

/** Containers are invisible drafts that expire after a day, so creating one twice is harmless and a retry is safe. */
async function createContainer(graph: GraphClient, token: string, igUserId: string, params: GraphParams): Promise<string> {
  const r = await graph.post<any>(`${igUserId}/media`, params, token, { retry: true });
  return String(r.id);
}

export async function createImageContainer(
  graph: GraphClient,
  token: string,
  igUserId: string,
  o: { imageUrl: string; caption?: string; altText?: string; isCarouselItem?: boolean; madeWithAi?: boolean },
): Promise<string> {
  return createContainer(graph, token, igUserId, {
    image_url: o.imageUrl,
    caption: o.isCarouselItem ? undefined : o.caption,
    alt_text: o.altText,
    is_carousel_item: o.isCarouselItem ? true : undefined,
    // Instagram refuses it on the slides of a carousel. There, the carousel has it.
    is_ai_generated: o.madeWithAi && !o.isCarouselItem ? true : undefined,
  });
}

export async function createVideoCarouselItem(graph: GraphClient, token: string, igUserId: string, videoUrl: string): Promise<string> {
  return createContainer(graph, token, igUserId, { media_type: 'VIDEO', video_url: videoUrl, is_carousel_item: true });
}

export async function createReelContainer(
  graph: GraphClient,
  token: string,
  igUserId: string,
  o: { videoUrl: string; caption?: string; coverUrl?: string; thumbOffsetMs?: number; shareToFeed: boolean; madeWithAi?: boolean },
): Promise<string> {
  return createContainer(graph, token, igUserId, {
    media_type: 'REELS',
    video_url: o.videoUrl,
    caption: o.caption,
    share_to_feed: o.shareToFeed,
    cover_url: o.coverUrl,
    thumb_offset: o.coverUrl ? undefined : o.thumbOffsetMs,
    is_ai_generated: o.madeWithAi || undefined,
  });
}

/** A story takes no caption and no alt text, and Instagram offers no stickers here. */
export async function createStoryContainer(graph: GraphClient, token: string, igUserId: string, o: { url: string; kind: 'image' | 'video'; madeWithAi?: boolean }): Promise<string> {
  return createContainer(graph, token, igUserId, { media_type: 'STORIES', [o.kind === 'video' ? 'video_url' : 'image_url']: o.url, is_ai_generated: o.madeWithAi || undefined });
}

export async function createCarouselContainer(
  graph: GraphClient,
  token: string,
  igUserId: string,
  o: { children: string[]; caption?: string; madeWithAi?: boolean },
): Promise<string> {
  return createContainer(graph, token, igUserId, { media_type: 'CAROUSEL', children: o.children.join(','), caption: o.caption, is_ai_generated: o.madeWithAi || undefined });
}

/**
 * Polls a container until FINISHED. Throws on ERROR, EXPIRED or timeout. Nothing is public yet at this point, so a
 * passing error (network, 5xx, rate limit) only means "not known yet": it keeps polling until the deadline.
 */
export async function waitForContainer(
  graph: GraphClient,
  token: string,
  containerId: string,
  o: ContainerWaitOptions & { isStory?: boolean },
): Promise<void> {
  const deadline = Date.now() + o.timeoutMs;
  let delay = o.pollMs;
  for (;;) {
    let r: any = {};
    let pollError: MetaApiError | undefined;
    try {
      r = await graph.get<any>(containerId, { fields: 'status_code,status' }, token);
    } catch (err) {
      if (!(err instanceof MetaApiError) || !(err.transient || err.isRateLimit)) throw err;
      pollError = err;
    }
    const code = String(r.status_code ?? '');
    if (code === 'FINISHED' || code === 'PUBLISHED') return;
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new PublishError(
        code === 'ERROR' ? 'container_error' : 'container_expired',
        `Instagram could not process the media (${code}${r.status ? `: ${r.status}` : ''}). ` +
          (o.isStory
            ? 'Check the file against what Instagram takes as a story (JPEG images; MP4/MOV H.264 or HEVC video, 3 to 60 s, up to 100 MB).'
            : 'Check the file against Instagram specs (JPEG images; MP4/MOV H.264 or HEVC video, 3 s to 15 min, up to 300 MB).'),
        { containerId, statusCode: code, status: r.status ?? null },
      );
    }
    if (Date.now() + delay > deadline) {
      throw new PublishError(
        'container_timeout',
        pollError
          ? `Instagram did not say whether the media was ready within ${Math.round(o.timeoutMs / 1000)} s (${pollError.message}). Nothing was published.`
          : `Instagram was still processing the media after ${Math.round(o.timeoutMs / 1000)} s. Nothing was published.`,
        { containerId, statusCode: code || null },
      );
    }
    await new Promise((res) => setTimeout(res, delay));
    delay = Math.min(delay * 2, o.pollMs * 6);
  }
}

export interface PublishedMedia {
  mediaId: string | null;
  permalink: string | null;
  timestamp: string | null;
  mediaType: string | null;
  mediaProductType: string | null;
  note?: string;
}

/** How to find a post again whose publishing got no answer: by its caption, or as the only new story. */
export type FindAgain = { caption: string | undefined } | { storyBesides: string[] };

async function findPublished(graph: GraphClient, token: string, igUserId: string, by: FindAgain, since: number): Promise<string | undefined> {
  if ('caption' in by) {
    const recent = await graph.get<any>(`${igUserId}/media`, { fields: 'id,caption,timestamp', limit: 10 }, token);
    return (recent.data ?? []).find((m: any) => (m.caption ?? '') === (by.caption ?? ''))?.id;
  }
  const { data } = await graph.get<any>(`${igUserId}/stories`, { fields: 'id,timestamp' }, token);
  // A minute more, because Instagram's clock may be a little behind.
  const fresh = (data ?? []).filter((m: any) => Date.parse(m.timestamp) >= since - 60_000 && !by.storyBesides.includes(String(m.id)));
  return fresh.length === 1 ? fresh[0].id : undefined;
}

/**
 * media_publish. If the call's outcome is uncertain (network error, 5xx, codes 1 and 2), the container's status decides:
 * PUBLISHED means it went out, so we never report a false failure that could lead to a double post.
 */
export async function publishContainer(
  graph: GraphClient,
  token: string,
  igUserId: string,
  containerId: string,
  by: FindAgain,
): Promise<PublishedMedia> {
  const startedAt = Date.now();
  try {
    const r = await graph.post<any>(`${igUserId}/media_publish`, { creation_id: containerId }, token);
    return await describeMedia(graph, token, String(r.id));
  } catch (err) {
    if (!(err instanceof MetaApiError) || !err.uncertain) throw err;
    let status: string | undefined;
    try {
      const c = await graph.get<any>(containerId, { fields: 'status_code' }, token);
      status = String(c.status_code ?? '');
    } catch {
      status = undefined;
    }
    if (status === 'PUBLISHED') {
      // The post is live. Finding its id is a bonus, so a failed lookup must not turn into a failed publish.
      try {
        const id = await findPublished(graph, token, igUserId, by, startedAt);
        if (id) return await describeMedia(graph, token, String(id));
      } catch {
        /* reported below without an id */
      }
      return {
        mediaId: null,
        permalink: null,
        timestamp: null,
        mediaType: null,
        mediaProductType: null,
        note: 'Instagram reports the post as published, but its id could not be matched. Check the profile.',
      };
    }
    throw new PublishError(
      'publish_uncertain',
      `The publish request did not complete (${err.message}). Instagram shows the container as ${status ?? 'unknown'}. ` +
        'Check the Instagram profile before trying again so nothing is posted twice.',
      { containerId, statusCode: status ?? null },
    );
  }
}

export async function describeMedia(graph: GraphClient, token: string, mediaId: string): Promise<PublishedMedia> {
  try {
    const m = await graph.get<any>(mediaId, { fields: 'id,permalink,timestamp,media_type,media_product_type' }, token);
    return {
      mediaId: String(m.id ?? mediaId),
      permalink: typeof m.permalink === 'string' ? m.permalink : null,
      timestamp: typeof m.timestamp === 'string' ? m.timestamp : null,
      mediaType: typeof m.media_type === 'string' ? m.media_type : null,
      mediaProductType: typeof m.media_product_type === 'string' ? m.media_product_type : null,
    };
  } catch {
    return { mediaId, permalink: null, timestamp: null, mediaType: null, mediaProductType: null, note: 'Published; details could not be read yet.' };
  }
}

export interface PublishingLimit {
  quotaUsage: number;
  quotaTotal: number | null;
  quotaDurationSeconds: number | null;
}

export async function getPublishingLimit(graph: GraphClient, token: string, igUserId: string): Promise<PublishingLimit | null> {
  try {
    const r = await graph.get<any>(`${igUserId}/content_publishing_limit`, { fields: 'quota_usage,config' }, token);
    const d = Array.isArray(r.data) ? r.data[0] : r;
    if (!d || typeof d.quota_usage !== 'number') return null;
    return {
      quotaUsage: d.quota_usage,
      quotaTotal: typeof d.config?.quota_total === 'number' ? d.config.quota_total : null,
      quotaDurationSeconds: typeof d.config?.quota_duration === 'number' ? d.config.quota_duration : null,
    };
  } catch (err) {
    if (err instanceof MetaApiError && err.isAuthError) throw err;
    return null;
  }
}

const HASHTAG_RE = /#[\p{L}\p{N}_]+/gu;
const MENTION_RE = /@[A-Za-z0-9._]+/g;

export const captionCounts = (caption: string): { hashtags: number; mentions: number } => ({
  hashtags: caption.match(HASHTAG_RE)?.length ?? 0,
  mentions: caption.match(MENTION_RE)?.length ?? 0,
});

/** Instagram caption limits: 2,200 characters, 30 hashtags, 20 @-mentions. */
export function captionProblems(caption: string | undefined): string[] {
  if (!caption) return [];
  const problems: string[] = [];
  const chars = [...caption].length;
  if (chars > 2200) problems.push(`Caption is ${chars} characters; Instagram allows 2,200.`);
  const { hashtags, mentions } = captionCounts(caption);
  if (hashtags > 30) problems.push(`Caption has ${hashtags} hashtags; Instagram allows 30.`);
  if (mentions > 20) problems.push(`Caption has ${mentions} @-mentions; Instagram allows 20.`);
  return problems;
}

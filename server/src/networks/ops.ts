import { z } from 'zod';
import { ConnectionError, type AppContext } from '../context.js';
import { videoFacts } from '../media/mp4.js';
import type { MediaRecord } from '../media/store.js';
import { PlanError, checkStoryLength, requireReadyMedia, withAiLabel } from '../plans/common.js';
import { parseDateTimeInZone } from '../time.js';
import { getChannel, listChannels } from './store.js';
import { ACCOUNT_ARGS, LABELS, type Channel, type LoginId, type OtherNetwork } from './types.js';
import { THREADS_LINKS, THREADS_POST, threadsLength, threadsLinks } from './threads-text.js';
import { X_LONG_POST, X_POST, hasLongPosts, xLength } from './x-text.js';

/** The posts Tern can make on networks other than Instagram: their arguments, checks and what an approver has to see. */

const mediaId = z.string().regex(/^med_[A-Za-z0-9_-]+$/, 'not a media library id (they start with med_)');
const webUrl = z
  .string()
  .max(2000)
  .url()
  .refine((u) => /^https?:\/\//i.test(u), 'must be a web address');
const altTexts = (max: number) => z.array(z.string().max(max)).max(20).optional().describe('One per photo, in the same order.');
const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'must be local time such as 2026-12-20T18:00, without an offset');

const linkedInPost = {
  text: z.string().max(10_000).describe('Up to 3,000 characters. Hashtags become links.'),
  link: webUrl.optional().describe('Shown as a link card. LinkedIn does not read the page itself, so give linkTitle too.'),
  linkTitle: z.string().min(1).max(400).optional(),
  linkDescription: z.string().max(4000).optional(),
  mediaIds: z.array(mediaId).min(1).max(20).optional().describe('1-20 photos, or one MP4 video.'),
  altTexts: altTexts(4086),
  videoTitle: z.string().max(400).optional(),
};

export const THREADS_REPLIES = ['everyone', 'followers_only', 'accounts_you_follow', 'mentioned_only'] as const;

/** Who can see a post on TikTok, in the order of the form. */
export const TIKTOK_VISIBILITY = ['everyone', 'friends', 'followers', 'only_me'] as const;
export type TikTokVisibility = (typeof TIKTOK_VISIBILITY)[number];
export const TIKTOK_ADVERTISES = ['no', 'own_brand', 'paid_partnership', 'both'] as const;
/** TikTok counts UTF-16 units, and so does JavaScript. */
export const TIKTOK_TEXT = { video: 2200, photos: 4000, title: 90 } as const;

export const OP_ARGS = {
  page_create_post: z
    .object({
      pageId: z.string().optional(),
      message: z.string().max(63_206).optional(),
      link: webUrl.optional(),
      mediaIds: z.array(mediaId).min(1).max(10).optional().describe('1-10 photos. For a video use page_publish_video.'),
      altTexts: altTexts(1000),
    })
    .strict(),
  page_publish_video: z
    .object({
      pageId: z.string().optional(),
      mediaId,
      description: z.string().max(63_206).optional(),
      title: z.string().max(255).optional(),
      coverMediaId: mediaId.optional(),
      format: z.enum(['reel', 'video']).optional().describe('"reel" (default): 9:16, 3-90 seconds. "video": any other shape or length.'),
    })
    .strict(),
  page_publish_story: z
    .object({ pageId: z.string().optional(), mediaId: mediaId.describe('One photo (up to 4 MB) or one video (3-60 seconds, at least 540x960), 9:16.') })
    .strict(),
  threads_create_post: z
    .object({
      threadsAccountId: z.string().optional(),
      text: z.string().max(2000).optional().describe('Up to 500 characters. An emoji counts as about 4. At most 5 different links in the post.'),
      link: webUrl.optional().describe('Shown as a link card. Only without mediaIds.'),
      mediaIds: z.array(mediaId).min(1).max(20).optional().describe('1-20 photos and videos (up to 5 minutes each), also mixed.'),
      altTexts: z.array(z.string().max(1000)).max(20).optional().describe('One per photo or video, in the same order.'),
      topicTag: z.string().transform((s) => s.replace(/^#/, '').trim()).pipe(z.string().min(1).max(50).regex(/^[^.&]+$/, 'must not contain "." or "&"')).optional().describe('One topic, without #.'),
      replyControl: z.enum(THREADS_REPLIES).optional().describe('Who may reply. Default "everyone".'),
      madeWithAi: z.boolean().optional().describe('Labels the post as containing AI-made media.'),
    })
    .strict(),
  tiktok_create_post: z
    .object({
      tiktokAccountId: z.string().max(200).optional(),
      mediaIds: z.array(mediaId).min(1).max(35).describe('One video, or 1-35 photos.'),
      text: z.string().max(20_000).optional().describe('Up to 2,200 characters for a video and 4,000 for photos.'),
      title: z.string().max(400).optional().describe('Only for photos, up to 90 characters.'),
      coverMs: z.number().int().min(0).optional().describe('The frame of the video that becomes its cover, in milliseconds. Default: the first one.'),
      addMusic: z.boolean().optional().describe('Only for photos: TikTok adds music that it recommends.'),
      madeWithAi: z.boolean().optional().describe('Labels the post as made with AI.'),
      visibility: z.enum(TIKTOK_VISIBILITY).optional(),
      allowComments: z.boolean().optional(),
      allowDuet: z.boolean().optional(),
      allowStitch: z.boolean().optional(),
      advertises: z.enum(TIKTOK_ADVERTISES).optional(),
    })
    .strict(),
  tiktok_send_draft: z
    .object({
      tiktokAccountId: z.string().max(200).optional(),
      mediaIds: z.array(mediaId).min(1).max(35).describe('One video, or 1-35 photos.'),
      text: z.string().max(20_000).optional().describe('Only for photos, up to 4,000 characters. TikTok takes no text with the draft of a video.'),
      title: z.string().max(400).optional().describe('Only for photos, up to 90 characters.'),
    })
    .strict(),
  x_create_post: z
    .object({
      xAccountId: z.string().optional(),
      text: z.string().max(25_000).optional(),
      mediaIds: z.array(mediaId).min(1).max(20).optional().describe('1-20 photos, or one video.'),
      altTexts: altTexts(1000),
      madeWithAi: z.boolean().optional().describe('Labels the post as containing AI-made media.'),
    })
    .strict(),
  youtube_upload_video: z
    .object({
      channelId: z.string().optional(),
      mediaId,
      title: z.string().min(1).max(100),
      description: z.string().max(5000).optional(),
      tags: z.array(z.string().min(1).max(100)).max(100).optional(),
      categoryId: z.string().regex(/^\d+$/).optional().describe('YouTube category id. Default "22" (People & Blogs).'),
      privacyStatus: z.enum(['public', 'unlisted', 'private']).optional().describe('Default "public".'),
      madeForKids: z.boolean().describe('Whether the video is made for children (COPPA). Ask the user; never guess.'),
      containsSyntheticMedia: z.boolean().optional().describe('True when realistic content was altered or made with AI.'),
      thumbnailMediaId: mediaId.optional(),
      notifySubscribers: z.boolean().optional().describe('Default true.'),
    })
    .strict(),
  linkedin_create_post: z.object({ organizationId: z.string().optional(), ...linkedInPost }).strict(),
  linkedin_profile_create_post: z.object({ profileId: z.string().optional(), ...linkedInPost }).strict(),
  gbp_create_local_post: z
    .object({
      locationId: z.string().optional(),
      text: z.string().min(1).max(1500),
      mediaId: mediaId.optional().describe('One photo, at least 250 px on the short side.'),
      button: z
        .object({ type: z.enum(['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL']), url: webUrl.optional() })
        .strict()
        .optional()
        .describe('CALL dials the number of the profile and takes no url. Not for offers.'),
      event: z.object({ title: z.string().min(1).max(58), start: localTime, end: localTime }).strict().optional(),
      offer: z
        .object({ couponCode: z.string().max(58).optional(), redeemUrl: webUrl.optional(), terms: z.string().max(5000).optional() })
        .strict()
        .optional()
        .describe('Needs an event too: its title and dates are those of the offer.'),
      languageCode: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/).optional().describe("Default: the profile's own language."),
    })
    .strict(),
} as const;

export type NetworkOp = keyof typeof OP_ARGS;
export type OpArgsOf<K extends NetworkOp> = z.infer<(typeof OP_ARGS)[K]>;
/** A checked step. The account in its args is always filled in before a plan is stored. */
export type NetworkStep = { [K in NetworkOp]: { id: string; op: K; args: OpArgsOf<K> } }[NetworkOp];

/**
 * What TikTok wants the owner to choose without any suggestion, right before a post goes out. So it can't come from an AI app,
 * and a post without it can't be approved.
 */
export const OWNER_CHOICES = ['visibility', 'allowComments', 'allowDuet', 'allowStitch', 'advertises'] as const;
export const needsChoice = (step: { op: string; args: unknown }): boolean => step.op === 'tiktok_create_post' && (step.args as OpArgsOf<'tiktok_create_post'>).visibility === undefined;

/** Which network an op belongs to. */
export const OPS: Record<NetworkOp, { network: OtherNetwork }> = {
  page_create_post: { network: 'meta_pages' },
  page_publish_video: { network: 'meta_pages' },
  page_publish_story: { network: 'meta_pages' },
  threads_create_post: { network: 'threads' },
  tiktok_create_post: { network: 'tiktok' },
  tiktok_send_draft: { network: 'tiktok' },
  x_create_post: { network: 'x' },
  youtube_upload_video: { network: 'youtube' },
  linkedin_create_post: { network: 'linkedin_pages' },
  linkedin_profile_create_post: { network: 'linkedin_profile' },
  gbp_create_local_post: { network: 'gbp' },
};

export const isNetworkOp = (op: string): op is NetworkOp => Object.hasOwn(OPS, op);
export const opsOf = (network: OtherNetwork): NetworkOp[] => (Object.keys(OPS) as NetworkOp[]).filter((op) => OPS[op].network === network);

/** The account a checked step posts to. */
export const stepAccount = (step: NetworkStep): string => (step.args as Record<string, unknown>)[ACCOUNT_ARGS[OPS[step.op].network]] as string;

/** The channel with this id, or the only one. Several and no id: an error that lists them, so the user can be asked. */
export function resolveChannel(ctx: AppContext, workspaceId: string, network: LoginId, id: string | undefined): Channel {
  const found = id ? getChannel(ctx.db, workspaceId, network, id) : undefined;
  if (found) return found;
  const channels = listChannels(ctx.db, workspaceId, network);
  const label = LABELS[network];
  if (channels.length === 0) {
    throw new ConnectionError('not_connected', `${label} is not connected to this workspace yet.`, workspaceId, network);
  }
  if (!id && channels.length === 1) return channels[0]!;
  const key = ACCOUNT_ARGS[network];
  const accounts = channels.map((c) => ({ [key]: c.id, name: c.name, ...(c.handle ? { handle: c.handle } : {}) }));
  if (id) throw new PlanError('account_not_found', `${label}: ${id} is not connected to this workspace.`, { accounts });
  throw new PlanError('account_required', `This workspace has several ${label} accounts: pass ${key}.`, { accounts });
}

const MB = 1024 * 1024;

function checkSize(rec: MediaRecord, maxMb: number, label: string, role: string): void {
  if ((rec.byteSize ?? 0) > maxMb * MB) {
    throw new PlanError('file_too_big', `${role}: the ${rec.kind} is ${((rec.byteSize ?? 0) / MB).toFixed(1)} MB; ${label} takes up to ${maxMb} MB.`);
  }
}

/** Photos, or a single video, for the networks that take either. */
function checkGallery(ctx: AppContext, ws: string, ids: string[] | undefined, alts: string[] | undefined, role: string): MediaRecord[] {
  if (alts && alts.length > (ids?.length ?? 0)) throw new PlanError('invalid_args', `${role}: altTexts has more entries than mediaIds.`);
  if (!ids) return [];
  if (new Set(ids).size !== ids.length) throw new PlanError('duplicate_media', `${role}: the same mediaId appears twice.`);
  const recs = ids.map((id) => requireReadyMedia(ctx, ws, id, 'any', role));
  if (recs.length > 1 && recs.some((r) => r.kind === 'video')) {
    throw new PlanError('wrong_media_kind', `${role}: a post takes several photos or one video, not both.`);
  }
  return recs;
}

type Checks = { [K in NetworkOp]: (ctx: AppContext, channel: Channel, a: OpArgsOf<K>, role: string) => void };

const checkLinkedIn = (ctx: AppContext, c: Channel, a: OpArgsOf<'linkedin_create_post'> | OpArgsOf<'linkedin_profile_create_post'>, role: string) => {
  const length = [...a.text].length;
  if (length > 3000) throw new PlanError('text_too_long', `${role}: the text is ${length} characters; LinkedIn allows 3,000.`);
  if (!a.text.trim()) throw new PlanError('invalid_args', `${role}: text is required.`, { why: 'empty' });
  if (a.link && a.mediaIds) throw new PlanError('invalid_args', `${role}: give a link card or media, not both. A link can also stand in the text.`);
  if (a.link && !a.linkTitle) throw new PlanError('invalid_args', `${role}: linkTitle is required with link, because LinkedIn does not read the page itself.`, { why: 'linkTitle' });
  if (!a.link && (a.linkTitle || a.linkDescription)) throw new PlanError('invalid_args', `${role}: linkTitle and linkDescription need a link.`, { why: 'linkMissing' });
  const [first] = checkGallery(ctx, c.workspaceId, a.mediaIds, a.altTexts, role);
  if (a.videoTitle && first?.kind !== 'video') throw new PlanError('invalid_args', `${role}: videoTitle needs a video.`);
  if (first?.kind === 'video') {
    if (first.mimeType !== 'video/mp4') throw new PlanError('wrong_media_kind', `${role}: LinkedIn takes MP4 videos only.`);
    checkSize(first, 500, 'LinkedIn', role);
    if ((first.byteSize ?? 0) < 75 * 1024) throw new PlanError('file_too_small', `${role}: LinkedIn needs a video of at least 75 KB.`);
  }
};

function checkTikTok(ctx: AppContext, c: Channel, a: OpArgsOf<'tiktok_create_post'> | OpArgsOf<'tiktok_send_draft'>, role: string): MediaRecord[] {
  const recs = checkGallery(ctx, c.workspaceId, a.mediaIds, undefined, role);
  const video = recs[0]!.kind === 'video';
  if (video && a.title) throw new PlanError('invalid_args', `${role}: only photos have a title on TikTok. For a video, use text.`);
  for (const [name, value, max] of [['title', a.title, TIKTOK_TEXT.title], ['text', a.text, video ? TIKTOK_TEXT.video : TIKTOK_TEXT.photos]] as const) {
    const length = value?.length ?? 0;
    if (length > max) throw new PlanError('text_too_long', `${role}: the ${name} is ${length} characters; TikTok allows ${max.toLocaleString('en-US')}.`);
  }
  for (const rec of recs) checkSize(rec, video ? 4096 : 20, 'TikTok', role);
  return recs;
}

/** For new posts and for changes to one, where `text` may be missing. */
export function checkLocalPost(ctx: AppContext, c: Channel, a: Partial<OpArgsOf<'gbp_create_local_post'>>, role: string): void {
  if (a.mediaId) {
    const rec = requireReadyMedia(ctx, c.workspaceId, a.mediaId, 'image', role);
    checkSize(rec, 5, 'Google', role);
    if (Math.min(rec.width ?? 250, rec.height ?? 250) < 250 || (rec.byteSize ?? 10_240) < 10_240) {
      throw new PlanError('image_too_small', `${role}: Google needs a photo of at least 250 px on the short side and 10 KB.`);
    }
  }
  if (a.button?.type === 'CALL' && a.button.url) throw new PlanError('invalid_args', `${role}: a CALL button takes no url.`);
  if (a.button && a.button.type !== 'CALL' && !a.button.url) throw new PlanError('invalid_args', `${role}: the button needs a url.`, { why: 'buttonUrl' });
  if (a.offer && !a.event) throw new PlanError('invalid_args', `${role}: an offer needs an event with its title and dates.`);
  if (a.offer && a.button) throw new PlanError('invalid_args', `${role}: Google shows no button on offers; use offer.redeemUrl.`);
  if (a.event && parseDateTimeInZone(a.event.end, 'UTC') <= parseDateTimeInZone(a.event.start, 'UTC')) {
    throw new PlanError('invalid_args', `${role}: the event ends before it starts.`, { why: 'eventTimes' });
  }
}

const CHECKS: Checks = {
  page_create_post(ctx, c, a, role) {
    if (!a.message?.trim() && !a.link && !a.mediaIds) throw new PlanError('invalid_args', `${role}: give a message, a link or mediaIds.`, { why: 'empty' });
    if (a.link && a.mediaIds) throw new PlanError('invalid_args', `${role}: give a link or photos, not both. A link can also stand in the message.`);
    for (const rec of checkGallery(ctx, c.workspaceId, a.mediaIds, a.altTexts, role)) {
      if (rec.kind === 'video') throw new PlanError('wrong_media_kind', `${role}: use page_publish_video for a video.`);
      checkSize(rec, 4, 'Facebook', role);
    }
  },
  page_publish_video(ctx, c, a, role) {
    requireReadyMedia(ctx, c.workspaceId, a.mediaId, 'video', role);
    if (a.coverMediaId) requireReadyMedia(ctx, c.workspaceId, a.coverMediaId, 'image', `${role} cover`);
  },
  page_publish_story(ctx, c, a, role) {
    const rec = requireReadyMedia(ctx, c.workspaceId, a.mediaId, 'any', role);
    if (rec.kind === 'image') return checkSize(rec, 4, 'Facebook', role);
    checkStoryLength(ctx, rec, 'Facebook', role);
    const { width, height } = videoFacts(ctx.media.filePath(rec)) ?? {};
    if (width && height && (width < 540 || height < 960)) {
      throw new PlanError('video_too_small', `${role}: the video is ${width}x${height}; Facebook needs at least 540x960 for a story.`);
    }
  },
  threads_create_post(ctx, c, a, role) {
    const text = a.text ?? '';
    if (!text.trim() && !a.mediaIds) throw new PlanError('invalid_args', `${role}: give a text or mediaIds.`, { why: 'empty' });
    const length = threadsLength(text);
    if (length > THREADS_POST) throw new PlanError('text_too_long', `${role}: the text counts as ${length} characters on Threads; ${THREADS_POST} are allowed.`);
    if (a.link && a.mediaIds) throw new PlanError('invalid_args', `${role}: give a link card or media, not both. A link can also stand in the text.`);
    const links = threadsLinks(text, a.link);
    if (links > THREADS_LINKS) throw new PlanError('too_many_links', `${role}: the post has ${links} different links; Threads allows ${THREADS_LINKS}.`, { why: 'links', count: links, max: THREADS_LINKS });
    if (a.altTexts && a.altTexts.length > (a.mediaIds?.length ?? 0)) throw new PlanError('invalid_args', `${role}: altTexts has more entries than mediaIds.`);
    if (new Set(a.mediaIds).size !== (a.mediaIds?.length ?? 0)) throw new PlanError('duplicate_media', `${role}: the same mediaId appears twice.`);
    for (const id of a.mediaIds ?? []) {
      const rec = requireReadyMedia(ctx, c.workspaceId, id, 'any', role);
      if (rec.kind === 'image') {
        checkSize(rec, 8, 'Threads', role);
        if ((rec.width ?? 320) < 320) throw new PlanError('image_too_small', `${role}: Threads needs photos at least 320 pixels wide; ${id} has ${rec.width}.`);
      } else {
        checkSize(rec, 1024, 'Threads', role);
        const seconds = videoFacts(ctx.media.filePath(rec))?.seconds ?? 0;
        if (seconds > 300.5) throw new PlanError('wrong_length', `${role}: the video is ${Math.round(seconds)} s long; Threads takes up to 300 s.`);
      }
    }
  },
  tiktok_create_post(ctx, c, a, role) {
    const video = checkTikTok(ctx, c, a, role)[0]!.kind === 'video';
    if (video && a.addMusic !== undefined) throw new PlanError('invalid_args', `${role}: addMusic is only for photos.`);
    if (!video && a.coverMs !== undefined) throw new PlanError('invalid_args', `${role}: coverMs needs a video. The first photo is the cover.`);
    if (a.visibility === 'only_me' && (a.advertises === 'paid_partnership' || a.advertises === 'both')) {
      throw new PlanError('invalid_args', `${role}: TikTok does not allow a paid partnership that only you can see.`, { why: 'paidPrivate' });
    }
  },
  tiktok_send_draft(ctx, c, a, role) {
    const video = checkTikTok(ctx, c, a, role)[0]!.kind === 'video';
    if (video && a.text) throw new PlanError('invalid_args', `${role}: TikTok takes no text with the draft of a video. Give the text to the user, to paste it in the TikTok app.`);
  },
  x_create_post(ctx, c, a, role) {
    if (!a.text?.trim() && !a.mediaIds) throw new PlanError('invalid_args', `${role}: give text or mediaIds.`, { why: 'empty' });
    const length = xLength(a.text ?? '');
    const max = hasLongPosts(c.data['subscription']) ? X_LONG_POST : X_POST;
    if (length > max) {
      throw new PlanError(
        'text_too_long',
        `${role}: the text counts as ${length} characters on X (links count 23, emoji 2); this account can post ${max.toLocaleString('en-US')}.`,
      );
    }
    for (const rec of checkGallery(ctx, c.workspaceId, a.mediaIds, a.altTexts, role)) checkSize(rec, rec.kind === 'image' ? 5 : 512, 'X', role);
  },
  youtube_upload_video(ctx, c, a, role) {
    requireReadyMedia(ctx, c.workspaceId, a.mediaId, 'video', role);
    if (a.thumbnailMediaId) requireReadyMedia(ctx, c.workspaceId, a.thumbnailMediaId, 'image', `${role} thumbnail`);
    if (!a.title.trim()) throw new PlanError('invalid_args', `${role}: title is required.`);
    if (/[<>]/.test(a.title + (a.description ?? ''))) {
      throw new PlanError('invalid_args', `${role}: YouTube allows no < or > in the title and description.`, { why: 'angle' });
    }
    // YouTube puts tags with spaces in quotes and counts those and the commas too.
    const tags = (a.tags ?? []).reduce((n, t) => n + [...t].length + (t.includes(' ') ? 2 : 0), Math.max(0, (a.tags?.length ?? 0) - 1));
    if (tags > 500) throw new PlanError('text_too_long', `${role}: the tags add up to ${tags} characters; YouTube allows 500.`, { why: 'tags', count: tags, max: 500 });
  },
  linkedin_create_post: checkLinkedIn,
  linkedin_profile_create_post: checkLinkedIn,
  gbp_create_local_post: checkLocalPost,
};

/** Posts that can be labeled as made with AI. The other networks let no program do that. */
const AI_LABEL = new Set<NetworkOp>(['threads_create_post', 'tiktok_create_post', 'x_create_post']);

/** Checks one step against the workspace and fills in its account. */
export function validateNetworkStep(ctx: AppContext, workspaceId: string, id: string, op: NetworkOp, rawArgs: unknown): NetworkStep {
  const parsed = OP_ARGS[op].safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ');
    throw new PlanError('invalid_args', `Step ${id} (${op}): ${problems}`);
  }
  const { network } = OPS[op];
  const account = ACCOUNT_ARGS[network];
  const args = (AI_LABEL.has(op) ? withAiLabel(ctx, workspaceId, parsed.data as { madeWithAi?: boolean }) : parsed.data) as Record<string, unknown>;
  const channel = resolveChannel(ctx, workspaceId, network, args[account] as string | undefined);
  (CHECKS[op] as (ctx: AppContext, c: Channel, a: unknown, role: string) => void)(ctx, channel, args, `Step ${id}`);
  return { id, op, args: { ...args, [account]: channel.id } } as NetworkStep;
}

/** Names of the extra lines on the review page; the web app has a text for each. */
export type DetailName =
  | 'format'
  | 'title'
  | 'link'
  | 'linkTitle'
  | 'linkDescription'
  | 'videoTitle'
  | 'altTexts'
  | 'inFeed'
  | 'madeWithAi'
  | 'topicTag'
  | 'replyControl'
  | 'visibility'
  | 'allowComments'
  | 'allowDuet'
  | 'allowStitch'
  | 'advertises'
  | 'addMusic'
  | 'coverMs'
  | 'privacy'
  | 'madeForKids'
  | 'synthetic'
  | 'tags'
  | 'category'
  | 'notify'
  | 'button'
  | 'eventTitle'
  | 'eventTime'
  | 'coupon'
  | 'redeemUrl'
  | 'terms';

/** The text, the media and everything else that will be public, so that an approver sees all of it. */
export function describeStep(step: NetworkStep): { text: string | undefined; mediaIds: string[]; coverId?: string; details: Array<[DetailName, string | boolean]> } {
  const details: Array<[DetailName, string | boolean]> = [];
  const add = (name: DetailName, value: string | boolean | undefined) => {
    if (value !== undefined && value !== '') details.push([name, value]);
  };
  const alts = (list: string[] | undefined) => add('altTexts', list?.filter(Boolean).join(' / '));
  switch (step.op) {
    case 'page_create_post':
      add('link', step.args.link);
      alts(step.args.altTexts);
      return { text: step.args.message, mediaIds: step.args.mediaIds ?? [], details };
    case 'page_publish_video':
      add('format', step.args.format ?? 'reel');
      add('title', step.args.title);
      return { text: step.args.description, mediaIds: [step.args.mediaId], coverId: step.args.coverMediaId, details };
    case 'page_publish_story':
      return { text: undefined, mediaIds: [step.args.mediaId], details };
    case 'threads_create_post':
      add('link', step.args.link);
      add('topicTag', step.args.topicTag);
      add('replyControl', step.args.replyControl);
      alts(step.args.altTexts);
      add('madeWithAi', step.args.madeWithAi);
      return { text: step.args.text, mediaIds: step.args.mediaIds ?? [], details };
    case 'tiktok_create_post': {
      const a = step.args;
      add('title', a.title);
      add('coverMs', a.coverMs === undefined ? undefined : String(a.coverMs));
      add('addMusic', a.addMusic);
      add('madeWithAi', a.madeWithAi);
      add('visibility', a.visibility ?? 'open');
      if (a.visibility) {
        add('allowComments', a.allowComments ?? false);
        add('allowDuet', a.allowDuet);
        add('allowStitch', a.allowStitch);
        add('advertises', a.advertises ?? 'no');
      }
      return { text: a.text, mediaIds: a.mediaIds, details };
    }
    case 'tiktok_send_draft':
      add('title', step.args.title);
      return { text: step.args.text, mediaIds: step.args.mediaIds, details };
    case 'x_create_post':
      alts(step.args.altTexts);
      add('madeWithAi', step.args.madeWithAi);
      return { text: step.args.text, mediaIds: step.args.mediaIds ?? [], details };
    case 'youtube_upload_video': {
      const a = step.args;
      add('title', a.title);
      add('privacy', a.privacyStatus ?? 'public');
      add('madeForKids', a.madeForKids);
      add('synthetic', a.containsSyntheticMedia);
      add('tags', a.tags?.join(', '));
      add('category', a.categoryId);
      add('notify', a.notifySubscribers);
      return { text: a.description, mediaIds: [a.mediaId], coverId: a.thumbnailMediaId, details };
    }
    case 'linkedin_create_post':
    case 'linkedin_profile_create_post': {
      const a = step.args;
      add('link', a.link);
      add('linkTitle', a.linkTitle);
      add('linkDescription', a.linkDescription);
      add('videoTitle', a.videoTitle);
      alts(a.altTexts);
      return { text: a.text, mediaIds: a.mediaIds ?? [], details };
    }
    case 'gbp_create_local_post': {
      const { text, mediaId: photo, button, event, offer } = step.args;
      add('button', button && [button.type, button.url].filter(Boolean).join(': '));
      add('eventTitle', event?.title);
      add('eventTime', event && `${event.start.replace('T', ' ')} – ${event.end.replace('T', ' ')}`);
      add('coupon', offer?.couponCode);
      add('redeemUrl', offer?.redeemUrl);
      add('terms', offer?.terms);
      return { text, mediaIds: photo ? [photo] : [], details };
    }
  }
}

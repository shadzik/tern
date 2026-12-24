import type { AppContext } from '../context.js';
import { THREADS_REPLIES, TIKTOK_ADVERTISES, TIKTOK_TEXT } from '../networks/ops.js';
import { getChannel } from '../networks/store.js';
import { THREADS_POST, threadsLength } from '../networks/threads-text.js';
import type { Creator } from '../networks/tiktok.js';
import { X_LONG_POST, X_POST, hasLongPosts, xLength } from '../networks/x-text.js';
import { captionCounts } from '../meta/publish.js';
import type { PlanError } from './common.js';
import { accountOf, type Step } from './service.js';

/**
 * What people can change about a post on the website: every text and choice, but neither the account nor the pictures and
 * videos. The fields come from the saved post, never from the form, so a form can't reach anything else.
 */

export type FieldLabel =
  | 'caption'
  | 'text'
  | 'altText'
  | 'title'
  | 'link'
  | 'linkTitle'
  | 'linkDescription'
  | 'videoTitle'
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
  | 'privacy'
  | 'madeForKids'
  | 'synthetic'
  | 'tags'
  | 'notify'
  | 'button'
  | 'buttonUrl'
  | 'eventTitle'
  | 'eventStart'
  | 'eventEnd'
  | 'coupon'
  | 'redeemUrl'
  | 'terms';

export interface EditField {
  /** Where the value is in the step's args, such as "event.title" or "altTexts.0". Also its name in the form. */
  path: string;
  label: FieldLabel;
  /** 'long' and 'short' are for several lines, 'tags' is a list with commas, 'check' is a box that starts empty. */
  kind: 'long' | 'short' | 'line' | 'url' | 'time' | 'tags' | 'yesNo' | 'check' | 'choice';
  max?: number;
  required?: boolean;
  choices?: readonly string[];
  /** What counts while a choice was never made. */
  standard?: string;
  /** Which file of the post it is about, counted from 1. */
  picture?: number;
  /** That file is a video. */
  video?: boolean;
  /** The network doesn't allow this at the moment, so the box can't be ticked. */
  off?: boolean;
}

export type EditProblem = { why: 'missing' | 'badUrl' | 'badTime' | 'empty' | 'angle' | 'linkTitle' | 'eventTimes' | 'topic' | 'paidPrivate' } | { why: 'tooLong' | 'hashtags' | 'mentions' | 'tags' | 'links'; count: number; max: number };

const PRIVACY = ['public', 'unlisted', 'private'] as const;
const BUTTONS = ['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL'] as const;

const AI: EditField = { path: 'madeWithAi', label: 'madeWithAi', kind: 'yesNo', standard: 'false' };

/** The fields of a step, in the order in which the form shows them. `creator` is what TikTok allows its account right now, if it said so. */
export function editFields(ctx: AppContext, workspaceId: string, step: Step, creator?: Creator): EditField[] {
  const kindOf = (id: string) => ctx.media.get(workspaceId, id)?.kind;
  const alts = (ids: string[] | undefined, max: number): EditField[] =>
    (ids ?? []).flatMap((id, i) => (kindOf(id) === 'video' ? [] : [{ path: `altTexts.${i}`, label: 'altText', kind: 'short', max, picture: i + 1 }]));
  switch (step.op) {
    case 'ig_publish_image':
      return [
        { path: 'caption', label: 'caption', kind: 'long', max: 2200 },
        { path: 'altText', label: 'altText', kind: 'short', max: 1000, picture: 1 },
        AI,
      ];
    case 'ig_publish_carousel':
      return [{ path: 'caption', label: 'caption', kind: 'long', max: 2200 }, AI];
    case 'ig_publish_reel':
      return [
        { path: 'caption', label: 'caption', kind: 'long', max: 2200 },
        { path: 'shareToFeed', label: 'inFeed', kind: 'yesNo', standard: 'true' },
        AI,
      ];
    case 'ig_publish_story':
      // A sequence can have ten of them, so it only stands there if somebody or Tern has decided about it.
      return step.args.madeWithAi === undefined ? [] : [AI];
    // The picture or video is all there is.
    case 'page_publish_story':
      return [];
    case 'page_create_post':
      return [
        { path: 'message', label: 'text', kind: 'long', max: 63_206 },
        ...(step.args.mediaIds ? alts(step.args.mediaIds, 1000) : [{ path: 'link', label: 'link', kind: 'url', max: 2000 } as const]),
      ];
    case 'page_publish_video':
      return [
        { path: 'title', label: 'title', kind: 'line', max: 255 },
        { path: 'description', label: 'text', kind: 'long', max: 63_206 },
      ];
    case 'threads_create_post': {
      const { mediaIds } = step.args;
      return [
        { path: 'text', label: 'text', kind: 'long', max: THREADS_POST },
        ...(mediaIds
          ? mediaIds.map((id, i): EditField => ({ path: `altTexts.${i}`, label: 'altText', kind: 'short', max: 1000, picture: i + 1, video: kindOf(id) === 'video' }))
          : [{ path: 'link', label: 'link', kind: 'url', max: 2000 } as const]),
        { path: 'topicTag', label: 'topicTag', kind: 'line', max: 50 },
        { path: 'replyControl', label: 'replyControl', kind: 'choice', choices: THREADS_REPLIES, standard: 'everyone' },
        AI,
      ];
    }
    case 'tiktok_create_post': {
      const { mediaIds, visibility } = step.args;
      const video = kindOf(mediaIds[0]!) === 'video';
      const box = (path: 'allowComments' | 'allowDuet' | 'allowStitch', allowed: boolean | undefined): EditField => ({ path, label: path, kind: 'check', standard: 'false', off: allowed === false });
      return [
        ...(video ? [] : [{ path: 'title', label: 'title', kind: 'line', max: TIKTOK_TEXT.title } as const]),
        { path: 'text', label: 'text', kind: 'long', max: video ? TIKTOK_TEXT.video : TIKTOK_TEXT.photos },
        // Nothing is chosen in advance here: TikTok wants the owner to do it. Without its answer, what was chosen before can stay.
        { path: 'visibility', label: 'visibility', kind: 'choice', choices: creator?.visibility ?? (visibility ? [visibility] : []), standard: '' },
        box('allowComments', creator?.comments),
        ...(video ? [box('allowDuet', creator?.duet), box('allowStitch', creator?.stitch)] : [{ path: 'addMusic', label: 'addMusic', kind: 'check', standard: 'false' } as const]),
        { path: 'advertises', label: 'advertises', kind: 'choice', choices: TIKTOK_ADVERTISES, standard: 'no' },
        AI,
      ];
    }
    case 'tiktok_send_draft':
      return kindOf(step.args.mediaIds[0]!) === 'video'
        ? []
        : [
            { path: 'title', label: 'title', kind: 'line', max: TIKTOK_TEXT.title },
            { path: 'text', label: 'text', kind: 'long', max: TIKTOK_TEXT.photos },
          ];
    case 'x_create_post': {
      const channel = getChannel(ctx.db, workspaceId, 'x', accountOf(step));
      return [
        { path: 'text', label: 'text', kind: 'long', max: hasLongPosts(channel?.data['subscription']) ? X_LONG_POST : X_POST },
        ...alts(step.args.mediaIds, 1000),
        AI,
      ];
    }
    case 'youtube_upload_video':
      return [
        { path: 'title', label: 'title', kind: 'line', max: 100, required: true },
        { path: 'description', label: 'text', kind: 'long', max: 5000 },
        { path: 'tags', label: 'tags', kind: 'tags' },
        { path: 'privacyStatus', label: 'privacy', kind: 'choice', choices: PRIVACY, standard: 'public' },
        { path: 'madeForKids', label: 'madeForKids', kind: 'yesNo' },
        { path: 'containsSyntheticMedia', label: 'synthetic', kind: 'yesNo', standard: 'false' },
        { path: 'notifySubscribers', label: 'notify', kind: 'yesNo', standard: 'true' },
      ];
    case 'linkedin_create_post':
    case 'linkedin_profile_create_post': {
      const { mediaIds } = step.args;
      const media: EditField[] = mediaIds?.some((id) => kindOf(id) === 'video') ? [{ path: 'videoTitle', label: 'videoTitle', kind: 'line', max: 400 }] : alts(mediaIds, 4086);
      const link: EditField[] = [
        { path: 'link', label: 'link', kind: 'url', max: 2000 },
        { path: 'linkTitle', label: 'linkTitle', kind: 'line', max: 400 },
        { path: 'linkDescription', label: 'linkDescription', kind: 'short', max: 4000 },
      ];
      return [{ path: 'text', label: 'text', kind: 'long', max: 3000, required: true }, ...(mediaIds ? media : link)];
    }
    case 'gbp_create_local_post': {
      const { button, event, offer } = step.args;
      const fields: EditField[] = [{ path: 'text', label: 'text', kind: 'long', max: 1500, required: true }];
      if (button) {
        fields.push({ path: 'button.type', label: 'button', kind: 'choice', choices: BUTTONS }, { path: 'button.url', label: 'buttonUrl', kind: 'url', max: 2000 });
      }
      if (event) {
        fields.push(
          { path: 'event.title', label: 'eventTitle', kind: 'line', max: 58, required: true },
          { path: 'event.start', label: 'eventStart', kind: 'time', required: true },
          { path: 'event.end', label: 'eventEnd', kind: 'time', required: true },
        );
      }
      if (offer) {
        fields.push(
          { path: 'offer.couponCode', label: 'coupon', kind: 'line', max: 58 },
          { path: 'offer.redeemUrl', label: 'redeemUrl', kind: 'url', max: 2000 },
          { path: 'offer.terms', label: 'terms', kind: 'short', max: 5000 },
        );
      }
      return fields;
    }
  }
}

const find = (args: unknown, path: string): unknown => path.split('.').reduce<any>((o, key) => o?.[key], args);

/** What the form shows for a field. */
export function shownValue(step: Step, field: EditField): string {
  const v = find(step.args, field.path);
  if (v === undefined || v === null) return field.standard ?? '';
  return Array.isArray(v) ? v.join(', ') : String(v);
}

/** How long a text is for the network that it goes to. */
function lengthOf(op: Step['op'], f: EditField, value: string): number {
  if (op === 'tiktok_create_post' || op === 'tiktok_send_draft') return value.length;
  if (f.path === 'text' && op === 'x_create_post') return xLength(value);
  if (f.path === 'text' && op === 'threads_create_post') return threadsLength(value);
  return [...value].length;
}

/** Browsers send line breaks as CR LF, and networks would count those as two characters. */
const lines = (s: string): string => s.replace(/\r\n?/g, '\n');

/** The step's args with what the form sent, and what is wrong with it by the path of its field. Fields that weren't sent stay. */
export function withEdits(step: Step, fields: readonly EditField[], sent: (path: string) => string | undefined): { args: Record<string, unknown>; problems: Map<string, EditProblem> } {
  const args = structuredClone(step.args) as Record<string, unknown>;
  const problems = new Map<string, EditProblem>();
  for (const f of fields) {
    const raw = sent(f.path);
    // What nobody touched stays exactly as it is, also a choice that was never made.
    if (raw === undefined || lines(raw) === lines(shownValue(step, f))) continue;
    const value = f.kind === 'long' ? lines(raw).trimEnd() : lines(raw).trim();
    if (value === '') {
      if (f.required || f.kind === 'yesNo' || f.kind === 'choice') problems.set(f.path, { why: 'missing' });
      put(args, f, undefined);
      continue;
    }
    const length = lengthOf(step.op, f, value);
    if (f.max !== undefined && length > f.max) problems.set(f.path, { why: 'tooLong', count: length, max: f.max });
    else if (f.kind === 'url' && !(URL.canParse(value) && /^https?:\/\/\S+$/i.test(value))) problems.set(f.path, { why: 'badUrl' });
    else if (f.kind === 'time' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) problems.set(f.path, { why: 'badTime' });
    else if ((f.kind === 'yesNo' || f.kind === 'check') && value !== 'true' && value !== 'false') problems.set(f.path, { why: 'missing' });
    else if (f.kind === 'tags' && value.split(',').some((x) => [...x.trim()].length > 100)) problems.set(f.path, { why: 'tooLong', count: Math.max(...value.split(',').map((x) => [...x.trim()].length)), max: 100 });
    else if (f.kind === 'choice' && !f.choices!.includes(value)) problems.set(f.path, { why: 'missing' });
    else if (f.label === 'topicTag' && /[.&]/.test(value)) problems.set(f.path, { why: 'topic' });
    else if (f.label === 'caption') {
      const { hashtags, mentions } = captionCounts(value);
      if (hashtags > 30) problems.set(f.path, { why: 'hashtags', count: hashtags, max: 30 });
      else if (mentions > 20) problems.set(f.path, { why: 'mentions', count: mentions, max: 20 });
    }
    put(args, f, f.kind === 'yesNo' || f.kind === 'check' ? value === 'true' : f.kind === 'tags' ? value.split(',').map((x) => x.trim()).filter(Boolean) : value);
  }
  // Without its link, a link card has nothing left to say.
  if ((step.op === 'linkedin_create_post' || step.op === 'linkedin_profile_create_post') && step.args.link && !args['link']) {
    for (const key of ['linkTitle', 'linkDescription']) {
      delete args[key];
      problems.delete(key);
    }
  }
  // Whoever chooses who sees a TikTok post has seen the other questions too, so their answers are written down with it.
  if (step.op === 'tiktok_create_post' && args['visibility'] !== undefined) {
    for (const f of fields) if (f.kind === 'check' || f.path === 'advertises') args[f.path] ??= f.kind === 'check' ? false : f.standard;
  }
  // The phone number of the profile is the target of this button, and Google refuses an address next to it.
  const { button } = args as { button?: { type: string; url?: string } };
  if (button?.type === 'CALL') {
    delete button.url;
    problems.delete('button.url');
  }
  return { args, problems };
}

function put(args: Record<string, unknown>, field: EditField, value: unknown): void {
  const [key, sub] = field.path.split('.') as [string, string | undefined];
  if (sub === undefined) {
    if (value === undefined && !field.required) delete args[key];
    else args[key] = value ?? '';
    return;
  }
  if (key === 'altTexts') {
    const list = [...((args[key] as string[] | undefined) ?? [])];
    while (list.length <= Number(sub)) list.push('');
    list[Number(sub)] = (value as string | undefined) ?? '';
    while (list.at(-1) === '') list.pop();
    if (list.length > 0) args[key] = list;
    else delete args[key];
    return;
  }
  const group = args[key] as Record<string, unknown>;
  if (value === undefined && !field.required) delete group[sub];
  else group[sub] = value ?? '';
}

/** The field that a refused step is about, if the check said so. */
export function problemOf(fields: readonly EditField[], args: Record<string, unknown>, err: PlanError): [string, EditProblem] | undefined {
  const { why, count, max } = err.detail as { why?: string; count?: number; max?: number };
  const path = { empty: fields[0]?.path, angle: /[<>]/.test(String(args['title'])) ? 'title' : 'description', linkTitle: 'linkTitle', linkMissing: 'link', tags: 'tags', buttonUrl: 'button.url', eventTimes: 'event.end', links: 'text', visibility: 'visibility', paidPrivate: 'advertises' }[why ?? ''];
  if (!path || !fields.some((f) => f.path === path)) return undefined;
  if (why === 'tags' || why === 'links') return [path, { why, count: count!, max: max! }];
  return [path, { why: why === 'buttonUrl' || why === 'linkMissing' || why === 'visibility' ? 'missing' : (why as 'empty' | 'angle' | 'linkTitle' | 'eventTimes' | 'paidPrivate') }];
}

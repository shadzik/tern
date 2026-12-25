import type { AppContext } from '../context.js';
import { describeStep, type DetailName } from '../networks/ops.js';
import { getChannel, getNetworkConnection, loginEndsAt } from '../networks/store.js';
import { shownName } from '../networks/types.js';
import { isAiMade } from '../plans/common.js';
import { accountOf, isIgStep, networkOf, type Plan, type Step } from '../plans/service.js';
import { listIgAccounts } from '../repo.js';
import { html, raw, type Raw } from './html.js';
import type { Texts } from './i18n/index.js';

/** How posts look on the website, wherever they appear. */

/** Tells the server which version of the post somebody was looking at. */
export const versionField = (p: Plan) => html`<input type="hidden" name="version" value="${p.updatedAt}">`;

export const stepType = (t: Texts, st: Step) => (st.op === 'page_publish_video' && st.args.format === 'video' ? t.facebookVideo : t.postType[st.op]);
export const isStory = (st: Step) => st.op === 'ig_publish_story' || st.op === 'page_publish_story';

/** The kinds of post in a plan. A sequence of stories is one kind with a number, not a long list. */
export function postTypes(t: Texts, p: Plan): string {
  const counts = new Map<string, number>();
  for (const st of p.steps) counts.set(stepType(t, st), (counts.get(stepType(t, st)) ?? 0) + 1);
  return [...counts].map(([type, n]) => (n > 1 ? `${n} × ${type}` : type)).join(', ');
}

/** What a step shows: its files, its cover and all other details. */
export function contentOf(st: Step): { text: string | undefined; mediaIds: string[]; coverId?: string; details: Array<[DetailName, string | boolean]> } {
  if (!isIgStep(st)) return describeStep(st);
  const mediaIds = st.op === 'ig_publish_carousel' ? (st.args.mediaIds ?? []) : st.args.mediaId ? [st.args.mediaId] : [];
  const details: Array<[DetailName, string | boolean]> = [];
  if (st.op === 'ig_publish_image' && st.args.altText) details.push(['altTexts', st.args.altText]);
  if (st.op === 'ig_publish_reel' && st.args.shareToFeed === false) details.push(['inFeed', false]);
  if (st.args.madeWithAi !== undefined) details.push(['madeWithAi', st.args.madeWithAi]);
  return { text: st.op === 'ig_publish_story' ? undefined : st.args.caption, mediaIds, coverId: st.op === 'ig_publish_reel' ? st.args.coverMediaId : undefined, details };
}

export const statusName = (t: Texts, status: string) => t.status[status as keyof Texts['status']] ?? status;

/** Good, needs a look, or bad. Never the only sign: the name of the status stands next to it. */
export const statusKind = (status: string): 'ok' | 'warn' | 'bad' | '' =>
  status === 'published' || status === 'approved' || status === 'connected'
    ? 'ok'
    : status === 'pending_approval' || status === 'publishing' || status === 'needs_reconnect' || status === 'draft_sent'
      ? 'warn'
      : status === 'failed' || status === 'rejected'
        ? 'bad'
        : '';

export const statusPill = (t: Texts, status: string): Raw => html`<span class="pill ${statusKind(status)}">${statusName(t, status)}</span>`;

const VIDEO_OPS: ReadonlySet<string> = new Set<Step['op']>(['ig_publish_reel', 'page_publish_video', 'youtube_upload_video']);

/** A small picture of the post: its cover or first image, or a symbol for a video without a cover or a text. */
export function thumb(ctx: AppContext, p: Plan): Raw {
  const posts = p.steps.map(contentOf);
  const ids = posts.flatMap((c) => [c.coverId, ...c.mediaIds]);
  for (const id of ids) {
    const rec = id ? ctx.media.get(p.workspaceId, id) : undefined;
    if (rec?.status === 'ready' && rec.kind === 'image') return html`<span class="thumb"><img src="${ctx.media.signedUrl(rec, 3600)}" alt="" loading="lazy"></span>`;
  }
  // The file may be gone already. Some kinds of post are always a video.
  const isVideo = p.steps.some((st) => VIDEO_OPS.has(st.op)) || posts.some((c) => c.mediaIds.some((id) => ctx.media.get(p.workspaceId, id)?.kind === 'video'));
  const hasMedia = posts.some((c) => c.mediaIds.length > 0) || p.provider === 'meta_ig';
  const shape = isVideo ? '<path d="M8 5v14l11-7z"/>' : hasMedia ? '<path d="M4 5h16v14H4zm2 11h12l-4-5-3 3.5-2-2z" fill-rule="evenodd"/>' : '<path d="M5 6h14v2H5zm0 5h14v2H5zm0 5h9v2H5z"/>';
  return html`<span class="thumb" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">${raw(shape)}</svg></span>`;
}

/** The account a step posts to, the way people know it. Undefined if Tern had to forget it. */
function accountName(ctx: AppContext, wsId: string, st: Step): string | undefined {
  if (isIgStep(st)) {
    const username = listIgAccounts(ctx.db, wsId).find((a) => a.igUserId === st.args.igAccountId)?.username;
    return username ? `@${username}` : st.args.igAccountId;
  }
  const network = networkOf(st);
  const channel = network === 'meta_ig' ? undefined : getChannel(ctx.db, wsId, network, accountOf(st));
  return channel ? shownName(channel) : accountOf(st);
}

export function toAccount(ctx: AppContext, t: Texts, wsId: string, st: Step): string {
  const name = accountName(ctx, wsId, st);
  return name ? t.toAccount(name) : '';
}

/** Those of these files that are still in the library. A post that is over doesn't need them any more. */
export const storedMedia = (ctx: AppContext, wsId: string, ids: string[]): string[] => ids.filter((id) => ctx.media.get(wsId, id)?.status === 'ready');

export const mediaPreview = (ctx: AppContext, t: Texts, wsId: string, ids: string[], kind = ids.length > 1 ? 'many' : '') =>
  html`<div class="media ${kind}">${ids.map((id) => {
    const rec = ctx.media.get(wsId, id);
    if (!rec || rec.status !== 'ready') return html`<span class="pill bad">${t.post.missingMedia(id)}</span>`;
    const url = ctx.media.signedUrl(rec, 3600);
    return rec.kind === 'video' ? html`<video src="${url}" controls playsinline preload="metadata"></video>` : html`<img src="${url}" alt="">`;
  })}</div>`;

/** Says which pictures of a post Tern had made by an AI, for whoever approves it. */
export function aiNote(ctx: AppContext, t: Texts, wsId: string, ids: string[]): Raw | '' {
  const made = ids.flatMap((id, i) => (isAiMade(ctx, wsId, id) ? [i + 1] : []));
  return made.length > 0 ? html`<p class="small muted">${ids.length > 1 ? t.post.aiPictures(made.map((n) => t.post.aiPlace(String(n))).join(', ')) : t.post.aiPicture}</p>` : '';
}

const MUSIC_RULES = 'https://www.tiktok.com/legal/page/global/music-usage-confirmation/en';
const BRAND_RULES = 'https://www.tiktok.com/legal/page/global/bc-policy/en';

/** What somebody agrees to by posting on TikTok. TikTok wants it to stand next to the button. */
export function tiktokConsent(t: Texts, advertises: string | undefined, undecided = false): Raw {
  const { tiktok } = t.post;
  const link = (href: string, name: string) => html`<a href="${href}" target="_blank" rel="noreferrer">${name}</a>`;
  const music = link(MUSIC_RULES, tiktok.music);
  const branded = link(BRAND_RULES, tiktok.branded);
  const paid = advertises === 'paid_partnership' || advertises === 'both';
  return html`<p>${tiktok.agree(paid ? html`${branded} ${tiktok.and} ${music}` : music)}${undecided && !paid ? html` ${tiktok.agreePaid(branded)}` : ''} ${tiktok.wait}</p>`;
}

/** When the login ends that a plan needs, if it has a fixed end. */
export function loginEndOf(ctx: AppContext, plan: Plan): number | null {
  if (plan.provider === 'meta_ig') return null;
  const channel = getChannel(ctx.db, plan.workspaceId, plan.provider, accountOf(plan.steps[0]!));
  const conn = channel && getNetworkConnection(ctx.db, channel.connectionId);
  return conn ? loginEndsAt(conn) : null;
}

export function detailValue(t: Texts, name: DetailName, value: string | boolean): Raw | string {
  if (typeof value === 'boolean') return value ? t.post.yes : t.post.no;
  if (name === 'privacy') return t.post.privacy[value as keyof Texts['post']['privacy']] ?? value;
  if (name === 'visibility') return t.post.visibility[value as keyof Texts['post']['visibility']] ?? value;
  if (name === 'advertises') return t.post.advertises[value as keyof Texts['post']['advertises']] ?? value;
  if (name === 'coverMs') return `${value} ms`;
  if (name === 'replyControl') return t.post.replyControl[value as keyof Texts['post']['replyControl']] ?? value;
  if (name === 'format') return value === 'video' ? t.facebookVideo : t.postType.page_publish_video;
  if (name === 'button') {
    const [type, ...url] = value.split(': ');
    const label = t.post.button[type as keyof Texts['post']['button']] ?? type!;
    return url.length > 0 ? html`${label}<br><a href="${url.join(': ')}" rel="noreferrer">${url.join(': ')}</a>` : label;
  }
  return /^https?:\/\//.test(value) ? html`<a href="${value}" rel="noreferrer">${value}</a>` : value;
}

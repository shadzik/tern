import fsp from 'node:fs/promises';
import type { AppContext } from '../context.js';
import type { MediaRecord } from '../media/store.js';
import { num, str } from '../meta/instagram.js';
import { ApiError, callApi, type ApiRequest } from './http.js';
import type { OpArgsOf } from './ops.js';
import { goPublic, isPassing, mediaRefused, poll, readPart, readyMedia, stillProcessing, uploadAddress } from './publishing.js';
import { Session } from './session.js';
import type { Channel, Discovered, Published } from './types.js';

const API = 'https://api.linkedin.com/rest';
const urn = encodeURIComponent;

/** LinkedIn's own address style: names inside ids are encoded, the brackets and commas around them must not be. */
const headers = (ctx: AppContext, extra: Record<string, string> = {}) => ({
  'linkedin-version': ctx.cfg.linkedinVersion,
  'x-restli-protocol-version': '2.0.0',
  ...extra,
});

/** The member or organization behind a channel, as LinkedIn names it. */
const ownerOf = (c: Channel) => (c.network === 'linkedin_pages' ? `urn:li:organization:${c.id}` : `urn:li:person:${c.id}`);
const lastPart = (id: unknown) => String(id ?? '').split(':').pop() ?? '';

export async function discoverLinkedInProfile(ctx: AppContext, token: string): Promise<Discovered> {
  const { body } = await callApi(ctx.fetch, 'linkedin_profile', { url: 'https://api.linkedin.com/v2/userinfo', token });
  const id = String(body.sub);
  const name = str(body.name) ?? [str(body.given_name), str(body.family_name)].filter(Boolean).join(' ');
  return { account: { id, name }, channels: [{ id, name }] };
}

/** The roles that may post for a company. LinkedIn's own pages spell the second one both ways. */
const POSTING_ROLES = ['ADMINISTRATOR', 'CONTENT_ADMINISTRATOR', 'CONTENT_ADMIN'];

export async function discoverLinkedInPages(ctx: AppContext, token: string): Promise<Discovered> {
  const get = async (url: string) => (await callApi(ctx.fetch, 'linkedin_pages', { url, token, headers: headers(ctx) })).body;
  const roles = new Map<string, string>();
  let member = '';
  const PAGE = 100;
  for (let start = 0; ; start += PAGE) {
    const { elements = [] } = await get(`${API}/organizationAcls?q=roleAssignee&state=APPROVED&start=${start}&count=${PAGE}`);
    for (const e of elements) {
      member ||= lastPart(e.roleAssignee);
      const id = lastPart(e.organization ?? e.organizationTarget);
      // An administrator can do more than a content administrator, so that role wins.
      if (id && POSTING_ROLES.includes(e.role) && roles.get(id) !== 'ADMINISTRATOR') roles.set(id, e.role);
    }
    if (elements.length < PAGE) break;
  }
  const channels: Discovered['channels'] = [];
  for (const [id, role] of roles) {
    let org: any = {};
    try {
      org = await get(`${API}/organizations/${id}`);
    } catch (err) {
      // Its name is only for display.
      if (!(err instanceof ApiError) || err.kind === 'auth' || err.kind === 'rate_limit') throw err;
    }
    const handle = str(org.vanityName);
    channels.push({
      id,
      name: str(org.localizedName) ?? `Company ${id}`,
      handle,
      url: `https://www.linkedin.com/company/${handle ?? id}/`,
      data: { role },
    });
  }
  return { account: { id: member, name: channels.map((c) => c.name).join(', ').slice(0, 200) }, channels };
}

// ---------- Reading ----------

const read = (ctx: AppContext, c: Channel, path: string, extra?: Record<string, string>) =>
  new Session(ctx, c).get(`${API}${path}`, undefined, headers(ctx, extra));

const iso = (ms: unknown) => (num(ms) === null ? null : new Date(ms as number).toISOString());
const postUrl = (id: string) => `https://www.linkedin.com/feed/update/${id}/`;

/** LinkedIn's text format back to what people see. */
export const plainText = (v: unknown): string | null =>
  str(v)
    ?.replace(/\{hashtag\|\\?#\|([^}]*)\}/g, '#$1')
    .replace(/@\[([^\]]*)\]\([^)]*\)/g, '@$1')
    .replace(/\\([|{}@[\]()<>#\\*_~])/g, '$1') ?? null;

export async function linkedInPosts(ctx: AppContext, page: Channel, limit: number) {
  const rows: any[] = [];
  while (rows.length < limit) {
    const n = Math.min(100, limit - rows.length);
    const path = `/posts?q=author&author=${urn(ownerOf(page))}&start=${rows.length}&count=${n}&sortBy=CREATED`;
    const { elements = [] } = await read(ctx, page, path, { 'x-restli-method': 'FINDER' });
    rows.push(...elements);
    if (elements.length < n) break;
  }
  return rows.map((p) => {
    const c = p.content ?? {};
    const media = str(c.media?.id) ?? '';
    return {
      id: String(p.id),
      text: plainText(p.commentary),
      publishedAt: iso(p.publishedAt ?? p.createdAt),
      type: c.article ? 'article' : c.multiImage ? 'multi_image' : media.includes(':video:') ? 'video' : media.includes(':image:') ? 'image' : p.reshareContext ? 'reshare' : 'text',
      link: str(c.article?.source),
      permalink: postUrl(String(p.id)),
      state: str(p.lifecycleState),
    };
  });
}

const DAY_MS = 86_400_000;

/** One row per day from `startDate` up to, not including, `endDate`, plus the current follower count. */
export async function linkedInInsights(ctx: AppContext, page: Channel, o: { startDate: string; endDate: string }) {
  const org = urn(ownerOf(page));
  const [start, end] = [Date.parse(`${o.startDate}T00:00:00Z`), Date.parse(`${o.endDate}T00:00:00Z`)];
  const interval = (until: number) => `timeIntervals=(timeRange:(start:${start},end:${until}),timeGranularityType:DAY)`;
  const byDay = `organizationalEntity=${org}`;
  // LinkedIn has follower gains only up to two days ago and refuses a range that goes further.
  const followersUntil = Math.min(end, Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS);
  const [shares, gains, views, size] = await Promise.all([
    read(ctx, page, `/organizationalEntityShareStatistics?q=organizationalEntity&${byDay}&${interval(end)}`),
    followersUntil > start
      ? read(ctx, page, `/organizationalEntityFollowerStatistics?q=organizationalEntity&${byDay}&${interval(followersUntil)}`)
      : { elements: [] },
    read(ctx, page, `/organizationPageStatistics?q=organization&organization=${org}&${interval(end)}`),
    read(ctx, page, `/networkSizes/${org}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`),
  ]);
  const days = new Map<string, Record<string, unknown>>();
  for (let t = start; t < end; t += DAY_MS) days.set(new Date(t).toISOString().slice(0, 10), {});
  const add = (e: any, values: Record<string, unknown>) => {
    const day = days.get((iso(e.timeRange?.start) ?? '').slice(0, 10));
    if (day) Object.assign(day, values);
  };
  for (const e of shares.elements ?? []) {
    const s = e.totalShareStatistics ?? {};
    add(e, {
      impressions: num(s.impressionCount),
      uniqueImpressions: num(s.uniqueImpressionsCount),
      clicks: num(s.clickCount),
      reactions: num(s.likeCount),
      comments: num(s.commentCount),
      shares: num(s.shareCount),
      engagementRate: num(s.engagement),
    });
  }
  for (const e of gains.elements ?? []) {
    add(e, { organicFollowersGained: num(e.followerGains?.organicFollowerGain), paidFollowersGained: num(e.followerGains?.paidFollowerGain) });
  }
  for (const e of views.elements ?? []) add(e, { pageViews: num(e.totalPageStatistics?.views?.allPageViews?.pageViews) });
  return { followers: num(size.firstDegreeSize), days: [...days].map(([date, values]) => ({ date, ...values })) };
}

const URN_RE = /^urn:li:(share|ugcPost|activity|comment):[A-Za-z0-9:(),_-]+$/;
export const isLinkedInUrn = (id: string): boolean => URN_RE.test(id);

export async function linkedInComments(ctx: AppContext, page: Channel, postId: string, limit: number) {
  const { elements = [] } = await read(ctx, page, `/socialActions/${urn(postId)}/comments`);
  const row = (c: any) => ({
    id: String(c.commentUrn ?? c.id),
    text: str(c.message?.text),
    actor: str(c.actor),
    byPage: c.actor === ownerOf(page),
    createdTime: iso(c.created?.time),
    likeCount: num(c.likesSummary?.totalLikes),
  });
  return Promise.all(
    elements.slice(0, limit).map(async (c: any) => {
      const answers = num(c.commentsSummary?.aggregatedTotalComments);
      // LinkedIn doesn't always say how many replies there are. Asking for each comment would use up a small app's daily calls.
      if (answers === null) return { ...row(c), replies: null };
      const replies = answers > 0 && c.commentUrn ? ((await read(ctx, page, `/socialActions/${urn(c.commentUrn)}/comments`)).elements ?? []) : [];
      return { ...row(c), replies: replies.map(row) };
    }),
  );
}

// ---------- Writing ----------

/** `commentId` is the id from linkedInComments: urn:li:comment:(urn:li:activity:1,2). */
export async function replyToLinkedInComment(ctx: AppContext, page: Channel, commentId: string, text: string): Promise<string> {
  const object = /^urn:li:comment:\((urn:li:[A-Za-z]+:\d+),\d+\)$/.exec(commentId)?.[1];
  if (!object) throw new RangeError('commentId must be an id from linkedin_page_list_comments');
  const { body, headers: h } = await new Session(ctx, page).call({
    method: 'POST',
    url: `${API}/socialActions/${urn(commentId)}/comments`,
    headers: headers(ctx),
    json: { actor: ownerOf(page), object, message: { text }, parentComment: commentId },
    publishes: true,
  });
  return str(body.commentUrn) ?? h.get('x-restli-id') ?? String(body.id ?? '');
}

/** Deletes a post for good. LinkedIn answers the same when it is already gone. */
export async function deleteLinkedInPost(ctx: AppContext, page: Channel, postId: string): Promise<void> {
  await new Session(ctx, page).call({ method: 'DELETE', url: `${API}/posts/${urn(postId)}`, headers: headers(ctx, { 'x-restli-method': 'DELETE' }) });
}

/** LinkedIn reads these characters as formatting, so each one needs a backslash. Hashtags have a form of their own. */
export function toLittleText(text: string): string {
  const escape = (s: string) => s.replace(/[|{}@[\]()<>#\\*_~]/g, '\\$&');
  let out = '';
  let last = 0;
  // A hashtag starts a word and has at least one letter: "#1" and the end of a link are plain text.
  for (const m of text.matchAll(/(?<![\p{L}\p{N}\p{M}_&/#])#([\p{L}\p{N}\p{M}]*\p{L}[\p{L}\p{N}\p{M}]*)/gu)) {
    out += `${escape(text.slice(last, m.index))}{hashtag|\\#|${m[1]}}`;
    last = m.index + m[0].length;
  }
  return out + escape(text.slice(last));
}

export async function publishLinkedInPost(
  ctx: AppContext,
  channel: Channel,
  a: OpArgsOf<'linkedin_create_post'> | OpArgsOf<'linkedin_profile_create_post'>,
): Promise<Published> {
  const session = new Session(ctx, channel);
  const uploaded: Array<{ id: string; altText?: string }> = [];
  let isVideo = false;
  for (const [i, id] of (a.mediaIds ?? []).entries()) {
    const rec = readyMedia(ctx, channel.workspaceId, id);
    isVideo = rec.kind === 'video';
    const alt = a.altTexts?.[i];
    uploaded.push({
      id: isVideo ? await uploadVideo(ctx, session, rec) : await uploadImage(ctx, session, rec),
      ...(alt && !isVideo ? { altText: alt } : {}),
    });
  }
  let content: Record<string, unknown> | undefined;
  if (a.link) content = { article: { source: a.link, title: a.linkTitle, ...(a.linkDescription ? { description: a.linkDescription } : {}) } };
  else if (isVideo) content = { media: { id: uploaded[0]!.id, ...(a.videoTitle ? { title: a.videoTitle } : {}) } };
  else if (uploaded.length === 1) content = { media: uploaded[0] };
  else if (uploaded.length > 1) content = { multiImage: { images: uploaded } };
  const res = await goPublic('LinkedIn', () =>
    session.call({
      method: 'POST',
      url: `${API}/posts`,
      headers: headers(ctx),
      json: {
        author: ownerOf(channel),
        commentary: toLittleText(a.text),
        visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
        ...(content ? { content } : {}),
      },
      publishes: true,
    }),
  );
  const id = res.headers.get('x-restli-id') ?? str(res.body.id);
  return id ? { postId: id, permalink: postUrl(id) } : { postId: null, permalink: channel.url, note: 'LinkedIn took the post but did not say its id.' };
}

const post = (ctx: AppContext, path: string, json: unknown): ApiRequest => ({ method: 'POST', url: `${API}${path}`, headers: headers(ctx), json });

async function uploadImage(ctx: AppContext, session: Session, rec: MediaRecord): Promise<string> {
  const init = { initializeUploadRequest: { owner: ownerOf(session.channel) } };
  const { value } = (await session.call(post(ctx, '/images?action=initializeUpload', init))).body;
  const body = new Uint8Array(await fsp.readFile(ctx.media.filePath(rec)));
  await session.call({ method: 'PUT', url: uploadAddress('LinkedIn', 'linkedin.com', value?.uploadUrl), headers: { 'content-type': rec.mimeType ?? 'image/jpeg' }, body, timeoutMs: 120_000 });
  await available(ctx, session, 'images', String(value.image));
  return String(value.image);
}

async function uploadVideo(ctx: AppContext, session: Session, rec: MediaRecord): Promise<string> {
  const init = {
    initializeUploadRequest: { owner: ownerOf(session.channel), fileSizeBytes: rec.byteSize, uploadCaptions: false, uploadThumbnail: false },
  };
  const { value } = (await session.call(post(ctx, '/videos?action=initializeUpload', init))).body;
  const uploadedPartIds: string[] = [];
  for (const part of value?.uploadInstructions ?? []) {
    const body = await readPart(ctx, rec, part.firstByte, part.lastByte - part.firstByte + 1);
    // These addresses carry their own permission; LinkedIn wants no token here.
    const res = await session.callOpen({
      method: 'PUT',
      url: uploadAddress('LinkedIn', 'linkedin.com', part.uploadUrl),
      headers: { 'content-type': 'application/octet-stream' },
      body,
      timeoutMs: 120_000,
    });
    uploadedPartIds.push((res.headers.get('etag') ?? '').replace(/^"|"$/g, ''));
  }
  const video = String(value?.video);
  const done = { finalizeUploadRequest: { video, uploadToken: value?.uploadToken ?? '', uploadedPartIds } };
  await session.call(post(ctx, '/videos?action=finalizeUpload', done));
  await available(ctx, session, 'videos', video);
  return video;
}

/** Waits until LinkedIn has processed a file. */
async function available(ctx: AppContext, session: Session, kind: 'images' | 'videos', id: string): Promise<void> {
  const label = kind === 'images' ? 'photo' : 'video';
  const ready = await poll(ctx, async () => {
    let status: unknown;
    try {
      status = (await session.get(`${API}/${kind}/${urn(id)}`, undefined, headers(ctx))).status;
    } catch (err) {
      if (isPassing(err)) return undefined;
      // The permission for personal profiles can upload but not look. The post itself then shows whether all is well.
      if (err instanceof ApiError && err.kind === 'permission') return true;
      throw err;
    }
    if (status === 'PROCESSING_FAILED') throw mediaRefused('LinkedIn', label, 'no reason given', 'Nothing was published.');
    return status === 'AVAILABLE' ? true : undefined;
  });
  if (!ready) throw stillProcessing(ctx, 'LinkedIn', label);
}

import type { AppContext } from '../context.js';
import { num, str } from '../meta/instagram.js';
import { PublishError } from '../meta/publish.js';
import { callApi, count } from './http.js';
import type { OpArgsOf } from './ops.js';
import { goPublic, isPassing, poll, readyMedia } from './publishing.js';
import { Session } from './session.js';
import type { Channel, Discovered, Published } from './types.js';

const ACCOUNTS = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const PROFILES = 'https://mybusinessbusinessinformation.googleapis.com/v1';
/** Posts and reviews still live in version 4, which Google keeps for exactly these. */
const V4 = 'https://mybusiness.googleapis.com/v4';
const PERFORMANCE = 'https://businessprofileperformance.googleapis.com/v1';

export async function discoverBusinessProfiles(ctx: AppContext, token: string): Promise<Discovered> {
  const all = async (url: string, query: Record<string, string | number>, key: string) => {
    const items: any[] = [];
    let pageToken: string | undefined;
    do {
      const { body } = await callApi(ctx.fetch, 'gbp', { url, query: { ...query, pageToken }, token });
      items.push(...(body[key] ?? []));
      pageToken = body.nextPageToken || undefined;
    } while (pageToken && items.length < 1000);
    return items;
  };
  const accounts = await all(`${ACCOUNTS}/accounts`, { pageSize: 20 }, 'accounts');
  const found = new Map<string, Discovered['channels'][number]>();
  for (const account of accounts) {
    const readMask = 'name,title,storeCode,languageCode,websiteUri,storefrontAddress,metadata';
    for (const l of await all(`${PROFILES}/${account.name}/locations`, { readMask, pageSize: 100 }, 'locations')) {
      const id = String(l.name).replace(/^locations\//, '');
      // The same location can appear under a person's account and under a group; either works.
      if (found.has(id)) continue;
      const address = [...(l.storefrontAddress?.addressLines ?? []), l.storefrontAddress?.locality].filter(Boolean).join(', ');
      found.set(id, {
        id,
        name: str(l.title) ?? id,
        handle: address || str(l.storeCode),
        url: str(l.metadata?.mapsUri),
        data: { account: account.name, language: str(l.languageCode), verified: l.metadata?.hasVoiceOfMerchant !== false },
      });
    }
  }
  // Every Google user has exactly one personal account, which tells one login from another.
  const me = accounts.find((a) => a.type === 'PERSONAL') ?? accounts[0];
  return { account: { id: str(me?.name) ?? '', name: str(me?.accountName) ?? '' }, channels: [...found.values()] };
}

const v4Path = (l: Channel) => `${V4}/${l.data['account']}/locations/${l.id}`;

// ---------- Reading ----------

const METRICS: Record<string, string> = {
  BUSINESS_IMPRESSIONS_DESKTOP_MAPS: 'mapsImpressionsDesktop',
  BUSINESS_IMPRESSIONS_MOBILE_MAPS: 'mapsImpressionsMobile',
  BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: 'searchImpressionsDesktop',
  BUSINESS_IMPRESSIONS_MOBILE_SEARCH: 'searchImpressionsMobile',
  WEBSITE_CLICKS: 'websiteClicks',
  CALL_CLICKS: 'callClicks',
  BUSINESS_DIRECTION_REQUESTS: 'directionRequests',
};

const datePart = (prefix: string, date: string) => {
  const [year, month, day] = date.split('-').map(Number);
  return { [`${prefix}.year`]: year, [`${prefix}.month`]: month, [`${prefix}.day`]: day };
};

/** One row per day; both dates are included. */
export async function businessMetrics(ctx: AppContext, location: Channel, o: { startDate: string; endDate: string }) {
  // The metric names repeat in the address, which a plain list of parameters can't express.
  const names = Object.keys(METRICS).map((m) => `dailyMetrics=${m}`).join('&');
  const body = await new Session(ctx, location).get(`${PERFORMANCE}/locations/${location.id}:fetchMultiDailyMetricsTimeSeries?${names}`, {
    ...datePart('dailyRange.start_date', o.startDate),
    ...datePart('dailyRange.end_date', o.endDate),
  });
  const days = new Map<string, Record<string, number>>();
  for (const group of body.multiDailyMetricTimeSeries ?? []) {
    for (const series of group.dailyMetricTimeSeries ?? []) {
      const key = METRICS[series.dailyMetric];
      if (!key) continue;
      for (const v of series.timeSeries?.datedValues ?? []) {
        const { year, month, day } = v.date ?? {};
        const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        // Google leaves out the value of a day without any.
        days.set(date, { ...days.get(date), [key]: count(v.value) ?? 0 });
      }
    }
  }
  return [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, values]) => ({ date, ...values }));
}

/** What people searched for when they saw the profile, per range of months ("YYYY-MM", both included). */
export async function searchKeywords(ctx: AppContext, location: Channel, o: { startMonth: string; endMonth: string; limit: number }) {
  const month = (prefix: string, value: string) => ({ [`${prefix}.year`]: Number(value.slice(0, 4)), [`${prefix}.month`]: Number(value.slice(5, 7)) });
  const rows: any[] = [];
  let pageToken: string | undefined;
  do {
    const body = await new Session(ctx, location).get(`${PERFORMANCE}/locations/${location.id}/searchkeywords/impressions/monthly`, {
      ...month('monthlyRange.start_month', o.startMonth),
      ...month('monthlyRange.end_month', o.endMonth),
      pageSize: 100,
      pageToken,
    });
    rows.push(...(body.searchKeywordsCounts ?? []));
    pageToken = body.nextPageToken || undefined;
  } while (pageToken && rows.length < o.limit);
  return rows.slice(0, o.limit).map((r) => ({
    keyword: str(r.searchKeyword),
    impressions: count(r.insightsValue?.value),
    // Google gives small numbers only as "fewer than".
    ...(r.insightsValue?.threshold ? { fewerThan: count(r.insightsValue.threshold) } : {}),
  }));
}

const DETAILS = 'name,title,storeCode,languageCode,phoneNumbers,categories,storefrontAddress,websiteUri,regularHours,specialHours,serviceArea,openInfo,profile,metadata';

/** What the profile says about the business. */
export async function locationDetails(ctx: AppContext, location: Channel) {
  const l = await new Session(ctx, location).get(`${PROFILES}/locations/${location.id}`, { readMask: DETAILS });
  const time = (t: any) => `${String(t?.hours ?? 0).padStart(2, '0')}:${String(t?.minutes ?? 0).padStart(2, '0')}`;
  const day = (d: any) => (d ? `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}` : null);
  return {
    name: str(l.title),
    description: str(l.profile?.description),
    primaryCategory: str(l.categories?.primaryCategory?.displayName),
    otherCategories: (l.categories?.additionalCategories ?? []).map((c: any) => str(c.displayName)),
    phone: str(l.phoneNumbers?.primaryPhone),
    website: str(l.websiteUri),
    address: l.storefrontAddress
      ? [...(l.storefrontAddress.addressLines ?? []), l.storefrontAddress.postalCode, l.storefrontAddress.locality, l.storefrontAddress.regionCode].filter(Boolean).join(', ')
      : null,
    openStatus: str(l.openInfo?.status),
    hours: (l.regularHours?.periods ?? []).map((p: any) => ({ day: str(p.openDay), opens: time(p.openTime), closes: time(p.closeTime) })),
    specialHours: (l.specialHours?.specialHourPeriods ?? []).map((p: any) =>
      p.closed ? { date: day(p.startDate), closed: true } : { date: day(p.startDate), opens: time(p.openTime), closes: time(p.closeTime) },
    ),
    serviceArea: (l.serviceArea?.places?.placeInfos ?? []).map((p: any) => str(p.placeName)),
    storeCode: str(l.storeCode),
    languageCode: str(l.languageCode),
    mapsUrl: str(l.metadata?.mapsUri),
    reviewUrl: str(l.metadata?.newReviewUri),
    verified: l.metadata?.hasVoiceOfMerchant !== false,
  };
}

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

export async function reviews(ctx: AppContext, location: Channel, limit: number) {
  const rows: any[] = [];
  let first: any;
  let pageToken: string | undefined;
  do {
    const body = await new Session(ctx, location).get(`${v4Path(location)}/reviews`, { pageSize: Math.min(50, limit - rows.length), orderBy: 'updateTime desc', pageToken });
    first ??= body;
    rows.push(...(body.reviews ?? []));
    pageToken = body.nextPageToken || undefined;
  } while (pageToken && rows.length < limit);
  return {
    averageRating: num(first.averageRating),
    totalReviewCount: num(first.totalReviewCount) ?? 0,
    reviews: rows.slice(0, limit).map((r) => ({
      reviewId: String(r.reviewId),
      stars: STARS[r.starRating] ?? null,
      text: str(r.comment),
      authorName: str(r.reviewer?.displayName),
      createdTime: str(r.createTime),
      updatedTime: str(r.updateTime),
      reply: r.reviewReply ? { text: str(r.reviewReply.comment), updatedTime: str(r.reviewReply.updateTime), state: str(r.reviewReply.reviewReplyState) } : null,
    })),
  };
}

const toPost = (p: any) => ({
  postId: String(p.name).split('/').pop()!,
  text: str(p.summary),
  type: str(p.topicType),
  state: str(p.state),
  createdTime: str(p.createTime),
  button: p.callToAction ? { type: str(p.callToAction.actionType), url: str(p.callToAction.url) } : null,
  event: p.event ? { title: str(p.event.title), schedule: p.event.schedule ?? null } : null,
  permalink: str(p.searchUrl),
});

export async function localPosts(ctx: AppContext, location: Channel, limit: number) {
  const rows: any[] = [];
  let pageToken: string | undefined;
  do {
    const body = await new Session(ctx, location).get(`${v4Path(location)}/localPosts`, { pageSize: Math.min(100, limit - rows.length), pageToken });
    rows.push(...(body.localPosts ?? []));
    pageToken = body.nextPageToken || undefined;
  } while (pageToken && rows.length < limit);
  return rows.slice(0, limit).map(toPost);
}

// ---------- Writing ----------

/** Writes the reply to a review, or replaces the one that is there. */
export async function replyToReview(ctx: AppContext, location: Channel, reviewId: string, text: string) {
  const { body } = await new Session(ctx, location).call({
    method: 'PUT',
    url: `${v4Path(location)}/reviews/${encodeURIComponent(reviewId)}/reply`,
    json: { comment: text },
  });
  return { state: str(body.reviewReplyState), updatedTime: str(body.updateTime) };
}

/** "2026-12-20T18:00" as the separate date and time Google wants. */
const moment = (local: string) => {
  const [year, month, day, hours, minutes] = local.split(/[-T:]/).map(Number);
  return { date: { year, month, day }, time: { hours, minutes, seconds: 0, nanos: 0 } };
};

type LocalPost = OpArgsOf<'gbp_create_local_post'>;

/** The parts of a post, each in Google's form, without the ones that were not given. */
function postParts(ctx: AppContext, location: Channel, a: Partial<LocalPost>): Record<string, unknown> {
  const [from, to] = a.event ? [moment(a.event.start), moment(a.event.end)] : [];
  const parts = {
    summary: a.text,
    callToAction: a.button && { actionType: a.button.type, url: a.button.url },
    media: a.mediaId && [{ mediaFormat: 'PHOTO', sourceUrl: ctx.media.publishUrl(readyMedia(ctx, location.workspaceId, a.mediaId)) }],
    event: a.event && { title: a.event.title, schedule: { startDate: from!.date, startTime: from!.time, endDate: to!.date, endTime: to!.time } },
    offer: a.offer && { couponCode: a.offer.couponCode, redeemOnlineUrl: a.offer.redeemUrl, termsConditions: a.offer.terms },
  };
  return Object.fromEntries(Object.entries(parts).filter(([, v]) => v !== undefined));
}

/** Changes the given parts of a post that is already out. */
export async function editLocalPost(ctx: AppContext, location: Channel, postId: string, a: Partial<LocalPost>) {
  const json = postParts(ctx, location, a);
  const { body } = await new Session(ctx, location).call({
    method: 'PATCH',
    url: `${v4Path(location)}/localPosts/${encodeURIComponent(postId)}`,
    query: { updateMask: Object.keys(json).join(',') },
    json,
  });
  return toPost(body);
}

const remove = async (ctx: AppContext, location: Channel, path: string) =>
  void (await new Session(ctx, location).call({ method: 'DELETE', url: `${v4Path(location)}/${path}` }));
export const deleteLocalPost = (ctx: AppContext, location: Channel, postId: string) => remove(ctx, location, `localPosts/${encodeURIComponent(postId)}`);
export const deleteReviewReply = (ctx: AppContext, location: Channel, reviewId: string) => remove(ctx, location, `reviews/${encodeURIComponent(reviewId)}/reply`);

export async function publishLocalPost(ctx: AppContext, location: Channel, a: LocalPost): Promise<Published> {
  const session = new Session(ctx, location);
  const json = {
    languageCode: a.languageCode ?? str(location.data['language']) ?? 'en',
    topicType: a.offer ? 'OFFER' : a.event ? 'EVENT' : 'STANDARD',
    ...postParts(ctx, location, a),
  };
  const { body } = await goPublic('Google', () =>
    session.call({ method: 'POST', url: `${v4Path(location)}/localPosts`, json, timeoutMs: 60_000, publishes: true }),
  );
  const name = str(body.name);
  let post = body;
  // Google checks each post before it shows it.
  if (name && body.state !== 'LIVE') {
    const checked = await poll(ctx, async () => {
      if (post.state === 'REJECTED' || post.state === 'LIVE') return true;
      try {
        post = await session.get(`${V4}/${name}`);
      } catch (err) {
        if (!isPassing(err)) return true;
      }
      return post.state === 'REJECTED' || post.state === 'LIVE' ? true : undefined;
    });
    if (post.state === 'REJECTED') {
      throw new PublishError('rejected', 'Google rejected the post: it goes against its content policy. The post is not visible.', { postId: name.split('/').pop() });
    }
    if (!checked || post.state !== 'LIVE') {
      return { ...published(post, location), note: 'Google has the post and is still checking it: it appears on the profile when that is done.' };
    }
  }
  return published(post, location);
}

const published = (p: any, location: Channel): Published => ({
  postId: str(p.name)?.split('/').pop() ?? null,
  permalink: str(p.searchUrl) ?? location.url,
});

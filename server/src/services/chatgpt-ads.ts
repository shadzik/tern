import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { ApiError, callApi } from '../networks/http.js';
import { readyMedia } from '../networks/publishing.js';
import { Session } from '../networks/session.js';
import type { Channel } from '../networks/types.js';
import { CHANGES, PAUSED, amountArg, permitChange } from './ads.js';
import { checkRange, fromMicros, given, keyTokens, toMicros, type KeyLogin } from './common.js';

/** Ads in ChatGPT. A key belongs to exactly one ad account. */
const API = 'https://api.ads.openai.com/v1';

export const chatgptAdsLogin: KeyLogin = {
  fields: { key: 'secret' },
  async login(ctx: AppContext, { key = '' }) {
    const { body } = await callApi(ctx.fetch, 'chatgpt_ads', { url: `${API}/ad_account`, token: key });
    const id = String(body.id ?? '');
    const name = str(body.account_name) ?? str(body.name) ?? id;
    return {
      tokens: keyTokens(key),
      found: { account: { id, name }, channels: [{ id, name, url: str(body.url), data: { currency: str(body.currency_code), timeZone: str(body.timezone), status: str(body.status) } }] },
    };
  },
};

const adAccountIdArg = z.string().max(100).optional().describe('ChatGPT ad account id from tern_list_connections. Optional when the workspace has exactly one.');
const idArg = (what: string) => z.string().regex(/^[A-Za-z0-9_-]{3,100}$/, `must be a ${what} id`);
const nameArg = z.string().min(3).max(1000);
const ISO = z.string().datetime({ offset: true });
const statusArg = z.enum(['active', 'paused', 'archived']).optional().describe('Archiving is for good.');

const iso = (s: unknown) => (num(s) === null ? null : new Date((s as number) * 1000).toISOString());
const seconds = (v: string | undefined) => (v === undefined ? undefined : Math.floor(Date.parse(v) / 1000));
const issues = (x: any) => (x.serving_issues ?? []).map((i: any) => str(i.code));

const toCampaign = (c: any) => ({
  campaignId: str(c.id),
  name: str(c.name),
  status: str(c.status),
  notRunningBecause: issues(c),
  objective: str(c.bidding_type),
  dailyBudget: fromMicros(c.budget?.daily_spend_limit_micros),
  totalBudget: fromMicros(c.budget?.lifetime_spend_limit_micros),
  countries: c.targeting?.locations?.countries ?? [],
  locations: (c.targeting?.locations?.include ?? []).map((l: any) => ({ id: str(l.id), name: str(l.name) })),
  start: iso(c.start_time),
  end: iso(c.end_time),
});
const toAdGroup = (g: any) => {
  const b = g.bidding_config ?? {};
  return {
    adGroupId: str(g.id),
    name: str(g.name),
    ...(g.campaign_id ? { campaignId: str(g.campaign_id) } : {}),
    status: str(g.status),
    notRunningBecause: issues(g),
    contextHints: g.context_hints ?? [],
    bidding: str(b.target_strategy) ?? str(b.strategy),
    paidPer: str(b.billing_event_type),
    amount: fromMicros(b.target_micros) ?? fromMicros(b.max_bid_micros),
  };
};
const toAd = (x: any) => ({
  adId: str(x.id),
  name: str(x.name),
  ...(x.ad_group_id ? { adGroupId: str(x.ad_group_id) } : {}),
  status: str(x.status),
  review: str(x.review?.status) ?? str(x.review_status),
  reviewReason: str(x.review?.reason),
  notRunningBecause: issues(x),
  title: str(x.creative?.title),
  body: str(x.creative?.body),
  price: str(x.creative?.price),
  url: str(x.creative?.target_url),
  imageUrl: str(x.creative?.image_url),
  fileId: str(x.creative?.file_id),
});

const LEVELS = ['ad_account', 'campaign', 'ad_group', 'ad'] as const;
type Level = (typeof LEVELS)[number];

export function registerChatGptAdsTools(kit: Kit): void {
  const { ctx, tool, channelFor, audit } = kit;
  const base = { workspaceId: workspaceIdArg, adAccountId: adAccountIdArg };
  const accountFor = (a: { workspaceId?: string; adAccountId?: string }) => channelFor(a.workspaceId, 'chatgpt_ads', a.adAccountId);
  const get = (account: Channel, path: string, query?: Record<string, string | number | undefined>) => new Session(ctx, account).get(`${API}${path}`, query);
  const post = async (account: Channel, path: string, json: unknown, publishes = false) => (await new Session(ctx, account).call({ method: 'POST', url: `${API}${path}`, json, publishes })).body;
  const head = (account: Channel) => ({ adAccountId: account.id, currency: account.data['currency'] });

  tool(
    'chatgpt_ads_get_account',
    { title: 'ChatGPT ad account', description: 'The connected ChatGPT ad account as it is now: name, status, review, currency, timeZone.', inputSchema: base, annotations: READ },
    async (a) => {
      const body = await get(accountFor(a), '/ad_account');
      return ok({ adAccountId: str(body.id), name: str(body.account_name) ?? str(body.name), url: str(body.url), status: str(body.status), review: str(body.review?.status), reviewReason: str(body.review?.reason), currency: str(body.currency_code), timeZone: str(body.timezone) });
    },
  );

  // ---------- Results ----------

  const insights = async (account: Channel, path: string, level: Level, a: { startDate: string; endDate: string; byDay?: boolean; rowLimit?: number }) => {
    checkRange(a);
    const range = JSON.stringify({ type: 'date_range', since: a.startDate, until: a.endDate });
    const limit = a.rowLimit ?? 200;
    const url = new URL(`${API}${path}`);
    url.searchParams.set('aggregation_level', level);
    url.searchParams.set('time_granularity', a.byDay ? 'daily' : 'none');
    url.searchParams.set('time_ranges[]', range);
    url.searchParams.set('limit', String(limit));
    for (const f of ['id', 'name', 'impressions', 'clicks', 'spend', 'ctr', 'cpc', 'cpm']) url.searchParams.append('fields[]', `${level}.${f}`);
    if (a.byDay) url.searchParams.append('fields[]', 'metadata.readable_time');
    const { data = [], has_more } = await get(account, url.toString().slice(API.length));
    const rows: any[] = data.map((r: any) => ({
      ...(a.byDay ? { date: str(r.readable_time) } : {}),
      id: str(r[`${level}_id`]) ?? str(r.id),
      name: str(r[`${level}_name`]) ?? str(r.name),
      impressions: num(r.impressions) ?? 0,
      clicks: num(r.clicks) ?? 0,
      cost: num(r.spend) ?? 0,
      ctr: num(r.ctr),
      cpc: num(r.cpc),
      cpm: num(r.cpm),
    }));
    let note: string | undefined;
    const ids = level === 'ad_account' ? [] : rows.map((r) => r.id).filter(Boolean);
    if (!a.byDay && ids.length > 0) {
      try {
        const body = await post(account, '/conversions/insights', { aggregation_level: level, time_ranges: [range], entity_ids: ids });
        const found = new Map((body.data ?? []).map((c: any) => [String(c.entity_id), c]));
        for (const r of rows) r.conversions = num((found.get(r.id) as any)?.conversions) ?? 0;
      } catch (err) {
        if (!(err instanceof ApiError) || (err.kind !== 'rejected' && err.kind !== 'permission')) throw err;
        note = `No conversions: ${err.message}`;
      }
    }
    if (!a.byDay) rows.sort((x, y) => y.cost - x.cost);
    return ok({ ...head(account), timeZone: account.data['timeZone'], startDate: a.startDate, endDate: a.endDate, level, count: rows.length, ...(has_more ? { hasMore: true } : {}), rows, ...(note ? { note } : {}) });
  };
  const period = { startDate: dateArg('startDate'), endDate: dateArg('endDate').describe('Included.'), byDay: z.boolean().optional().describe('One row per day.'), rowLimit: rowLimitArg(2000, 200) };
  const NOTE = 'Both dates are included, in the time zone of the account: impressions, clicks, cost, ctr (as OpenAI gives it), cpc, cpm, and conversions towards the campaign goal (not with byDay).';

  tool(
    'chatgpt_ads_account_insights',
    {
      title: 'ChatGPT Ads results',
      description: `Results of the whole ad account. level: "ad_account" (default, totals), "campaign", "ad_group" or "ad" for one row each. ${NOTE}`,
      inputSchema: { ...base, ...period, level: z.enum(LEVELS).optional() },
      annotations: READ,
    },
    async (a) => insights(accountFor(a), '/ad_account/insights', a.level ?? 'ad_account', a),
  );
  const insightsOf = (kind: 'campaign' | 'ad_group' | 'ad', key: string, label: string, levels: Level[]) =>
    tool(
      `chatgpt_ads_${kind}_insights`,
      {
        title: `Results of a ChatGPT ${label}`,
        description: `Results of one ${label}${levels.length > 1 ? `; level ${levels.slice(1).map((l) => `"${l}"`).join(' or ')} splits it up` : ''}. ${NOTE}`,
        inputSchema: { ...base, [key]: idArg(label), ...period, ...(levels.length > 1 ? { level: z.enum(levels as [Level, ...Level[]]).optional() } : {}) } as any,
        annotations: READ,
      },
      async (a: any) => insights(accountFor(a), `/${kind}s/${a[key]}/insights`, a.level ?? kind, a),
    );
  insightsOf('campaign', 'campaignId', 'campaign', ['campaign', 'ad_group', 'ad']);
  insightsOf('ad_group', 'adGroupId', 'ad group', ['ad_group', 'ad']);
  insightsOf('ad', 'adId', 'ad', ['ad']);

  // ---------- Lists ----------

  const list = async (account: Channel, path: string, query: Record<string, string | undefined>, limit: number) => {
    const rows: any[] = [];
    let after: string | undefined;
    do {
      const body = await get(account, path, { ...query, 'include[]': 'serving_issues', limit: Math.min(limit - rows.length, 500), after });
      rows.push(...(body.data ?? []));
      after = body.has_more ? (str(body.last_id) ?? undefined) : undefined;
    } while (after && rows.length < limit);
    return rows;
  };
  const listAndGet = (kind: 'campaign' | 'ad_group' | 'ad', key: string, label: string, fields: string, parent: { arg: string; field: string } | undefined, view: (x: any) => Record<string, unknown>) => {
    tool(
      `chatgpt_ads_list_${kind}s`,
      {
        title: `List ChatGPT ${label}s`,
        description: `${label[0]!.toUpperCase()}${label.slice(1)}s of the ad account${parent ? `, or of one ${parent.field.replace('_id', '').replace('_', ' ')}` : ''}: ${fields}.`,
        inputSchema: { ...base, ...(parent ? { [parent.arg]: idArg(parent.arg.replace('Id', '')).optional() } : {}), rowLimit: rowLimitArg(1000, 100) } as any,
        annotations: READ,
      },
      async (a: any) => {
        const account = accountFor(a);
        const rows = await list(account, `/${kind}s`, parent ? { [parent.field]: a[parent.arg] } : {}, a.rowLimit ?? 100);
        return ok({ ...head(account), count: rows.length, [`${key.replace('Id', '')}s`]: rows.map(view) });
      },
    );
    tool(
      `chatgpt_ads_get_${kind}`,
      { title: `One ChatGPT ${label}`, description: `One ${label}: ${fields}.`, inputSchema: { ...base, [key]: idArg(label) } as any, annotations: READ },
      async (a: any) => {
        const account = accountFor(a);
        return ok({ ...head(account), ...view(await get(account, `/${kind}s/${a[key]}`)) });
      },
    );
  };
  listAndGet('campaign', 'campaignId', 'campaign', 'campaignId, name, status, notRunningBecause, objective, budget, countries, locations, start, end', undefined, toCampaign);
  listAndGet('ad_group', 'adGroupId', 'ad group', 'adGroupId, name, status, notRunningBecause, contextHints, bidding, paidPer, amount', { arg: 'campaignId', field: 'campaign_id' }, toAdGroup);
  listAndGet('ad', 'adId', 'ad', 'adId, name, status, review, notRunningBecause, title, body, url, imageUrl, fileId', { arg: 'adGroupId', field: 'ad_group_id' }, toAd);

  tool(
    'chatgpt_ads_search_locations',
    { title: 'Find ChatGPT Ads locations', description: 'Ids of cities and regions for the locations of a campaign. Whole countries need no id, just their two-letter code.', inputSchema: { ...base, query: z.string().min(1).max(100) }, annotations: READ },
    async (a) => {
      const { results = [] } = await get(accountFor(a), '/geo_lookup/search', { q: a.query, limit: 20 });
      return ok({ count: results.length, locations: results.map((r: any) => ({ id: str(r.id), name: str(r.canonical_name) ?? str(r.name), type: str(r.type), country: str(r.country_code) })) });
    },
  );

  // ---------- Creating. Everything starts paused. ----------

  const budgetArgs = { dailyBudget: amountArg('Budget per day').min(1).optional(), totalBudget: amountArg('Budget for the whole run').min(1).optional() };
  /** OpenAI takes one kind of budget and replaces the other one with it. */
  const budgetOf = (a: { dailyBudget?: number; totalBudget?: number }) => {
    if (a.dailyBudget && a.totalBudget) throw new ToolError('invalid_argument', 'A campaign has either a dailyBudget or a totalBudget.');
    return a.dailyBudget ? { daily_spend_limit_micros: toMicros(a.dailyBudget) } : a.totalBudget ? { lifetime_spend_limit_micros: toMicros(a.totalBudget) } : undefined;
  };
  const placesOf = (a: { countries?: string[]; locationIds?: string[] }) => ({ locations: given({ countries: a.countries, include: a.locationIds?.map((id) => ({ id })) }) });
  const countriesArg = z.array(z.string().regex(/^[A-Z]{2}$/, 'must be two-letter country codes')).min(1).max(50);
  const locationIdsArg = z.array(z.string().max(100)).min(1).max(200).describe('From chatgpt_ads_search_locations.');

  tool(
    'chatgpt_ads_create_campaign',
    {
      title: 'Create a ChatGPT campaign (paused)',
      description: `Creates a campaign. ${PAUSED} objective: "impressions" (reach), "clicks" or "conversions"; the last one needs conversionGoalId, the id of a conversion event setting from the Ads Manager. Give countries, locationIds, or both.`,
      inputSchema: { ...base, name: nameArg, objective: z.enum(['impressions', 'clicks', 'conversions']), ...budgetArgs, countries: countriesArg.optional(), locationIds: locationIdsArg.optional(), start: ISO.optional(), end: ISO.optional(), conversionGoalId: idArg('conversion event setting').optional() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a campaign');
      const budget = budgetOf(a);
      if (!budget) throw new ToolError('invalid_argument', 'A campaign needs a dailyBudget or a totalBudget.');
      if (!a.countries && !a.locationIds) throw new ToolError('invalid_argument', 'Say where the ads may show: countries, locationIds, or both.');
      if ((a.objective === 'conversions') !== (a.conversionGoalId !== undefined)) throw new ToolError('invalid_argument', 'conversionGoalId goes with the objective "conversions", which needs it.');
      if (a.start && a.end && Date.parse(a.end) <= Date.parse(a.start)) throw new ToolError('invalid_argument', 'end must be after start.');
      const made = await post(
        account,
        '/campaigns',
        given({ name: a.name, status: 'paused', bidding_type: a.objective, budget, targeting: placesOf(a), start_time: seconds(a.start), end_time: seconds(a.end), conversion_event_setting_ids: a.conversionGoalId && [a.conversionGoalId] }),
        true,
      );
      audit(account, 'create_campaign', { campaignId: made.id, name: a.name, dailyBudget: a.dailyBudget, totalBudget: a.totalBudget });
      return ok({ created: true, ...head(account), ...toCampaign(made) });
    },
  );

  /** What the person can choose, by the goal of the campaign, and what OpenAI calls it. */
  const BIDDING = {
    max_impression_price: { paidPer: 'impression', amount: true },
    maximize_clicks: { paidPer: 'click', amount: false },
    target_cpc: { paidPer: 'click', amount: true },
    maximize_conversions: { paidPer: 'click', amount: false },
    target_cpa: { paidPer: 'click', amount: true },
  } as const;
  const biddingArg = z.enum(['max_impression_price', 'maximize_clicks', 'target_cpc', 'maximize_conversions', 'target_cpa']);
  const BIDDING_HELP = 'bidding by objective of the campaign: impressions → max_impression_price (amount = highest price for 1,000 impressions); clicks → maximize_clicks or target_cpc (amount = average price per click); conversions → maximize_conversions or target_cpa (amount = average price per conversion). The maximize ones need a daily budget and take no amount.';
  const biddingOf = (bidding: z.infer<typeof biddingArg>, amount: number | undefined) => {
    const b = BIDDING[bidding];
    if (b.amount !== (amount !== undefined)) throw new ToolError('invalid_argument', b.amount ? `${bidding} needs an amount.` : `${bidding} takes no amount.`);
    if (bidding === 'max_impression_price') return { billing_event_type: b.paidPer, strategy: 'fixed_bid', max_bid_micros: Math.max(1, Math.round(toMicros(amount!) / 1000)) };
    return given({ billing_event_type: b.paidPer, strategy: bidding, target_micros: amount === undefined ? undefined : toMicros(amount) });
  };
  const hintsArg = z.array(z.string().min(1).max(500)).min(1).max(200).describe('Situations or words in which the offer is useful, e.g. "looking for a tennis coach for beginners in Berlin".');

  tool(
    'chatgpt_ads_create_ad_group',
    {
      title: 'Create a ChatGPT ad group (paused)',
      description: `Creates an ad group: when its ads fit a conversation, and what a result may cost. ${PAUSED} ${BIDDING_HELP}`,
      inputSchema: { ...base, campaignId: idArg('campaign'), name: nameArg, contextHints: hintsArg, bidding: biddingArg, amount: amountArg('Price, as the bidding needs it').optional() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating an ad group');
      const made = await post(account, '/ad_groups', { campaign_id: a.campaignId, name: a.name, status: 'paused', context_hints: a.contextHints, bidding_config: biddingOf(a.bidding, a.amount) }, true);
      audit(account, 'create_ad_group', { adGroupId: made.id, campaignId: a.campaignId, bidding: a.bidding, amount: a.amount });
      return ok({ created: true, ...head(account), campaignId: a.campaignId, ...toAdGroup(made) });
    },
  );

  tool(
    'chatgpt_ads_upload_image',
    {
      title: 'Upload an image for ChatGPT Ads',
      description: 'Copies a photo from the media library to the ad account and returns the fileId for an ad. Square pictures work best. Owners only.',
      inputSchema: { ...base, mediaId: z.string() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Uploading an image for ads');
      const rec = readyMedia(ctx, account.workspaceId, a.mediaId);
      if (rec.kind !== 'image') throw new ToolError('invalid_argument', `Media ${a.mediaId} is a video. ChatGPT ads show pictures.`);
      const { file_id } = await post(account, '/upload', { image_url: ctx.media.publishUrl(rec) });
      audit(account, 'upload_image', { fileId: file_id, mediaId: a.mediaId });
      return ok({ uploaded: true, ...head(account), fileId: str(file_id) });
    },
  );

  const titleArg = z.string().min(3).max(50);
  const bodyArg = z.string().min(1).max(100);
  const urlArg = z.string().url().max(2048).refine((u) => u.startsWith('https://'), 'must be an https:// address');

  tool(
    'chatgpt_ads_create_ad',
    {
      title: 'Create a ChatGPT ad (paused)',
      description: `Creates an ad: title (3-50 characters), body (up to 100), page and picture. ${PAUSED} OpenAI reviews the ad and the page first.`,
      inputSchema: { ...base, adGroupId: idArg('ad group'), name: nameArg, title: titleArg, body: bodyArg, url: urlArg, fileId: idArg('file').describe('From chatgpt_ads_upload_image.'), price: z.string().max(100).optional() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating an ad');
      const creative = given({ type: 'chat_card', title: a.title, body: a.body, target_url: a.url, file_id: a.fileId, price: a.price });
      const made = await post(account, '/ads', { ad_group_id: a.adGroupId, name: a.name, status: 'paused', creative }, true);
      audit(account, 'create_ad', { adId: made.id, adGroupId: a.adGroupId });
      return ok({ created: true, ...head(account), adGroupId: a.adGroupId, ...toAd(made) });
    },
  );

  // ---------- Changing ----------

  const changeOne = async (account: Channel, path: string, id: string, what: string, view: (x: any) => Record<string, unknown>, confirm: boolean | undefined, change: Record<string, unknown>, json: (now: any) => Record<string, unknown>) => {
    if (Object.keys(change).length === 0) throw new ToolError('invalid_argument', 'Say what to change.');
    const now = await get(account, `/${path}/${id}`);
    const before = view(now);
    permitChange(kit, account, { what: `Changing the ${what} "${before['name']}"`, confirm, off: change['status'] === 'paused' && Object.keys(change).length === 1, current: before, change });
    await post(account, `/${path}/${id}`, json(now));
    audit(account, `update_${what.replace(' ', '_')}`, { id, ...change });
    return ok({ updated: true, ...head(account), id, before, changed: change });
  };

  tool(
    'chatgpt_ads_update_campaign',
    {
      title: 'Change a ChatGPT campaign',
      description: `Changes name, status, budget, places or schedule of a campaign. countries and locationIds replace the old places together. ${CHANGES}`,
      inputSchema: { ...base, campaignId: idArg('campaign'), name: nameArg.optional(), status: statusArg, ...budgetArgs, countries: countriesArg.optional(), locationIds: locationIdsArg.optional(), start: ISO.optional(), end: ISO.optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const budget = budgetOf(a);
      const change = given({ name: a.name, status: a.status, dailyBudget: a.dailyBudget, totalBudget: a.totalBudget, countries: a.countries, locationIds: a.locationIds, start: a.start, end: a.end });
      return changeOne(accountFor(a), 'campaigns', a.campaignId, 'campaign', toCampaign, a.confirm, change, (now) =>
        given({
          name: a.name,
          status: a.status,
          budget,
          // Sent as a whole, so the audiences and devices that were chosen elsewhere have to go along. OpenAI answers with empty region codes but doesn't take them.
          targeting: a.countries || a.locationIds ? { ...JSON.parse(JSON.stringify(now.targeting ?? {}, (_, v) => v ?? undefined)), ...placesOf(a) } : undefined,
          start_time: seconds(a.start),
          end_time: seconds(a.end),
        }),
      );
    },
  );

  tool(
    'chatgpt_ads_update_ad_group',
    {
      title: 'Change a ChatGPT ad group',
      description: `Changes name, status, contextHints (replaces all of them) or bidding of an ad group. ${BIDDING_HELP} To change only the price, pass the present bidding with a new amount. ${CHANGES}`,
      inputSchema: { ...base, adGroupId: idArg('ad group'), name: nameArg.optional(), status: statusArg, contextHints: hintsArg.optional(), bidding: biddingArg.optional(), amount: amountArg('New price').optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      if (a.amount !== undefined && !a.bidding) throw new ToolError('invalid_argument', 'Pass bidding together with amount.');
      const bidding = a.bidding && biddingOf(a.bidding, a.amount);
      const change = given({ name: a.name, status: a.status, contextHints: a.contextHints, bidding: a.bidding, amount: a.amount });
      return changeOne(accountFor(a), 'ad_groups', a.adGroupId, 'ad group', toAdGroup, a.confirm, change, () => given({ name: a.name, status: a.status, context_hints: a.contextHints, bidding_config: bidding }));
    },
  );

  tool(
    'chatgpt_ads_update_ad',
    {
      title: 'Change a ChatGPT ad',
      description: `Changes name, status, texts, page or picture of an ad. New content goes through review again. ${CHANGES}`,
      inputSchema: { ...base, adId: idArg('ad'), name: nameArg.optional(), status: statusArg, title: titleArg.optional(), body: bodyArg.optional(), url: urlArg.optional(), fileId: idArg('file').optional(), price: z.string().max(100).optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const content = given({ title: a.title, body: a.body, target_url: a.url, file_id: a.fileId, price: a.price });
      const change = given({ name: a.name, status: a.status, title: a.title, body: a.body, url: a.url, fileId: a.fileId, price: a.price });
      return changeOne(accountFor(a), 'ads', a.adId, 'ad', toAd, a.confirm, change, ({ creative: c = {} }) =>
        given({
          name: a.name,
          status: a.status,
          // OpenAI wants all of the content even for a small change.
          creative: Object.keys(content).length > 0 ? given({ type: c.type, title: c.title, body: c.body, price: c.price || undefined, target_url: c.target_url ?? undefined, file_id: c.file_id, ...content }) : undefined,
        }),
      );
    },
  );
}

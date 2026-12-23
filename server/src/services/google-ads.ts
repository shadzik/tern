import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { str } from '../meta/instagram.js';
import { ApiError, callApi, count } from '../networks/http.js';
import { Session } from '../networks/session.js';
import { listChannels } from '../networks/store.js';
import type { Channel, Discovered } from '../networks/types.js';
import { CHANGES, PAUSED, amountArg, nameArg, permitChange, rate } from './ads.js';
import { checkRange, fromMicros, given, googleUser, toMicros } from './common.js';

const API = 'https://googleads.googleapis.com/v26';
const viaManager = (manager: unknown) => (manager ? { 'login-customer-id': String(manager) } : undefined);

const ACCOUNT = (from: string) => `SELECT ${['id', 'descriptive_name', 'currency_code', 'time_zone', 'manager', 'status'].map((f) => `${from}.${f}`).join(', ')} FROM ${from}`;

/** Google lists the accounts a person was invited to. Behind a manager account there can be many more. */
export async function discoverGoogleAds(ctx: AppContext, token: string): Promise<Discovered> {
  const search = async (id: string, query: string, manager?: string) => {
    const { body } = await callApi(ctx.fetch, 'google_ads', { method: 'POST', url: `${API}/customers/${id}/googleAds:search`, json: { query }, headers: viaManager(manager), token });
    return (body.results ?? []) as any[];
  };
  const account = await googleUser(ctx, 'google_ads', token);
  const { body } = await callApi(ctx.fetch, 'google_ads', { url: `${API}/customers:listAccessibleCustomers`, token });
  const found = new Map<string, Discovered['channels'][number]>();
  const add = (c: any, manager?: string) => {
    const id = String(c.id);
    // An account that was invited directly needs no manager.
    if (found.has(id) && manager) return;
    found.set(id, { id, name: str(c.descriptiveName) || id, url: `https://ads.google.com/aw/overview?__e=${id}`, data: { currency: str(c.currencyCode), timeZone: str(c.timeZone), manager: manager ?? null } });
  };
  let refusal: unknown;
  for (const name of (body.resourceNames ?? []) as string[]) {
    const id = name.replace('customers/', '');
    try {
      const customer = (await search(id, ACCOUNT('customer'), id))[0]?.customer;
      if (!customer) continue;
      if (customer.manager !== true) add(customer);
      else {
        const clients = await search(id, `${ACCOUNT('customer_client')} WHERE customer_client.manager = FALSE AND customer_client.status = 'ENABLED'`, id);
        for (const { customerClient } of clients) add(customerClient, id);
      }
    } catch (err) {
      // Closed accounts stay on Google's list and refuse everything.
      if (!(err instanceof ApiError) || (err.kind !== 'permission' && err.kind !== 'rejected')) throw err;
      refusal = err;
    }
  }
  if (found.size === 0 && refusal) throw refusal;
  return { account, channels: [...found.values()] };
}

const customerIdArg = z
  .string()
  .regex(/^\d{3}-?\d{3}-?\d{4}$/, 'must be a customer id such as 123-456-7890')
  .transform((v) => v.replace(/-/g, ''))
  .optional()
  .describe('Google Ads customer id from google_ads_list_accounts. Optional when the workspace has exactly one.');
const idArg = (what: string) => z.string().regex(/^\d+$/, `must be a numeric ${what} id`);
const STATUS = z.enum(['ENABLED', 'PAUSED']);
const METRICS = 'metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value';

const toMetrics = (m: any = {}) => {
  const impressions = count(m.impressions) ?? 0;
  const clicks = count(m.clicks) ?? 0;
  const cost = fromMicros(m.costMicros) ?? 0;
  const conversions = count(m.conversions) ?? 0;
  return { impressions, clicks, cost, conversions, conversionsValue: count(m.conversionsValue) ?? 0, ctr: rate(clicks, impressions), cpc: rate(cost, clicks), costPerConversion: rate(cost, conversions, 2) };
};
const lastPart = (resource: unknown) => String(resource ?? '').split('/').pop()!;

export function registerGoogleAdsTools(kit: Kit): void {
  const { ctx, tool, workspaceFor, channelFor, audit } = kit;
  const base = { workspaceId: workspaceIdArg, customerId: customerIdArg };
  const accountFor = (a: { workspaceId?: string; customerId?: string }) => channelFor(a.workspaceId, 'google_ads', a.customerId);
  const post = async (account: Channel, method: string, json: unknown, publishes = false) =>
    (await new Session(ctx, account).call({ method: 'POST', url: `${API}/customers/${account.id}/googleAds:${method}`, json, headers: viaManager(account.data['manager']), publishes, timeoutMs: 60_000 })).body;

  const query = async (account: Channel, gaql: string, limit = 10_000) => {
    const rows: any[] = [];
    let pageToken: string | undefined;
    do {
      const body = await post(account, 'search', { query: gaql, pageToken });
      rows.push(...(body.results ?? []));
      pageToken = body.nextPageToken || undefined;
    } while (pageToken && rows.length < limit);
    return rows.slice(0, limit);
  };
  /** All changes of one call happen together, or none of them. */
  const mutate = async (account: Channel, operations: Array<Record<string, unknown>>) =>
    ((await post(account, 'mutate', { mutateOperations: operations }, true)).mutateOperationResponses ?? []).map((r: any) => str(Object.values<any>(r)[0]?.resourceName));
  const name = (account: Channel, kind: string, id: string) => `customers/${account.id}/${kind}/${id}`;
  const head = (account: Channel) => ({ customerId: account.id, currency: account.data['currency'] });

  tool(
    'google_ads_list_accounts',
    { title: 'List Google Ads accounts', description: 'Connected Google Ads accounts: customerId, name, currency, timeZone.', inputSchema: { workspaceId: workspaceIdArg }, annotations: READ },
    async (a) => {
      const found = listChannels(ctx.db, workspaceFor(a.workspaceId), 'google_ads');
      if (found.length === 0) accountFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ accounts: found.map((c) => ({ customerId: c.id, name: c.name, currency: c.data['currency'], timeZone: c.data['timeZone'] })) });
    },
  );

  const period = { startDate: dateArg('startDate'), endDate: dateArg('endDate').describe('Included.') };

  tool(
    'google_ads_campaign_performance',
    {
      title: 'Google Ads results',
      description:
        'Results per campaign between two dates (both included, time zone of the account), highest cost first: impressions, clicks, cost, conversions, conversionsValue, ctr (0-1), cpc, costPerConversion. Money is in the account currency. byDay: true gives one row per campaign and day.',
      inputSchema: { ...base, ...period, byDay: z.boolean().optional(), rowLimit: rowLimitArg(5000, 200) },
      annotations: READ,
    },
    async (a) => {
      checkRange(a);
      const account = accountFor(a);
      const rows = await query(
        account,
        `SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, ${a.byDay ? 'segments.date, ' : ''}${METRICS} FROM campaign WHERE segments.date BETWEEN '${a.startDate}' AND '${a.endDate}' ORDER BY ${a.byDay ? 'segments.date, ' : ''}metrics.cost_micros DESC`,
        a.rowLimit ?? 200,
      );
      return ok({
        ...head(account),
        startDate: a.startDate,
        endDate: a.endDate,
        count: rows.length,
        rows: rows.map((r) => ({ campaignId: str(r.campaign?.id), name: str(r.campaign?.name), status: str(r.campaign?.status), type: str(r.campaign?.advertisingChannelType), ...(a.byDay ? { date: str(r.segments?.date) } : {}), ...toMetrics(r.metrics) })),
      });
    },
  );

  tool(
    'google_ads_list_campaigns',
    { title: 'List Google Ads campaigns', description: 'Campaigns that are not removed: campaignId, name, status, type, dailyBudget, bidding, start and end.', inputSchema: { ...base, rowLimit: rowLimitArg(1000, 200) }, annotations: READ },
    async (a) => {
      const account = accountFor(a);
      const rows = await query(
        account,
        "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type, campaign.start_date_time, campaign.end_date_time, campaign_budget.amount_micros FROM campaign WHERE campaign.status != 'REMOVED' ORDER BY campaign.name",
        a.rowLimit ?? 200,
      );
      return ok({
        ...head(account),
        count: rows.length,
        campaigns: rows.map(({ campaign: c = {}, campaignBudget: b }) => ({ campaignId: str(c.id), name: str(c.name), status: str(c.status), type: str(c.advertisingChannelType), dailyBudget: fromMicros(b?.amountMicros), bidding: str(c.biddingStrategyType), start: str(c.startDateTime), end: str(c.endDateTime) })),
      });
    },
  );

  tool(
    'google_ads_list_ad_groups',
    { title: 'List Google Ads ad groups', description: 'Ad groups that are not removed: adGroupId, name, campaignId, status, type, maxCpc.', inputSchema: { ...base, campaignId: idArg('campaign').optional(), rowLimit: rowLimitArg(1000, 200) }, annotations: READ },
    async (a) => {
      const account = accountFor(a);
      const rows = await query(
        account,
        `SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.type, ad_group.cpc_bid_micros, campaign.id, campaign.name FROM ad_group WHERE ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED'${a.campaignId ? ` AND campaign.id = ${a.campaignId}` : ''} ORDER BY campaign.name, ad_group.name`,
        a.rowLimit ?? 200,
      );
      return ok({
        ...head(account),
        count: rows.length,
        adGroups: rows.map(({ adGroup: g = {}, campaign: c = {} }) => ({ adGroupId: str(g.id), name: str(g.name), campaignId: str(c.id), campaign: str(c.name), status: str(g.status), type: str(g.type), maxCpc: fromMicros(g.cpcBidMicros) })),
      });
    },
  );

  tool(
    'google_ads_list_ads',
    {
      title: 'List Google Ads ads',
      description: 'Ads that are not removed: adId, adGroupId, status, type, approval, strength, finalUrls, headlines, descriptions.',
      inputSchema: { ...base, campaignId: idArg('campaign').optional(), adGroupId: idArg('ad group').optional(), rowLimit: rowLimitArg(1000, 100) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const rows = await query(
        account,
        `SELECT ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions, ad_group_ad.status, ad_group_ad.ad_strength, ad_group_ad.policy_summary.approval_status, ad_group.id, ad_group.name, campaign.id, campaign.name FROM ad_group_ad WHERE ad_group_ad.status != 'REMOVED' AND ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED'${a.campaignId ? ` AND campaign.id = ${a.campaignId}` : ''}${a.adGroupId ? ` AND ad_group.id = ${a.adGroupId}` : ''}`,
        a.rowLimit ?? 100,
      );
      const texts = (list: any[] | undefined) => (list ?? []).map((t) => str(t.text));
      return ok({
        ...head(account),
        count: rows.length,
        ads: rows.map(({ adGroupAd: x = {}, adGroup: g = {}, campaign: c = {} }) => ({
          adId: str(x.ad?.id),
          adGroupId: str(g.id),
          adGroup: str(g.name),
          campaignId: str(c.id),
          campaign: str(c.name),
          status: str(x.status),
          type: str(x.ad?.type),
          approval: str(x.policySummary?.approvalStatus),
          strength: str(x.adStrength),
          finalUrls: x.ad?.finalUrls ?? [],
          headlines: texts(x.ad?.responsiveSearchAd?.headlines),
          descriptions: texts(x.ad?.responsiveSearchAd?.descriptions),
        })),
      });
    },
  );

  tool(
    'google_ads_gaql_query',
    {
      title: 'Google Ads query',
      description:
        'Any read-only report in the Google Ads Query Language, e.g. "SELECT search_term_view.search_term, metrics.clicks, metrics.cost_micros FROM search_term_view WHERE segments.date DURING LAST_30_DAYS ORDER BY metrics.cost_micros DESC". Rows come as Google sends them: *_micros are millionths (1000000 = 1.00), numbers can be text.',
      inputSchema: { ...base, query: z.string().min(10).max(10_000).regex(/^\s*SELECT\s/i, 'must start with SELECT'), rowLimit: rowLimitArg(5000, 200) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const limit = a.rowLimit ?? 200;
      const rows = await query(account, a.query, limit + 1);
      return ok({ ...head(account), count: Math.min(rows.length, limit), hasMore: rows.length > limit, rows: rows.slice(0, limit) });
    },
  );

  // ---------- Creating. Everything starts paused. ----------

  const headlines = z.array(z.string().min(1).max(30)).min(3).max(15);
  const descriptions = z.array(z.string().min(1).max(90)).min(2).max(4);
  const pathsArg = z.array(z.string().min(1).max(15)).max(2).optional().describe('Up to two words shown behind the domain.');
  const searchAd = (a: { headlines: string[]; descriptions: string[]; paths?: string[] }) => ({
    headlines: a.headlines.map((text) => ({ text })),
    descriptions: a.descriptions.map((text) => ({ text })),
    path1: a.paths?.[0],
    path2: a.paths?.[1],
  });

  tool(
    'google_ads_create_campaign',
    {
      title: 'Create a Google Search campaign (paused)',
      description: `Creates a Search campaign with its own daily budget. ${PAUSED} Google can spend up to twice the daily budget on one day, but not more than 30.4 times it in a month. bidding: "maximize_clicks" (with an optional maxCpc), "maximize_conversions" (needs conversion tracking) or "manual_cpc". locations are geo target ids and languages language ids; find them with google_ads_gaql_query, e.g. SELECT geo_target_constant.id, geo_target_constant.canonical_name FROM geo_target_constant WHERE geo_target_constant.name = 'Berlin' (2276 = Germany, 2616 = Poland, 2840 = USA; languages 1000 English, 1001 German, 1030 Polish). Without locations it would run worldwide, so they are required.`,
      inputSchema: {
        ...base,
        name: nameArg,
        dailyBudget: amountArg('Average budget per day'),
        bidding: z.enum(['maximize_clicks', 'maximize_conversions', 'manual_cpc']),
        maxCpc: amountArg('Highest price per click for maximize_clicks').optional(),
        locations: z.array(idArg('geo target')).min(1).max(100),
        languages: z.array(idArg('language')).max(20).optional(),
        euPoliticalAds: z.boolean().describe('Whether these are political ads as the EU defines them. Google requires the answer; ask the user.'),
        searchPartners: z.boolean().optional().describe('Also show on partner websites. Default false.'),
      },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a campaign');
      if (a.maxCpc && a.bidding !== 'maximize_clicks') throw new ToolError('invalid_argument', 'maxCpc only goes with maximize_clicks. For manual_cpc set it in the ad group.');
      const budget = name(account, 'campaignBudgets', '-1');
      const campaign = name(account, 'campaigns', '-2');
      const bids = {
        // Google's name for Maximize clicks.
        maximize_clicks: { targetSpend: a.maxCpc ? { cpcBidCeilingMicros: String(toMicros(a.maxCpc)) } : {} },
        maximize_conversions: { maximizeConversions: {} },
        manual_cpc: { manualCpc: {} },
      };
      const [, made] = await mutate(account, [
        // Google wants every budget to have a name of its own.
        { campaignBudgetOperation: { create: { resourceName: budget, name: `${a.name} ${new Date().toISOString()}`, amountMicros: String(toMicros(a.dailyBudget)), deliveryMethod: 'STANDARD', explicitlyShared: false } } },
        {
          campaignOperation: {
            create: {
              resourceName: campaign,
              name: a.name,
              status: 'PAUSED',
              advertisingChannelType: 'SEARCH',
              campaignBudget: budget,
              ...bids[a.bidding],
              networkSettings: { targetGoogleSearch: true, targetSearchNetwork: a.searchPartners === true, targetContentNetwork: false, targetPartnerSearchNetwork: false },
              containsEuPoliticalAdvertising: a.euPoliticalAds ? 'CONTAINS_EU_POLITICAL_ADVERTISING' : 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
            },
          },
        },
        ...a.locations.map((id) => ({ campaignCriterionOperation: { create: { campaign, location: { geoTargetConstant: `geoTargetConstants/${id}` } } } })),
        ...(a.languages ?? []).map((id) => ({ campaignCriterionOperation: { create: { campaign, language: { languageConstant: `languageConstants/${id}` } } } })),
      ]);
      const campaignId = lastPart(made);
      audit(account, 'create_campaign', { campaignId, name: a.name, dailyBudget: a.dailyBudget });
      return ok({ created: true, ...head(account), campaignId, status: 'PAUSED', dailyBudget: a.dailyBudget });
    },
  );

  tool(
    'google_ads_create_ad_group',
    {
      title: 'Create an ad group (paused)',
      description: `Creates an ad group in a Search campaign, with its keywords. ${PAUSED} matchType: EXACT, PHRASE (default) or BROAD. negativeKeywords keep the ads away from searches.`,
      inputSchema: {
        ...base,
        campaignId: idArg('campaign'),
        name: nameArg,
        maxCpc: amountArg('Highest price per click').optional(),
        keywords: z.array(z.object({ text: z.string().min(1).max(80), matchType: z.enum(['EXACT', 'PHRASE', 'BROAD']).optional() })).min(1).max(200),
        negativeKeywords: z.array(z.object({ text: z.string().min(1).max(80), matchType: z.enum(['EXACT', 'PHRASE', 'BROAD']).optional() })).max(200).optional(),
      },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating an ad group');
      const adGroup = name(account, 'adGroups', '-1');
      const keyword = (k: { text: string; matchType?: string }) => ({ adGroup, keyword: { text: k.text, matchType: k.matchType ?? 'PHRASE' } });
      const [made] = await mutate(account, [
        { adGroupOperation: { create: { resourceName: adGroup, campaign: name(account, 'campaigns', a.campaignId), name: a.name, status: 'PAUSED', type: 'SEARCH_STANDARD', cpcBidMicros: a.maxCpc && String(toMicros(a.maxCpc)) } } },
        ...a.keywords.map((k) => ({ adGroupCriterionOperation: { create: { ...keyword(k), status: 'ENABLED' } } })),
        ...(a.negativeKeywords ?? []).map((k) => ({ adGroupCriterionOperation: { create: { ...keyword(k), negative: true } } })),
      ]);
      const adGroupId = lastPart(made);
      audit(account, 'create_ad_group', { adGroupId, campaignId: a.campaignId, keywords: a.keywords.length });
      return ok({ created: true, ...head(account), adGroupId, campaignId: a.campaignId, status: 'PAUSED', keywords: a.keywords.length });
    },
  );

  tool(
    'google_ads_create_responsive_search_ad',
    {
      title: 'Create a search ad (paused)',
      description: `Creates a responsive search ad: 3-15 headlines of up to 30 characters and 2-4 descriptions of up to 90, which Google combines in any order, so each must make sense alone. ${PAUSED} Google reviews it first.`,
      inputSchema: { ...base, adGroupId: idArg('ad group'), finalUrl: z.string().url().max(2000), headlines, descriptions, paths: pathsArg },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating an ad');
      const [made] = await mutate(account, [
        { adGroupAdOperation: { create: { adGroup: name(account, 'adGroups', a.adGroupId), status: 'PAUSED', ad: { finalUrls: [a.finalUrl], responsiveSearchAd: searchAd(a) } } } },
      ]);
      const adId = lastPart(made).split('~').pop()!;
      audit(account, 'create_ad', { adId, adGroupId: a.adGroupId });
      return ok({ created: true, ...head(account), adId, adGroupId: a.adGroupId, status: 'PAUSED' });
    },
  );

  // ---------- Changing ----------

  const one = async (account: Channel, gaql: string, what: string) => {
    const [row] = await query(account, gaql, 1);
    if (!row) throw new ToolError('not_found', `No such ${what} in this account.`);
    return row;
  };
  const onlyPaused = (change: Record<string, unknown>) => change['status'] === 'PAUSED' && Object.keys(change).length === 1;
  const nothing = () => new ToolError('invalid_argument', 'Say what to change.');

  tool(
    'google_ads_update_campaign',
    {
      title: 'Change a Google Ads campaign',
      description: `Changes the name, status or daily budget of a campaign. ${CHANGES}`,
      inputSchema: { ...base, campaignId: idArg('campaign'), name: nameArg.optional(), status: STATUS.optional(), dailyBudget: amountArg('New average budget per day').optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      const { campaign: c, campaignBudget: b = {} } = await one(account, `SELECT campaign.id, campaign.name, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, campaign_budget.explicitly_shared FROM campaign WHERE campaign.id = ${a.campaignId}`, 'campaign');
      const before = { name: str(c.name), status: str(c.status), dailyBudget: fromMicros(b.amountMicros) };
      const operations: Array<Record<string, unknown>> = [];
      const fields = { name: a.name, status: a.status };
      const mask = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k]) => k);
      if (mask.length > 0) operations.push({ campaignOperation: { update: { resourceName: name(account, 'campaigns', a.campaignId), ...fields }, updateMask: mask.join(',') } });
      if (a.dailyBudget !== undefined) {
        if (b.explicitlyShared) throw new ToolError('shared_budget', 'This campaign shares its budget with others, so Tern does not change it. Change it in Google Ads.', { current: before });
        operations.push({ campaignBudgetOperation: { update: { resourceName: b.resourceName, amountMicros: String(toMicros(a.dailyBudget)) }, updateMask: 'amountMicros' } });
      }
      if (operations.length === 0) throw nothing();
      const change = given({ name: a.name, status: a.status, dailyBudget: a.dailyBudget });
      permitChange(kit, account, { what: `Changing the campaign "${c.name}"`, confirm: a.confirm, off: onlyPaused(change), current: before, change });
      await mutate(account, operations);
      audit(account, 'update_campaign', { campaignId: a.campaignId, ...change });
      return ok({ updated: true, ...head(account), campaignId: a.campaignId, before, changed: change });
    },
  );

  tool(
    'google_ads_update_ad_group',
    {
      title: 'Change an ad group',
      description: `Changes the name, status or highest price per click of an ad group. ${CHANGES}`,
      inputSchema: { ...base, adGroupId: idArg('ad group'), name: nameArg.optional(), status: STATUS.optional(), maxCpc: amountArg('New highest price per click').optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      const { adGroup: g } = await one(account, `SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros FROM ad_group WHERE ad_group.id = ${a.adGroupId}`, 'ad group');
      const before = { name: str(g.name), status: str(g.status), maxCpc: fromMicros(g.cpcBidMicros) };
      const fields = { name: a.name, status: a.status, cpcBidMicros: a.maxCpc && String(toMicros(a.maxCpc)) };
      const mask = Object.entries(fields).filter(([, v]) => v !== undefined).map(([k]) => k);
      if (mask.length === 0) throw nothing();
      const change = given({ name: a.name, status: a.status, maxCpc: a.maxCpc });
      permitChange(kit, account, { what: `Changing the ad group "${g.name}"`, confirm: a.confirm, off: onlyPaused(change), current: before, change });
      await mutate(account, [{ adGroupOperation: { update: { resourceName: name(account, 'adGroups', a.adGroupId), ...fields }, updateMask: mask.join(',') } }]);
      audit(account, 'update_ad_group', { adGroupId: a.adGroupId, ...change });
      return ok({ updated: true, ...head(account), adGroupId: a.adGroupId, before, changed: change });
    },
  );

  tool(
    'google_ads_update_ad',
    {
      title: 'Change a search ad',
      description: `Changes the status of an ad, or its texts: headlines and descriptions replace the old lists, and Google reviews the ad again. ${CHANGES}`,
      inputSchema: {
        ...base,
        adGroupId: idArg('ad group'),
        adId: idArg('ad'),
        status: STATUS.optional(),
        headlines: headlines.optional(),
        descriptions: descriptions.optional(),
        paths: pathsArg,
        finalUrl: z.string().url().max(2000).optional(),
        confirm: confirmArg,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      const { adGroupAd: x } = await one(
        account,
        `SELECT ad_group_ad.ad.id, ad_group_ad.status, ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions FROM ad_group_ad WHERE ad_group.id = ${a.adGroupId} AND ad_group_ad.ad.id = ${a.adId}`,
        'ad',
      );
      const texts = (list: any[] | undefined) => (list ?? []).map((t) => str(t.text));
      const before = { status: str(x.status), finalUrls: x.ad?.finalUrls ?? [], headlines: texts(x.ad?.responsiveSearchAd?.headlines), descriptions: texts(x.ad?.responsiveSearchAd?.descriptions) };
      const operations: Array<Record<string, unknown>> = [];
      const mask = [
        ...(a.headlines ? ['responsiveSearchAd.headlines'] : []),
        ...(a.descriptions ? ['responsiveSearchAd.descriptions'] : []),
        ...(a.paths ? ['responsiveSearchAd.path1', 'responsiveSearchAd.path2'] : []),
        ...(a.finalUrl ? ['finalUrls'] : []),
      ];
      if (mask.length > 0) {
        const ad = {
          resourceName: name(account, 'ads', a.adId),
          ...(a.finalUrl ? { finalUrls: [a.finalUrl] } : {}),
          responsiveSearchAd: { headlines: a.headlines?.map((text) => ({ text })), descriptions: a.descriptions?.map((text) => ({ text })), path1: a.paths?.[0], path2: a.paths?.[1] },
        };
        operations.push({ adOperation: { update: ad, updateMask: mask.join(',') } });
      }
      if (a.status) operations.push({ adGroupAdOperation: { update: { resourceName: name(account, 'adGroupAds', `${a.adGroupId}~${a.adId}`), status: a.status }, updateMask: 'status' } });
      if (operations.length === 0) throw nothing();
      const change = given({ status: a.status, headlines: a.headlines, descriptions: a.descriptions, paths: a.paths, finalUrl: a.finalUrl });
      permitChange(kit, account, { what: 'Changing an ad', confirm: a.confirm, off: onlyPaused(change), current: before, change });
      await mutate(account, operations);
      audit(account, 'update_ad', { adId: a.adId, ...change });
      return ok({ updated: true, ...head(account), adId: a.adId, before, changed: change });
    },
  );

  const removeTool = (what: 'campaign' | 'ad_group' | 'ad', label: string, ids: Record<string, z.ZodString>, find: (a: any) => string, resource: (account: Channel, a: any) => Record<string, unknown>) =>
    tool(
      `google_ads_remove_${what}`,
      {
        title: `Remove a Google Ads ${label}`,
        description: `Removes a ${label} for good${what === 'ad' ? '' : ', with everything in it'}. Its numbers stay in the reports, but it can never run again; pausing is usually better. Owners only; requires confirm: true.`,
        inputSchema: { ...base, ...ids, confirm: confirmArg } as any,
        annotations: DESTRUCTIVE,
      },
      async (a: any) => {
        const account = accountFor(a);
        kit.requireOwner(account.workspaceId, `Removing a ${label}`);
        const row = await one(account, find(a), label);
        const title = str(row.adGroup?.name) ?? str(row.campaign?.name);
        kit.requireConfirm(a.confirm, `Removing ${title && what !== 'ad' ? `the ${label} "${title}"` : `this ${label}`}`, "can't be undone. Show the user what goes");
        await mutate(account, [resource(account, a)]);
        audit(account, `remove_${what}`, Object.fromEntries(Object.keys(ids).map((k) => [k, a[k]])));
        return ok({ removed: true, ...head(account), ...Object.fromEntries(Object.keys(ids).map((k) => [k, a[k]])) });
      },
    );
  removeTool('campaign', 'campaign', { campaignId: idArg('campaign') }, (a) => `SELECT campaign.id, campaign.name FROM campaign WHERE campaign.id = ${a.campaignId}`, (c, a) => ({
    campaignOperation: { remove: name(c, 'campaigns', a.campaignId) },
  }));
  removeTool('ad_group', 'ad group', { adGroupId: idArg('ad group') }, (a) => `SELECT ad_group.id, ad_group.name FROM ad_group WHERE ad_group.id = ${a.adGroupId}`, (c, a) => ({
    adGroupOperation: { remove: name(c, 'adGroups', a.adGroupId) },
  }));
  removeTool('ad', 'ad', { adGroupId: idArg('ad group'), adId: idArg('ad') }, (a) => `SELECT ad_group_ad.ad.id FROM ad_group_ad WHERE ad_group.id = ${a.adGroupId} AND ad_group_ad.ad.id = ${a.adId}`, (c, a) => ({
    adGroupAdOperation: { remove: name(c, 'adGroupAds', `${a.adGroupId}~${a.adId}`) },
  }));
}

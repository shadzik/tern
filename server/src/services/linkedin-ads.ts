import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { ApiError, callApi, count } from '../networks/http.js';
import { Session } from '../networks/session.js';
import { listChannels } from '../networks/store.js';
import type { Channel, Discovered } from '../networks/types.js';
import { CHANGES, PAUSED, amountArg, nameArg, permitChange, rate } from './ads.js';
import { checkRange, given } from './common.js';

/**
 * LinkedIn's website calls them campaigns, ad sets and ads. Its API still has the old names:
 * campaign groups, campaigns and creatives. The tools use those that people see.
 */

const API = 'https://api.linkedin.com/rest';
const urn = (kind: string, id: string) => `urn:li:${kind}:${id}`;
const lastPart = (id: unknown) => String(id ?? '').split(':').pop() ?? '';
/** LinkedIn's own address style: names inside ids are encoded, the brackets and commas around them must not be. */
const list = (values: string[]) => `List(${values.map(encodeURIComponent).join(',')})`;
const headers = (ctx: AppContext) => ({ 'linkedin-version': ctx.cfg.linkedinVersion, 'x-restli-protocol-version': '2.0.0' });

export async function discoverLinkedInAds(ctx: AppContext, token: string): Promise<Discovered> {
  const get = async (path: string) => (await callApi(ctx.fetch, 'linkedin_ads', { url: `${API}/${path}`, token, headers: headers(ctx) })).body;
  const { elements = [] } = await get('adAccountUsers?q=authenticatedUser');
  const channels: Discovered['channels'] = [];
  for (const e of elements) {
    const id = lastPart(e.account);
    let a: any = {};
    try {
      a = await get(`adAccounts/${id}`);
    } catch (err) {
      // An account that LinkedIn doesn't let this app read is of no use here.
      if (err instanceof ApiError && (err.kind === 'permission' || err.kind === 'rejected')) continue;
      throw err;
    }
    channels.push({
      id,
      name: str(a.name) ?? id,
      url: `https://www.linkedin.com/campaignmanager/accounts/${id}`,
      data: { currency: str(a.currency), status: str(a.status), role: str(e.role), advertiser: str(a.reference) },
    });
  }
  const member = lastPart(elements[0]?.user);
  return { account: { id: member, name: channels.map((c) => c.name).join(', ').slice(0, 200) }, channels };
}

const adAccountIdArg = z.string().regex(/^\d+$/, 'must be a numeric ad account id').optional().describe('Ad account id from linkedin_ads_list_accounts. Optional when the workspace has exactly one.');
const idArg = (what: string) => z.string().regex(/^\d+$/, `must be a numeric ${what} id`);
const ISO = z.string().datetime({ offset: true });

/** Objective → what automatic bidding aims for, in LinkedIn's words. */
const OBJECTIVES = {
  BRAND_AWARENESS: 'MAX_REACH',
  WEBSITE_VISIT: 'MAX_CLICK',
  ENGAGEMENT: 'MAX_CLICK',
  VIDEO_VIEW: 'MAX_VIDEO_VIEW',
  LEAD_GENERATION: 'MAX_LEAD',
  WEBSITE_CONVERSION: 'MAX_CONVERSION',
} as const;
type Objective = keyof typeof OBJECTIVES;
const objectiveArg = z.enum(Object.keys(OBJECTIVES) as [Objective, ...Objective[]]);
const STATUSES = z.array(z.enum(['ACTIVE', 'PAUSED', 'DRAFT', 'ARCHIVED', 'COMPLETED', 'CANCELED'])).min(1).max(6).optional().describe('Default: ACTIVE, PAUSED and DRAFT.');

const FACETS = [
  'locations', 'profileLocations', 'industries', 'jobFunctions', 'seniorities', 'titles', 'titlesPast', 'titlesAll', 'skills', 'staffCountRanges', 'employers', 'employersPast', 'employersAll', 'followedCompanies',
  'schools', 'degrees', 'fieldsOfStudy', 'yearsOfExperienceRanges', 'interests', 'memberBehaviors', 'buyerGroups', 'companyCategory', 'growthRate', 'revenue', 'ageRanges', 'genders', 'groups', 'interfaceLocales', 'audienceMatchingSegments', 'dynamicSegments',
] as const;
/** Those that LinkedIn only gives in answer to a search. */
const ONLY_SEARCH = ['locations', 'profileLocations', 'employers', 'employersPast', 'employersAll', 'followedCompanies', 'schools', 'groups'];
const facetArg = z.enum(FACETS);
const urnArg = z.string().regex(/^urn:li:[A-Za-z]+:[^\s"]+$/, 'must be an id such as urn:li:geo:101282230');
const conditions = z.array(z.object({ facet: facetArg, urns: z.array(urnArg).min(1).max(100) })).max(20);
type Conditions = z.infer<typeof conditions>;
const facetUrn = (facet: string) => `urn:li:adTargetingFacet:${facet}`;

const toCriteria = (include: Conditions, exclude: Conditions | undefined) => ({
  include: { and: include.map((c) => ({ or: { [facetUrn(c.facet)]: c.urns } })) },
  ...(exclude?.length ? { exclude: { or: Object.fromEntries(exclude.map((c) => [facetUrn(c.facet), c.urns])) } } : {}),
});
const facets = (o: any) => Object.entries<string[]>(o ?? {}).map(([k, urns]) => ({ facet: lastPart(k), urns }));

const money = (v: any) => (v?.amount === undefined ? null : count(v.amount));
const iso = (ms: unknown) => (num(ms) === null ? null : new Date(ms as number).toISOString());
const toCampaign = (g: any) => ({
  campaignId: String(g.id),
  name: str(g.name),
  status: str(g.status),
  serving: g.servingStatuses ?? [],
  objective: str(g.objectiveType),
  totalBudget: money(g.totalBudget),
  start: iso(g.runSchedule?.start),
  end: iso(g.runSchedule?.end),
});
const toAdSet = (c: any) => ({
  adSetId: String(c.id),
  name: str(c.name),
  campaignId: lastPart(c.campaignGroup),
  status: str(c.status),
  serving: c.servingStatuses ?? [],
  type: str(c.type),
  format: str(c.format),
  objective: str(c.objectiveType),
  dailyBudget: money(c.dailyBudget),
  totalBudget: money(c.totalBudget),
  bidding: str(c.optimizationTargetType),
  bid: money(c.unitCost),
  paidPer: str(c.costType),
  start: iso(c.runSchedule?.start),
  end: iso(c.runSchedule?.end),
  include: (c.targetingCriteria?.include?.and ?? []).flatMap((x: any) => facets(x.or)),
  exclude: facets(c.targetingCriteria?.exclude?.or),
});

const PIVOTS = { account: 'ACCOUNT', campaign: 'CAMPAIGN_GROUP', ad_set: 'CAMPAIGN', ad: 'CREATIVE' } as const;
const METRICS = ['impressions', 'clicks', 'costInLocalCurrency', 'landingPageClicks', 'totalEngagements', 'reactions', 'comments', 'shares', 'follows', 'videoViews', 'oneClickLeads', 'externalWebsiteConversions', 'conversionValueInLocalCurrency'];

export function registerLinkedInAdsTools(kit: Kit): void {
  const { ctx, tool, workspaceFor, channelFor, audit } = kit;
  const base = { workspaceId: workspaceIdArg, adAccountId: adAccountIdArg };
  const accountFor = (a: { workspaceId?: string; adAccountId?: string }) => channelFor(a.workspaceId, 'linkedin_ads', a.adAccountId);
  const get = (account: Channel, path: string) => new Session(ctx, account).get(`${API}/${path}`, undefined, headers(ctx));
  const head = (account: Channel) => ({ adAccountId: account.id, currency: account.data['currency'] });
  const amount = (account: Channel, v: number) => ({ amount: String(v), currencyCode: String(account.data['currency']) });

  type Kind = 'adCampaignGroups' | 'adCampaigns';
  const search = async (account: Channel, kind: Kind, by: Record<string, string[]>, limit: number) => {
    const criteria = Object.entries(by).map(([k, v]) => `${k}:(values:${list(v)})`).join(',');
    const rows: any[] = [];
    let pageToken: string | undefined;
    do {
      const page = `&pageSize=${Math.min(limit - rows.length, 500)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const body = await get(account, `adAccounts/${account.id}/${kind}?q=search&search=(${criteria})&sortOrder=DESCENDING${page}`);
      rows.push(...(body.elements ?? []));
      pageToken = str(body.metadata?.nextPageToken) ?? undefined;
    } while (pageToken && rows.length < limit);
    return rows.slice(0, limit);
  };
  const create = async (account: Channel, kind: Kind, json: Record<string, unknown>) => {
    const { headers: answer } = await new Session(ctx, account).call({ method: 'POST', url: `${API}/adAccounts/${account.id}/${kind}`, json, headers: headers(ctx), publishes: true });
    return lastPart(decodeURIComponent(answer.get('x-restli-id') ?? '')) || null;
  };
  const update = (account: Channel, kind: Kind, id: string, set: Record<string, unknown>) =>
    new Session(ctx, account).call({
      method: 'POST',
      url: `${API}/adAccounts/${account.id}/${kind}/${id}`,
      json: { patch: { $set: set } },
      headers: { ...headers(ctx), 'x-restli-method': 'PARTIAL_UPDATE' },
    });

  tool(
    'linkedin_ads_list_accounts',
    { title: 'List LinkedIn ad accounts', description: 'Connected LinkedIn ad accounts: adAccountId, name, currency, status, role of the person who connected it.', inputSchema: { workspaceId: workspaceIdArg }, annotations: READ },
    async (a) => {
      const found = listChannels(ctx.db, workspaceFor(a.workspaceId), 'linkedin_ads');
      if (found.length === 0) accountFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ adAccounts: found.map((c) => ({ adAccountId: c.id, name: c.name, ...c.data, url: c.url })) });
    },
  );

  tool(
    'linkedin_ads_campaign_performance',
    {
      title: 'LinkedIn Ads results',
      description:
        'Results between two dates (both included, UTC), highest cost first: impressions, clicks, cost, landingPageClicks, engagements, reactions, comments, shares, follows, videoViews, leads, conversions, conversionsValue, ctr (0-1), cpc. level: "campaign" (default), "ad_set", "ad" or "account". Money is in the account currency. Whole periods that began more than 6 months ago are rounded to full months by LinkedIn. byDay: true gives one row per day.',
      inputSchema: { ...base, startDate: dateArg('startDate'), endDate: dateArg('endDate').describe('Included.'), level: z.enum(['account', 'campaign', 'ad_set', 'ad']).optional(), byDay: z.boolean().optional(), rowLimit: rowLimitArg(2000, 200) },
      annotations: READ,
    },
    async (a) => {
      checkRange(a);
      const account = accountFor(a);
      const level = a.level ?? 'campaign';
      const day = (v: string) => {
        const [y, m, d] = v.split('-').map(Number);
        return `(year:${y},month:${m},day:${d})`;
      };
      const { elements = [] } = await get(
        account,
        `adAnalytics?q=analytics&pivot=${PIVOTS[level]}&timeGranularity=${a.byDay ? 'DAILY' : 'ALL'}&dateRange=(start:${day(a.startDate)},end:${day(a.endDate)})&accounts=${list([urn('sponsoredAccount', account.id)])}&fields=${[...METRICS, 'dateRange', 'pivotValues'].join(',')}`,
      );
      const names = new Map<string, string | null>();
      const ids = [...new Set<string>(elements.map((e: any) => lastPart(e.pivotValues?.[0])))];
      if (level === 'campaign' || level === 'ad_set') {
        for (let i = 0; i < ids.length; i += 100) {
          const { results = {} } = await get(account, `adAccounts/${account.id}/${level === 'campaign' ? 'adCampaignGroups' : 'adCampaigns'}?ids=${list(ids.slice(i, i + 100))}`);
          for (const [id, x] of Object.entries<any>(results)) names.set(id, str(x.name));
        }
      }
      const date = (d: any) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
      const rows = elements.map((e: any) => {
        const id = lastPart(e.pivotValues?.[0]);
        const [impressions, clicks, cost] = [count(e.impressions) ?? 0, count(e.clicks) ?? 0, count(e.costInLocalCurrency) ?? 0];
        return {
          ...(a.byDay && e.dateRange?.start ? { date: date(e.dateRange.start) } : {}),
          id,
          ...(names.has(id) ? { name: names.get(id) } : {}),
          impressions,
          clicks,
          cost,
          landingPageClicks: count(e.landingPageClicks) ?? 0,
          engagements: count(e.totalEngagements) ?? 0,
          reactions: count(e.reactions) ?? 0,
          comments: count(e.comments) ?? 0,
          shares: count(e.shares) ?? 0,
          follows: count(e.follows) ?? 0,
          videoViews: count(e.videoViews) ?? 0,
          leads: count(e.oneClickLeads) ?? 0,
          conversions: count(e.externalWebsiteConversions) ?? 0,
          conversionsValue: count(e.conversionValueInLocalCurrency) ?? 0,
          ctr: rate(clicks, impressions),
          cpc: rate(cost, clicks),
        };
      });
      rows.sort((x: any, y: any) => (x.date ?? '').localeCompare(y.date ?? '') || y.cost - x.cost);
      const limit = a.rowLimit ?? 200;
      return ok({
        ...head(account),
        level,
        startDate: a.startDate,
        endDate: a.endDate,
        count: Math.min(rows.length, limit),
        hasMore: rows.length > limit,
        rows: rows.slice(0, limit),
        ...(rows.length === 0 ? { note: 'LinkedIn has nothing for this period. It answers the same way when the person who connected the account may not see its reports.' } : {}),
      });
    },
  );

  const standard = ['ACTIVE', 'PAUSED', 'DRAFT'];
  tool(
    'linkedin_ads_list_campaigns',
    {
      title: 'List LinkedIn campaigns',
      description: 'Campaigns (called campaign groups in older versions of Campaign Manager): campaignId, name, status, serving (why it runs or not), objective, totalBudget, start, end.',
      inputSchema: { ...base, status: STATUSES, rowLimit: rowLimitArg(1000, 100) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const rows = await search(account, 'adCampaignGroups', { status: a.status ?? standard }, a.rowLimit ?? 100);
      return ok({ ...head(account), count: rows.length, campaigns: rows.map(toCampaign) });
    },
  );
  tool(
    'linkedin_ads_list_ad_sets',
    {
      title: 'List LinkedIn ad sets',
      description: 'Ad sets (called campaigns in older versions of Campaign Manager): adSetId, name, campaignId, status, serving, objective, budgets, bidding, schedule, include and exclude (audience).',
      inputSchema: { ...base, campaignId: idArg('campaign').optional(), status: STATUSES, rowLimit: rowLimitArg(1000, 100) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const by = { ...(a.campaignId ? { campaignGroup: [urn('sponsoredCampaignGroup', a.campaignId)] } : {}), status: a.status ?? standard };
      const rows = await search(account, 'adCampaigns', by, a.rowLimit ?? 100);
      return ok({ ...head(account), count: rows.length, adSets: rows.map(toAdSet) });
    },
  );

  tool(
    'linkedin_ads_search_targeting',
    {
      title: 'Find LinkedIn targeting ids',
      description: `Ids (urn) for the audience of an ad set. facet: ${FACETS.join(', ')}. With query it searches by name; without it, it lists all values, which works for short lists such as seniorities, jobFunctions, staffCountRanges and interfaceLocales.`,
      inputSchema: { ...base, facet: facetArg, query: z.string().min(1).max(100).optional() },
      annotations: READ,
    },
    async (a) => {
      if (!a.query && ONLY_SEARCH.includes(a.facet)) throw new ToolError('invalid_argument', `LinkedIn has too many ${a.facet} to list them. Pass a query.`);
      const facet = encodeURIComponent(facetUrn(a.facet));
      const how = a.query ? `q=typeahead&query=${encodeURIComponent(a.query)}` : 'q=adTargetingFacet';
      const { elements = [] } = await get(accountFor(a), `adTargetingEntities?${how}&queryVersion=QUERY_USES_URNS&facet=${facet}&locale=(language:en,country:US)`);
      return ok({ facet: a.facet, count: elements.length, values: elements.slice(0, 500).map((e: any) => ({ urn: str(e.urn), name: str(e.name) })) });
    },
  );

  // ---------- Creating. Everything starts as a draft. ----------

  tool(
    'linkedin_ads_create_campaign',
    {
      title: 'Create a LinkedIn campaign (draft)',
      description: `Creates a campaign as a draft; the audience and the budget per day are in its ad sets. ${PAUSED} A totalBudget needs an end. All ad sets in it get its objective, which can't be changed later.`,
      inputSchema: { ...base, name: nameArg, objective: objectiveArg, totalBudget: amountArg('Most that all its ad sets may spend together').optional(), start: ISO.optional().describe('ISO 8601. Default: now.'), end: ISO.optional() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a campaign');
      if (a.totalBudget && !a.end) throw new ToolError('invalid_argument', 'A campaign with a totalBudget needs an end.');
      if (Buffer.byteLength(a.name) > 200) throw new ToolError('invalid_argument', 'LinkedIn takes names of up to 200 characters.');
      const start = a.start ? Date.parse(a.start) : Date.now();
      const end = a.end ? Date.parse(a.end) : undefined;
      if (end !== undefined && end <= start) throw new ToolError('invalid_argument', 'end must be after start.');
      const campaignId = await create(account, 'adCampaignGroups', {
        account: urn('sponsoredAccount', account.id),
        name: a.name,
        status: 'DRAFT',
        objectiveType: a.objective,
        runSchedule: given({ start, end }),
        ...(a.totalBudget ? { totalBudget: amount(account, a.totalBudget) } : {}),
      });
      audit(account, 'create_campaign', { campaignId, name: a.name });
      return ok({ created: true, ...head(account), campaignId, status: 'DRAFT', url: account.url });
    },
  );

  tool(
    'linkedin_ads_create_ad_set',
    {
      title: 'Create a LinkedIn ad set (draft)',
      description: `Creates an ad set with audience, budget and schedule as a draft. ${PAUSED} The ads themselves are added in Campaign Manager. include: conditions that all have to be met, each with the values of one facet (any of them is enough); it needs locations or profileLocations. Get the ids from linkedin_ads_search_targeting. LinkedIn wants an audience of at least 300 people and usually works well from 50,000. bidding "automatic" spends the budget for the most results; "manual" pays up to maxBid per click. Before creating it, show the user LinkedIn's statement and pass their answer in notPolitical: "I confirm this is not political advertising. None of my ads qualify as political advertising under the law of the targeted countries, including EU law for ads targeted to the EU."`,
      inputSchema: {
        ...base,
        campaignId: idArg('campaign'),
        name: nameArg,
        objective: objectiveArg.describe('The same as that of the campaign.'),
        dailyBudget: amountArg('Budget per day (UTC)').optional(),
        totalBudget: amountArg('Budget for the whole run; needs an end').optional(),
        bidding: z.enum(['automatic', 'manual']).optional().describe('Default "automatic".'),
        maxBid: amountArg('Highest price per click for manual bidding').optional(),
        language: z.string().regex(/^[a-z]{2}_[A-Z]{2}$/, 'must look like en_US').describe('Profile language of the people to reach, e.g. en_US, de_DE, pl_PL.'),
        include: conditions.min(1),
        exclude: conditions.optional(),
        format: z.enum(['STANDARD_UPDATE', 'CAROUSEL', 'SINGLE_VIDEO', 'TEXT_AD']).optional().describe('Kind of ads: single image, carousel, video, or text. Can stay open until the first ad.'),
        audienceNetwork: z.boolean().optional().describe("Also show the ads on partner apps and websites outside LinkedIn. Default false."),
        start: ISO.optional().describe('ISO 8601. Default: now.'),
        end: ISO.optional(),
        notPolitical: z.boolean().describe('The answer of the user to the statement.'),
      },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating an ad set');
      if (!a.dailyBudget && !a.totalBudget) throw new ToolError('invalid_argument', 'An ad set needs a dailyBudget or a totalBudget.');
      if (a.totalBudget && !a.end) throw new ToolError('invalid_argument', 'An ad set with a totalBudget needs an end.');
      if ((a.bidding === 'manual') !== (a.maxBid !== undefined)) throw new ToolError('invalid_argument', 'maxBid goes with bidding "manual", and manual bidding needs it.');
      if (!a.include.some((c) => c.facet === 'locations' || c.facet === 'profileLocations')) throw new ToolError('invalid_argument', 'include needs locations or profileLocations: where the people are.');
      const start = a.start ? Date.parse(a.start) : Date.now();
      const end = a.end ? Date.parse(a.end) : undefined;
      if (end !== undefined && end <= start) throw new ToolError('invalid_argument', 'end must be after start.');
      const text = a.format === 'TEXT_AD';
      const advertiser = str(account.data['advertiser']);
      const [language, country] = a.language.split('_');
      const locales = a.include.some((c) => c.facet === 'interfaceLocales') ? [] : [{ facet: 'interfaceLocales' as const, urns: [urn('locale', a.language)] }];
      const adSetId = await create(account, 'adCampaigns', {
        account: urn('sponsoredAccount', account.id),
        campaignGroup: urn('sponsoredCampaignGroup', a.campaignId),
        name: a.name,
        status: 'DRAFT',
        type: text ? 'TEXT_AD' : 'SPONSORED_UPDATES',
        ...(a.format && !text ? { format: a.format } : {}),
        // The company behind the ads. The account knows it, except when it belongs to a person.
        ...(advertiser?.startsWith('urn:li:organization:') ? { associatedEntity: advertiser } : {}),
        objectiveType: a.objective,
        ...(a.maxBid ? { costType: 'CPC', optimizationTargetType: 'NONE', unitCost: amount(account, a.maxBid) } : { costType: 'CPM', optimizationTargetType: OBJECTIVES[a.objective], unitCost: amount(account, 0) }),
        ...(a.dailyBudget ? { dailyBudget: amount(account, a.dailyBudget) } : {}),
        ...(a.totalBudget ? { totalBudget: amount(account, a.totalBudget), pacingStrategy: 'LIFETIME' } : {}),
        locale: { country, language },
        runSchedule: given({ start, end }),
        targetingCriteria: toCriteria([...a.include, ...locales], a.exclude),
        audienceExpansionEnabled: false,
        offsiteDeliveryEnabled: a.audienceNetwork === true,
        politicalIntent: a.notPolitical ? 'NOT_POLITICAL' : 'POLITICAL',
      });
      audit(account, 'create_ad_set', { adSetId, campaignId: a.campaignId, name: a.name, dailyBudget: a.dailyBudget, totalBudget: a.totalBudget });
      return ok({ created: true, ...head(account), adSetId, campaignId: a.campaignId, status: 'DRAFT', url: account.url, next: 'Add the ads in Campaign Manager, then set the ad set and its campaign to ACTIVE.' });
    },
  );

  // ---------- Changing ----------

  const statusArg = z.enum(['ACTIVE', 'PAUSED', 'ARCHIVED']).optional();
  /** Reads the present state, asks for a yes with it where one is needed, and then changes only what was given. */
  const change = async (account: Channel, kind: Kind, id: string, what: string, view: (x: any) => Record<string, unknown>, a: { status?: string; confirm?: boolean }, set: Record<string, unknown>, changed: Record<string, unknown>) => {
    if (Object.keys(set).length === 0) throw new ToolError('invalid_argument', 'Say what to change.');
    const before = view(await get(account, `adAccounts/${account.id}/${kind}/${id}`));
    permitChange(kit, account, { what: `Changing the ${what} "${before['name']}"`, confirm: a.confirm, off: a.status === 'PAUSED' && Object.keys(set).length === 1, current: before, change: changed });
    await update(account, kind, id, set);
    audit(account, `update_${what.replace(' ', '_')}`, { id, ...changed });
    return ok({ updated: true, ...head(account), id, before, changed });
  };

  tool(
    'linkedin_ads_update_campaign',
    {
      title: 'Change a LinkedIn campaign',
      description: `Changes name, status, totalBudget or end of a campaign. For its ad sets to run it has to be ACTIVE. ${CHANGES}`,
      inputSchema: { ...base, campaignId: idArg('campaign'), name: nameArg.optional(), status: statusArg, totalBudget: amountArg('New total budget').optional(), end: ISO.optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Changing a campaign');
      const set: Record<string, unknown> = given({ name: a.name, status: a.status, totalBudget: a.totalBudget && amount(account, a.totalBudget) });
      if (a.end) {
        // LinkedIn replaces the whole schedule, so the start has to go along.
        const { runSchedule } = await get(account, `adAccounts/${account.id}/adCampaignGroups/${a.campaignId}`);
        set['runSchedule'] = { ...runSchedule, end: Date.parse(a.end) };
      }
      return change(account, 'adCampaignGroups', a.campaignId, 'campaign', toCampaign, a, set, given({ name: a.name, status: a.status, totalBudget: a.totalBudget, end: a.end }));
    },
  );

  tool(
    'linkedin_ads_update_ad_set',
    {
      title: 'Change a LinkedIn ad set',
      description: `Changes name, status, budgets, maxBid (only with manual bidding), schedule or audience of an ad set. include and exclude replace the whole audience. ${CHANGES}`,
      inputSchema: {
        ...base,
        adSetId: idArg('ad set'),
        name: nameArg.optional(),
        status: statusArg,
        dailyBudget: amountArg('New budget per day (UTC)').optional(),
        totalBudget: amountArg('New total budget').optional(),
        maxBid: amountArg('New highest price per click').optional(),
        start: ISO.optional(),
        end: ISO.optional(),
        include: conditions.min(1).optional(),
        exclude: conditions.optional(),
        confirm: confirmArg,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Changing an ad set');
      const set: Record<string, unknown> = given({
        name: a.name,
        status: a.status,
        dailyBudget: a.dailyBudget && amount(account, a.dailyBudget),
        totalBudget: a.totalBudget && amount(account, a.totalBudget),
        unitCost: a.maxBid && amount(account, a.maxBid),
      });
      if (a.exclude && !a.include) throw new ToolError('invalid_argument', 'Pass include together with exclude: LinkedIn replaces the whole audience.');
      if (a.include) {
        if (!a.include.some((c) => c.facet === 'interfaceLocales') || !a.include.some((c) => c.facet === 'locations' || c.facet === 'profileLocations')) {
          throw new ToolError('invalid_argument', 'include needs interfaceLocales (language) and locations or profileLocations. linkedin_ads_list_ad_sets shows the present audience.');
        }
        set['targetingCriteria'] = toCriteria(a.include, a.exclude);
      }
      if (a.start || a.end || a.maxBid) {
        const now = await get(account, `adAccounts/${account.id}/adCampaigns/${a.adSetId}`);
        // With automatic bidding LinkedIn ignores the amount, and with a cost cap it means something else.
        if (a.maxBid && !['NONE', 'ENHANCED_CONVERSION', undefined].includes(now.optimizationTargetType)) throw new ToolError('invalid_argument', `This ad set bids with ${now.optimizationTargetType}, so it has no maxBid. Change the bidding in Campaign Manager.`);
        if (a.start || a.end) set['runSchedule'] = { ...now.runSchedule, ...given({ start: a.start && Date.parse(a.start), end: a.end && Date.parse(a.end) }) };
      }
      const { workspaceId: _w, adAccountId: _a, adSetId: _s, confirm: _c, ...changed } = a;
      return change(account, 'adCampaigns', a.adSetId, 'ad set', toAdSet, a, set, given(changed));
    },
  );
}

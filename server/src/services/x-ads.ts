import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { callApi } from '../networks/http.js';
import { Session } from '../networks/session.js';
import { listChannels } from '../networks/store.js';
import type { Channel, Discovered } from '../networks/types.js';
import { parseDateTimeInZone } from '../time.js';
import { CHANGES, PAUSED, amountArg, permitChange, rate } from './ads.js';
import { checkRange, fromMicros, given, toMicros } from './common.js';

const API = 'https://ads-api.x.com/12';
type Query = Record<string, string | number | boolean | undefined>;

export async function discoverXAds(ctx: AppContext, token: string): Promise<Discovered> {
  const { body: me } = await callApi(ctx.fetch, 'x_ads', { url: 'https://api.x.com/2/users/me', token });
  const accounts: any[] = [];
  let cursor: string | undefined;
  do {
    const { body } = await callApi(ctx.fetch, 'x_ads', { url: `${API}/accounts`, query: { count: 200, cursor }, token });
    accounts.push(...(body.data ?? []));
    cursor = str(body.next_cursor) ?? undefined;
  } while (cursor && accounts.length < 1000);
  return {
    account: { id: String(me.data?.id ?? ''), name: me.data?.username ? `@${me.data.username}` : '' },
    channels: accounts.map((a) => ({ id: String(a.id), name: str(a.name) ?? String(a.id), url: 'https://ads.x.com', data: { timeZone: str(a.timezone), approval: str(a.approval_status) } })),
  };
}

const adAccountIdArg = z.string().regex(/^[a-z0-9]+$/i, 'must be an X ad account id').optional().describe('Ad account id from x_ads_list_accounts. Optional when the workspace has exactly one.');
const idArg = (what: string) => z.string().regex(/^[a-z0-9]+$/i, `must be a ${what} id`);
const ISO = z.string().datetime({ offset: true });
const nameArg = z.string().min(1).max(255);
const statusArg = z.enum(['ACTIVE', 'PAUSED']).optional();

const toCampaign = (c: any) => ({
  campaignId: str(c.id),
  name: str(c.name),
  status: str(c.entity_status),
  running: c.servable === true,
  notRunningBecause: c.reasons_not_servable ?? [],
  currency: str(c.currency),
  dailyBudget: fromMicros(c.daily_budget_amount_local_micro),
  totalBudget: fromMicros(c.total_budget_amount_local_micro),
  fundingInstrumentId: str(c.funding_instrument_id),
});
const toLineItem = (l: any) => ({
  lineItemId: str(l.id),
  name: str(l.name),
  campaignId: str(l.campaign_id),
  status: str(l.entity_status),
  objective: str(l.objective),
  goal: str(l.goal),
  placements: l.placements ?? [],
  bidding: str(l.bid_strategy),
  bid: fromMicros(l.bid_amount_local_micro),
  currency: str(l.currency),
  dailyBudget: fromMicros(l.daily_budget_amount_local_micro),
  totalBudget: fromMicros(l.total_budget_amount_local_micro),
  start: str(l.start_time),
  end: str(l.end_time),
});

const DAY = 86_400_000;
const PLACEMENTS = ['ALL_ON_TWITTER', 'SPOTLIGHT', 'TREND'] as const;
const FIELDS: Record<string, string> = {
  impressions: 'impressions',
  engagements: 'engagements',
  clicks: 'clicks',
  url_clicks: 'linkClicks',
  likes: 'likes',
  replies: 'replies',
  retweets: 'reposts',
  follows: 'follows',
  billed_charge_local_micro: 'cost',
  video_total_views: 'videoViews',
  conversion_purchases: 'purchases',
  conversion_sign_ups: 'signUps',
  conversion_site_visits: 'siteVisits',
};
/** X answers with one number per day, with nothing at all where nothing ran, and with an object for conversions. */
const sum = (v: any): number => (Array.isArray(v) ? v : Array.isArray(v?.metric) ? v.metric : []).reduce((n: number, x: unknown) => n + (num(x) ?? 0), 0);

export function registerXAdsTools(kit: Kit): void {
  const { ctx, tool, workspaceFor, channelFor, audit } = kit;
  const base = { workspaceId: workspaceIdArg, adAccountId: adAccountIdArg };
  const accountFor = (a: { workspaceId?: string; adAccountId?: string }) => channelFor(a.workspaceId, 'x_ads', a.adAccountId);
  const get = (account: Channel, path: string, query?: Query) => new Session(ctx, account).get(`${API}/${path}`, query);
  /** X takes the values of a change in the address, not in the body. */
  const send = async (account: Channel, method: 'POST' | 'PUT', path: string, query: Query) =>
    (await new Session(ctx, account).call({ method, url: `${API}/accounts/${account.id}/${path}`, query, publishes: method === 'POST' })).body.data;
  const list = async (account: Channel, path: string, query: Query, limit: number) => {
    const rows: any[] = [];
    let cursor: string | undefined;
    do {
      const body = await get(account, `accounts/${account.id}/${path}`, { ...query, count: Math.min(limit, 1000), cursor });
      rows.push(...(body.data ?? []));
      cursor = str(body.next_cursor) ?? undefined;
    } while (cursor && rows.length < limit);
    return rows.slice(0, limit);
  };

  tool(
    'x_ads_list_accounts',
    { title: 'List X ad accounts', description: 'Connected X ad accounts: adAccountId, name, timeZone, approval.', inputSchema: { workspaceId: workspaceIdArg }, annotations: READ },
    async (a) => {
      const found = listChannels(ctx.db, workspaceFor(a.workspaceId), 'x_ads');
      if (found.length === 0) accountFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ adAccounts: found.map((c) => ({ adAccountId: c.id, name: c.name, ...c.data })) });
    },
  );

  tool(
    'x_ads_account_profile',
    { title: 'X ad account', description: 'One ad account as it is now: name, businessName, timeZone, approval.', inputSchema: base, annotations: READ },
    async (a) => {
      const account = accountFor(a);
      const { data = {} } = await get(account, `accounts/${account.id}`);
      return ok({ adAccountId: account.id, name: str(data.name), businessName: str(data.business_name), timeZone: str(data.timezone), approval: str(data.approval_status), createdAt: str(data.created_at) });
    },
  );

  tool(
    'x_ads_list_funding_instruments',
    { title: 'List how X ads are paid', description: 'Ways to pay that an ad account has: fundingInstrumentId, type, currency, usable, limits and what is left. A campaign needs one. They are set up in X Ads Manager.', inputSchema: base, annotations: READ },
    async (a) => {
      const account = accountFor(a);
      const rows = await list(account, 'funding_instruments', {}, 200);
      return ok({
        adAccountId: account.id,
        count: rows.length,
        fundingInstruments: rows.map((f) => ({
          fundingInstrumentId: str(f.id),
          type: str(f.type),
          currency: str(f.currency),
          status: str(f.entity_status),
          usable: f.able_to_fund === true,
          notUsableBecause: f.reasons_not_able_to_fund ?? [],
          creditLimit: fromMicros(f.credit_limit_local_micro),
          creditLeft: fromMicros(f.credit_remaining_local_micro),
          funded: fromMicros(f.funded_amount_local_micro),
        })),
      });
    },
  );

  tool(
    'x_ads_list_campaigns',
    { title: 'List X campaigns', description: 'Campaigns: campaignId, name, status, running and notRunningBecause, budgets, currency.', inputSchema: { ...base, rowLimit: rowLimitArg(1000, 200) }, annotations: READ },
    async (a) => {
      const account = accountFor(a);
      const rows = await list(account, 'campaigns', { with_draft: true, sort_by: 'created_at-desc' }, a.rowLimit ?? 200);
      return ok({ adAccountId: account.id, count: rows.length, campaigns: rows.map(toCampaign) });
    },
  );

  tool(
    'x_ads_list_line_items',
    {
      title: 'List X ad groups',
      description: 'Line items (X Ads Manager calls them ad groups): lineItemId, name, campaignId, status, objective, goal, bidding, budgets, start, end.',
      inputSchema: { ...base, campaignId: idArg('campaign').optional(), rowLimit: rowLimitArg(1000, 200) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const rows = await list(account, 'line_items', { with_draft: true, campaign_ids: a.campaignId }, a.rowLimit ?? 200);
      return ok({ adAccountId: account.id, count: rows.length, lineItems: rows.map(toLineItem) });
    },
  );

  const period = {
    startDate: dateArg('startDate'),
    endDate: dateArg('endDate').describe('Included. At most 90 days.'),
    placement: z.enum(PLACEMENTS).optional().describe('ALL_ON_TWITTER (default) is everything but the big placements in Explore: SPOTLIGHT and TREND.'),
  };
  /** X gives out seven days at a time, from midnight to midnight where the account is. */
  const weeks = (account: Channel, a: { startDate: string; endDate: string }) => {
    checkRange(a);
    const zone = str(account.data['timeZone']) ?? 'UTC';
    const first = Date.parse(`${a.startDate}T00:00:00Z`);
    const days = Math.round((Date.parse(`${a.endDate}T00:00:00Z`) - first) / DAY) + 1;
    if (days > 90) throw new ToolError('invalid_argument', 'X gives out at most 90 days per request.');
    const midnight = (day: number) => new Date(parseDateTimeInZone(`${new Date(first + day * DAY).toISOString().slice(0, 10)}T00:00:00`, zone)).toISOString().replace('.000Z', 'Z');
    const parts: Array<{ start_time: string; end_time: string }> = [];
    for (let d = 0; d < days; d += 7) parts.push({ start_time: midnight(d), end_time: midnight(Math.min(d + 7, days)) });
    return parts;
  };
  const stats = async (account: Channel, entity: 'ACCOUNT' | 'CAMPAIGN' | 'LINE_ITEM', ids: string[], groups: string, a: { startDate: string; endDate: string; placement?: string }) => {
    const totals = new Map<string, Record<string, number>>(ids.map((id) => [id, {}]));
    for (const part of weeks(account, a)) {
      for (let i = 0; i < ids.length; i += 20) {
        const { data = [] } = await get(account, `stats/accounts/${account.id}`, { entity, entity_ids: ids.slice(i, i + 20).join(','), ...part, granularity: 'DAY', metric_groups: groups, placement: a.placement ?? 'ALL_ON_TWITTER' });
        for (const row of data) {
          const total = totals.get(String(row.id));
          for (const { metrics = {} } of total ? (row.id_data ?? []) : []) {
            for (const [field, name] of Object.entries(FIELDS)) if (field in metrics) total![name] = (total![name] ?? 0) + sum(metrics[field]);
          }
        }
      }
    }
    return ids.map((id) => {
      const m = totals.get(id)!;
      const cost = m['cost'] === undefined ? undefined : fromMicros(m['cost'])!;
      const impressions = m['impressions'] ?? 0;
      return { id, ...m, ...(cost === undefined ? {} : { cost, cpm: rate(cost * 1000, impressions, 2), cpc: rate(cost, m['clicks'] ?? 0) }), engagementRate: rate(m['engagements'] ?? 0, impressions) };
    });
  };
  const NOTE = 'Both dates are included, in the time zone of the account. Costs of the last 3 days can still change.';

  tool(
    'x_ads_account_stats',
    {
      title: 'X Ads results of an account',
      description: `Totals of an ad account: impressions, engagements, likes, replies, reposts, follows. X has no costs at this level; x_ads_campaign_stats does. ${NOTE}`,
      inputSchema: { ...base, ...period },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const [{ id: _, ...totals }] = (await stats(account, 'ACCOUNT', [account.id], 'ENGAGEMENT', a)) as [any];
      return ok({ adAccountId: account.id, startDate: a.startDate, endDate: a.endDate, totals });
    },
  );

  const statsTool = (name: string, title: string, entity: 'CAMPAIGN' | 'LINE_ITEM', path: string, key: 'campaignIds' | 'lineItemIds', view: (x: any) => Record<string, any>) =>
    tool(
      name,
      {
        title,
        description: `Results per ${entity === 'CAMPAIGN' ? 'campaign' : 'line item (ad group)'}, highest cost first: impressions, engagements, clicks, linkClicks, cost, cpm, cpc, videoViews, purchases, signUps, siteVisits. Without ${key} it takes the 60 newest. ${NOTE}`,
        inputSchema: { ...base, [key]: z.array(idArg('X Ads')).min(1).max(60).optional(), ...period } as any,
        annotations: READ,
      },
      async (a: any) => {
        const account = accountFor(a);
        const filter = entity === 'CAMPAIGN' ? 'campaign_ids' : 'line_item_ids';
        const found = await list(account, path, { with_draft: true, sort_by: 'created_at-desc', [filter]: a[key]?.join(',') }, a[key] ? 200 : 60);
        const rows = found.length > 0 ? await stats(account, entity, found.map((f) => String(f.id)), 'ENGAGEMENT,BILLING,VIDEO,WEB_CONVERSION', a) : [];
        const known = new Map(found.map((f) => [String(f.id), view(f)]));
        rows.sort((x: any, y: any) => (y.cost ?? 0) - (x.cost ?? 0));
        return ok({
          adAccountId: account.id,
          startDate: a.startDate,
          endDate: a.endDate,
          count: rows.length,
          rows: rows.map((r) => ({ ...r, name: known.get(r.id)?.['name'], status: known.get(r.id)?.['status'], currency: known.get(r.id)?.['currency'] })),
        });
      },
    );
  statsTool('x_ads_campaign_stats', 'X Ads results per campaign', 'CAMPAIGN', 'campaigns', 'campaignIds', toCampaign);
  statsTool('x_ads_line_item_stats', 'X Ads results per ad group', 'LINE_ITEM', 'line_items', 'lineItemIds', toLineItem);

  tool(
    'x_ads_campaign_reach',
    {
      title: 'Reach of X campaigns',
      description: 'How many different people saw a campaign and how often on average. At most 7 days at once, and reach of several periods must not be added up.',
      inputSchema: { ...base, campaignIds: z.array(idArg('campaign')).min(1).max(20), startDate: dateArg('startDate'), endDate: dateArg('endDate').describe('Included.') },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const parts = weeks(account, a);
      if (parts.length > 1) throw new ToolError('invalid_argument', 'X counts reach for at most 7 days at once.');
      const { data = [] } = await get(account, `stats/accounts/${account.id}/reach/campaigns`, { campaign_ids: a.campaignIds.join(','), ...parts[0] });
      return ok({ adAccountId: account.id, startDate: a.startDate, endDate: a.endDate, campaigns: data.map((r: any) => ({ campaignId: str(r.id), reach: num(r.total_audience_reach), averageFrequency: num(r.average_frequency) })) });
    },
  );

  // ---------- Creating. Everything starts paused. ----------

  const micros = (v: number | undefined) => (v === undefined ? undefined : toMicros(v));

  tool(
    'x_ads_create_campaign',
    {
      title: 'Create an X campaign (paused)',
      description: `Creates a campaign. ${PAUSED} Amounts are in the currency of the funding instrument (x_ads_list_funding_instruments). Most ways to pay need a dailyBudget.`,
      inputSchema: { ...base, name: nameArg, fundingInstrumentId: idArg('funding instrument'), dailyBudget: amountArg('Budget per day').optional(), totalBudget: amountArg('Budget in all').optional() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a campaign');
      if (!a.dailyBudget && !a.totalBudget) throw new ToolError('invalid_argument', 'A campaign needs a dailyBudget or a totalBudget.');
      const made = await send(account, 'POST', 'campaigns', {
        name: a.name,
        funding_instrument_id: a.fundingInstrumentId,
        daily_budget_amount_local_micro: micros(a.dailyBudget),
        total_budget_amount_local_micro: micros(a.totalBudget),
        // X would start it at once if this were missing.
        entity_status: 'PAUSED',
      });
      audit(account, 'create_campaign', { campaignId: made?.id, name: a.name, dailyBudget: a.dailyBudget, totalBudget: a.totalBudget });
      return ok({ created: true, adAccountId: account.id, ...toCampaign(made ?? {}) });
    },
  );

  tool(
    'x_ads_create_line_item',
    {
      title: 'Create an X ad group (paused)',
      description: `Creates a line item (ad group) for promoted posts in a campaign. ${PAUSED} Its audience and posts are chosen in X Ads Manager: without an audience it would run worldwide, so check that before turning it on. All line items of a campaign need the same objective. bidding: AUTO (default), MAX (not for REACH and FOLLOWERS) or TARGET (only REACH, FOLLOWERS, WEBSITE_CLICKS); the last two need bid.`,
      inputSchema: {
        ...base,
        campaignId: idArg('campaign'),
        name: nameArg,
        objective: z.enum(['REACH', 'ENGAGEMENTS', 'FOLLOWERS', 'VIDEO_VIEWS', 'WEBSITE_CLICKS']),
        start: ISO,
        end: ISO,
        bidding: z.enum(['AUTO', 'MAX', 'TARGET']).optional(),
        bid: amountArg('Highest or target price per result').optional(),
        dailyBudget: amountArg('Budget per day').optional(),
        totalBudget: amountArg('Budget in all').optional(),
      },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a line item');
      const bidding = a.bidding ?? 'AUTO';
      if ((bidding === 'AUTO') !== (a.bid === undefined)) throw new ToolError('invalid_argument', 'bid goes with bidding MAX or TARGET, and both need it.');
      if (Date.parse(a.end) <= Date.parse(a.start)) throw new ToolError('invalid_argument', 'end must be after start.');
      const made = await send(account, 'POST', 'line_items', {
        campaign_id: a.campaignId,
        name: a.name,
        objective: a.objective,
        product_type: 'PROMOTED_TWEETS',
        placements: 'ALL_ON_TWITTER',
        start_time: whole(a.start),
        end_time: whole(a.end),
        bid_strategy: bidding,
        bid_amount_local_micro: micros(a.bid),
        daily_budget_amount_local_micro: micros(a.dailyBudget),
        total_budget_amount_local_micro: micros(a.totalBudget),
        entity_status: 'PAUSED',
      });
      audit(account, 'create_line_item', { lineItemId: made?.id, campaignId: a.campaignId, name: a.name });
      return ok({ created: true, adAccountId: account.id, ...toLineItem(made ?? {}) });
    },
  );

  // ---------- Changing ----------

  const changeOne = async (account: Channel, path: 'campaigns' | 'line_items', id: string, what: string, view: (x: any) => Record<string, unknown>, confirm: boolean | undefined, change: Record<string, unknown>, query: Query) => {
    if (Object.keys(change).length === 0) throw new ToolError('invalid_argument', 'Say what to change.');
    const before = view((await get(account, `accounts/${account.id}/${path}/${id}`)).data ?? {});
    permitChange(kit, account, { what: `Changing the ${what} "${before['name'] ?? id}"`, confirm, off: change['status'] === 'PAUSED' && Object.keys(change).length === 1, current: before, change });
    await send(account, 'PUT', `${path}/${id}`, query);
    audit(account, `update_${what.replace(' ', '_')}`, { id, ...change });
    return ok({ updated: true, adAccountId: account.id, id, before, changed: change });
  };

  tool(
    'x_ads_update_campaign',
    {
      title: 'Change an X campaign',
      description: `Changes name, status or budgets of a campaign. ${CHANGES}`,
      inputSchema: { ...base, campaignId: idArg('campaign'), name: nameArg.optional(), status: statusArg, dailyBudget: amountArg('New budget per day').optional(), totalBudget: amountArg('New budget in all').optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      const change = given({ name: a.name, status: a.status, dailyBudget: a.dailyBudget, totalBudget: a.totalBudget });
      return changeOne(account, 'campaigns', a.campaignId, 'campaign', toCampaign, a.confirm, change, {
        name: a.name,
        entity_status: a.status,
        daily_budget_amount_local_micro: micros(a.dailyBudget),
        total_budget_amount_local_micro: micros(a.totalBudget),
      });
    },
  );

  tool(
    'x_ads_update_line_item',
    {
      title: 'Change an X ad group',
      description: `Changes name, status, bid, budgets or schedule of a line item (ad group). ${CHANGES}`,
      inputSchema: {
        ...base,
        lineItemId: idArg('line item'),
        name: nameArg.optional(),
        status: statusArg,
        bid: amountArg('New price per result').optional(),
        dailyBudget: amountArg('New budget per day').optional(),
        totalBudget: amountArg('New budget in all').optional(),
        start: ISO.optional(),
        end: ISO.optional(),
        confirm: confirmArg,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      const change = given({ name: a.name, status: a.status, bid: a.bid, dailyBudget: a.dailyBudget, totalBudget: a.totalBudget, start: a.start, end: a.end });
      return changeOne(account, 'line_items', a.lineItemId, 'line item', toLineItem, a.confirm, change, {
        name: a.name,
        entity_status: a.status,
        bid_amount_local_micro: micros(a.bid),
        daily_budget_amount_local_micro: micros(a.dailyBudget),
        total_budget_amount_local_micro: micros(a.totalBudget),
        start_time: a.start && whole(a.start),
        end_time: a.end && whole(a.end),
      });
    },
  );
}

/** X takes times without fractions of a second. */
const whole = (iso: string) => new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z');

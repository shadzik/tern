import fsp from 'node:fs/promises';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { MetaApiError, type GraphParams } from '../meta/graph.js';
import { num, str } from '../meta/instagram.js';
import { withPage as withLogin } from '../networks/facebook.js';
import { mediaRefused, poll, readyMedia, stillProcessing } from '../networks/publishing.js';
import { listChannels } from '../networks/store.js';
import type { Channel, Discovered, Tokens } from '../networks/types.js';
import { listConnections } from '../repo.js';
import { CHANGES, PAUSED, permitChange } from './ads.js';
import { checkRange } from './common.js';

/** Currencies that Meta counts in whole units. In all others budgets are in cents. */
const WHOLE = new Set(['CLP', 'COP', 'CRC', 'HUF', 'IDR', 'ISK', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);
const unitsPer = (account: Channel) => (WHOLE.has(String(account.data['currency'])) ? 1 : 100);
const ACCOUNT_STATUS: Record<number, string> = { 1: 'active', 2: 'disabled', 3: 'unpaid', 7: 'in review', 8: 'payment pending', 9: 'grace period', 100: 'closing', 101: 'closed' };

/** The second half of a Meta login, for ad accounts. */
export async function finishMetaAdsLogin(ctx: AppContext, code: string): Promise<{ tokens: Tokens; found: Discovered }> {
  const short = await ctx.metaOAuth.exchangeCode(code);
  const long = await ctx.metaOAuth.exchangeForLongLived(short.accessToken);
  const [debug, account, accounts] = await Promise.all([
    ctx.metaOAuth.debugToken(long.accessToken),
    ctx.metaOAuth.me(long.accessToken),
    ctx.graph.paginate<any>('me/adaccounts', { fields: 'account_id,name,currency,timezone_name,account_status', limit: 100 }, long.accessToken, 500),
  ]);
  return {
    tokens: {
      accessToken: long.accessToken,
      // Ads work with the person's own token, which ends after about 60 days.
      expiresAt: debug.expiresAt ?? (long.expiresIn ? Date.now() + long.expiresIn * 1000 : null),
      refreshToken: null,
      refreshExpiresAt: null,
      scopes: debug.scopes,
    },
    found: {
      account,
      channels: accounts.map((a) => ({
        id: String(a.account_id),
        name: str(a.name) ?? String(a.account_id),
        url: `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${a.account_id}`,
        data: { currency: str(a.currency), timeZone: str(a.timezone_name), status: ACCOUNT_STATUS[a.account_status] ?? String(a.account_status) },
      })),
    },
  };
}

const adAccountIdArg = z
  .string()
  .regex(/^(act_)?\d+$/, 'must be an ad account id')
  .transform((v) => v.replace('act_', ''))
  .optional()
  .describe('Ad account id from meta_list_ad_accounts. Optional when the workspace has exactly one.');
const objectId = (what: string) => z.string().regex(/^\d+$/, `must be a numeric ${what} id`);
/** Names of parameters that would change how or as whom the call is made. */
const RESERVED = new Set(['access_token', 'appsecret_proof', 'method', 'batch', 'include_headers', 'suppress_http_code', 'debug', 'format', 'callback']);
const paramsArg = (what: string) =>
  z
    .record(z.string().regex(/^[a-z][a-z0-9_]*$/, 'must be the name of a Marketing API parameter'), z.unknown())
    .refine((p) => Object.keys(p).every((k) => !RESERVED.has(k)), 'contains a parameter that Tern sets itself')
    .refine((p) => Object.keys(p).length > 0, 'must not be empty')
    .describe(what);

/** Meta takes nested values as JSON text. */
const toGraph = (params: Record<string, unknown>): GraphParams =>
  Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v !== null && typeof v === 'object' ? JSON.stringify(v) : (v as string | number | boolean)]));

const BUDGETS = ['daily_budget', 'lifetime_budget', 'spend_cap', 'bid_amount', 'budget_remaining'];
const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
/** Meta's fields under readable names, with budgets as amounts of money instead of cents. */
function toRow(account: Channel, x: any, fields: string[]): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const f of fields) {
    const v = x[f];
    if (v === undefined) continue;
    row[camel(f)] = BUDGETS.includes(f) ? Number(v) / unitsPer(account) : v;
  }
  return row;
}
const CAMPAIGN = ['id', 'name', 'objective', 'status', 'effective_status', 'daily_budget', 'lifetime_budget', 'budget_remaining', 'bid_strategy', 'special_ad_categories', 'start_time', 'stop_time', 'created_time'];
const ADSET = ['id', 'name', 'campaign_id', 'status', 'effective_status', 'daily_budget', 'lifetime_budget', 'bid_amount', 'optimization_goal', 'billing_event', 'destination_type', 'targeting', 'promoted_object', 'start_time', 'end_time'];
const AD = ['id', 'name', 'campaign_id', 'adset_id', 'status', 'effective_status', 'issues_info', 'preview_shareable_link', 'creative', 'created_time'];
const CREATIVE = ['id', 'name', 'status', 'title', 'body', 'link_url', 'call_to_action_type', 'object_type', 'thumbnail_url', 'effective_object_story_id', 'object_story_spec'];

const INSIGHTS = ['spend', 'impressions', 'reach', 'frequency', 'clicks', 'inline_link_clicks', 'ctr', 'cpc', 'cpm', 'actions', 'cost_per_action_type', 'purchase_roas'];
/** Meta sends numbers as text, which nobody can add up. */
const numbers = (v: any, key = ''): any =>
  Array.isArray(v)
    ? v.map((x) => numbers(x))
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, numbers(x, k)]))
      : typeof v === 'string' && !/(^|_)id$|_type$|name$/.test(key) && /^-?\d+(\.\d+)?$/.test(v)
        ? Number(v)
        : v;

const BUDGET_NOTE = 'Budgets and bids in params are in the smallest unit of the currency (2000 = 20.00 EUR), in whole units for currencies without cents; meta_list_ad_accounts shows budgetUnitsPerCurrencyUnit.';

export function registerMetaAdsTools(kit: Kit): void {
  const { ctx, tool, workspaceFor, channelFor, audit } = kit;
  const base = { workspaceId: workspaceIdArg, adAccountId: adAccountIdArg };
  const accountFor = (a: { workspaceId?: string; adAccountId?: string }) => channelFor(a.workspaceId, 'meta_ads', a.adAccountId);
  const read = <T = any>(account: Channel, path: string, params: GraphParams) => withLogin(ctx, account, (t) => ctx.graph.get<T>(path, params, t));
  const list = (account: Channel, path: string, params: GraphParams, limit: number) =>
    withLogin(ctx, account, (t) => ctx.graph.paginate<any>(path, { limit: Math.min(limit, 100), ...params }, t, limit));

  /**
   * The connected ad account that a campaign, ad set or ad belongs to. Always asked, so nothing changes in an ad account
   * that this workspace doesn't have, even if the login could reach it.
   */
  const accountOf = async (a: { workspaceId?: string; adAccountId?: string }, id: string, fields: string[]): Promise<{ account: Channel; now: any }> => {
    const wsId = workspaceFor(a.workspaceId);
    const accounts = listChannels(ctx.db, wsId, 'meta_ads');
    if (accounts.length === 0) accountFor(a); // Explains that nothing is connected and where to connect it.
    const logins = new Map(accounts.map((c) => [c.connectionId, c]));
    let refusal: unknown;
    for (const login of logins.values()) {
      try {
        const now = await read(login, id, { fields: ['account_id', ...fields].join(',') });
        const account = accounts.find((c) => c.id === String(now.account_id));
        if (account) return { account, now };
      } catch (err) {
        if (!(err instanceof MetaApiError) || err.isAuthError || err.isRateLimit || err.httpStatus === 0) throw err;
        refusal = err;
      }
    }
    throw new ToolError('not_found', `${id} is not in an ad account of this workspace${refusal instanceof Error ? ` (${refusal.message})` : ''}.`);
  };

  tool(
    'meta_list_ad_accounts',
    {
      title: 'List Meta ad accounts',
      description: 'Connected Meta (Facebook and Instagram) ad accounts: adAccountId, name, status, currency, timeZone, budgetUnitsPerCurrencyUnit. The status is from the day of connecting.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const found = listChannels(ctx.db, workspaceFor(a.workspaceId), 'meta_ads');
      if (found.length === 0) accountFor(a);
      return ok({ adAccounts: found.map((c) => ({ adAccountId: c.id, name: c.name, ...c.data, budgetUnitsPerCurrencyUnit: unitsPer(c), url: c.url })) });
    },
  );

  const listTool = (name: string, title: string, description: string, edge: string, key: string, fields: string[], parents: Record<string, z.ZodOptional<z.ZodString>>) =>
    tool(
      name,
      {
        title,
        description,
        inputSchema: { ...base, ...parents, ...(edge === 'adcreatives' ? {} : { status: z.array(z.enum(['ACTIVE', 'PAUSED', 'ARCHIVED'])).min(1).max(3).optional().describe('Default: all but archived and deleted.') }), rowLimit: rowLimitArg(500, 100) },
        annotations: READ,
      },
      async (a: any) => {
        const account = accountFor(a);
        const parent = a.adsetId ?? a.campaignId ?? `act_${account.id}`;
        const rows = await list(account, `${parent}/${edge}`, { fields: fields.join(','), effective_status: a.status && JSON.stringify(a.status) }, a.rowLimit ?? 100);
        return ok({ adAccountId: account.id, currency: account.data['currency'], count: rows.length, [key]: rows.map((r) => toRow(account, r, fields)) });
      },
    );
  listTool('meta_list_campaigns', 'List Meta campaigns', 'Campaigns of an ad account: id, name, objective, status, effectiveStatus, budgets (as money), start and stop time.', 'campaigns', 'campaigns', CAMPAIGN, {});
  listTool('meta_list_adsets', 'List Meta ad sets', 'Ad sets of an ad account or campaign: id, name, campaignId, status, budgets and bid (as money), optimizationGoal, targeting, schedule.', 'adsets', 'adsets', ADSET, {
    campaignId: objectId('campaign').optional(),
  });
  listTool('meta_list_ads', 'List Meta ads', 'Ads of an ad account, campaign or ad set: id, name, status, effectiveStatus, issuesInfo (why one is not running), previewShareableLink, creative id.', 'ads', 'ads', AD, {
    campaignId: objectId('campaign').optional(),
    adsetId: objectId('ad set').optional(),
  });
  listTool('meta_list_creatives', 'List Meta ad creatives', 'What the ads of an account look like: id, name, title, body, link, call to action, thumbnailUrl.', 'adcreatives', 'creatives', CREATIVE, {});

  const insightArgs = {
    startDate: dateArg('startDate'),
    endDate: dateArg('endDate').describe('Included.'),
    fields: z.array(z.string().regex(/^[a-z0-9_]+$/)).min(1).max(30).optional().describe(`Default: ${INSIGHTS.join(', ')}.`),
    timeIncrement: z.union([z.number().int().min(1).max(90), z.enum(['monthly', 'all_days'])]).optional().describe('1 = one row per day. Default: one row for the whole period.'),
    breakdowns: z.array(z.string().regex(/^[a-z_]+$/)).max(3).optional().describe('e.g. ["age", "gender"], ["country"], ["publisher_platform", "platform_position"].'),
    rowLimit: rowLimitArg(1000, 200),
  };
  const insights = async (account: Channel, path: string, level: string, a: { startDate: string; endDate: string; fields?: string[]; timeIncrement?: number | string; breakdowns?: string[]; rowLimit?: number }) => {
    checkRange(a);
    const names = level === 'account' ? [] : level === 'campaign' ? ['campaign_id', 'campaign_name'] : level === 'adset' ? ['campaign_name', 'adset_id', 'adset_name'] : ['campaign_name', 'adset_name', 'ad_id', 'ad_name'];
    const rows = await list(
      account,
      `${path}/insights`,
      {
        level,
        fields: [...new Set([...names, ...(a.fields ?? INSIGHTS)])].join(','),
        time_range: JSON.stringify({ since: a.startDate, until: a.endDate }),
        time_increment: a.timeIncrement ?? 'all_days',
        breakdowns: a.breakdowns?.join(','),
        // The same rules for counting results as in Ads Manager.
        use_unified_attribution_setting: true,
      },
      a.rowLimit ?? 200,
    );
    return ok({
      adAccountId: account.id,
      currency: account.data['currency'],
      timeZone: account.data['timeZone'],
      startDate: a.startDate,
      endDate: a.endDate,
      count: rows.length,
      rows: rows.map((r) => numbers(r)),
      ...(rows.length === 0 ? { note: 'Nothing was delivered in this period.' } : {}),
    });
  };
  const INSIGHT_NOTE = 'Amounts are money in the account currency. actions is a list of {action_type, value}, e.g. link_click, landing_page_view, lead, purchase; the same result can appear under several names, so never add them up. Meta keeps 37 months.';

  tool(
    'meta_ad_account_insights',
    {
      title: 'Meta ads results',
      description: `Results of an ad account between two dates (both included, in the time zone of the account). level: "account" (default) gives totals, "campaign", "adset" or "ad" one row each. ${INSIGHT_NOTE}`,
      inputSchema: { ...base, ...insightArgs, level: z.enum(['account', 'campaign', 'adset', 'ad']).optional() },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      return insights(account, `act_${account.id}`, a.level ?? 'account', a);
    },
  );

  tool(
    'meta_campaign_insights',
    {
      title: 'Results of one Meta campaign',
      description: `Results of one campaign; level "adset" or "ad" splits it up. ${INSIGHT_NOTE}`,
      inputSchema: { ...base, campaignId: objectId('campaign'), ...insightArgs, level: z.enum(['campaign', 'adset', 'ad']).optional() },
      annotations: READ,
    },
    async (a) => insights((await accountOf(a, a.campaignId, ['name'])).account, a.campaignId, a.level ?? 'campaign', a),
  );

  tool(
    'meta_ads_search_targeting',
    {
      title: 'Find targeting ids',
      description: 'Ids for the targeting of an ad set: type "interest" (→ interests [{id, name}]), "place" (cities, regions; → geo_locations.cities [{key, radius, distance_unit}] or regions [{key}]). Countries are just their two-letter codes in geo_locations.countries.',
      inputSchema: { ...base, type: z.enum(['interest', 'place']), query: z.string().min(1).max(100), limit: z.number().int().min(1).max(50).optional().describe('Default 20.') },
      annotations: READ,
    },
    async (a) => {
      const { data = [] } = await read(accountFor(a), 'search', { type: a.type === 'interest' ? 'adinterest' : 'adgeolocation', q: a.query, limit: a.limit ?? 20 });
      return ok({
        count: data.length,
        results: data.map((r: any) =>
          a.type === 'interest'
            ? { id: str(r.id), name: str(r.name), path: r.path ?? [], audienceFrom: num(r.audience_size_lower_bound), audienceTo: num(r.audience_size_upper_bound) }
            : { key: str(r.key), name: str(r.name), type: str(r.type), region: str(r.region), country: str(r.country_code) },
        ),
      });
    },
  );

  // ---------- Creating. Everything starts paused. ----------

  /** Creates something in an ad account and says what it is called there. */
  const create = async (account: Channel, edge: string, what: string, params: Record<string, unknown>) => {
    const made = await withLogin(ctx, account, (t) => ctx.graph.post<any>(`act_${account.id}/${edge}`, toGraph(params), t, { timeoutMs: 90_000 }));
    audit(account, `create_${what}`, { id: made.id, name: params['name'] });
    return ok({ created: true, adAccountId: account.id, id: String(made.id), ...(edge === 'adcreatives' ? {} : { status: 'PAUSED' }), url: account.url });
  };
  const paused = (params: Record<string, unknown>): Record<string, unknown> => {
    if (params['status'] !== undefined && params['status'] !== 'PAUSED') {
      throw new ToolError('starts_paused', 'Tern creates campaigns, ad sets and ads with status PAUSED. Turn them on with meta_update_campaign, meta_update_adset or meta_update_ad after the user checked them.');
    }
    return { ...params, status: 'PAUSED' };
  };
  const need = (params: Record<string, unknown>, ...names: string[]) => {
    const missing = names.filter((n) => params[n] === undefined);
    if (missing.length > 0) throw new ToolError('invalid_argument', `params needs ${missing.join(', ')}.`);
  };

  tool(
    'meta_create_campaign',
    {
      title: 'Create a Meta campaign (paused)',
      description: `Creates a campaign. ${PAUSED} params are those of the Marketing API: name, objective (OUTCOME_AWARENESS, OUTCOME_TRAFFIC, OUTCOME_ENGAGEMENT, OUTCOME_LEADS, OUTCOME_SALES, OUTCOME_APP_PROMOTION), special_ad_categories (required: ask the user whether the ads are about credit, jobs, housing, politics or gambling; otherwise []), and daily_budget or lifetime_budget here or in the ad sets, not both. ${BUDGET_NOTE}`,
      inputSchema: { ...base, params: paramsArg('Marketing API parameters of the campaign.') },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a campaign');
      need(a.params, 'name', 'objective', 'special_ad_categories');
      const params = paused(a.params);
      const ownBudget = params['daily_budget'] !== undefined || params['lifetime_budget'] !== undefined;
      // Meta asks for a decision when the budgets are in the ad sets.
      return create(account, 'campaigns', 'campaign', { ...(ownBudget ? {} : { is_adset_budget_sharing_enabled: false }), ...params });
    },
  );

  tool(
    'meta_create_adset',
    {
      title: 'Create a Meta ad set (paused)',
      description: `Creates an ad set: audience, places, budget and schedule. ${PAUSED} params: name, campaign_id, targeting ({geo_locations: {countries: ["DE"]}, age_min, age_max, interests, targeting_automation: {advantage_audience: 0 or 1}}), optimization_goal (e.g. LINK_CLICKS, LANDING_PAGE_VIEWS, REACH, THRUPLAY, OFFSITE_CONVERSIONS, LEAD_GENERATION), billing_event (usually IMPRESSIONS), daily_budget or lifetime_budget with end_time unless the campaign has the budget, promoted_object where the goal needs one, and dsa_beneficiary and dsa_payor for ads shown in the EU (who the ad is for and who pays: ask the user). ${BUDGET_NOTE}`,
      inputSchema: { ...base, params: paramsArg('Marketing API parameters of the ad set.') },
      annotations: WRITE,
    },
    async (a) => {
      need(a.params, 'name', 'campaign_id', 'targeting', 'optimization_goal', 'billing_event');
      const { account } = await accountOf(a, objectId('campaign').parse(String(a.params['campaign_id'])), ['name']);
      kit.requireOwner(account.workspaceId, 'Creating an ad set');
      const targeting = a.params['targeting'] as Record<string, any>;
      // Meta refuses ad sets that leave this open. 0 keeps to the audience that was asked for.
      const automation = targeting?.['targeting_automation'] ?? { advantage_audience: 0 };
      return create(account, 'adsets', 'adset', { ...paused(a.params), targeting: { ...targeting, targeting_automation: automation } });
    },
  );

  /** Puts a photo of the library into the ad account. */
  const addImage = async (account: Channel, mediaId: string): Promise<string> => {
    const rec = readyMedia(ctx, account.workspaceId, mediaId);
    if (rec.kind !== 'image') throw new ToolError('invalid_argument', `Media ${mediaId} is a video; meta_create_video_creative takes those.`);
    const bytes = (await fsp.readFile(ctx.media.filePath(rec))).toString('base64');
    const { images = {} } = await withLogin(ctx, account, (t) => ctx.graph.post<any>(`act_${account.id}/adimages`, { bytes }, t, { retry: true, timeoutMs: 120_000 }));
    const hash = str(Object.values<any>(images)[0]?.hash);
    if (!hash) throw mediaRefused('Meta', 'photo', 'no reason given');
    return hash;
  };
  const creativeParams = (params: Record<string, unknown>, part: 'link_data' | 'video_data', extra: Record<string, unknown>) => {
    need(params, 'name', 'object_story_spec');
    const story = params['object_story_spec'] as Record<string, any>;
    if (!story?.['page_id']) throw new ToolError('invalid_argument', 'params.object_story_spec needs page_id, the Facebook Page that the ad appears under.');
    return { ...params, object_story_spec: { ...story, [part]: { ...story[part], ...extra } } };
  };
  const PAGE_NOTE = 'The page_id comes from meta_page_list; instagram_user_id shows the ad as that Instagram account.';

  tool(
    'meta_create_creative',
    {
      title: 'Create a Meta image ad creative',
      description: `Creates what an ad shows: a photo from the media library (mediaId) with text and link. Owners only. params: name, object_story_spec {page_id, instagram_user_id, link_data {link, message (main text), name (headline), description, call_to_action {type: "LEARN_MORE", value: {link}}}}. ${PAGE_NOTE} To advertise a post that is out already, give object_story_id ("pageId_postId") instead, or source_instagram_media_id with instagram_user_id. A creative shows nothing by itself; meta_create_ad uses it.`,
      inputSchema: { ...base, params: paramsArg('Marketing API parameters of the creative.'), mediaId: z.string().optional() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a creative');
      if (!a.params['object_story_spec']) {
        need(a.params, 'name');
        if (!a.params['object_story_id'] && !a.params['source_instagram_media_id']) need(a.params, 'object_story_spec');
        return create(account, 'adcreatives', 'creative', a.params);
      }
      const extra = a.mediaId ? { image_hash: await addImage(account, a.mediaId) } : {};
      return create(account, 'adcreatives', 'creative', creativeParams(a.params, 'link_data', extra));
    },
  );

  tool(
    'meta_create_video_creative',
    {
      title: 'Create a Meta video ad creative',
      description: `Creates a video creative: Tern copies the video (and the cover, coverMediaId) from the media library to the ad account and waits until Meta has processed it. Owners only. params: name, object_story_spec {page_id, instagram_user_id, video_data {message (main text), title (headline), link_description, call_to_action {type: "SHOP_NOW", value: {link}}}}. ${PAGE_NOTE} Without a cover Meta picks a frame.`,
      inputSchema: { ...base, params: paramsArg('Marketing API parameters of the creative.'), mediaId: z.string(), coverMediaId: z.string().optional() },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      kit.requireOwner(account.workspaceId, 'Creating a creative');
      creativeParams(a.params, 'video_data', {}); // Finds a mistake before the upload.
      const rec = readyMedia(ctx, account.workspaceId, a.mediaId);
      if (rec.kind !== 'video') throw new ToolError('invalid_argument', `Media ${a.mediaId} is a photo; meta_create_creative takes those.`);
      const cover = a.coverMediaId ? { image_hash: await addImage(account, a.coverMediaId) } : undefined;
      const video = await withLogin(ctx, account, async (token) => {
        const { id } = await ctx.graph.post<any>(`act_${account.id}/advideos`, { file_url: ctx.media.publishUrl(rec), name: rec.filename }, token, { timeoutMs: 300_000 });
        const done = await poll(ctx, async () => {
          const { status } = await ctx.graph.get<any>(String(id), { fields: 'status' }, token);
          if (status?.video_status === 'error') throw mediaRefused('Meta', 'video', str(status.processing_phase?.errors?.[0]?.message) ?? 'no reason given');
          return status?.video_status === 'ready' ? true : undefined;
        });
        if (!done) throw stillProcessing(ctx, 'Meta', 'video');
        if (cover) return { id: String(id), ...cover };
        const { data = [] } = await ctx.graph.get<any>(`${id}/thumbnails`, { fields: 'uri,is_preferred' }, token);
        const frame = str((data.find((x: any) => x.is_preferred) ?? data[0])?.uri);
        if (!frame) throw new ToolError('cover_needed', 'Meta made no preview picture for this video. Pass coverMediaId.');
        return { id: String(id), image_url: frame };
      });
      const { id, ...picture } = video;
      return create(account, 'adcreatives', 'creative', creativeParams(a.params, 'video_data', { video_id: id, ...picture }));
    },
  );

  tool(
    'meta_create_ad',
    {
      title: 'Create a Meta ad (paused)',
      description: `Puts a creative into an ad set. ${PAUSED} Meta reviews it before it can run. params: name, adset_id, creative {creative_id}.`,
      inputSchema: { ...base, params: paramsArg('Marketing API parameters of the ad.') },
      annotations: WRITE,
    },
    async (a) => {
      need(a.params, 'name', 'adset_id', 'creative');
      const { account } = await accountOf(a, objectId('ad set').parse(String(a.params['adset_id'])), ['name']);
      kit.requireOwner(account.workspaceId, 'Creating an ad');
      return create(account, 'ads', 'ad', paused(a.params));
    },
  );

  // ---------- Changing ----------

  const updateTool = (what: 'campaign' | 'adset' | 'ad' | 'creative', label: string, fields: string[], help: string) => {
    const key = `${what}Id`;
    tool(
      `meta_update_${what}`,
      {
        title: `Change a Meta ${label}`,
        description: `Changes the given params of a ${label} and leaves the rest. ${help} ${CHANGES} Without confirm: true the answer shows the current values, so you can tell the user.`,
        inputSchema: { ...base, [key]: objectId(label), params: paramsArg(`Marketing API parameters to change.`), confirm: confirmArg } as any,
        annotations: DESTRUCTIVE,
      },
      async (a: any) => {
        const { account, now } = await accountOf(a, a[key], fields);
        const params: Record<string, unknown> = a.params;
        const current = toRow(account, now, fields);
        const change = toRow(account, params, Object.keys(params));
        const off = Object.keys(params).length === 1 && params['status'] === 'PAUSED';
        permitChange(kit, account, { what: `Changing the ${label} "${now.name}"`, confirm: a.confirm, off, current, change });
        const answer = await withLogin(ctx, account, (t) => ctx.graph.post<any>(a[key], toGraph(params), t));
        audit(account, `update_${what}`, { id: a[key], params });
        return ok({ updated: answer.success !== false, adAccountId: account.id, id: a[key], before: current, changed: change });
      },
    );
  };
  updateTool('campaign', 'campaign', CAMPAIGN, `e.g. name, status (ACTIVE, PAUSED, ARCHIVED, DELETED), daily_budget, stop_time. ${BUDGET_NOTE}`);
  updateTool('adset', 'ad set', ADSET, `e.g. name, status (ACTIVE, PAUSED, ARCHIVED, DELETED), daily_budget, end_time, targeting (replaces all of it). ${BUDGET_NOTE}`);
  updateTool('ad', 'ad', AD, 'e.g. name, status (ACTIVE, PAUSED, ARCHIVED, DELETED), creative {creative_id}; a new creative goes through review again.');
  updateTool('creative', 'creative', CREATIVE, 'Meta lets only name and status (ACTIVE, DELETED) change; for other texts or pictures create a new creative.');
}

// ---------- Ad Library ----------

const LIBRARY = 'https://www.facebook.com/ads/library/';
const LIBRARY_FIELDS =
  'id,page_id,page_name,ad_creation_time,ad_creative_bodies,ad_creative_link_titles,ad_creative_link_captions,ad_creative_link_descriptions,ad_delivery_start_time,ad_delivery_stop_time,publisher_platforms,languages,eu_total_reach';

/** Public ads of anybody, for research. Any Meta login of the workspace will do. */
export function registerAdLibraryTools({ ctx, tool, workspaceFor }: Kit): void {
  const search = async (workspaceId: string | undefined, country: string, by: { q?: string; pageId?: string }, limit: number, active: boolean) => {
    const wsId = workspaceFor(workspaceId);
    const link = new URL(LIBRARY);
    const shown: Record<string, string> = { active_status: active ? 'active' : 'all', ad_type: 'all', country, ...(by.pageId ? { view_all_page_id: by.pageId, search_type: 'page' } : { q: by.q!, search_type: 'keyword_unordered' }) };
    for (const [k, v] of Object.entries(shown)) link.searchParams.set(k, v);
    const libraryUrl = link.toString();
    const disabled = (why: string) => new ToolError('ad_library_disabled', `Meta's Ad Library can't be read from here (${why.replace(/\.$/, '')}). The user can open libraryUrl in the browser.`, { libraryUrl });
    const ads = listChannels(ctx.db, wsId, 'meta_ads')[0];
    const instagram = listConnections(ctx.db, wsId).find((c) => c.status === 'connected');
    const params: GraphParams = {
      ad_reached_countries: JSON.stringify([country]),
      ad_type: 'ALL',
      ad_active_status: active ? 'ACTIVE' : 'ALL',
      ...(by.pageId ? { search_page_ids: JSON.stringify([by.pageId]) } : { search_terms: by.q, search_type: 'KEYWORD_UNORDERED' }),
      fields: LIBRARY_FIELDS,
      limit: Math.min(limit, 100),
    };
    const ask = (token: string) => ctx.graph.paginate<any>('ads_archive', params, token, limit);
    if (!ads && !instagram) throw disabled('no Meta account is connected');
    try {
      return { libraryUrl, ads: ads ? await withLogin(ctx, ads, ask) : await ask(ctx.keys.decrypt(instagram!.userTokenEnc)) };
    } catch (err) {
      // Meta opens the library's API only to people who confirmed their identity, and says so in several ways.
      if (err instanceof MetaApiError && !err.isRateLimit && !err.transient) throw disabled(err.userMessage ?? err.message);
      throw err;
    }
  };
  const toAd = (x: any) => ({
    adId: String(x.id),
    pageId: str(x.page_id),
    pageName: str(x.page_name),
    texts: x.ad_creative_bodies ?? [],
    titles: x.ad_creative_link_titles ?? [],
    descriptions: x.ad_creative_link_descriptions ?? [],
    linkCaptions: x.ad_creative_link_captions ?? [],
    startedAt: str(x.ad_delivery_start_time),
    stoppedAt: str(x.ad_delivery_stop_time),
    platforms: x.publisher_platforms ?? [],
    languages: x.languages ?? [],
    euTotalReach: num(x.eu_total_reach),
    url: `${LIBRARY}?id=${x.id}`,
  });
  const base = { workspaceId: workspaceIdArg, country: z.string().regex(/^[A-Z]{2}$/, 'must be a two-letter country code such as DE') };
  const NOTE = 'Meta shows all ads that ran in the EU and the UK, and elsewhere only those about politics and social issues. If it fails with ad_library_disabled, give the user libraryUrl.';
  const activeArg = z.boolean().optional().describe('false includes ads that have ended. Default true.');

  tool(
    'ad_library_find_advertisers',
    {
      title: 'Find advertisers in the Ad Library',
      description: `Facebook Pages with public ads that match a name or word: pageId, pageName, ads found. Use the pageId with ad_library_list_ads. ${NOTE}`,
      inputSchema: { ...base, query: z.string().min(1).max(100) },
      annotations: READ,
    },
    async (a) => {
      const { ads, libraryUrl } = await search(a.workspaceId, a.country, { q: a.query }, 200, false);
      const pages = new Map<string, { pageId: string; pageName: string | null; adsFound: number }>();
      for (const x of ads) {
        const p = pages.get(String(x.page_id)) ?? { pageId: String(x.page_id), pageName: str(x.page_name), adsFound: 0 };
        p.adsFound++;
        pages.set(p.pageId, p);
      }
      // A Page with the name that was asked for comes before others that only mention it.
      const named = (p: { pageName: string | null }) => (p.pageName?.toLowerCase().includes(a.query.toLowerCase()) ? 1 : 0);
      const advertisers = [...pages.values()].sort((x, y) => named(y) - named(x) || y.adsFound - x.adsFound).slice(0, 25);
      return ok({ country: a.country, count: advertisers.length, advertisers, libraryUrl });
    },
  );

  tool(
    'ad_library_list_ads',
    {
      title: "List an advertiser's ads",
      description: `Public ads of one Facebook Page: texts, titles, start date, platforms, languages, euTotalReach, url. That an ad has been running for long is a hint that it works, not proof. Never copy the wording. ${NOTE}`,
      inputSchema: { ...base, pageId: objectId('Page'), limit: z.number().int().min(1).max(200).optional().describe('Default 30.'), activeOnly: activeArg },
      annotations: READ,
    },
    async (a) => {
      const { ads, libraryUrl } = await search(a.workspaceId, a.country, { pageId: a.pageId }, a.limit ?? 30, a.activeOnly !== false);
      return ok({ pageId: a.pageId, country: a.country, count: ads.length, ads: ads.map(toAd), libraryUrl });
    },
  );

  tool(
    'ad_library_search',
    {
      title: 'Search the Ad Library',
      description: `Public ads that contain the words, of any advertiser. ${NOTE}`,
      inputSchema: { ...base, query: z.string().min(1).max(100), limit: z.number().int().min(1).max(200).optional().describe('Default 30.'), activeOnly: activeArg },
      annotations: READ,
    },
    async (a) => {
      const { ads, libraryUrl } = await search(a.workspaceId, a.country, { q: a.query }, a.limit ?? 30, a.activeOnly !== false);
      return ok({ query: a.query, country: a.country, count: ads.length, ads: ads.map(toAd), libraryUrl });
    },
  );
}

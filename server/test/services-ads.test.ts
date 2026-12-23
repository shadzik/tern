/** Meta Ads with the Ad Library, LinkedIn Ads, X Ads and ChatGPT Ads. */
import { describe, expect, it } from 'vitest';
import { connected, good, json } from './services.js';
import type { Handler, MetaCall } from './support.js';

const PERIOD = { startDate: '2026-12-01', endDate: '2026-12-07' };

describe('Meta Ads', () => {
  const metaError = (error: Record<string, unknown>, status = 400) => json({ error }, status);
  /** One campaign, ad set, ad and creative in the connected ad account, and one campaign in somebody else's. */
  const meta: Handler = ({ method, path, params }: MetaCall) => {
    if (params['access_token'] !== 'tok-meta_ads') return undefined;
    if (method === 'GET' && path === '700') return json({ account_id: '666', name: 'Of somebody else' });
    if (method === 'GET' && path === '404') return metaError({ code: 100, error_subcode: 33, message: "Object with ID '404' does not exist" });
    if (method === 'GET' && /^\d+$/.test(path) && params['fields']?.startsWith('account_id')) return json({ account_id: '555', id: path, name: 'Shoes', status: 'ACTIVE', daily_budget: '2000' });
    if (method === 'POST' && /^\d+$/.test(path)) return json({ success: true });
    if (method === 'POST' && path === 'act_555/adimages') return json({ images: { bytes: { hash: 'HASH' } } });
    if (method === 'POST' && path === 'act_555/advideos') return json({ id: '888' });
    if (path === '888') return json({ status: { video_status: 'ready' } });
    if (path === '888/thumbnails') return json({ data: [{ uri: 'https://cdn.example/1.jpg' }, { uri: 'https://cdn.example/2.jpg', is_preferred: true }] });
    if (method === 'POST') return json({ id: '901' });
    if (path === 'act_555/campaigns') return json({ data: [{ id: '11', name: 'Shoes', status: 'ACTIVE', daily_budget: '2050' }] });
    if (path.endsWith('/adsets')) return json({ data: [{ id: '21', name: 'Vienna', bid_amount: '150', targeting: { geo_locations: { countries: ['AT'] } } }] });
    if (path.endsWith('/insights')) return json({ data: [{ campaign_id: '11', campaign_name: '2026', spend: '12.50', impressions: '1000', actions: [{ action_type: 'link_click', value: '30' }] }] });
    if (path === 'search') return json({ data: [{ id: '6003', name: 'Tennis', path: ['Sports'], audience_size_lower_bound: 5, audience_size_upper_bound: 9 }] });
    return undefined;
  };
  const start = (override: Handler = meta) => connected(['meta_ads'], {}, { meta: override });
  const posts = (s: Awaited<ReturnType<typeof start>>) => s.t.meta.state.calls.filter((c) => c.method === 'POST');

  it('shows budgets as money and results as numbers', async () => {
    const { call, t } = await start();
    expect(good(await call('meta_list_ad_accounts')).adAccounts).toMatchObject([{ adAccountId: '555', currency: 'EUR', budgetUnitsPerCurrencyUnit: 100 }]);
    expect(good(await call('meta_list_campaigns', { status: ['ACTIVE'] })).campaigns).toEqual([{ id: '11', name: 'Shoes', status: 'ACTIVE', dailyBudget: 20.5 }]);
    expect(t.meta.state.calls.at(-1)!.params['effective_status']).toBe('["ACTIVE"]');
    expect(good(await call('meta_list_adsets', { adAccountId: 'act_555', campaignId: '11' })).adsets[0]).toMatchObject({ bidAmount: 1.5 });
    expect(t.meta.state.calls.at(-1)!.path).toBe('11/adsets');
    const r = good(await call('meta_ad_account_insights', { ...PERIOD, level: 'campaign', breakdowns: ['age'] }));
    // A campaign that is called 2026 keeps its name.
    expect(r.rows).toEqual([{ campaign_id: '11', campaign_name: '2026', spend: 12.5, impressions: 1000, actions: [{ action_type: 'link_click', value: 30 }] }]);
    expect(t.meta.state.calls.at(-1)!.params).toMatchObject({ level: 'campaign', time_range: '{"since":"2026-12-01","until":"2026-12-07"}', time_increment: 'all_days', breakdowns: 'age', use_unified_attribution_setting: 'true' });
    good(await call('meta_campaign_insights', { ...PERIOD, campaignId: '11', timeIncrement: 1 }));
    expect(t.meta.state.calls.at(-1)).toMatchObject({ path: '11/insights', params: { time_increment: '1' } });
    expect(good(await call('meta_ads_search_targeting', { type: 'interest', query: 'tennis' })).results[0]).toMatchObject({ id: '6003', name: 'Tennis' });
  });

  it('creates everything paused, and asks Meta to keep to the audience', async () => {
    const s = await start();
    const { call } = s;
    expect(good(await call('meta_create_campaign', { params: { name: 'A', objective: 'OUTCOME_TRAFFIC', special_ad_categories: [] } }))).toMatchObject({ id: '901', status: 'PAUSED' });
    expect(posts(s).at(-1)).toMatchObject({ path: 'act_555/campaigns', params: { status: 'PAUSED', special_ad_categories: '[]', is_adset_budget_sharing_enabled: 'false' } });
    expect((await call('meta_create_campaign', { params: { name: 'A', objective: 'OUTCOME_TRAFFIC', special_ad_categories: [], status: 'ACTIVE' } })).error).toBe('starts_paused');
    expect((await call('meta_create_campaign', { params: { name: 'A' } })).error).toBe('invalid_argument');
    await expect(call('meta_create_campaign', { params: { name: 'A', access_token: 'x' } })).rejects.toThrow();
    const adset = { name: 'B', campaign_id: '11', targeting: { geo_locations: { countries: ['AT'] } }, optimization_goal: 'LINK_CLICKS', billing_event: 'IMPRESSIONS', daily_budget: 1000 };
    good(await call('meta_create_adset', { params: adset }));
    expect(JSON.parse(posts(s).at(-1)!.params['targeting']!)).toEqual({ geo_locations: { countries: ['AT'] }, targeting_automation: { advantage_audience: 0 } });
    expect((await call('meta_create_adset', { params: { ...adset, campaign_id: '700' } })).error).toBe('not_found');
    good(await call('meta_create_ad', { params: { name: 'C', adset_id: '21', creative: { creative_id: '5' } } }));
    expect(posts(s).at(-1)).toMatchObject({ path: 'act_555/ads', params: { status: 'PAUSED', creative: '{"creative_id":"5"}' } });
  });

  it('puts photos and videos of the library into creatives', async () => {
    const s = await start();
    const { call, t } = s;
    const [image, { rec }] = [await t.image(), await t.video()];
    const story = { page_id: '1', link_data: { link: 'https://shop.example', message: 'Hi' } };
    good(await call('meta_create_creative', { params: { name: 'P', object_story_spec: story }, mediaId: image.id }));
    expect(JSON.parse(posts(s).at(-1)!.params['object_story_spec']!)).toEqual({ page_id: '1', link_data: { ...story.link_data, image_hash: 'HASH' } });
    good(await call('meta_create_video_creative', { params: { name: 'V', object_story_spec: { page_id: '1', video_data: { message: 'Hi' } } }, mediaId: rec.id }));
    expect(JSON.parse(posts(s).at(-1)!.params['object_story_spec']!)).toEqual({ page_id: '1', video_data: { message: 'Hi', video_id: '888', image_url: 'https://cdn.example/2.jpg' } });
    expect(posts(s).find((c) => c.path === 'act_555/advideos')!.params['file_url']).toContain(t.base);
    good(await call('meta_create_creative', { params: { name: 'Post', object_story_id: '1_2' } }));
    expect((await call('meta_create_creative', { params: { name: 'P', object_story_spec: { link_data: {} } } })).error).toBe('invalid_argument');
    expect((await call('meta_create_video_creative', { params: { name: 'V', object_story_spec: { page_id: '1' } }, mediaId: image.id })).error).toBe('invalid_argument');
  });

  it('changes only what is in the ad accounts of the workspace, after a yes', async () => {
    const s = await start();
    const { call } = s;
    expect(await call('meta_update_campaign', { campaignId: '11', params: { daily_budget: 5000 } })).toMatchObject({ error: 'confirmation_required', current: { dailyBudget: 20 }, change: { dailyBudget: 50 }, currency: 'EUR' });
    expect((await call('meta_update_campaign', { campaignId: '700', params: { status: 'PAUSED' } })).error).toBe('not_found');
    expect((await call('meta_update_ad', { adId: '404', params: { status: 'PAUSED' } })).error).toBe('not_found');
    expect(posts(s)).toHaveLength(0);
    good(await call('meta_update_adset', { adsetId: '21', params: { status: 'PAUSED' } }));
    expect((await call('meta_update_adset', { adsetId: '21', params: { status: 'ACTIVE' } })).error).toBe('confirmation_required');
    good(await call('meta_update_campaign', { campaignId: '11', params: { daily_budget: 5000 }, confirm: true }));
    expect(posts(s).map((c) => [c.path, c.params['status'] ?? c.params['daily_budget']])).toEqual([['21', 'PAUSED'], ['11', '5000']]);
  });

  it('reads the Ad Library, and gives its address when Meta says no', async () => {
    const ad = (page: string, name: string) => ({ id: `9${page}`, page_id: page, page_name: name, ad_creative_bodies: ['Buy now'], ad_delivery_start_time: '2026-11-01', eu_total_reach: 1200 });
    const s = await connected(['meta_ads'], {}, { meta: ({ path }) => (path === 'ads_archive' ? json({ data: [ad('1', 'A shoe blog'), ad('1', 'A shoe blog'), ad('2', 'Tennis Shoes')] }) : undefined) });
    expect(good(await s.call('ad_library_find_advertisers', { query: 'tennis', country: 'AT' })).advertisers.map((a: any) => [a.pageId, a.adsFound])).toEqual([['2', 1], ['1', 2]]);
    const r = good(await s.call('ad_library_list_ads', { pageId: '2', country: 'AT' }));
    expect(r.ads[0]).toMatchObject({ pageId: '1', texts: ['Buy now'], euTotalReach: 1200, url: 'https://www.facebook.com/ads/library/?id=91' });
    expect(s.t.meta.state.calls.at(-1)!.params).toMatchObject({ search_page_ids: '["2"]', ad_active_status: 'ACTIVE', ad_reached_countries: '["AT"]' });
    s.t.meta.state.override = () => metaError({ code: 10, error_subcode: 2332002, message: 'Application does not have permission for this action' }, 400);
    const no = await s.call('ad_library_search', { query: 'tennis shoes', country: 'AT' });
    expect(no).toMatchObject({ error: 'ad_library_disabled', libraryUrl: expect.stringContaining('q=tennis+shoes') });
  });
});

describe('LinkedIn Ads', () => {
  const API = 'api.linkedin.com/rest/adAccounts/512';
  const group = { id: 61, name: 'Hiring', status: 'ACTIVE', servingStatuses: ['RUNNABLE'], objectiveType: 'WEBSITE_VISIT', totalBudget: { amount: '500', currencyCode: 'EUR' }, runSchedule: { start: 1_764_547_200_000 } };
  const set = {
    id: 71, name: 'Vienna', status: 'PAUSED', campaignGroup: 'urn:li:sponsoredCampaignGroup:61', type: 'SPONSORED_UPDATES', dailyBudget: { amount: '20', currencyCode: 'EUR' }, optimizationTargetType: 'MAX_CLICK', runSchedule: { start: 1_764_547_200_000 },
    targetingCriteria: { include: { and: [{ or: { 'urn:li:adTargetingFacet:locations': ['urn:li:geo:1'] } }] }, exclude: { or: { 'urn:li:adTargetingFacet:employers': ['urn:li:organization:9'] } } },
  };
  const created = (id: string) => () => new Response(null, { status: 201, headers: { 'x-restli-id': id } });

  it('reads results and lists in the words of Campaign Manager', async () => {
    const { call, last, calls } = await connected(['linkedin_ads'], {
      'GET api.linkedin.com/rest/adAnalytics': { elements: [{ impressions: 1000, clicks: 10, costInLocalCurrency: '25.5', oneClickLeads: 2, pivotValues: ['urn:li:sponsoredCampaignGroup:61'] }] },
      [`GET ${API}/adCampaignGroups`]: (c: any) => (c.query.q === 'search' ? { elements: [group], metadata: {} } : { results: { 61: group } }),
      [`GET ${API}/adCampaigns`]: { elements: [set], metadata: {} },
      'GET api.linkedin.com/rest/adTargetingEntities': { elements: [{ urn: 'urn:li:geo:1', name: 'Vienna, Austria' }] },
    });
    const r = good(await call('linkedin_ads_campaign_performance', PERIOD));
    expect(r.rows).toMatchObject([{ id: '61', name: 'Hiring', impressions: 1000, clicks: 10, cost: 25.5, leads: 2, ctr: 0.01, cpc: 2.55 }]);
    expect(calls[0]!.url.search).toContain('dateRange=(start:(year:2026,month:12,day:1),end:(year:2026,month:12,day:7))&accounts=List(urn%3Ali%3AsponsoredAccount%3A512)');
    expect(calls[0]!.headers.get('linkedin-version')).toBe('202611');
    expect(good(await call('linkedin_ads_list_campaigns')).campaigns).toEqual([{ campaignId: '61', name: 'Hiring', status: 'ACTIVE', serving: ['RUNNABLE'], objective: 'WEBSITE_VISIT', totalBudget: 500, start: '2025-12-01T00:00:00.000Z', end: null }]);
    expect(last().url.search).toContain('search=(status:(values:List(ACTIVE,PAUSED,DRAFT)))');
    const { adSets } = good(await call('linkedin_ads_list_ad_sets', { campaignId: '61' }));
    expect(last().url.search).toContain('campaignGroup:(values:List(urn%3Ali%3AsponsoredCampaignGroup%3A61))');
    expect(adSets[0]).toMatchObject({ adSetId: '71', campaignId: '61', dailyBudget: 20, include: [{ facet: 'locations', urns: ['urn:li:geo:1'] }], exclude: [{ facet: 'employers', urns: ['urn:li:organization:9'] }] });
    expect(good(await call('linkedin_ads_search_targeting', { facet: 'locations', query: 'Vienna' })).values).toEqual([{ urn: 'urn:li:geo:1', name: 'Vienna, Austria' }]);
    expect((await call('linkedin_ads_search_targeting', { facet: 'locations' })).error).toBe('invalid_argument');
  });

  it('creates drafts', async () => {
    const { call, last } = await connected(['linkedin_ads'], { [`POST ${API}/adCampaignGroups`]: created('61'), [`POST ${API}/adCampaigns`]: created('71') });
    expect(good(await call('linkedin_ads_create_campaign', { name: 'Hiring', objective: 'WEBSITE_VISIT', totalBudget: 500, start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' }))).toMatchObject({ campaignId: '61', status: 'DRAFT' });
    expect(last().json).toEqual({ account: 'urn:li:sponsoredAccount:512', name: 'Hiring', status: 'DRAFT', objectiveType: 'WEBSITE_VISIT', runSchedule: { start: Date.UTC(2027, 0, 1), end: Date.UTC(2027, 1, 1) }, totalBudget: { amount: '500', currencyCode: 'EUR' } });
    const base = { campaignId: '61', name: 'Vienna', objective: 'WEBSITE_VISIT', language: 'de_DE', notPolitical: true, include: [{ facet: 'locations', urns: ['urn:li:geo:1'] }] };
    expect(good(await call('linkedin_ads_create_ad_set', { ...base, dailyBudget: 20 }))).toMatchObject({ adSetId: '71', status: 'DRAFT' });
    expect(last().json).toMatchObject({ status: 'DRAFT', costType: 'CPM', optimizationTargetType: 'MAX_CLICK', locale: { country: 'DE', language: 'de' }, politicalIntent: 'NOT_POLITICAL', offsiteDeliveryEnabled: false, associatedEntity: 'urn:li:organization:55' });
    expect(last().json.targetingCriteria.include.and).toEqual([{ or: { 'urn:li:adTargetingFacet:locations': ['urn:li:geo:1'] } }, { or: { 'urn:li:adTargetingFacet:interfaceLocales': ['urn:li:locale:de_DE'] } }]);
    good(await call('linkedin_ads_create_ad_set', { ...base, dailyBudget: 20, bidding: 'manual', maxBid: 2.5 }));
    expect(last().json).toMatchObject({ costType: 'CPC', optimizationTargetType: 'NONE', unitCost: { amount: '2.5', currencyCode: 'EUR' } });
    for (const wrong of [{}, { totalBudget: 5 }, { dailyBudget: 5, maxBid: 1 }, { dailyBudget: 5, include: [{ facet: 'skills', urns: ['urn:li:skill:1'] }] }]) {
      expect((await call('linkedin_ads_create_ad_set', { ...base, ...wrong })).error).toBe('invalid_argument');
    }
  });

  it('changes only what was given and keeps the start of a schedule', async () => {
    const { call, last, calls } = await connected(['linkedin_ads'], { [`GET ${API}/adCampaignGroups/61`]: group, [`GET ${API}/adCampaigns/71`]: set, [`POST ${API}/adCampaignGroups/61`]: () => new Response(null, { status: 204 }), [`POST ${API}/adCampaigns/71`]: () => new Response(null, { status: 204 }) });
    good(await call('linkedin_ads_update_campaign', { campaignId: '61', end: '2027-02-01T00:00:00Z', confirm: true }));
    expect(last().json).toEqual({ patch: { $set: { runSchedule: { start: 1_764_547_200_000, end: Date.UTC(2027, 1, 1) } } } });
    expect(last().headers.get('x-restli-method')).toBe('PARTIAL_UPDATE');
    expect(await call('linkedin_ads_update_ad_set', { adSetId: '71', status: 'ACTIVE' })).toMatchObject({ error: 'confirmation_required', current: { status: 'PAUSED', dailyBudget: 20 }, change: { status: 'ACTIVE' } });
    good(await call('linkedin_ads_update_ad_set', { adSetId: '71', status: 'PAUSED' }));
    // This ad set bids by itself, so a price would silently do nothing.
    const before = calls.filter((c) => c.method === 'POST').length;
    expect((await call('linkedin_ads_update_ad_set', { adSetId: '71', maxBid: 3, confirm: true })).error).toBe('invalid_argument');
    expect((await call('linkedin_ads_update_ad_set', { adSetId: '71', exclude: [], confirm: true })).error).toBe('invalid_argument');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(before);
  });
});

describe('X Ads', () => {
  const API = 'ads-api.x.com/12/accounts/18ce';
  const STATS = 'ads-api.x.com/12/stats/accounts/18ce';
  const campaign = { id: 'c1', name: 'Launch', entity_status: 'ACTIVE', servable: true, currency: 'EUR', daily_budget_amount_local_micro: 20_000_000, funding_instrument_id: 'f1' };

  it('adds up weeks from midnight to midnight where the account is', async () => {
    const { call, calls } = await connected(['x_ads'], {
      [`GET ${API}/campaigns`]: { data: [campaign, { ...campaign, id: 'c2', name: 'Quiet' }] },
      [`GET ${STATS}`]: { data: [{ id: 'c1', id_data: [{ metrics: { impressions: [100, 50], engagements: [3, null], clicks: [2, 3], billed_charge_local_micro: [1_000_000, 500_000], conversion_purchases: { metric: [1, 0] } } }] }, { id: 'c2', id_data: [{ metrics: { impressions: null } }] }] },
    });
    const r = good(await call('x_ads_campaign_stats', { startDate: '2026-12-01', endDate: '2026-12-10' }));
    const weeks = calls.filter((c) => c.at === STATS);
    expect(weeks.map((c) => [c.query['start_time'], c.query['end_time']])).toEqual([['2026-12-01T05:00:00Z', '2026-12-08T05:00:00Z'], ['2026-12-08T05:00:00Z', '2026-12-11T05:00:00Z']]);
    expect(weeks[0]!.query).toMatchObject({ entity: 'CAMPAIGN', entity_ids: 'c1,c2', granularity: 'DAY', placement: 'ALL_ON_TWITTER' });
    expect(r.rows[0]).toMatchObject({ id: 'c1', name: 'Launch', impressions: 300, engagements: 6, clicks: 10, cost: 3, cpm: 10, cpc: 0.3, purchases: 2, engagementRate: 0.02, currency: 'EUR' });
    expect(r.rows[1]).toMatchObject({ id: 'c2', name: 'Quiet', impressions: 0, engagementRate: null });
    expect((await call('x_ads_campaign_stats', { startDate: '2026-01-01', endDate: '2026-12-10' })).error).toBe('invalid_argument');
  });

  it('has totals, reach, ways to pay and lists', async () => {
    const { call, last } = await connected(['x_ads'], {
      [`GET ${API}`]: { data: { name: 'X ads', business_name: 'Tennis GmbH', timezone: 'America/New_York', approval_status: 'ACCEPTED' } },
      [`GET ${API}/funding_instruments`]: { data: [{ id: 'f1', type: 'CREDIT_CARD', currency: 'EUR', entity_status: 'ACTIVE', able_to_fund: true }] },
      [`GET ${API}/campaigns`]: (c: any) => (c.query.cursor ? { data: [{ ...campaign, id: 'c2' }], next_cursor: null } : { data: [campaign], next_cursor: 'n' }),
      [`GET ${API}/line_items`]: { data: [{ id: 'l1', name: 'Group', campaign_id: 'c1', bid_amount_local_micro: 500_000 }] },
      [`GET ${STATS}`]: { data: [{ id: '18ce', id_data: [{ metrics: { impressions: [5], follows: [1] } }] }] },
      [`GET ${STATS}/reach/campaigns`]: { data: [{ id: 'c1', total_audience_reach: 900, average_frequency: 1.4 }] },
    });
    expect(good(await call('x_ads_account_profile')).businessName).toBe('Tennis GmbH');
    expect(good(await call('x_ads_list_funding_instruments')).fundingInstruments[0]).toMatchObject({ fundingInstrumentId: 'f1', usable: true });
    expect(good(await call('x_ads_list_campaigns')).campaigns.map((c: any) => c.campaignId)).toEqual(['c1', 'c2']);
    expect(good(await call('x_ads_list_line_items', { campaignId: 'c1' })).lineItems[0]).toMatchObject({ lineItemId: 'l1', bid: 0.5 });
    expect(last().query['campaign_ids']).toBe('c1');
    expect(good(await call('x_ads_account_stats', PERIOD)).totals).toMatchObject({ impressions: 5, follows: 1 });
    expect(good(await call('x_ads_campaign_reach', { campaignIds: ['c1'], ...PERIOD })).campaigns).toEqual([{ campaignId: 'c1', reach: 900, averageFrequency: 1.4 }]);
    expect((await call('x_ads_campaign_reach', { campaignIds: ['c1'], startDate: '2026-12-01', endDate: '2026-12-08' })).error).toBe('invalid_argument');
  });

  it('creates paused, and changes after a yes', async () => {
    const { call, last } = await connected(['x_ads'], {
      [`POST ${API}/campaigns`]: (c: any) => ({ data: { ...campaign, entity_status: c.query.entity_status } }),
      [`POST ${API}/line_items`]: (c: any) => ({ data: { id: 'l1', entity_status: c.query.entity_status } }),
      [`GET ${API}/campaigns/c1`]: { data: campaign },
      [`PUT ${API}/campaigns/c1`]: { data: campaign },
    });
    expect(good(await call('x_ads_create_campaign', { name: 'Launch', fundingInstrumentId: 'f1', dailyBudget: 20 }))).toMatchObject({ campaignId: 'c1', status: 'PAUSED' });
    expect(last().query).toEqual({ name: 'Launch', funding_instrument_id: 'f1', daily_budget_amount_local_micro: '20000000', entity_status: 'PAUSED' });
    const item = { campaignId: 'c1', name: 'Group', objective: 'WEBSITE_CLICKS', start: '2027-01-01T00:00:00+01:00', end: '2027-01-31T00:00:00Z' };
    good(await call('x_ads_create_line_item', { ...item, bidding: 'MAX', bid: 1.5 }));
    expect(last().query).toMatchObject({ entity_status: 'PAUSED', start_time: '2026-12-31T23:00:00Z', end_time: '2027-01-31T00:00:00Z', bid_strategy: 'MAX', bid_amount_local_micro: '1500000' });
    expect((await call('x_ads_create_line_item', { ...item, bid: 1 })).error).toBe('invalid_argument');
    expect(await call('x_ads_update_campaign', { campaignId: 'c1', dailyBudget: 40 })).toMatchObject({ error: 'confirmation_required', current: { dailyBudget: 20 }, change: { dailyBudget: 40 } });
    good(await call('x_ads_update_campaign', { campaignId: 'c1', status: 'PAUSED' }));
    expect([last().method, last().query]).toEqual(['PUT', { entity_status: 'PAUSED' }]);
  });
});

describe('ChatGPT Ads', () => {
  const API = 'api.ads.openai.com/v1';
  const campaign = { id: 'cmp_1', name: 'Coaches', status: 'active', bidding_type: 'clicks', budget: { daily_spend_limit_micros: 20_000_000 }, targeting: { locations: { countries: ['AT'], include: [] }, excluded_locations: { include: [{ id: 'g2', region_code: null }] }, platforms: { included: ['web'] } }, start_time: 1_764_547_200 };
  const ad = { id: 'ad_1', name: 'First', status: 'active', review: { status: 'approved' }, creative: { type: 'chat_card', title: 'Old', body: 'Text', price: '', target_url: 'https://shop.example', file_id: 'file_1', image_url: 'https://cdn.example/x' } };

  it('reads results, with conversions where they exist', async () => {
    const { call, calls, state } = await connected(['chatgpt_ads'], {
      [`GET ${API}/ad_account`]: { id: 'adacct_1', account_name: 'Chat ads', status: 'active', currency_code: 'EUR' },
      [`GET ${API}/campaigns`]: (c: any) => (c.query.after ? { data: [{ ...campaign, id: 'cmp_2' }], has_more: false } : { data: [campaign], has_more: true, last_id: 'cmp_1' }),
      [`GET ${API}/ad_account/insights`]: { data: [{ campaign_id: 'cmp_1', campaign_name: 'Coaches', impressions: 100, clicks: 5, spend: 2.5, ctr: 5, cpc: 0.5, cpm: 25 }] },
      [`POST ${API}/conversions/insights`]: { data: [{ entity_id: 'cmp_1', conversions: 2 }] },
      [`GET ${API}/geo_lookup/search`]: { results: [{ id: 'g1', canonical_name: 'Vienna, Austria', type: 'city', country_code: 'AT' }] },
    });
    expect(good(await call('chatgpt_ads_get_account'))).toMatchObject({ adAccountId: 'adacct_1', name: 'Chat ads' });
    expect(good(await call('chatgpt_ads_list_campaigns')).campaigns).toMatchObject([{ campaignId: 'cmp_1', dailyBudget: 20, countries: ['AT'] }, { campaignId: 'cmp_2' }]);
    expect(good(await call('chatgpt_ads_account_insights', { ...PERIOD, level: 'campaign' })).rows).toEqual([{ id: 'cmp_1', name: 'Coaches', impressions: 100, clicks: 5, cost: 2.5, ctr: 5, cpc: 0.5, cpm: 25, conversions: 2 }]);
    const asked = calls.find((c) => c.at.endsWith('/insights'))!.url.searchParams;
    expect(asked.getAll('time_ranges[]')).toEqual(['{"type":"date_range","since":"2026-12-01","until":"2026-12-07"}']);
    expect(asked.getAll('fields[]')).toContain('campaign.spend');
    state.answers[`POST ${API}/conversions/insights`] = () => json({ error: { message: 'No conversion source', type: 'invalid_request_error' } }, 400);
    expect(good(await call('chatgpt_ads_account_insights', { ...PERIOD, level: 'campaign' })).note).toContain('No conversion source');
    expect(good(await call('chatgpt_ads_search_locations', { query: 'Vienna' })).locations).toEqual([{ id: 'g1', name: 'Vienna, Austria', type: 'city', country: 'AT' }]);
  });

  it('creates everything paused', async () => {
    const { call, last, t } = await connected(['chatgpt_ads'], {
      [`POST ${API}/campaigns`]: (c: any) => ({ ...campaign, ...c.json }),
      [`POST ${API}/ad_groups`]: ({ json: { campaign_id: _, ...rest } }: any) => ({ id: 'grp_1', ...rest }),
      [`POST ${API}/upload`]: { file_id: 'file_9' },
      [`POST ${API}/ads`]: ({ json: { ad_group_id: _, ...rest } }: any) => ({ id: 'ad_1', ...rest }),
    });
    expect(good(await call('chatgpt_ads_create_campaign', { name: 'Coaches', objective: 'clicks', dailyBudget: 20, countries: ['AT'], locationIds: ['g1'], start: '2027-01-01T00:00:00Z' }))).toMatchObject({ status: 'paused', dailyBudget: 20 });
    expect(last().json).toEqual({ name: 'Coaches', status: 'paused', bidding_type: 'clicks', budget: { daily_spend_limit_micros: 20_000_000 }, targeting: { locations: { countries: ['AT'], include: [{ id: 'g1' }] } }, start_time: 1_798_761_600 });
    for (const wrong of [{ dailyBudget: 5 }, { countries: ['AT'] }, { countries: ['AT'], dailyBudget: 5, totalBudget: 5 }, { countries: ['AT'], dailyBudget: 5, objective: 'conversions' }]) {
      expect((await call('chatgpt_ads_create_campaign', { name: 'Coaches', objective: 'clicks', ...wrong })).error).toBe('invalid_argument');
    }
    const group = { campaignId: 'cmp_1', name: 'Beginners', contextHints: ['looking for a coach'] };
    good(await call('chatgpt_ads_create_ad_group', { ...group, bidding: 'max_impression_price', amount: 8 }));
    expect(last().json).toMatchObject({ status: 'paused', bidding_config: { billing_event_type: 'impression', strategy: 'fixed_bid', max_bid_micros: 8000 } });
    good(await call('chatgpt_ads_create_ad_group', { ...group, bidding: 'target_cpc', amount: 0.9 }));
    expect(last().json.bidding_config).toEqual({ billing_event_type: 'click', strategy: 'target_cpc', target_micros: 900_000 });
    expect((await call('chatgpt_ads_create_ad_group', { ...group, bidding: 'maximize_clicks', amount: 1 })).error).toBe('invalid_argument');
    const { fileId } = good(await call('chatgpt_ads_upload_image', { mediaId: (await t.image()).id }));
    expect(last().json.image_url).toContain(t.base);
    expect(good(await call('chatgpt_ads_create_ad', { adGroupId: 'grp_1', name: 'First', title: 'Book a coach', body: 'In Vienna', url: 'https://shop.example', fileId }))).toMatchObject({ adId: 'ad_1', status: 'paused' });
  });

  it('sends the rest along where OpenAI replaces the whole', async () => {
    const { call, last } = await connected(['chatgpt_ads'], { [`GET ${API}/campaigns/cmp_1`]: campaign, [`POST ${API}/campaigns/cmp_1`]: campaign, [`GET ${API}/ads/ad_1`]: ad, [`POST ${API}/ads/ad_1`]: ad });
    expect(await call('chatgpt_ads_update_campaign', { campaignId: 'cmp_1', dailyBudget: 40 })).toMatchObject({ error: 'confirmation_required', current: { dailyBudget: 20 }, change: { dailyBudget: 40 } });
    good(await call('chatgpt_ads_update_campaign', { campaignId: 'cmp_1', status: 'paused' }));
    expect(last().json).toEqual({ status: 'paused' });
    good(await call('chatgpt_ads_update_campaign', { campaignId: 'cmp_1', countries: ['DE'], confirm: true }));
    expect(last().json).toEqual({ targeting: { locations: { countries: ['DE'] }, excluded_locations: { include: [{ id: 'g2' }] }, platforms: { included: ['web'] } } });
    good(await call('chatgpt_ads_update_ad', { adId: 'ad_1', title: 'New', confirm: true }));
    expect(last().json).toEqual({ creative: { type: 'chat_card', title: 'New', body: 'Text', target_url: 'https://shop.example', file_id: 'file_1' } });
    expect((await call('chatgpt_ads_update_ad', { adId: 'ad_1', status: 'archived' })).error).toBe('confirmation_required');
  });
});

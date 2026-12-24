/** Connecting analytics, ads and websites: login pages, key forms, and who gets to see and do what afterwards. */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/tools.js';
import { listChannels, listNetworkConnections } from '../src/networks/store.js';
import { KEY_SERVICES, PROVIDERS, SERVICES, SOURCES, type KeyService, type ServiceId } from '../src/networks/types.js';
import { translation } from '../src/web/i18n/index.js';
import { GROUPS } from '../src/web/routes.js';
import { ACCOUNTS, connected, good, json, tokenOf, type Answers } from './services.js';
import type { Handler } from './support.js';

const GRANTED: Record<string, string> = {
  ga4: 'analytics.readonly analytics.edit', gsc: 'webmasters indexing', gtm: 'tagmanager.readonly', sheets: 'spreadsheets', google_ads: 'adwords',
};
const googleToken = (s: ServiceId) => ({ access_token: tokenOf(s), refresh_token: 'rt', expires_in: 3599, scope: ['openid', ...`userinfo.email ${GRANTED[s]}`.split(' ').map((x) => `https://www.googleapis.com/auth/${x}`)].join(' ') });
const WHO = { 'GET openidconnect.googleapis.com/v1/userinfo': { sub: 'g-77', email: 'eva@example.test' } };
const LI = 'GET api.linkedin.com/rest';
/** What the services say after a login: enough to find the accounts of services.ts, and some that must be left out. */
const FOUND: Partial<Record<ServiceId, Answers>> = {
  ga4: { ...WHO, 'GET analyticsadmin.googleapis.com/v1beta/accountSummaries': { accountSummaries: [{ displayName: 'Tennis GmbH', propertySummaries: [{ property: 'properties/4001', displayName: 'Shop' }] }] } },
  gsc: { ...WHO, 'GET searchconsole.googleapis.com/webmasters/v3/sites': { siteEntry: [{ siteUrl: 'sc-domain:shop.example', permissionLevel: 'siteOwner' }, { siteUrl: 'https://not-mine.example/', permissionLevel: 'siteUnverifiedUser' }] } },
  gtm: {
    ...WHO,
    'GET tagmanager.googleapis.com/tagmanager/v2/accounts': { account: [{ path: 'accounts/1', name: 'Tennis GmbH' }] },
    'GET tagmanager.googleapis.com/tagmanager/v2/accounts/1/containers': { container: [{ path: 'accounts/1/containers/2', publicId: 'GTM-ABC123', name: 'Shop tags', usageContext: ['web'] }] },
  },
  sheets: WHO,
  google_ads: {
    ...WHO,
    'GET googleads.googleapis.com/v26/customers:listAccessibleCustomers': { resourceNames: ['customers/9990001111', 'customers/3'] },
    'POST googleads.googleapis.com/v26/customers/3/googleAds:search': () => json({ error: { code: 403, message: 'The customer account is not enabled.', status: 'PERMISSION_DENIED' } }, 403),
    'POST googleads.googleapis.com/v26/customers/9990001111/googleAds:search': (c: any) =>
      c.json.query.includes('FROM customer_client')
        ? { results: [{ customerClient: { id: '1234567890', descriptiveName: 'Search ads', currencyCode: 'EUR', timeZone: 'Europe/Vienna' } }] }
        : { results: [{ customer: { id: '9990001111', manager: true } }] },
  },
  linkedin_ads: {
    [`${LI}/adAccountUsers`]: { elements: [{ account: 'urn:li:sponsoredAccount:512', user: 'urn:li:person:p1', role: 'ACCOUNT_MANAGER' }, { account: 'urn:li:sponsoredAccount:513', user: 'urn:li:person:p1' }] },
    [`${LI}/adAccounts/512`]: { name: 'B2B ads', currency: 'EUR', status: 'ACTIVE', reference: 'urn:li:organization:55' },
    [`${LI}/adAccounts/513`]: () => json({ status: 403, code: 'ACCESS_DENIED', message: 'no' }, 403),
  },
  x_ads: {
    'GET api.x.com/2/users/me': { data: { id: '900', username: 'coach' } },
    'GET ads-api.x.com/12/accounts': { data: [{ id: '18ce', name: 'X ads', timezone: 'America/New_York', approval_status: 'ACCEPTED' }], next_cursor: null },
  },
};
const meta: Handler = ({ path }) =>
  path === 'oauth/access_token' ? json({ access_token: 'tok-meta_ads', expires_in: 5_000_000 })
  : path === 'debug_token' ? json({ data: { is_valid: true, user_id: '1', scopes: ['ads_read', 'ads_management', 'business_management', 'pages_show_list', 'pages_read_engagement'], expires_at: Math.floor(Date.now() / 1000) + 5_000_000 } })
  : path === 'me' ? json({ id: '1', name: 'Eva' })
  : path === 'me/adaccounts' ? json({ data: [{ account_id: '555', name: 'Main ads', currency: 'EUR', timezone_name: 'Europe/Vienna', account_status: 1 }] })
  : undefined;

async function start(answers: Answers = {}) {
  const s = await connected([], answers, { meta });
  const cookie = await s.t.login();
  const get = (url: string, as = cookie, lang = 'en') => fetch(new URL(url, s.t.base), { redirect: 'manual', headers: { cookie: as, 'accept-language': lang } });
  const connect = async (service: ServiceId, answer: Record<string, string> = { code: 'good' }) => {
    const r = await get(`/app/w/${s.ws}/connect/${SOURCES[service]}`);
    expect([service, r.status]).toEqual([service, 303]);
    const login = new URL(r.headers.get('location')!);
    const back = new URL(login.searchParams.get('redirect_uri')!);
    for (const [k, v] of Object.entries({ ...answer, state: login.searchParams.get('state')! })) back.searchParams.set(k, v);
    const res = await get(back.toString());
    return { login, status: res.status, to: res.headers.get('location'), html: await res.text() };
  };
  /** Fills in the form for keys, the way a browser does. */
  const paste = async (service: KeyService, values: Record<string, string>, as = cookie) => {
    const at = `/app/w/${s.ws}/connect/${SOURCES[service]}`;
    const { _csrf } = await s.t.open(at, as);
    const res = await s.t.post(at, { ...values, _csrf }, as);
    return { status: res.status, to: res.headers.get('location'), html: await res.text() };
  };
  return { ...s, cookie, get, connect, paste };
}
const PAGES = SERVICES.filter((s) => !(KEY_SERVICES as readonly string[]).includes(s));

describe('login pages', () => {
  it.each(PAGES)('connects %s and finds its accounts', async (service) => {
    const token = service in GRANTED ? { 'POST oauth2.googleapis.com/token': googleToken(service) } : service === 'x_ads' ? { 'POST api.x.com/2/oauth2/token': { access_token: tokenOf(service), refresh_token: 'rt', expires_in: 7200, scope: 'ads.read ads.write tweet.read users.read offline.access' } } : service === 'linkedin_ads' ? { 'POST www.linkedin.com/oauth/v2/accessToken': { access_token: tokenOf(service), expires_in: 5_184_000, scope: 'r_ads,rw_ads,r_ads_reporting' } } : {};
    const { t, connect, get, ws } = await start({ ...token, ...FOUND[service] });
    const { login, to } = await connect(service);
    expect(to).toBe(`/app/w/${ws}?msg=connected_service`);
    if (service in GRANTED) expect(login.searchParams.get('scope')).toBe(googleToken(service).scope);
    const want = ACCOUNTS[service];
    expect(listChannels(t.ctx.db, ws)).toMatchObject([{ network: service, id: want.id, name: want.name, ...(want.data ? { data: want.data } : {}) }]);
    expect(JSON.stringify([t.ctx.db.all('SELECT * FROM connections'), t.ctx.db.all('SELECT * FROM audit_log')])).not.toMatch(/tok-|"rt"/);
    const html = await (await get(`/app/w/${ws}`)).text();
    const { workspace, network } = translation('en').t;
    expect([html.includes(want.name), html.includes(`aria-label="${workspace.connect(network[service])}"`)]).toEqual([true, false]);
  });

  it('needs every permission at Google, and says so when there is nothing to connect', async () => {
    const { t, connect, state, ws } = await start({ 'POST oauth2.googleapis.com/token': { ...googleToken('ga4'), scope: 'openid https://www.googleapis.com/auth/analytics.readonly' } });
    expect((await connect('ga4')).to).toBe(`/app/w/${ws}?msg=connect_missing_scopes`);
    state.answers = { 'POST oauth2.googleapis.com/token': googleToken('ga4'), ...FOUND.ga4, 'GET analyticsadmin.googleapis.com/v1beta/accountSummaries': {} };
    const nothing = await connect('ga4');
    expect([nothing.status, nothing.html.includes(String(translation('en').t.error.nothingFoundHelp.ga4))]).toEqual([422, true]);
    expect((await connect('ga4', { error: 'access_denied' })).to).toBe(`/app/w/${ws}?msg=connect_canceled`);
    // Google explains a switched-off API with the page that switches it on.
    state.answers['GET analyticsadmin.googleapis.com/v1beta/accountSummaries'] = () => json({ error: { code: 403, message: 'Google Analytics Admin API has not been used in project 1 before or it is disabled.', status: 'PERMISSION_DENIED' } }, 403);
    const off = await connect('ga4');
    expect([off.status, off.html.includes('has not been used in project 1')]).toEqual([502, true]);
    expect(listNetworkConnections(t.ctx.db, ws)).toEqual([]);
  });
});

describe('keys', () => {
  const KEYS: Record<KeyService, { values: Record<string, string>; answers: Answers; stored: string }> = {
    chatgpt_ads: { values: { key: 'tok-chatgpt_ads' }, stored: 'tok-chatgpt_ads', answers: { 'GET api.ads.openai.com/v1/ad_account': { id: 'adacct_1', account_name: 'Chat ads', currency_code: 'EUR', timezone: 'Europe/Vienna', status: 'active' } } },
    wordpress: {
      values: { site: 'http://www.blog.example/wp-admin/', user: 'eva', password: 'app pass' }, stored: 'eva:app pass',
      answers: {
        'GET www.blog.example/wp-json/': () => new Response(null, { status: 301, headers: { location: 'https://blog.example/wp-json/' } }),
        'GET blog.example/wp-json/': { name: 'The Blog', namespaces: ['oembed/1.0', 'wp/v2'] },
        'GET blog.example/wp-json/wp/v2/users/me': { capabilities: { publish_posts: true, edit_pages: true } },
      },
    },
    shopify: {
      values: { shop: 'https://admin.shopify.com/store/tennis', clientId: 'cid', clientSecret: 'csecret' }, stored: 'tok-shopify',
      answers: { 'POST tennis.myshopify.com/admin/oauth/access_token': { access_token: 'tok-shopify', expires_in: 86399, scope: 'read_products' }, 'POST tennis.myshopify.com/admin/api/2026-10/graphql.json': { data: { shop: { name: 'Tennis Shop', ianaTimezone: 'Europe/Vienna', currencyCode: 'EUR' } } } },
    },
    github: { values: { token: 'tok-github' }, stored: 'tok-github', answers: { 'GET api.github.com/user': () => new Response(JSON.stringify({ id: 5, login: 'evacodes' }), { headers: { 'github-authentication-token-expiration': '2027-03-01 09:00:00 UTC' } }) } },
    vercel: { values: { token: 'tok-vercel' }, stored: 'tok-vercel', answers: { 'GET api.vercel.com/v2/user': { user: { id: 'u1', username: 'eva' } }, 'GET api.vercel.com/v2/teams': { teams: [{ id: 'team_1', name: 'Tennis Team', slug: 'tennis' }] } } },
  };

  it.each(KEY_SERVICES)('tries out the keys of %s before it stores them encrypted', async (service) => {
    const { values, answers, stored } = KEYS[service];
    const { t, paste, ws, get, calls } = await start(answers);
    expect(await paste(service, values)).toMatchObject({ status: 303, to: `/app/w/${ws}?msg=connected_service` });
    const [conn] = listNetworkConnections(t.ctx.db, ws);
    expect(t.ctx.keys.decrypt(conn!.tokenEnc)).toBe(stored);
    if (service === 'github') expect(conn!.tokenExpiresAt).toBe(Date.UTC(2027, 2, 1, 9));
    if (service === 'shopify') expect(t.ctx.keys.decrypt(conn!.refreshEnc!)).toBe('cid:csecret');
    expect(listChannels(t.ctx.db, ws)).toMatchObject([{ id: ACCOUNTS[service].id, name: ACCOUNTS[service].name, data: ACCOUNTS[service].data ?? {} }]);
    expect(JSON.stringify([t.ctx.db.all('SELECT * FROM connections'), t.ctx.db.all('SELECT * FROM audit_log')])).not.toMatch(/tok-|csecret|app pass/);
    // The password only goes to the address where the site really is.
    if (service === 'wordpress') expect(calls.filter((c) => c.headers.has('authorization')).map((c) => c.at)).toEqual(['blog.example/wp-json/wp/v2/users/me']);
    expect((await (await get(`/app/w/${ws}?msg=connected_service`)).text()).includes(translation('en').t.done.connected_service)).toBe(true);
  });

  it('explains what is wrong, keeps what was typed and never shows a secret again', async () => {
    const { t, paste, state, ws, calls } = await start();
    const { keys } = translation('en').t;
    const says = async (service: KeyService, values: Record<string, string>, text: string) => {
      const r = await paste(service, values);
      const plain = r.html.replace(/&#39;/g, "'").replace(/&gt;/g, '>');
      expect([service, r.status, plain.includes(text)]).toEqual([service, 422, true]);
      return r.html;
    };
    await says('github', { token: '' }, keys.fillIn);
    await says('github', { token: 'abc\u2014def' }, keys.odd);
    for (const site of ['not a site', 'user@blog.example', 'localhost', 'blog.example:81']) await says('wordpress', { site, user: 'eva', password: 'x' }, keys.problem.address);
    await says('wordpress', { site: 'blog.example', user: 'e:va', password: 'x' }, keys.problem.user);
    await says('shopify', { shop: 'shop.example', clientId: 'a', clientSecret: 'b' }, keys.problem.shop);
    expect(calls).toHaveLength(0);
    state.answers = { 'GET blog.example/wp-json/': () => new Response('<html>404</html>', { status: 404 }) };
    const html = await says('wordpress', { site: 'blog.example', user: 'e"va', password: 'secret-pass' }, keys.problem.no_api);
    expect([html.includes('value="blog.example"'), html.includes('value="e&quot;va"'), html.includes('secret-pass')]).toEqual([true, true, false]);
    // A redirect to a login page or to http is no WordPress to send a password to.
    for (const location of ['https://blog.example/login', 'http://blog.example/wp-json/']) {
      state.answers = { 'GET blog.example/wp-json/': () => new Response(null, { status: 302, headers: { location } }) };
      await says('wordpress', { site: 'blog.example', user: 'eva', password: 'x' }, keys.problem.no_api);
    }
    state.checkToken = false;
    state.answers = { 'GET api.github.com/user': () => json({ message: 'Bad credentials <b>' }, 401) };
    await says('github', { token: 'nope' }, keys.refused('GitHub', 'Bad credentials'));
    state.answers = { 'GET api.github.com/user': () => json({}, 503) };
    await says('github', { token: 'nope' }, keys.noAnswer('GitHub'));
    state.answers = { 'GET api.vercel.com/v2/user': { user: {} }, 'GET api.vercel.com/v2/teams': { teams: [] } };
    await says('vercel', { token: 'x' }, keys.noAccount);
    expect(listNetworkConnections(t.ctx.db, ws)).toEqual([]);
  });

  it('takes keys only from owners, with their own form', async () => {
    const { t, paste, get, ws, cookie } = await start(KEYS.github.answers);
    const member = await t.login('member@example.test');
    expect((await get(`/app/w/${ws}/connect/github`, member)).status).toBe(403);
    const { _csrf } = await t.open(`/app/w/${ws}`, member);
    expect((await t.post(`/app/w/${ws}/connect/github`, { token: 'tok-github', _csrf }, member)).status).toBe(403);
    expect((await t.post(`/app/w/${ws}/connect/github`, { token: 'tok-github' }, cookie)).status).toBe(403);
    // The way back from a login page is no form for keys.
    expect((await paste('google_analytics' as KeyService, { token: 'x' }).catch(() => ({ status: 404 }))).status).toBe(404);
    expect(listNetworkConnections(t.ctx.db, ws)).toEqual([]);
  });

  it('renews the token of a shop with the keys', async () => {
    const { t, paste, ws, calls } = await start(KEYS.shopify.answers);
    await paste('shopify', KEYS.shopify.values);
    t.ctx.db.run('UPDATE connections SET token_expires_at = 1');
    const call = await t.tools(t.owner.id);
    good(await call('shopify_shop_info'));
    expect(calls.filter((c) => c.at.endsWith('/access_token')).map((c) => c.form)).toEqual(Array(2).fill({ grant_type: 'client_credentials', client_id: 'cid', client_secret: 'csecret' }));
    expect(listNetworkConnections(t.ctx.db, ws)).toHaveLength(1);
  });
});

describe('who sees and does what', () => {
  const listed = async (t: Awaited<ReturnType<typeof connected>>['t'], userId: string) => {
    const mcp = createMcpServer({ ctx: t.ctx, plans: t.tern.plans, executor: t.tern.executor }, { userId, workspaceId: t.a, allWorkspaces: false, clientId: 'c' });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await mcp.connect(x);
    const client = new Client({ name: 't', version: '1' });
    await client.connect(y);
    return { tools: (await client.listTools()).tools, instructions: client.getInstructions()! };
  };
  const PREFIX: Record<ServiceId, RegExp> = {
    ga4: /^ga4_/, gsc: /^gsc_/, gtm: /^gtm_/, sheets: /^sheets_/, google_ads: /^google_ads_/, linkedin_ads: /^linkedin_ads_/, x_ads: /^x_ads_/, chatgpt_ads: /^chatgpt_ads_/, wordpress: /^wordpress_/, shopify: /^shopify_/, github: /^github_/, vercel: /^vercel_/,
    meta_ads: /^meta_(ad_account|ads_|campaign_|list_(ad|camp|crea)|create_|update_)/,
  };

  it('lists the tools of a service only while it is connected', async () => {
    const empty = await connected([]);
    const names = (await listed(empty.t, empty.t.owner.id)).tools.map((x) => x.name);
    for (const s of SERVICES) expect([s, names.filter((n) => PREFIX[s].test(n))]).toEqual([s, []]);
    expect(names).toEqual(expect.arrayContaining(['pagespeed_analyze', 'voc_fetch_url', 'voc_search_reddit', 'ad_library_search']));
    const all = await connected(SERVICES);
    const tools = (await listed(all.t, all.t.owner.id)).tools;
    const count = Object.fromEntries(SERVICES.map((s) => [s, tools.filter((x) => PREFIX[s].test(x.name)).length]));
    expect(count).toEqual({ ga4: 16, gsc: 9, gtm: 2, sheets: 3, meta_ads: 17, google_ads: 15, linkedin_ads: 9, x_ads: 13, chatgpt_ads: 19, wordpress: 18, shopify: 11, github: 4, vercel: 4 });
    expect(new Set(tools.map((x) => x.name)).size).toBe(tools.length);
  });

  it('says of every tool whether it reads or changes something', async () => {
    const { t } = await connected(SERVICES);
    const { tools } = await listed(t, t.owner.id);
    for (const tool of tools) {
      const writes = /_(create|update|delete|remove|set|append|submit|request|trash|upload|redeploy|open|publish|send|reply|cancel|move|complete)(_|$)/.test(tool.name) && !/publish_status|list_|get_|gsc_get/.test(tool.name);
      expect([tool.name, tool.annotations?.readOnlyHint !== true]).toEqual([tool.name, writes]);
      expect([tool.name, tool.description!.length < 2000]).toEqual([tool.name, true]);
      if (/_(delete|remove|trash)_/.test(tool.name)) expect([tool.name, 'confirm' in tool.inputSchema.properties!]).toEqual([tool.name, true]);
    }
  });

  it('lets only owners change ads, whatever the workspace allows its members', async () => {
    const { member, t, calls } = await connected(['meta_ads', 'google_ads', 'linkedin_ads', 'x_ads', 'chatgpt_ads'], {
      'POST googleads.googleapis.com/v26/customers/1234567890/googleAds:search': { results: [{ campaign: { id: '1', name: 'A' }, campaignBudget: {}, adGroup: { id: '2' } }] },
      'GET api.linkedin.com/rest/adAccounts/512/adCampaigns/1': { name: 'A' },
      'GET ads-api.x.com/12/accounts/18ce/campaigns/c1': { data: { name: 'A' } },
      'GET api.ads.openai.com/v1/campaigns/cmp_1': { name: 'A' },
    }, { meta: ({ method, path }) => (method === 'GET' && path === '11' ? json({ account_id: '555', name: 'A' }) : undefined) });
    t.ctx.db.run('UPDATE workspaces SET auto_approve = 1');
    const tries: Array<[string, Record<string, unknown>]> = [
      ['meta_create_campaign', { params: { name: 'A', objective: 'O', special_ad_categories: [] } }],
      ['meta_update_campaign', { campaignId: '11', params: { status: 'PAUSED' }, confirm: true }],
      ['google_ads_create_campaign', { name: 'Abc', dailyBudget: 1, bidding: 'manual_cpc', locations: ['1'], euPoliticalAds: false }],
      ['google_ads_update_campaign', { campaignId: '1', status: 'PAUSED', confirm: true }],
      ['google_ads_remove_ad_group', { adGroupId: '2', confirm: true }],
      ['linkedin_ads_create_campaign', { name: 'Abc', objective: 'VIDEO_VIEW' }],
      ['linkedin_ads_update_ad_set', { adSetId: '1', status: 'PAUSED', confirm: true }],
      ['x_ads_create_campaign', { name: 'Abc', fundingInstrumentId: 'f1', dailyBudget: 1 }],
      ['x_ads_update_campaign', { campaignId: 'c1', status: 'PAUSED', confirm: true }],
      ['chatgpt_ads_create_ad_group', { campaignId: 'cmp_1', name: 'Abc', contextHints: ['a'], bidding: 'maximize_clicks' }],
      ['chatgpt_ads_update_campaign', { campaignId: 'cmp_1', status: 'paused', confirm: true }],
    ];
    for (const [name, args] of tries) expect([name, (await member(name, args)).error]).toEqual([name, 'owner_required']);
    expect(calls.filter((c) => c.method !== 'GET' && !c.at.endsWith(':search'))).toHaveLength(0);
    expect(t.meta.state.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('keeps every service in one place of the web app, with texts in every language', async () => {
    expect(Object.values(GROUPS).flat().sort()).toEqual([...PROVIDERS].sort());
    const { t, ws } = await connected(['shopify']);
    const cookie = await t.login();
    for (const lang of ['en', 'de', 'pl'] as const) {
      const texts = translation(lang).t;
      const get = async (p: string) => (await (await fetch(`${t.base}${p}`, { headers: { cookie, 'accept-language': lang } })).text()).replace(/<style>[^]*?<\/style>/, '');
      const home = await get(`/app/w/${ws}`);
      expect([lang, /undefined|\[object/.test(home)]).toEqual([lang, false]);
      for (const s of SERVICES) {
        expect([lang, s, typeof texts.network[s], home.includes(`aria-label="${texts.workspace.connect(texts.network[s])}"`)]).toEqual([lang, s, 'string', s !== 'shopify']);
        if (!(KEY_SERVICES as readonly string[]).includes(s)) expect([lang, s, typeof (texts.error.nothingFoundHelp as Record<string, unknown>)[s]]).toEqual([lang, s, 'string']);
        else expect([lang, s, /undefined|\[object/.test(await get(`/app/w/${ws}/connect/${SOURCES[s]}`))]).toEqual([lang, s, false]);
      }
    }
    // Hundreds of properties don't fill the page.
    for (let i = 0; i < 40; i++) t.ctx.db.run("INSERT INTO channels (connection_id, workspace_id, network, external_id, name, data, updated_at) SELECT connection_id, workspace_id, network, ?, ?, data, 1 FROM channels WHERE external_id = 'tennis.myshopify.com'", `s${i}`, `Shop No ${i}`);
    const html = (await t.open(`/app/w/${ws}`, cookie)).html;
    expect([(html.match(/Shop No /g) ?? []).length < 8, html.includes(String(translation('en').t.workspace.more(35)))]).toEqual([true, true]);
  });

  it('tells Claude what is connected and how to connect the rest', async () => {
    const { call, t, ws, state } = await connected(['ga4', 'wordpress']);
    const list = good(await call('tern_list_connections'));
    expect(list.connections.map((c: any) => c.provider)).toEqual(expect.arrayContaining(['meta_ig', 'ga4', 'wordpress']));
    expect(list.notConnected).toEqual(expect.arrayContaining(['gsc', 'shopify']));
    for (const p of PROVIDERS) expect([p, (await call('tern_connect_link', { source: SOURCES[p] })).url]).toEqual([p, `${t.base}/app/w/${ws}/connect/${SOURCES[p]}`]);
    // A service that takes back its key says so once, and the person gets the way to repair it.
    state.answers = { 'GET blog.example/wp-json/wp/v2/tags': () => json({ code: 'rest_not_logged_in', message: 'You are not currently logged in.' }, 401) };
    expect(await call('wordpress_list_tags')).toMatchObject({ error: 'reconnect_required', connectLink: `${t.base}/app/w/${ws}/connect/wordpress` });
    expect((await call('tern_list_connections')).connections.find((c: any) => c.provider === 'wordpress').status).toBe('needs_reconnect');
  });
});

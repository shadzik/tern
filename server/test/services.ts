/** Everything besides the social networks: analytics, ads and websites, with small answers in the place of each service. */
import type { downloadPublicFile } from '../src/media/download.js';
import { saveConnection } from '../src/networks/store.js';
import { KEY_SERVICES, SERVICES, type ServiceId } from '../src/networks/types.js';
import { ENV as NETWORKS_ENV, toCall, type Call } from './mock-networks.js';
import { DAY, json, startTern, type Handler, type NetHandler } from './support.js';

export const ENV = {
  ...NETWORKS_ENV,
  GOOGLE_SERVICES: 'google_analytics, search_console, tag_manager, google_sheets, google_ads',
  META_ADS: 'true',
  LINKEDIN_ADS_CLIENT_ID: 'lia-id',
  LINKEDIN_ADS_CLIENT_SECRET: 'lia-secret',
  X_ADS_CLIENT_ID: 'xa-id',
  X_ADS_CLIENT_SECRET: 'xa-secret',
  REDDIT_CLIENT_ID: 'r-id',
  REDDIT_CLIENT_SECRET: 'r-secret',
  PAGESPEED_API_KEY: 'psi-key',
};

export const ACCOUNTS: Record<ServiceId, { id: string; name: string; handle?: string; data?: Record<string, unknown> }> = {
  ga4: { id: '4001', name: 'Shop', handle: 'Tennis GmbH' },
  gsc: { id: 'sc-domain:shop.example', name: 'shop.example', data: { permission: 'siteOwner' } },
  gtm: { id: 'GTM-ABC123', name: 'Shop tags', handle: 'Tennis GmbH', data: { path: 'accounts/1/containers/2', usage: ['web'] } },
  sheets: { id: 'g-77', name: 'eva@example.test' },
  meta_ads: { id: '555', name: 'Main ads', data: { currency: 'EUR', timeZone: 'Europe/Vienna', status: 'active' } },
  google_ads: { id: '1234567890', name: 'Search ads', data: { currency: 'EUR', timeZone: 'Europe/Vienna', manager: '9990001111' } },
  linkedin_ads: { id: '512', name: 'B2B ads', data: { currency: 'EUR', status: 'ACTIVE', role: 'ACCOUNT_MANAGER', advertiser: 'urn:li:organization:55' } },
  x_ads: { id: '18ce', name: 'X ads', data: { timeZone: 'America/New_York', approval: 'ACCEPTED' } },
  chatgpt_ads: { id: 'adacct_1', name: 'Chat ads', data: { currency: 'EUR', timeZone: 'Europe/Vienna', status: 'active' } },
  wordpress: { id: 'blog.example', name: 'The Blog', data: { canPublish: true, canEditPages: true } },
  shopify: { id: 'tennis.myshopify.com', name: 'Tennis Shop', data: { timeZone: 'Europe/Vienna', currency: 'EUR' } },
  github: { id: 'evacodes', name: 'evacodes' },
  vercel: { id: 'team_1', name: 'Tennis Team', data: { team: true } },
};
export const tokenOf = (s: ServiceId) => (s === 'wordpress' ? 'eva:app pass' : `tok-${s}`);

export type Download = typeof downloadPublicFile;
/** "GET host/path" → the answer: a body, a whole response, or a function that makes one from the call. */
export type Answers = Record<string, unknown>;

const OWNER_OF: Array<[RegExp, ServiceId]> = [
  [/^analytics(data|admin)\.googleapis\.com/, 'ga4'],
  [/^(searchconsole|indexing)\.googleapis\.com/, 'gsc'],
  [/^tagmanager\.googleapis\.com/, 'gtm'],
  [/^sheets\.googleapis\.com/, 'sheets'],
  [/^googleads\.googleapis\.com/, 'google_ads'],
  [/^api\.linkedin\.com/, 'linkedin_ads'],
  [/^ads-api\.x\.com/, 'x_ads'],
  [/^api\.ads\.openai\.com/, 'chatgpt_ads'],
  [/^blog\.example\/wp-json\/wp/, 'wordpress'],
  [/^tennis\.myshopify\.com\/admin\/api/, 'shopify'],
  [/^api\.github\.com/, 'github'],
  [/^api\.vercel\.com/, 'vercel'],
];

/** A Tern with these services connected in workspace A. Every call needs an answer, and the token of its service. */
export async function connected(services: readonly ServiceId[], answers: Answers = {}, o: { env?: Record<string, string>; meta?: Handler; download?: Download } = {}) {
  const calls: Call[] = [];
  const state = { answers, checkToken: true };
  const net: NetHandler = async (url, init) => {
    const c = toCall(url, init);
    calls.push(c);
    if (init.redirect !== 'manual') throw new Error(`redirects are followed at ${c.at}`);
    const owner = OWNER_OF.find(([at]) => at.test(c.at))?.[1];
    if (owner && state.checkToken) {
      const sent = owner === 'shopify' ? c.headers.get('x-shopify-access-token') : owner === 'wordpress' ? Buffer.from((c.headers.get('authorization') ?? '').replace('Basic ', ''), 'base64').toString() : c.headers.get('authorization')?.replace('Bearer ', '');
      if (sent !== tokenOf(owner)) throw new Error(`wrong token at ${c.at}: ${sent}`);
    }
    const key = `${c.method} ${c.at}`;
    if (!(key in state.answers)) throw new Error(`unexpected call: ${key}${url.search}`);
    const answer = state.answers[key];
    const r = typeof answer === 'function' ? await answer(c) : answer;
    return r instanceof Response ? r : json(r);
  };
  const t = await startTern({ net, env: { ...ENV, ...o.env }, containerTimeoutSeconds: 5, download: o.download });
  t.meta.state.override = o.meta;
  for (const network of services) {
    saveConnection(t.ctx.db, t.ctx.keys, {
      workspaceId: t.a,
      userId: t.owner.id,
      network,
      tokens: { accessToken: tokenOf(network), expiresAt: (KEY_SERVICES as readonly string[]).includes(network) && network !== 'shopify' ? null : Date.now() + 5 * DAY, refreshToken: network === 'shopify' ? 'cid:csecret' : null, refreshExpiresAt: null, scopes: [] },
      found: { account: { id: network === 'shopify' || network === 'wordpress' ? ACCOUNTS[network].id : `login-${network}`, name: 'Eva' }, channels: [ACCOUNTS[network]] },
    });
  }
  const [call, member] = [await t.tools(t.owner.id), await t.tools(t.member.id)];
  return { t, calls, state, call, member, ws: t.a, last: () => calls.at(-1)! };
}

/** A result that must have worked. */
export const good = (r: any) => {
  if (r.ok !== true) throw new Error(JSON.stringify(r));
  return r;
};
export const ALL = SERVICES;
export { json };

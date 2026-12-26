import crypto from 'node:crypto';
import type { Config, OAuthApp } from '../config.js';
import { ApiError, callApi, type ApiResponse } from './http.js';
import { LABELS, type KeyService, type LoginId, type Tokens } from './types.js';

/** Whatever has a login page that follows plain OAuth 2.0. Meta's differs and lives in facebook.ts. */
export type PlainNetwork = Exclude<LoginId, 'meta_pages' | 'meta_ads' | KeyService>;

const GOOGLE = {
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  callback: 'google',
  // Without both of these Google gives no refresh token, and the connection would end after an hour.
  extra: { access_type: 'offline', prompt: 'consent' },
};
const google = (...scopes: string[]) => scopes.map((s) => `https://www.googleapis.com/auth/${s}`);
/** Only YouTube and Business Profile say whose login it is. The others need these two to tell. */
const WHO = ['openid', ...google('userinfo.email')];
const X = { authorizeUrl: 'https://x.com/i/oauth2/authorize', tokenUrl: 'https://api.x.com/2/oauth2/token', callback: 'x', extra: {}, pkce: true, basic: true };
const LINKEDIN = {
  authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
  tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
  callback: 'linkedin',
  extra: {},
};

const THREADS = 'https://graph.threads.com';

const LOGINS: Record<
  PlainNetwork,
  { app: (cfg: Config) => OAuthApp; scopes: string[]; authorizeUrl: string; tokenUrl: string; callback: string; extra: Record<string, string>; pkce?: boolean; basic?: boolean; comma?: boolean; idName?: string }
> = {
  threads: {
    app: (cfg) => cfg.threads,
    scopes: ['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies', 'threads_manage_insights', 'threads_delete'],
    authorizeUrl: 'https://threads.com/oauth/authorize',
    tokenUrl: `${THREADS}/oauth/access_token`,
    callback: 'threads',
    extra: {},
    comma: true,
  },
  tiktok: {
    app: (cfg) => cfg.tiktok,
    scopes: ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.list', 'video.publish', 'video.upload'],
    authorizeUrl: 'https://www.tiktok.com/v2/auth/authorize/',
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    callback: 'tiktok',
    // Otherwise TikTok skips its page for somebody who has allowed Tern before, and nobody sees which account gets connected.
    extra: { disable_auto_auth: '1' },
    comma: true,
    idName: 'client_key',
  },
  x: {
    app: (cfg) => cfg.x,
    scopes: ['tweet.read', 'tweet.write', 'tweet.moderate.write', 'users.read', 'media', 'offline.access'],
    ...X,
  },
  x_ads: { app: (cfg) => cfg.xAds, scopes: ['ads.read', 'ads.write', 'tweet.read', 'users.read', 'offline.access'], ...X },
  youtube: {
    app: (cfg) => cfg.google,
    scopes: google('youtube.readonly', 'youtube.upload', 'youtube.force-ssl', 'yt-analytics.readonly'),
    ...GOOGLE,
  },
  gbp: { app: (cfg) => cfg.google, scopes: google('business.manage'), ...GOOGLE },
  ga4: { app: (cfg) => cfg.google, scopes: [...WHO, ...google('analytics.readonly', 'analytics.edit')], ...GOOGLE },
  gsc: { app: (cfg) => cfg.google, scopes: [...WHO, ...google('webmasters', 'indexing')], ...GOOGLE },
  gtm: { app: (cfg) => cfg.google, scopes: [...WHO, ...google('tagmanager.readonly')], ...GOOGLE },
  sheets: { app: (cfg) => cfg.google, scopes: [...WHO, ...google('spreadsheets')], ...GOOGLE },
  google_ads: { app: (cfg) => cfg.google, scopes: [...WHO, ...google('adwords')], ...GOOGLE },
  linkedin_profile: { app: (cfg) => cfg.linkedin, scopes: ['openid', 'profile', 'w_member_social'], ...LINKEDIN },
  linkedin_pages: {
    app: (cfg) => cfg.linkedinPages,
    scopes: ['r_organization_social', 'w_organization_social', 'rw_organization_admin', 'r_organization_social_feed', 'w_organization_social_feed'],
    ...LINKEDIN,
  },
  linkedin_ads: { app: (cfg) => cfg.linkedinAds, scopes: ['r_ads', 'rw_ads', 'r_ads_reporting'], ...LINKEDIN },
};

export const loginApp = (cfg: Config, network: PlainNetwork): OAuthApp => LOGINS[network].app(cfg);
export const loginScopes = (network: PlainNetwork): string[] => LOGINS[network].scopes;
/** On Google's page every permission has a box of its own, and without one of them Tern would fail later on. */
export const needsAllScopes = (network: PlainNetwork): boolean => LOGINS[network].callback === 'google';
/** Everything that people connect with a Google account. */
export const GOOGLE_LOGINS = (Object.keys(LOGINS) as PlainNetwork[]).filter((n) => LOGINS[n].callback === 'google');
export const redirectUri = (cfg: Config, network: PlainNetwork): string => `${cfg.publicBaseUrl}/connect/${LOGINS[network].callback}/callback`;

/** The network's login page. `verifier` is kept on the server until the browser comes back. */
export function startLogin(cfg: Config, network: PlainNetwork, state: string): { url: string; verifier: string | null } {
  const l = LOGINS[network];
  const u = new URL(l.authorizeUrl);
  const params: Record<string, string> = {
    response_type: 'code',
    [l.idName ?? 'client_id']: l.app(cfg).clientId,
    redirect_uri: redirectUri(cfg, network),
    scope: l.scopes.join(l.comma ? ',' : ' '),
    state,
    ...l.extra,
  };
  let verifier: string | null = null;
  if (l.pkce) {
    verifier = crypto.randomBytes(32).toString('base64url');
    params['code_challenge'] = crypto.createHash('sha256').update(verifier).digest('base64url');
    params['code_challenge_method'] = 'S256';
  }
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  // Scopes are separated by %20: not every network reads "+" as a space.
  return { url: u.toString().replace(/\+/g, '%20'), verifier };
}

async function tokenCall(fetchImpl: typeof fetch, cfg: Config, network: PlainNetwork, form: Record<string, string>): Promise<Tokens> {
  const l = LOGINS[network];
  const { clientId, clientSecret } = l.app(cfg);
  const headers: Record<string, string> = {};
  // X takes the app's credentials as a header, Google and LinkedIn as form fields.
  if (l.basic) headers['authorization'] = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  else form = { ...form, [l.idName ?? 'client_id']: clientId, client_secret: clientSecret };
  return tokensFrom(network, await callApi(fetchImpl, network, { method: 'POST', url: l.tokenUrl, form, headers }));
}

function tokensFrom(network: LoginId, { body }: ApiResponse): Tokens {
  if (typeof body.access_token !== 'string' || !body.access_token) {
    throw new ApiError(network, { kind: 'rejected', message: `${LABELS[network]} answered the login without an access token` });
  }
  const at = (seconds: unknown) => (Number(seconds) > 0 ? Date.now() + Number(seconds) * 1000 : null);
  return {
    accessToken: body.access_token,
    expiresAt: at(body.expires_in),
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
    refreshExpiresAt: at(body.refresh_token_expires_in ?? body.refresh_expires_in),
    // LinkedIn and TikTok separate scopes with commas, the others with spaces.
    scopes: typeof body.scope === 'string' ? body.scope.split(/[\s,]+/).filter(Boolean) : [],
  };
}

export async function exchangeCode(fetchImpl: typeof fetch, cfg: Config, network: PlainNetwork, code: string, verifier: string | null): Promise<Tokens> {
  const first = await tokenCall(fetchImpl, cfg, network, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(cfg, network),
    ...(verifier ? { code_verifier: verifier } : {}),
  });
  if (network !== 'threads') return first;
  const long = await threadsToken(fetchImpl, 'access_token', { grant_type: 'th_exchange_token', client_secret: cfg.threads.clientSecret, access_token: first.accessToken });
  return { ...long, scopes: await threadsScopes(fetchImpl, long.accessToken) };
}

export const refreshTokens = (fetchImpl: typeof fetch, cfg: Config, network: PlainNetwork, refreshToken: string): Promise<Tokens> =>
  network === 'threads'
    ? threadsToken(fetchImpl, 'refresh_access_token', { grant_type: 'th_refresh_token', access_token: refreshToken })
    : tokenCall(fetchImpl, cfg, network, { grant_type: 'refresh_token', refresh_token: refreshToken });

/** Threads knows no refresh tokens. The first token lasts an hour and is exchanged for one of 60 days, and that one for the next. */
async function threadsToken(fetchImpl: typeof fetch, path: string, query: Record<string, string>): Promise<Tokens> {
  const t = tokensFrom('threads', await callApi(fetchImpl, 'threads', { url: `${THREADS}/${path}`, query }));
  return { ...t, refreshToken: t.accessToken };
}

/** What the person allowed. Only good for a warning, so not knowing it is no reason to give up. */
async function threadsScopes(fetchImpl: typeof fetch, token: string): Promise<string[]> {
  try {
    const { body } = await callApi(fetchImpl, 'threads', { url: `${THREADS}/v1.0/debug_token`, query: { access_token: token, input_token: token } });
    return (body.data?.scopes ?? []).filter((s: unknown) => typeof s === 'string');
  } catch {
    return [];
  }
}

/** Shopify's keys, kept as "id:secret", give a token for a day. The keys take the place of a refresh token. */
export async function shopifyTokens(fetchImpl: typeof fetch, shop: string, keys: string): Promise<Tokens> {
  const cut = keys.indexOf(':');
  const form = { grant_type: 'client_credentials', client_id: keys.slice(0, cut), client_secret: keys.slice(cut + 1) };
  const answer = await callApi(fetchImpl, 'shopify', { method: 'POST', url: `https://${shop}/admin/oauth/access_token`, form });
  return { ...tokensFrom('shopify', answer), refreshToken: keys };
}

/** Scopes the person switched off on the login page. */
export function missingScopes(network: PlainNetwork, granted: string[]): string[] {
  if (granted.length === 0) return [];
  // X renamed media.write to media and may still answer with the old name.
  const has = (s: string) => granted.includes(s) || (s === 'media' && granted.includes('media.write'));
  return LOGINS[network].scopes.filter((s) => !has(s));
}

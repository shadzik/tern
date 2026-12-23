import crypto from 'node:crypto';
import type { Config, OAuthApp } from '../config.js';
import { ApiError, callApi } from './http.js';
import { LABELS, type OtherNetwork, type Tokens } from './types.js';

/** The networks whose login follows plain OAuth 2.0. Facebook's differs and lives in facebook.ts. */
type PlainNetwork = Exclude<OtherNetwork, 'meta_pages'>;

const GOOGLE = {
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  callback: 'google',
  // Without both of these Google gives no refresh token, and the connection would end after an hour.
  extra: { access_type: 'offline', prompt: 'consent' },
};
const LINKEDIN = {
  authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
  tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
  callback: 'linkedin',
  extra: {},
};

const LOGINS: Record<
  PlainNetwork,
  { app: (cfg: Config) => OAuthApp; scopes: string[]; authorizeUrl: string; tokenUrl: string; callback: string; extra: Record<string, string>; pkce?: boolean }
> = {
  x: {
    app: (cfg) => cfg.x,
    scopes: ['tweet.read', 'tweet.write', 'tweet.moderate.write', 'users.read', 'media', 'offline.access'],
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    callback: 'x',
    extra: {},
    pkce: true,
  },
  youtube: {
    app: (cfg) => cfg.google,
    scopes: ['youtube.readonly', 'youtube.upload', 'youtube.force-ssl', 'yt-analytics.readonly'].map((s) => `https://www.googleapis.com/auth/${s}`),
    ...GOOGLE,
  },
  gbp: { app: (cfg) => cfg.google, scopes: ['https://www.googleapis.com/auth/business.manage'], ...GOOGLE },
  linkedin_profile: { app: (cfg) => cfg.linkedin, scopes: ['openid', 'profile', 'w_member_social'], ...LINKEDIN },
  linkedin_pages: {
    app: (cfg) => cfg.linkedinPages,
    scopes: ['r_organization_social', 'w_organization_social', 'rw_organization_admin', 'r_organization_social_feed', 'w_organization_social_feed'],
    ...LINKEDIN,
  },
};

export const loginApp = (cfg: Config, network: PlainNetwork): OAuthApp => LOGINS[network].app(cfg);
export const loginScopes = (network: PlainNetwork): string[] => LOGINS[network].scopes;
export const redirectUri = (cfg: Config, network: PlainNetwork): string => `${cfg.publicBaseUrl}/connect/${LOGINS[network].callback}/callback`;

/** The network's login page. `verifier` is kept on the server until the browser comes back. */
export function startLogin(cfg: Config, network: PlainNetwork, state: string): { url: string; verifier: string | null } {
  const l = LOGINS[network];
  const u = new URL(l.authorizeUrl);
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: l.app(cfg).clientId,
    redirect_uri: redirectUri(cfg, network),
    scope: l.scopes.join(' '),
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
  if (network === 'x') headers['authorization'] = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  else form = { ...form, client_id: clientId, client_secret: clientSecret };
  const { body } = await callApi(fetchImpl, network, { method: 'POST', url: l.tokenUrl, form, headers });
  if (typeof body.access_token !== 'string' || !body.access_token) {
    throw new ApiError(network, { kind: 'rejected', message: `${LABELS[network]} answered the login without an access token` });
  }
  const at = (seconds: unknown) => (Number(seconds) > 0 ? Date.now() + Number(seconds) * 1000 : null);
  return {
    accessToken: body.access_token,
    expiresAt: at(body.expires_in),
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
    refreshExpiresAt: at(body.refresh_token_expires_in),
    // LinkedIn separates scopes with commas, the others with spaces.
    scopes: typeof body.scope === 'string' ? body.scope.split(/[\s,]+/).filter(Boolean) : [],
  };
}

export const exchangeCode = (fetchImpl: typeof fetch, cfg: Config, network: PlainNetwork, code: string, verifier: string | null): Promise<Tokens> =>
  tokenCall(fetchImpl, cfg, network, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(cfg, network),
    ...(verifier ? { code_verifier: verifier } : {}),
  });

export const refreshTokens = (fetchImpl: typeof fetch, cfg: Config, network: PlainNetwork, refreshToken: string): Promise<Tokens> =>
  tokenCall(fetchImpl, cfg, network, { grant_type: 'refresh_token', refresh_token: refreshToken });

/** Scopes the person switched off on the login page. */
export function missingScopes(network: PlainNetwork, granted: string[]): string[] {
  if (granted.length === 0) return [];
  // X renamed media.write to media and may still answer with the old name.
  const has = (s: string) => granted.includes(s) || (s === 'media' && granted.includes('media.write'));
  return LOGINS[network].scopes.filter((s) => !has(s));
}

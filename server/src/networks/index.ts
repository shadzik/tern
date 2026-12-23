import type { Config } from '../config.js';
import type { AppContext } from '../context.js';
import { PAGE_SCOPES, buildLoginUrl } from '../meta/oauth.js';
import { PlanError } from '../plans/common.js';
import { discoverBusinessProfiles, publishLocalPost } from './business.js';
import { finishFacebookLogin, publishPagePost, publishPageVideo } from './facebook.js';
import { discoverLinkedInPages, discoverLinkedInProfile, publishLinkedInPost } from './linkedin.js';
import { exchangeCode, loginApp, missingScopes, redirectUri, startLogin } from './oauth.js';
import { OPS, stepAccount, type NetworkStep } from './ops.js';
import { getChannel } from './store.js';
import { LABELS, NETWORKS, type Discovered, type NetworkId, type OtherNetwork, type Published, type Tokens } from './types.js';
import { discoverX, publishXPost } from './x.js';
import { discoverYouTube, publishYouTubeVideo } from './youtube.js';

/** The networks whose developer app the server knows. The others are not offered anywhere. */
export function isConfigured(cfg: Config, network: NetworkId): boolean {
  if (network === 'meta_ig' || network === 'meta_pages') return cfg.meta.appId !== '' && cfg.meta.appSecret !== '';
  if (network === 'gbp' && !cfg.google.businessProfile) return false;
  return loginApp(cfg, network).clientId !== '';
}

export const configuredNetworks = (cfg: Config): NetworkId[] => NETWORKS.filter((n) => isConfigured(cfg, n));

// ---------- Connecting ----------

export const callbackOf = (cfg: Config, network: NetworkId): string =>
  network === 'meta_ig' || network === 'meta_pages' ? cfg.meta.redirectUri : redirectUri(cfg, network);

export function beginLogin(cfg: Config, network: NetworkId, state: string): { url: string; verifier: string | null } {
  return network === 'meta_ig' || network === 'meta_pages'
    ? { url: buildLoginUrl(cfg, state, network), verifier: null }
    : startLogin(cfg, network, state);
}

/** Permissions that Tern asks for and this login doesn't have. */
export function missingPermissions(network: OtherNetwork, granted: string[]): string[] {
  return network === 'meta_pages' ? PAGE_SCOPES.filter((s) => !granted.includes(s)) : missingScopes(network, granted);
}

const DISCOVER: Record<Exclude<OtherNetwork, 'meta_pages'>, (ctx: AppContext, token: string) => Promise<Discovered>> = {
  x: discoverX,
  youtube: discoverYouTube,
  linkedin_pages: discoverLinkedInPages,
  linkedin_profile: discoverLinkedInProfile,
  gbp: discoverBusinessProfiles,
};

/** Turns the code from the login page into tokens and looks up what they give access to. Nothing is stored yet. */
export async function finishLogin(
  ctx: AppContext,
  network: OtherNetwork,
  code: string,
  verifier: string | null,
): Promise<{ tokens: Tokens; found: Discovered } | 'missing_permissions' | 'nothing_found'> {
  let login: { tokens: Tokens; found: Discovered };
  if (network === 'meta_pages') {
    login = await finishFacebookLogin(ctx, code);
  } else {
    const tokens = await exchangeCode(ctx.fetch, ctx.cfg, network, code, verifier);
    // On Google's page every permission has a box of its own, and without one of them Tern would fail later on.
    if ((network === 'youtube' || network === 'gbp') && missingScopes(network, tokens.scopes).length > 0) return 'missing_permissions';
    login = { tokens, found: await DISCOVER[network](ctx, tokens.accessToken) };
  }
  return login.found.channels.length === 0 || !login.found.account.id ? 'nothing_found' : login;
}

// ---------- Publishing ----------

export function publishStep(ctx: AppContext, workspaceId: string, step: NetworkStep): Promise<Published> {
  const { network } = OPS[step.op];
  const channel = getChannel(ctx.db, workspaceId, network, stepAccount(step));
  if (!channel) throw new PlanError('account_not_found', `${LABELS[network]}: ${stepAccount(step)} is not connected to this workspace.`);
  switch (step.op) {
    case 'page_create_post':
      return publishPagePost(ctx, channel, step.args);
    case 'page_publish_video':
      return publishPageVideo(ctx, channel, step.args);
    case 'x_create_post':
      return publishXPost(ctx, channel, step.args);
    case 'youtube_upload_video':
      return publishYouTubeVideo(ctx, channel, step.args);
    case 'linkedin_create_post':
    case 'linkedin_profile_create_post':
      return publishLinkedInPost(ctx, channel, step.args);
    case 'gbp_create_local_post':
      return publishLocalPost(ctx, channel, step.args);
  }
}

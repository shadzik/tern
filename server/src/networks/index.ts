import type { Config } from '../config.js';
import type { AppContext } from '../context.js';
import { buildLoginUrl, metaScopes, type MetaLogin } from '../meta/oauth.js';
import { PlanError } from '../plans/common.js';
import { chatgptAdsLogin } from '../services/chatgpt-ads.js';
import type { KeyLogin } from '../services/common.js';
import { discoverAnalytics } from '../services/ga4.js';
import { githubLogin } from '../services/github.js';
import { discoverGoogleAds } from '../services/google-ads.js';
import { discoverSearchConsole } from '../services/gsc.js';
import { discoverTagManager } from '../services/gtm.js';
import { discoverLinkedInAds } from '../services/linkedin-ads.js';
import { finishMetaAdsLogin } from '../services/meta-ads.js';
import { discoverSheets } from '../services/sheets.js';
import { shopifyLogin } from '../services/shopify.js';
import { vercelLogin } from '../services/vercel.js';
import { wordpressLogin } from '../services/wordpress.js';
import { discoverXAds } from '../services/x-ads.js';
import { discoverBusinessProfiles, publishLocalPost } from './business.js';
import { finishFacebookLogin, publishPagePost, publishPageStory, publishPageVideo } from './facebook.js';
import { discoverLinkedInPages, discoverLinkedInProfile, publishLinkedInPost } from './linkedin.js';
import { exchangeCode, missingScopes, needsAllScopes, redirectUri, startLogin, type PlainNetwork } from './oauth.js';
import { OPS, stepAccount, type NetworkStep } from './ops.js';
import { missingSettings, type PageLogin } from './setup.js';
import { getChannel } from './store.js';
import { LABELS, NETWORKS, PROVIDERS, usesKeys, type Discovered, type KeyService, type LoginId, type NetworkId, type ProviderId, type Published, type Tokens } from './types.js';
import { discoverThreads, publishThreadsPost } from './threads.js';
import { discoverTikTok, publishTikTokPost, sendTikTokDraft } from './tiktok.js';
import { discoverX, publishXPost } from './x.js';
import { discoverYouTube, publishYouTubeVideo } from './youtube.js';

/** Networks and services with a login page need a developer app that the server knows. Without one they are not offered anywhere. */
export function isConfigured(cfg: Config, id: ProviderId): boolean {
  return missingSettings(cfg, id).length === 0;
}

export const configuredNetworks = (cfg: Config): NetworkId[] => NETWORKS.filter((n) => isConfigured(cfg, n));
export const configuredProviders = (cfg: Config): ProviderId[] => PROVIDERS.filter((n) => isConfigured(cfg, n));

// ---------- Connecting ----------

const isMeta = (id: ProviderId): id is MetaLogin => id === 'meta_ig' || id === 'meta_pages' || id === 'meta_ads';
export const callbackOf = (cfg: Config, id: PageLogin): string => (isMeta(id) ? cfg.meta.redirectUri : redirectUri(cfg, id));

/** What has to be entered in the developer app. Threads wants to tell the server when somebody leaves, too. */
export const addressesOf = (cfg: Config, id: PageLogin): Array<{ what: 'redirect' | 'deauthorize' | 'delete'; url: string }> => [
  { what: 'redirect', url: callbackOf(cfg, id) },
  ...(id === 'threads' ? (['deauthorize', 'delete'] as const).map((what) => ({ what, url: `${cfg.publicBaseUrl}/connect/threads/${what}` })) : []),
];

export const beginLogin = (cfg: Config, id: PageLogin, state: string): { url: string; verifier: string | null } =>
  isMeta(id) ? { url: buildLoginUrl(cfg, state, id), verifier: null } : startLogin(cfg, id, state);

/** Permissions that Tern asks for and this login doesn't have. */
export function missingPermissions(cfg: Config, id: ProviderId, granted: string[]): string[] {
  if (usesKeys(id)) return [];
  return isMeta(id) ? metaScopes(cfg, id).filter((s) => !granted.includes(s)) : missingScopes(id, granted);
}

const DISCOVER: Record<PlainNetwork, (ctx: AppContext, token: string) => Promise<Discovered>> = {
  threads: discoverThreads,
  tiktok: discoverTikTok,
  x: discoverX,
  youtube: discoverYouTube,
  linkedin_pages: discoverLinkedInPages,
  linkedin_profile: discoverLinkedInProfile,
  gbp: discoverBusinessProfiles,
  ga4: discoverAnalytics,
  gsc: discoverSearchConsole,
  gtm: discoverTagManager,
  sheets: discoverSheets,
  google_ads: discoverGoogleAds,
  linkedin_ads: discoverLinkedInAds,
  x_ads: discoverXAds,
};

/** What the form in the web app asks for, and how the keys are tried out. */
export const KEY_LOGINS: Record<KeyService, KeyLogin> = {
  chatgpt_ads: chatgptAdsLogin,
  wordpress: wordpressLogin,
  shopify: shopifyLogin,
  github: githubLogin,
  vercel: vercelLogin,
};

/** Turns the code from the login page into tokens and looks up what they give access to. Nothing is stored yet. */
export async function finishLogin(
  ctx: AppContext,
  id: Exclude<LoginId, KeyService>,
  code: string,
  verifier: string | null,
): Promise<{ tokens: Tokens; found: Discovered } | 'missing_permissions' | 'nothing_found'> {
  let login: { tokens: Tokens; found: Discovered };
  if (id === 'meta_pages') login = await finishFacebookLogin(ctx, code);
  else if (id === 'meta_ads') login = await finishMetaAdsLogin(ctx, code);
  else {
    const tokens = await exchangeCode(ctx.fetch, ctx.cfg, id, code, verifier);
    if (needsAllScopes(id) && missingScopes(id, tokens.scopes).length > 0) return 'missing_permissions';
    login = { tokens, found: await DISCOVER[id](ctx, tokens.accessToken) };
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
    case 'page_publish_story':
      return publishPageStory(ctx, channel, step.args);
    case 'threads_create_post':
      return publishThreadsPost(ctx, channel, step.args);
    case 'tiktok_create_post':
      return publishTikTokPost(ctx, channel, step.args);
    case 'tiktok_send_draft':
      return sendTikTokDraft(ctx, channel, step.args);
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

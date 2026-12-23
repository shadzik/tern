import type { Config } from '../config.js';
import type { GraphClient } from './graph.js';

/**
 * Permissions for the "Instagram API with Facebook Login" setup (graph.facebook.com).
 * business_management is needed when the Page is managed through a business portfolio.
 */
export const REQUIRED_SCOPES = [
  'instagram_basic',
  'instagram_manage_insights',
  'instagram_manage_comments',
  'instagram_content_publish',
  'pages_show_list',
  'pages_read_engagement',
  'business_management',
] as const;

/** Permissions for reading and posting to Facebook Pages. Asked for only when somebody connects Facebook. */
export const PAGE_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_read_user_content',
  'pages_manage_posts',
  'pages_manage_engagement',
  'read_insights',
  'business_management',
] as const;

/** Permissions for Meta Ads. The Page ones are for the Pages that ads appear under. */
export const ADS_SCOPES = ['ads_read', 'ads_management', 'pages_show_list', 'pages_read_engagement', 'business_management'] as const;

export type MetaLogin = 'meta_ig' | 'meta_pages' | 'meta_ads';

export const metaScopes = (cfg: Config, login: MetaLogin): string[] =>
  login === 'meta_ads'
    ? [...ADS_SCOPES]
    : login === 'meta_pages'
      ? [...PAGE_SCOPES]
      : [...REQUIRED_SCOPES, ...(cfg.meta.deletePosts ? ['instagram_manage_contents'] : [])];

export function buildLoginUrl(cfg: Config, state: string, login: MetaLogin = 'meta_ig'): string {
  const configId = { meta_ig: cfg.meta.loginConfigId, meta_pages: cfg.meta.pagesLoginConfigId, meta_ads: cfg.meta.adsLoginConfigId }[login];
  const u = new URL(`${cfg.meta.dialogBaseUrl}/${cfg.meta.graphVersion}/dialog/oauth`);
  u.searchParams.set('client_id', cfg.meta.appId);
  u.searchParams.set('redirect_uri', cfg.meta.redirectUri);
  u.searchParams.set('state', state);
  u.searchParams.set('response_type', 'code');
  if (configId) {
    // Facebook Login for Business: the configuration defines the permissions.
    u.searchParams.set('config_id', configId);
  } else {
    u.searchParams.set('scope', metaScopes(cfg, login).join(','));
  }
  return u.toString();
}

export interface DebugTokenData {
  isValid: boolean;
  userId: string | null;
  expiresAt: number | null;
  dataAccessExpiresAt: number | null;
  scopes: string[];
}

export class MetaOAuth {
  constructor(
    private readonly cfg: Config,
    private readonly graph: GraphClient,
  ) {}

  private get appToken(): string {
    return `${this.cfg.meta.appId}|${this.cfg.meta.appSecret}`;
  }

  async exchangeCode(code: string): Promise<{ accessToken: string; expiresIn: number | null }> {
    const r = await this.graph.get<any>('oauth/access_token', {
      client_id: this.cfg.meta.appId,
      client_secret: this.cfg.meta.appSecret,
      redirect_uri: this.cfg.meta.redirectUri,
      code,
    });
    return { accessToken: String(r.access_token), expiresIn: typeof r.expires_in === 'number' ? r.expires_in : null };
  }

  /** Swaps a short-lived user token for a long-lived one (about 60 days). */
  async exchangeForLongLived(shortToken: string): Promise<{ accessToken: string; expiresIn: number | null }> {
    const r = await this.graph.get<any>('oauth/access_token', {
      grant_type: 'fb_exchange_token',
      client_id: this.cfg.meta.appId,
      client_secret: this.cfg.meta.appSecret,
      fb_exchange_token: shortToken,
    });
    return { accessToken: String(r.access_token), expiresIn: typeof r.expires_in === 'number' ? r.expires_in : null };
  }

  async debugToken(token: string): Promise<DebugTokenData> {
    // The app token is sent as a plain parameter so no appsecret_proof is attached to it.
    const r = await this.graph.get<any>('debug_token', { input_token: token, access_token: this.appToken });
    const d = r.data ?? {};
    const ts = (v: unknown) => (typeof v === 'number' && v > 0 ? v * 1000 : null);
    return {
      isValid: d.is_valid === true,
      userId: d.user_id ? String(d.user_id) : null,
      expiresAt: ts(d.expires_at),
      dataAccessExpiresAt: ts(d.data_access_expires_at),
      scopes: Array.isArray(d.scopes) ? d.scopes.map(String) : [],
    };
  }

  async me(token: string): Promise<{ id: string; name: string }> {
    const r = await this.graph.get<any>('me', { fields: 'id,name' }, token);
    return { id: String(r.id), name: String(r.name ?? '') };
  }

  async pagesWithInstagram(userToken: string): Promise<
    Array<{
      pageId: string;
      pageName: string;
      pageToken: string | null;
      ig: null | {
        id: string;
        username: string;
        name: string;
        profilePictureUrl: string | null;
        followersCount: number | null;
        mediaCount: number | null;
      };
    }>
  > {
    const pages = await this.graph.paginate<any>(
      'me/accounts',
      {
        fields:
          'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count}',
        limit: 100,
      },
      userToken,
      500,
    );
    return pages.map((p) => {
      const ig = p.instagram_business_account;
      return {
        pageId: String(p.id),
        pageName: String(p.name ?? ''),
        pageToken: typeof p.access_token === 'string' ? p.access_token : null,
        ig: ig?.id
          ? {
              id: String(ig.id),
              username: String(ig.username ?? ''),
              name: String(ig.name ?? ''),
              profilePictureUrl: typeof ig.profile_picture_url === 'string' ? ig.profile_picture_url : null,
              followersCount: typeof ig.followers_count === 'number' ? ig.followers_count : null,
              mediaCount: typeof ig.media_count === 'number' ? ig.media_count : null,
            }
          : null,
      };
    });
  }
}

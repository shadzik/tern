/** Every network Tern can post to. The ids are also the `provider` of a plan. */
export const NETWORKS = ['meta_ig', 'meta_pages', 'threads', 'tiktok', 'x', 'youtube', 'linkedin_pages', 'linkedin_profile', 'gbp'] as const;
export type NetworkId = (typeof NETWORKS)[number];
/** Instagram came first and keeps its own tables and code; all others share the code in this folder. */
export type OtherNetwork = Exclude<NetworkId, 'meta_ig'>;

/** Everything else that can be connected: numbers, ads and websites. Plans can't post there. */
export const SERVICES = [
  'ga4',
  'gsc',
  'gtm',
  'sheets',
  'meta_ads',
  'google_ads',
  'linkedin_ads',
  'x_ads',
  'chatgpt_ads',
  'wordpress',
  'shopify',
  'github',
  'vercel',
] as const;
export type ServiceId = (typeof SERVICES)[number];

export const PROVIDERS = [...NETWORKS, ...SERVICES] as const;
export type ProviderId = NetworkId | ServiceId;
/** Whatever keeps its login in the `connections` table. */
export type LoginId = OtherNetwork | ServiceId;
export const isService = (id: ProviderId): id is ServiceId => (SERVICES as readonly string[]).includes(id);

/** Connected with keys that an owner pastes into the web app, instead of a login page. */
export const KEY_SERVICES = ['chatgpt_ads', 'wordpress', 'shopify', 'github', 'vercel'] as const satisfies readonly ServiceId[];
export type KeyService = (typeof KEY_SERVICES)[number];
export const usesKeys = (id: ProviderId): id is KeyService => (KEY_SERVICES as readonly string[]).includes(id);

/** Services that answer without anybody connecting an account. */
export type OpenService = 'pagespeed' | 'reddit';

/** Names for tool results. The web app has its own, in each language. */
export const LABELS: Record<ProviderId | OpenService, string> = {
  meta_ig: 'Instagram',
  meta_pages: 'Facebook',
  threads: 'Threads',
  tiktok: 'TikTok',
  x: 'X',
  youtube: 'YouTube',
  linkedin_pages: 'LinkedIn Pages',
  linkedin_profile: 'LinkedIn profile',
  gbp: 'Google Business Profile',
  ga4: 'Google Analytics',
  gsc: 'Google Search Console',
  gtm: 'Google Tag Manager',
  sheets: 'Google Sheets',
  meta_ads: 'Meta Ads',
  google_ads: 'Google Ads',
  linkedin_ads: 'LinkedIn Ads',
  x_ads: 'X Ads',
  chatgpt_ads: 'ChatGPT Ads',
  wordpress: 'WordPress',
  shopify: 'Shopify',
  github: 'GitHub',
  vercel: 'Vercel',
  pagespeed: 'PageSpeed Insights',
  reddit: 'Reddit',
};

/** What tern_connect_link calls each network, and the last part of its connect address. */
export const SOURCES: Record<ProviderId, string> = {
  meta_ig: 'instagram',
  meta_pages: 'facebook',
  threads: 'threads',
  tiktok: 'tiktok',
  x: 'x',
  youtube: 'youtube',
  linkedin_pages: 'linkedin_pages',
  linkedin_profile: 'linkedin_profile',
  gbp: 'business_profile',
  ga4: 'google_analytics',
  gsc: 'search_console',
  gtm: 'tag_manager',
  sheets: 'google_sheets',
  meta_ads: 'meta_ads',
  google_ads: 'google_ads',
  linkedin_ads: 'linkedin_ads',
  x_ads: 'x_ads',
  chatgpt_ads: 'chatgpt_ads',
  wordpress: 'wordpress',
  shopify: 'shopify',
  github: 'github',
  vercel: 'vercel',
};

export const providerOfSource = (source: string): ProviderId | undefined => PROVIDERS.find((n) => SOURCES[n] === source || n === source);

/** The argument that names an account in the tools of each network and service. */
export const ACCOUNT_ARGS: Record<LoginId, string> = {
  meta_pages: 'pageId',
  threads: 'threadsAccountId',
  tiktok: 'tiktokAccountId',
  x: 'xAccountId',
  youtube: 'channelId',
  linkedin_pages: 'organizationId',
  linkedin_profile: 'profileId',
  gbp: 'locationId',
  ga4: 'propertyId',
  gsc: 'siteUrl',
  gtm: 'containerId',
  sheets: 'googleAccountId',
  meta_ads: 'adAccountId',
  google_ads: 'customerId',
  linkedin_ads: 'adAccountId',
  x_ads: 'adAccountId',
  chatgpt_ads: 'adAccountId',
  wordpress: 'site',
  shopify: 'shop',
  github: 'githubAccount',
  vercel: 'teamId',
};

/** One login at a network or service. */
export interface Connection {
  id: string;
  workspaceId: string;
  network: LoginId;
  externalId: string;
  name: string;
  tokenEnc: string;
  tokenExpiresAt: number | null;
  refreshEnc: string | null;
  refreshExpiresAt: number | null;
  scopes: string[];
  status: 'connected' | 'needs_reconnect';
  statusDetail: string | null;
  /** Who logged in. Null if that account is gone. */
  connectedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

/** What a connection gives access to: a Page, profile, channel, location, ad account, property or site. */
export interface Channel {
  workspaceId: string;
  network: LoginId;
  id: string;
  connectionId: string;
  name: string;
  handle: string | null;
  url: string | null;
  /** Facebook gives each Page a token of its own. */
  tokenEnc: string | null;
  followers: number | null;
  /** What only this network needs, e.g. the account a Google location belongs to. */
  data: Record<string, unknown>;
  updatedAt: number;
  /** When the network last confirmed that the login still has this channel. Only kept up to date for YouTube. */
  checkedAt: number;
}

export interface Tokens {
  accessToken: string;
  expiresAt: number | null;
  refreshToken: string | null;
  refreshExpiresAt: number | null;
  scopes: string[];
}

/** What a login gives: who logged in and what they can use. */
export interface Discovered {
  account: { id: string; name: string };
  channels: Array<Pick<Channel, 'id' | 'name'> & Partial<Pick<Channel, 'handle' | 'url' | 'followers' | 'data'>> & { token?: string }>;
}

export interface Published {
  postId: string | null;
  permalink: string | null;
  note?: string;
  /** TikTok's number of a post that it hasn't finished with. The scheduler looks later what became of it. */
  publishId?: string;
}

/** There, people know each other by their handles. */
const BY_HANDLE: readonly LoginId[] = ['threads', 'tiktok', 'x'];
export const shownName = (c: Pick<Channel, 'network' | 'handle' | 'name'>): string => (BY_HANDLE.includes(c.network) && c.handle ? `@${c.handle}` : c.name);

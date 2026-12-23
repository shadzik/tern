/** Every network Tern can post to. The ids are also the `provider` of a plan. */
export const NETWORKS = ['meta_ig', 'meta_pages', 'x', 'youtube', 'linkedin_pages', 'linkedin_profile', 'gbp'] as const;
export type NetworkId = (typeof NETWORKS)[number];
/** Instagram came first and keeps its own tables and code; all others share the code in this folder. */
export type OtherNetwork = Exclude<NetworkId, 'meta_ig'>;

/** Names for tool results. The web app has its own, in each language. */
export const LABELS: Record<NetworkId, string> = {
  meta_ig: 'Instagram',
  meta_pages: 'Facebook',
  x: 'X',
  youtube: 'YouTube',
  linkedin_pages: 'LinkedIn Pages',
  linkedin_profile: 'LinkedIn profile',
  gbp: 'Google Business Profile',
};

/** What tern_connect_link calls each network, and the last part of its connect address. */
export const SOURCES: Record<NetworkId, string> = {
  meta_ig: 'instagram',
  meta_pages: 'facebook',
  x: 'x',
  youtube: 'youtube',
  linkedin_pages: 'linkedin_pages',
  linkedin_profile: 'linkedin_profile',
  gbp: 'business_profile',
};

export const networkOfSource = (source: string): NetworkId | undefined => NETWORKS.find((n) => SOURCES[n] === source || n === source);

/** One login at a network. */
export interface Connection {
  id: string;
  workspaceId: string;
  network: OtherNetwork;
  externalId: string;
  name: string;
  tokenEnc: string;
  tokenExpiresAt: number | null;
  refreshEnc: string | null;
  refreshExpiresAt: number | null;
  scopes: string[];
  status: 'connected' | 'needs_reconnect';
  statusDetail: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A Page, profile, channel or location that a connection can read and post to. */
export interface Channel {
  workspaceId: string;
  network: OtherNetwork;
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
}

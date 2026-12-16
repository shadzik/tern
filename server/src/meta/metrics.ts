/**
 * Which IG media insight metrics each media product type supports
 * (Meta "IG Media Insights" reference, Graph API v27.0, Facebook Login setup).
 * Requesting an unsupported metric fails the whole request, so the server filters per media item.
 */
export type ProductType = 'FEED' | 'REELS' | 'STORY' | 'AD';

const FEED = [
  'comments',
  'facebook_views',
  'follows',
  'likes',
  'profile_activity',
  'profile_visits',
  'reach',
  'reposts',
  'saved',
  'shares',
  'total_interactions',
  'views',
  'viewers',
  'total_comments',
  'total_likes',
  'total_views',
  'total_viewers',
  // Deprecated: only returned for media created before 2024-07-02.
  'impressions',
] as const;

const REELS = [
  'comments',
  'crossposted_views',
  'facebook_views',
  'ig_reels_avg_watch_time',
  'ig_reels_video_view_total_time',
  'likes',
  'reach',
  'reels_skip_rate',
  'reposts',
  'saved',
  'shares',
  'total_interactions',
  'views',
  'viewers',
  'total_comments',
  'total_likes',
  'total_views',
  'total_viewers',
] as const;

const STORY = [
  'facebook_views',
  'follows',
  'link_clicks',
  'navigation',
  'profile_activity',
  'profile_visits',
  'reach',
  'replies',
  'reposts',
  'shares',
  'total_interactions',
  'views',
  'viewers',
  'total_views',
  'total_viewers',
  'impressions',
] as const;

export const SUPPORTED_METRICS: Record<ProductType, ReadonlySet<string>> = {
  FEED: new Set(FEED),
  REELS: new Set(REELS),
  STORY: new Set(STORY),
  AD: new Set<string>(),
};

export const ALL_MEDIA_METRICS: ReadonlySet<string> = new Set([...FEED, ...REELS, ...STORY]);

/** Metrics that fail for reels that were not cross-posted to Facebook; never requested by default. */
export const RISKY_METRICS: ReadonlySet<string> = new Set(['crossposted_views', 'facebook_views']);

export const DEFAULT_MEDIA_METRICS: Record<ProductType, string[]> = {
  FEED: ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'profile_visits', 'follows'],
  REELS: [
    'views',
    'reach',
    'likes',
    'comments',
    'shares',
    'saved',
    'total_interactions',
    'ig_reels_avg_watch_time',
    'reels_skip_rate',
  ],
  STORY: ['views', 'reach', 'replies', 'shares', 'total_interactions', 'navigation', 'follows', 'profile_visits'],
  AD: [],
};

/** Metrics that need a breakdown to be meaningful; Meta returns them as total_value with breakdown results. */
export const BREAKDOWN_FOR: Record<string, string> = {
  navigation: 'story_navigation_action_type',
  profile_activity: 'action_type',
};

export function normalizeProductType(mediaProductType: string | undefined, mediaType: string | undefined): ProductType {
  switch ((mediaProductType ?? '').toUpperCase()) {
    case 'REELS':
      return 'REELS';
    case 'STORY':
      return 'STORY';
    case 'AD':
      return 'AD';
    case 'FEED':
      return 'FEED';
    default:
      // media_product_type is always present with Facebook Login; fall back conservatively.
      return (mediaType ?? '').toUpperCase() === 'VIDEO' ? 'REELS' : 'FEED';
  }
}

export function splitMetrics(
  requested: string[],
  productType: ProductType,
): { send: string[]; skipped: Array<{ metric: string; reason: string }> } {
  const supported = SUPPORTED_METRICS[productType];
  const send: string[] = [];
  const skipped: Array<{ metric: string; reason: string }> = [];
  for (const m of requested) {
    if (!ALL_MEDIA_METRICS.has(m)) skipped.push({ metric: m, reason: 'unknown_metric' });
    else if (!supported.has(m)) skipped.push({ metric: m, reason: `not_supported_for_${productType.toLowerCase()}` });
    else if (!send.includes(m)) send.push(m);
  }
  return { send, skipped };
}

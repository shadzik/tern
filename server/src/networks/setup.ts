/** What whoever runs the server has to set up before a network or service can be connected. */
import { GOOGLE_SERVICES, type Config } from '../config.js';
import type { Lang } from '../web/i18n/index.js';
import { loginApp } from './oauth.js';
import { usesKeys, type KeyService, type ProviderId } from './types.js';

/** Whatever is connected on a login page. */
export type PageLogin = Exclude<ProviderId, KeyService>;

/** The lines in .env: the two keys of the developer app, and for some a switch, because several services share one app. */
const LINES: Record<PageLogin, readonly [id: string, secret: string, on?: string]> = {
  meta_ig: ['META_APP_ID', 'META_APP_SECRET'],
  meta_pages: ['META_APP_ID', 'META_APP_SECRET'],
  threads: ['THREADS_APP_ID', 'THREADS_APP_SECRET'],
  tiktok: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'],
  x: ['X_CLIENT_ID', 'X_CLIENT_SECRET'],
  youtube: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  linkedin_pages: ['LINKEDIN_PAGES_CLIENT_ID', 'LINKEDIN_PAGES_CLIENT_SECRET'],
  linkedin_profile: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
  gbp: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_BUSINESS_PROFILE=true'],
  ga4: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_SERVICES=google_analytics'],
  gsc: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_SERVICES=search_console'],
  gtm: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_SERVICES=tag_manager'],
  sheets: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_SERVICES=google_sheets'],
  google_ads: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_SERVICES=google_ads'],
  meta_ads: ['META_APP_ID', 'META_APP_SECRET', 'META_ADS=true'],
  linkedin_ads: ['LINKEDIN_ADS_CLIENT_ID', 'LINKEDIN_ADS_CLIENT_SECRET'],
  x_ads: ['X_ADS_CLIENT_ID', 'X_ADS_CLIENT_SECRET'],
};

export const settingsOf = (id: PageLogin): readonly string[] => LINES[id].filter((line) => line !== undefined);

const isOn = ({ meta, google }: Config, id: PageLogin): boolean => {
  if (id === 'meta_ads') return meta.ads;
  if (id === 'gbp') return google.businessProfile;
  if (id === 'ga4' || id === 'gsc' || id === 'gtm' || id === 'sheets' || id === 'google_ads') return google.services.includes(id);
  return true;
};

/** One line names all of Google's services, so whoever adds one has to keep the others. */
function withOthers({ google }: Config, line: string): string {
  const [name, service] = line.split('=');
  if (name !== 'GOOGLE_SERVICES') return line;
  const others = Object.entries(GOOGLE_SERVICES).flatMap(([other, id]) => (google.services.includes(id) ? [other] : []));
  return `${name}=${[...others, service].join(',')}`;
}

/** The lines that are still missing in .env, or have to change there. None for services where people paste a key of their own. */
export function missingSettings(cfg: Config, id: ProviderId): readonly string[] {
  if (usesKeys(id)) return [];
  const app = id === 'meta_ig' || id === 'meta_pages' || id === 'meta_ads' ? { clientId: cfg.meta.appId, clientSecret: cfg.meta.appSecret } : loginApp(cfg, id);
  const isSet = [app.clientId !== '', app.clientSecret !== '', isOn(cfg, id)];
  return settingsOf(id).flatMap((line, i) => (isSet[i] ? [] : [withOthers(cfg, line)]));
}

const GUIDE = 'https://github.com/shadzik/tern/blob/main/docs';
const GOOGLE = { en: 'google-analytics-search-console-tag-manager-and-sheets', de: 'google-analytics-search-console-tag-manager-und-sheets' };
const META = { en: 'instagram-and-facebook-pages', de: 'instagram-und-facebook-seiten' };
/** The chapter of docs/connections.md about it, and the one in the German guide if it is called differently there. */
const CHAPTERS: Record<PageLogin, string | { en: string; de: string }> = {
  meta_ig: META,
  meta_pages: META,
  threads: 'threads',
  tiktok: 'tiktok',
  x: 'x',
  youtube: 'youtube',
  linkedin_pages: 'linkedin',
  linkedin_profile: 'linkedin',
  gbp: { en: 'google-business-profile', de: 'google-unternehmensprofil' },
  ga4: GOOGLE,
  gsc: GOOGLE,
  gtm: GOOGLE,
  sheets: GOOGLE,
  google_ads: 'google-ads',
  meta_ads: { en: 'meta-ads-and-the-ad-library', de: 'meta-ads-und-die-werbebibliothek' },
  linkedin_ads: 'linkedin-ads',
  x_ads: 'x-ads',
};

/** Where the guide explains the developer app. There is none in Polish. */
export function guideTo(id: PageLogin, lang: Lang): string {
  const chapter = CHAPTERS[id];
  const l = lang === 'de' ? 'de' : 'en';
  return `${GUIDE}/connections${l === 'de' ? '.de' : ''}.md#${typeof chapter === 'string' ? chapter : chapter[l]}`;
}

import path from 'node:path';
import { z } from 'zod';

export const SERVER_NAME = 'tern';
export const SERVER_VERSION = '0.3.0';
/** The single OAuth scope that grants access to the MCP tools. */
export const MCP_SCOPE = 'tern';

const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())));

/** What GOOGLE_SERVICES can name, and Tern's id for each. */
export const GOOGLE_SERVICES = { google_analytics: 'ga4', search_console: 'gsc', tag_manager: 'gtm', google_sheets: 'sheets', google_ads: 'google_ads' } as const;
export type GoogleService = (typeof GOOGLE_SERVICES)[keyof typeof GOOGLE_SERVICES];

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  HOST: z.string().default('127.0.0.1'),
  /** Public origin of this server, e.g. https://tern.example.com (no trailing slash, no path). */
  PUBLIC_BASE_URL: z.string().url(),
  /** Origin Meta uses to download media for publishing. Defaults to PUBLIC_BASE_URL. Must be reachable from the internet. */
  MEDIA_PUBLIC_BASE_URL: z.string().url().optional(),
  DATA_DIR: z.string().default('./data'),
  /** A folder for a daily copy of the data, best on another disk. Without it, there are no backups. */
  BACKUP_DIR: z.string().trim().default(''),
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(1).max(3650).default(14),
  /** How long pictures and videos stay after the last post with them went out. Without it, for as long as nobody deletes them. TikTok can take two days to fetch them. */
  KEEP_PUBLISHED_FILES_DAYS: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().min(3).max(3650).optional()),
  /** 32 random bytes, base64. Generate with `npm run cli -- gen-key`. */
  ENCRYPTION_KEY: z.string().min(1),
  META_APP_ID: z.string().default(''),
  META_APP_SECRET: z.string().default(''),
  /** Optional Facebook Login for Business configuration id. When set, it replaces the scope list in the login dialog. */
  META_LOGIN_CONFIG_ID: z.string().default(''),
  META_GRAPH_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/, 'META_GRAPH_VERSION must look like v27.0')
    .default('v27.0'),
  META_GRAPH_BASE_URL: z.string().url().default('https://graph.facebook.com'),
  META_DIALOG_BASE_URL: z.string().url().default('https://www.facebook.com'),
  /** The same for connecting Facebook Pages. Without it, META_LOGIN_CONFIG_ID is used for both. */
  META_PAGES_LOGIN_CONFIG_ID: z.string().default(''),
  /** Offers Meta Ads. The Meta app needs the Marketing API with ads_read and ads_management for it. */
  META_ADS: boolish.default(false),
  META_ADS_LOGIN_CONFIG_ID: z.string().default(''),
  /** Lets Tern delete Instagram posts. The Meta app needs the permission instagram_manage_contents for it. */
  INSTAGRAM_DELETE_POSTS: boolish.default(false),
  /** The "Threads app ID" and "Threads app secret" of a Meta app with the Threads use case. They differ from the app's own. */
  THREADS_APP_ID: z.string().trim().default(''),
  THREADS_APP_SECRET: z.string().trim().default(''),
  TIKTOK_CLIENT_KEY: z.string().trim().default(''),
  TIKTOK_CLIENT_SECRET: z.string().trim().default(''),
  /** TikTok has checked the app. Before that, posts through it can only be seen by the account itself. */
  TIKTOK_AUDITED: boolish.default(false),
  /** One developer app per network. A network without one is simply not offered. */
  X_CLIENT_ID: z.string().trim().default(''),
  X_CLIENT_SECRET: z.string().trim().default(''),
  /** An app of its own for ads: X keeps one login per person and app, so sharing one would end the other login. */
  X_ADS_CLIENT_ID: z.string().trim().default(''),
  X_ADS_CLIENT_SECRET: z.string().trim().default(''),
  /** Everything from Google. */
  GOOGLE_CLIENT_ID: z.string().trim().default(''),
  GOOGLE_CLIENT_SECRET: z.string().trim().default(''),
  /** Google opens the Business Profile APIs only to projects it approved, so that connection is switched on separately. */
  GOOGLE_BUSINESS_PROFILE: boolish.default(false),
  /** Google's other services to offer, separated by commas. Each one's API has to be switched on in the Google Cloud project. */
  GOOGLE_SERVICES: z
    .string()
    .default('')
    .transform((v, c) => {
      const names = v.split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);
      const wrong = names.find((n) => !Object.hasOwn(GOOGLE_SERVICES, n));
      if (wrong) c.addIssue({ code: 'custom', message: `unknown service "${wrong}"; use ${Object.keys(GOOGLE_SERVICES).join(', ')}` });
      return names.map((n) => GOOGLE_SERVICES[n as keyof typeof GOOGLE_SERVICES]);
    }),
  /** Optional: PageSpeed Insights answers more often with a key. */
  PAGESPEED_API_KEY: z.string().trim().default(''),
  /** App with "Share on LinkedIn" and "Sign In with LinkedIn using OpenID Connect": posts to personal profiles. */
  LINKEDIN_CLIENT_ID: z.string().trim().default(''),
  LINKEDIN_CLIENT_SECRET: z.string().trim().default(''),
  /** App with the Community Management API: company Pages. LinkedIn wants it in an app of its own. */
  LINKEDIN_PAGES_CLIENT_ID: z.string().trim().default(''),
  LINKEDIN_PAGES_CLIENT_SECRET: z.string().trim().default(''),
  /** App with the Advertising API. */
  LINKEDIN_ADS_CLIENT_ID: z.string().trim().default(''),
  LINKEDIN_ADS_CLIENT_SECRET: z.string().trim().default(''),
  LINKEDIN_VERSION: z
    .string()
    .regex(/^\d{6}$/, 'LINKEDIN_VERSION must look like 202611')
    .default('202611'),
  /** Lets Claude search Reddit. */
  REDDIT_CLIENT_ID: z.string().trim().default(''),
  REDDIT_CLIENT_SECRET: z.string().trim().default(''),
  /** Has pictures made by OpenAI, which costs money for each one. Not named like the usual key, so that nobody switches this on by accident. */
  OPENAI_IMAGE_KEY: z.string().trim().default(''),
  OPENAI_IMAGE_MODEL: z.string().trim().min(1).default('gpt-image-2.6-flare'),
  /** The better, the more expensive and the slower. */
  OPENAI_IMAGE_QUALITY: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  /** Mail server for sending emails: port 465 for TLS from the start, any other for STARTTLS. Without a host, no emails are sent. */
  SMTP_HOST: z.string().trim().default(''),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().trim().default(''),
  SMTP_PASSWORD: z.string().default(''),
  /** The sender, as an address or as "Name <address>". */
  MAIL_FROM: z.string().trim().default(''),
  /** Express "trust proxy" setting: false, true, a hop count, or a comma-separated list of addresses/subnets. */
  TRUST_PROXY: z.string().default('false'),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
  /** Scheduled posts that go out side by side. Mostly they wait for a network, but each video that Tern sends itself takes up to 32 MB of memory. */
  MAX_PARALLEL_POSTS: z.coerce.number().int().min(1).max(200).default(25),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(3600),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(3600).default(30 * 24 * 3600),
  /** Seconds a direct publish tool call waits for the network before returning a job id. */
  PUBLISH_WAIT_SECONDS: z.coerce.number().int().min(0).max(300).default(50),
  /** Allow publishing even when MEDIA_PUBLIC_BASE_URL is a loopback/private address (tests only). */
  ALLOW_PRIVATE_MEDIA_URLS: boolish.default(false),
  /** How often to ask a network whether it has processed a photo or video, in milliseconds (tests shorten it). */
  CONTAINER_POLL_MS: z.coerce.number().int().min(10).default(5000),
  /** Stop waiting for media that is still processing after this many seconds. */
  CONTAINER_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(600),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

export type Config = {
  port: number;
  host: string;
  publicBaseUrl: string;
  mediaPublicBaseUrl: string;
  mcpUrl: string;
  dataDir: string;
  /** Null: Tern makes no backups. */
  backup: { dir: string; keepDays: number } | null;
  /** Null: Tern deletes no files by itself. */
  keepPublishedFilesDays: number | null;
  encryptionKey: Buffer;
  meta: {
    appId: string;
    appSecret: string;
    loginConfigId: string;
    pagesLoginConfigId: string;
    ads: boolean;
    adsLoginConfigId: string;
    deletePosts: boolean;
    graphVersion: string;
    graphBaseUrl: string;
    dialogBaseUrl: string;
    redirectUri: string;
  };
  threads: OAuthApp;
  tiktok: OAuthApp & { audited: boolean };
  x: OAuthApp;
  xAds: OAuthApp;
  google: OAuthApp & { businessProfile: boolean; services: GoogleService[] };
  pageSpeedKey: string;
  linkedin: OAuthApp;
  linkedinPages: OAuthApp;
  linkedinAds: OAuthApp;
  reddit: OAuthApp;
  /** Null: Tern makes no pictures. */
  images: { key: string; model: string; quality: string } | null;
  linkedinVersion: string;
  /** Null: Tern can't send emails. */
  mail: { host: string; port: number; user: string; password: string; from: { name: string; address: string } } | null;
  trustProxy: boolean | number | string;
  schedulerIntervalMs: number;
  maxParallelPosts: number;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  publishWaitSeconds: number;
  allowPrivateMediaUrls: boolean;
  containerPollMs: number;
  containerTimeoutSeconds: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
};

function normalizeOrigin(raw: string, name: string): string {
  const u = new URL(raw);
  if (u.search || u.hash) throw new Error(`${name} must not contain a query string or fragment`);
  if (u.pathname !== '/' && u.pathname !== '') throw new Error(`${name} must be an origin without a path (got ${raw})`);
  return u.origin;
}

function oauthApp(prefix: string, clientId: string, clientSecret: string, [id, secret] = ['CLIENT_ID', 'CLIENT_SECRET']): OAuthApp {
  if (!clientId !== !clientSecret) throw new Error(`Set both ${prefix}_${id} and ${prefix}_${secret}, or neither.`);
  return { clientId, clientSecret };
}

function mailSettings(e: z.infer<typeof EnvSchema>): Config['mail'] {
  if (!e.SMTP_HOST) return null;
  const [, quoted, plain, inside, alone] = /^(?:(?:"([^"]*)"|([^"<>]*?))\s*<([^<>\s]+)>|([^<>\s]+))$/.exec(e.MAIL_FROM) ?? [];
  const address = inside ?? alone ?? '';
  if (!/^[^\s@,;:"]+@[^\s@,;:"]+$/.test(address)) {
    throw new Error('SMTP_HOST needs a sender in MAIL_FROM, such as tern@example.com or Tern <tern@example.com>.');
  }
  if (!e.SMTP_USER !== !e.SMTP_PASSWORD) throw new Error('Set both SMTP_USER and SMTP_PASSWORD, or neither.');
  return { host: e.SMTP_HOST, port: e.SMTP_PORT, user: e.SMTP_USER, password: e.SMTP_PASSWORD, from: { name: (quoted ?? plain ?? '').trim(), address } };
}

function backupSettings(e: z.infer<typeof EnvSchema>): Config['backup'] {
  if (!e.BACKUP_DIR) return null;
  const [dir, data] = [path.resolve(e.BACKUP_DIR), path.resolve(e.DATA_DIR)];
  if (`${dir}${path.sep}`.startsWith(`${data}${path.sep}`) || `${data}${path.sep}`.startsWith(`${dir}${path.sep}`)) {
    throw new Error('BACKUP_DIR and DATA_DIR must be two folders, and neither may be inside the other.');
  }
  return { dir, keepDays: e.BACKUP_KEEP_DAYS };
}

function parseTrustProxy(raw: string): boolean | number | string {
  const v = raw.trim().toLowerCase();
  if (v === 'false' || v === '') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return raw.trim();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const e = parsed.data;
  const key = Buffer.from(e.ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) {
    throw new Error('ENCRYPTION_KEY must be 32 bytes encoded as base64 (run `npm run cli -- gen-key`).');
  }
  const publicBaseUrl = normalizeOrigin(e.PUBLIC_BASE_URL, 'PUBLIC_BASE_URL');
  const mediaPublicBaseUrl = normalizeOrigin(e.MEDIA_PUBLIC_BASE_URL ?? e.PUBLIC_BASE_URL, 'MEDIA_PUBLIC_BASE_URL');
  return {
    port: e.PORT,
    host: e.HOST,
    publicBaseUrl,
    mediaPublicBaseUrl,
    mcpUrl: `${publicBaseUrl}/mcp`,
    dataDir: path.resolve(e.DATA_DIR),
    backup: backupSettings(e),
    keepPublishedFilesDays: e.KEEP_PUBLISHED_FILES_DAYS ?? null,
    encryptionKey: key,
    meta: {
      appId: e.META_APP_ID,
      appSecret: e.META_APP_SECRET,
      loginConfigId: e.META_LOGIN_CONFIG_ID,
      pagesLoginConfigId: e.META_PAGES_LOGIN_CONFIG_ID || e.META_LOGIN_CONFIG_ID,
      ads: e.META_ADS,
      adsLoginConfigId: e.META_ADS_LOGIN_CONFIG_ID || e.META_LOGIN_CONFIG_ID,
      deletePosts: e.INSTAGRAM_DELETE_POSTS,
      graphVersion: e.META_GRAPH_VERSION,
      graphBaseUrl: e.META_GRAPH_BASE_URL.replace(/\/+$/, ''),
      dialogBaseUrl: e.META_DIALOG_BASE_URL.replace(/\/+$/, ''),
      redirectUri: `${publicBaseUrl}/connect/meta/callback`,
    },
    threads: oauthApp('THREADS', e.THREADS_APP_ID, e.THREADS_APP_SECRET, ['APP_ID', 'APP_SECRET']),
    tiktok: { ...oauthApp('TIKTOK', e.TIKTOK_CLIENT_KEY, e.TIKTOK_CLIENT_SECRET, ['CLIENT_KEY', 'CLIENT_SECRET']), audited: e.TIKTOK_AUDITED },
    x: oauthApp('X', e.X_CLIENT_ID, e.X_CLIENT_SECRET),
    xAds: oauthApp('X_ADS', e.X_ADS_CLIENT_ID, e.X_ADS_CLIENT_SECRET),
    google: {
      ...oauthApp('GOOGLE', e.GOOGLE_CLIENT_ID, e.GOOGLE_CLIENT_SECRET),
      businessProfile: e.GOOGLE_BUSINESS_PROFILE,
      services: e.GOOGLE_SERVICES,
    },
    pageSpeedKey: e.PAGESPEED_API_KEY,
    linkedin: oauthApp('LINKEDIN', e.LINKEDIN_CLIENT_ID, e.LINKEDIN_CLIENT_SECRET),
    linkedinPages: oauthApp('LINKEDIN_PAGES', e.LINKEDIN_PAGES_CLIENT_ID, e.LINKEDIN_PAGES_CLIENT_SECRET),
    linkedinAds: oauthApp('LINKEDIN_ADS', e.LINKEDIN_ADS_CLIENT_ID, e.LINKEDIN_ADS_CLIENT_SECRET),
    reddit: oauthApp('REDDIT', e.REDDIT_CLIENT_ID, e.REDDIT_CLIENT_SECRET),
    images: e.OPENAI_IMAGE_KEY ? { key: e.OPENAI_IMAGE_KEY, model: e.OPENAI_IMAGE_MODEL, quality: e.OPENAI_IMAGE_QUALITY } : null,
    linkedinVersion: e.LINKEDIN_VERSION,
    mail: mailSettings(e),
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    schedulerIntervalMs: e.SCHEDULER_INTERVAL_MS,
    maxParallelPosts: e.MAX_PARALLEL_POSTS,
    accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: e.REFRESH_TOKEN_TTL_SECONDS,
    publishWaitSeconds: e.PUBLISH_WAIT_SECONDS,
    allowPrivateMediaUrls: e.ALLOW_PRIVATE_MEDIA_URLS,
    containerPollMs: e.CONTAINER_POLL_MS,
    containerTimeoutSeconds: e.CONTAINER_TIMEOUT_SECONDS,
    logLevel: e.LOG_LEVEL,
  };
}

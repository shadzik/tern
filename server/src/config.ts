import path from 'node:path';
import { z } from 'zod';

export const SERVER_NAME = 'tern';
export const SERVER_VERSION = '0.2.0';
/** The single OAuth scope that grants access to the MCP tools. */
export const MCP_SCOPE = 'tern';

const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())));

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  HOST: z.string().default('127.0.0.1'),
  /** Public origin of this server, e.g. https://tern.example.com (no trailing slash, no path). */
  PUBLIC_BASE_URL: z.string().url(),
  /** Origin Meta uses to download media for publishing. Defaults to PUBLIC_BASE_URL. Must be reachable from the internet. */
  MEDIA_PUBLIC_BASE_URL: z.string().url().optional(),
  DATA_DIR: z.string().default('./data'),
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
  /** One developer app per network. A network without one is simply not offered. */
  X_CLIENT_ID: z.string().trim().default(''),
  X_CLIENT_SECRET: z.string().trim().default(''),
  /** YouTube and Google Business Profile. */
  GOOGLE_CLIENT_ID: z.string().trim().default(''),
  GOOGLE_CLIENT_SECRET: z.string().trim().default(''),
  /** Google opens the Business Profile APIs only to projects it approved, so that connection is switched on separately. */
  GOOGLE_BUSINESS_PROFILE: boolish.default(false),
  /** App with "Share on LinkedIn" and "Sign In with LinkedIn using OpenID Connect": posts to personal profiles. */
  LINKEDIN_CLIENT_ID: z.string().trim().default(''),
  LINKEDIN_CLIENT_SECRET: z.string().trim().default(''),
  /** App with the Community Management API: company Pages. LinkedIn wants it in an app of its own. */
  LINKEDIN_PAGES_CLIENT_ID: z.string().trim().default(''),
  LINKEDIN_PAGES_CLIENT_SECRET: z.string().trim().default(''),
  LINKEDIN_VERSION: z
    .string()
    .regex(/^\d{6}$/, 'LINKEDIN_VERSION must look like 202611')
    .default('202611'),
  /** Express "trust proxy" setting: false, true, a hop count, or a comma-separated list of addresses/subnets. */
  TRUST_PROXY: z.string().default('false'),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(1000).default(30_000),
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
  encryptionKey: Buffer;
  meta: {
    appId: string;
    appSecret: string;
    loginConfigId: string;
    pagesLoginConfigId: string;
    graphVersion: string;
    graphBaseUrl: string;
    dialogBaseUrl: string;
    redirectUri: string;
  };
  x: OAuthApp;
  google: OAuthApp & { businessProfile: boolean };
  linkedin: OAuthApp;
  linkedinPages: OAuthApp;
  linkedinVersion: string;
  trustProxy: boolean | number | string;
  schedulerIntervalMs: number;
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

function oauthApp(prefix: string, clientId: string, clientSecret: string): OAuthApp {
  if (!clientId !== !clientSecret) throw new Error(`Set both ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET, or neither.`);
  return { clientId, clientSecret };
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
    encryptionKey: key,
    meta: {
      appId: e.META_APP_ID,
      appSecret: e.META_APP_SECRET,
      loginConfigId: e.META_LOGIN_CONFIG_ID,
      pagesLoginConfigId: e.META_PAGES_LOGIN_CONFIG_ID || e.META_LOGIN_CONFIG_ID,
      graphVersion: e.META_GRAPH_VERSION,
      graphBaseUrl: e.META_GRAPH_BASE_URL.replace(/\/+$/, ''),
      dialogBaseUrl: e.META_DIALOG_BASE_URL.replace(/\/+$/, ''),
      redirectUri: `${publicBaseUrl}/connect/meta/callback`,
    },
    x: oauthApp('X', e.X_CLIENT_ID, e.X_CLIENT_SECRET),
    google: { ...oauthApp('GOOGLE', e.GOOGLE_CLIENT_ID, e.GOOGLE_CLIENT_SECRET), businessProfile: e.GOOGLE_BUSINESS_PROFILE },
    linkedin: oauthApp('LINKEDIN', e.LINKEDIN_CLIENT_ID, e.LINKEDIN_CLIENT_SECRET),
    linkedinPages: oauthApp('LINKEDIN_PAGES', e.LINKEDIN_PAGES_CLIENT_ID, e.LINKEDIN_PAGES_CLIENT_SECRET),
    linkedinVersion: e.LINKEDIN_VERSION,
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    schedulerIntervalMs: e.SCHEDULER_INTERVAL_MS,
    accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: e.REFRESH_TOKEN_TTL_SECONDS,
    publishWaitSeconds: e.PUBLISH_WAIT_SECONDS,
    allowPrivateMediaUrls: e.ALLOW_PRIVATE_MEDIA_URLS,
    containerPollMs: e.CONTAINER_POLL_MS,
    containerTimeoutSeconds: e.CONTAINER_TIMEOUT_SECONDS,
    logLevel: e.LOG_LEVEL,
  };
}

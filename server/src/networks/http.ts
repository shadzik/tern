import { AUTH_CODES, RATE_LIMIT_CODES, TRANSIENT_CODES, isPermissionCode } from '../meta/graph.js';
import { LABELS, usesKeys, type LoginId, type OpenService } from './types.js';

export type ApiId = LoginId | OpenService;

export type ErrorKind =
  /** The token is no longer accepted. */
  | 'auth'
  | 'permission'
  | 'rate_limit'
  /** The network refused the request as it is; the same request will be refused again. */
  | 'rejected'
  /** A passing problem: no connection, a timeout, or an error on the network's side. */
  | 'transient';

/** An error answer, or no answer, from a network other than Instagram and Facebook (those use MetaApiError). */
export class ApiError extends Error {
  readonly network: ApiId;
  readonly kind: ErrorKind;
  readonly httpStatus: number;
  readonly code: string | undefined;
  /** True when something may have been published although no usable answer arrived. */
  readonly uncertain: boolean;

  constructor(network: ApiId, o: { kind: ErrorKind; message: string; httpStatus?: number; code?: string; uncertain?: boolean }) {
    super(o.message);
    this.name = 'ApiError';
    this.network = network;
    this.kind = o.kind;
    this.httpStatus = o.httpStatus ?? 0;
    this.code = o.code;
    this.uncertain = o.uncertain ?? false;
  }

  /** The network doesn't accept the app itself, so logging in again would not help. */
  get wrongApp(): boolean {
    return !usesKeys(this.network as LoginId) && (this.code === 'invalid_client' || this.code === 'unauthorized_client');
  }

  /** What to do about it, for errors where that isn't obvious from the network's own words. */
  get hint(): string | undefined {
    const label = LABELS[this.network];
    if (this.wrongApp) return `${label} does not accept the app's client id and secret. Check them in the server's settings.`;
    if (this.kind === 'auth') return `The ${label} login must be reconnected.`;
    if (this.network === 'tiktok' && this.code && TIKTOK_HINTS[this.code]) return TIKTOK_HINTS[this.code];
    if (this.network === 'x' && this.httpStatus === 402) return 'X charges for API calls: the developer account needs credits (console.x.com).';
    if (this.kind === 'permission') return `The ${label} connection may lack a permission, or the account may not be allowed to do this.`;
    if (this.kind === 'rate_limit') return `${label} limit reached; try later.`;
    return undefined;
  }
}

/** What TikTok's own words leave open. */
const TIKTOK_HINTS: Record<string, string> = {
  unaudited_client_can_only_post_to_private_accounts: 'Until TikTok has checked the app of this server, the TikTok account must be set to private.',
  url_ownership_unverified: 'TikTok only loads pictures from a domain that the server admin has confirmed in the TikTok app.',
  spam_risk_too_many_pending_share: 'Five drafts are already waiting in the TikTok app: post or delete one there first.',
  spam_risk_too_many_posts: 'TikTok takes no more posts from apps for this account today.',
  spam_risk_user_banned_from_posting: 'TikTok does not let this account post at the moment.',
  reached_active_user_cap: 'TikTok lets no more people post through the app of this server today.',
  app_version_check_failed: 'The TikTok app on the phone is too old for this and needs an update.',
};

export interface ApiRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  token?: string;
  json?: unknown;
  form?: Record<string, string>;
  body?: Uint8Array | FormData;
  timeoutMs?: number;
  /** The call makes something public. It is never repeated, and a missing answer means "may have happened". */
  publishes?: boolean;
  /** Answers besides 2xx that are not errors. */
  accept?: number[];
}

export interface ApiResponse {
  status: number;
  headers: Headers;
  body: any;
}

const QUOTA = /quota|ratelimit|rate_limit|uploadlimit|limitexceeded/i;

/** Finds the code and message in the error formats of X, Google, LinkedIn, Threads, TikTok and Facebook's upload address. */
function explain(body: any): { code?: string; reason?: string; message?: string } {
  if (!body || typeof body !== 'object') return {};
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/<[^>]+>/g, '').trim() : undefined);
  const e = body.error ?? body.debug_info;
  if (typeof e === 'string') return { code: e, message: text(body.error_description) ?? e };
  if (e && typeof e === 'object') {
    // Google Ads lists what is wrong with each part of the request, next to a general message.
    const failures: any[] = (Array.isArray(e.details) ? e.details : []).flatMap((d: any) => (Array.isArray(d?.errors) ? d.errors : []));
    if (failures.length > 0) {
      const messages = failures.map((f) => text(f?.message)).filter(Boolean);
      return { code: text(Object.values(failures[0]?.errorCode ?? {})[0]) ?? text(e.status), message: messages.join(' ') || text(e.message) };
    }
    const reason = e.errors?.[0]?.reason ?? e.details?.find?.((d: any) => d?.reason)?.reason;
    return { code: text(e.status) ?? (e.code === undefined ? undefined : String(e.code)), reason: text(reason), message: text(e.error_user_msg) ?? text(e.message) };
  }
  if (typeof body.error_message === 'string') return { code: text(body.error_type), message: text(body.error_message) };
  if (typeof body.errors === 'string') return { message: text(body.errors) };
  const first = Array.isArray(body.errors) ? body.errors[0] : undefined;
  // LinkedIn says what exactly is wrong only in here.
  const inputs = (body.errorDetails?.inputErrors ?? []).map((i: any) => text(i?.description)).filter(Boolean);
  const message = (inputs.length > 0 ? inputs.join('; ') : undefined) ?? text(first?.message) ?? text(first?.detail) ?? text(body.detail) ?? text(body.message) ?? text(body.title);
  const code = text(body.code) ?? (typeof body.serviceErrorCode === 'number' ? String(body.serviceErrorCode) : (text(body.title) ?? text(first?.code)));
  return { code, message };
}

/** Threads answers like the rest of Meta: what a problem means is in its number, not in the HTTP status. */
function metaKind(error: any): ErrorKind | undefined {
  const code = Number(error?.code);
  if (AUTH_CODES.has(code)) return 'auth';
  if (RATE_LIMIT_CODES.has(code)) return 'rate_limit';
  if (isPermissionCode(code)) return 'permission';
  return TRANSIENT_CODES.has(code) || error?.is_transient === true ? 'transient' : undefined;
}

/** TikTok uses 401 and 403 for all sorts of things. What a problem means is in its code. */
function tiktokKind(code: string | undefined): ErrorKind | undefined {
  if (code === 'scope_not_authorized' || code === 'scope_permission_missed') return 'permission';
  if (code === 'rate_limit_exceeded' || code === 'reached_active_user_cap' || code?.startsWith('spam_risk_too_many')) return 'rate_limit';
  if (code && TIKTOK_HINTS[code]) return 'rejected';
  return code === 'access_token_invalid' ? 'auth' : code === 'internal_error' ? 'transient' : undefined;
}

/** TikTok says "ok" next to every good answer, and reports some problems with HTTP status 200. */
const tiktokRefused = (body: any): boolean => {
  const error = body?.error;
  return typeof error === 'string' ? error !== '' : error !== undefined && error !== null && error.code !== 'ok';
};

/** Numbers that JavaScript can't hold exactly, such as TikTok's ids of posts, stay the text they were. */
const exactly = (_key: string, value: unknown, context?: { source?: string }): unknown =>
  typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source ? context.source : value;

function errorFrom(network: ApiId, res: Response, body: any, uncertainIfTransient: boolean): ApiError {
  const { status } = res;
  const { code, reason, message } = explain(body);
  let kind: ErrorKind = 'rejected';
  // Vercel answers a token that has ended with 403.
  if (status === 401 || code === 'invalid_grant' || body?.error?.invalidToken === true) kind = 'auth';
  else if (status === 429 || (status === 403 && (QUOTA.test(reason ?? '') || res.headers.get('x-ratelimit-remaining') === '0'))) kind = 'rate_limit';
  else if (status === 403) kind = 'permission';
  else if (status >= 500) kind = 'transient';
  if (network === 'threads') kind = metaKind(body?.error) ?? kind;
  if (network === 'tiktok') kind = tiktokKind(code) ?? kind;
  return new ApiError(network, {
    kind,
    httpStatus: status,
    code: reason ?? code,
    message: message ?? `${LABELS[network]} answered with HTTP ${status}`,
    uncertain: kind === 'transient' && uncertainIfTransient,
  });
}

/** How each network wants its token. */
function tokenHeader(network: ApiId, token: string): Record<string, string> {
  if (network === 'shopify') return { 'x-shopify-access-token': token };
  // WordPress takes a user name and an application password, which Tern keeps together as the token.
  if (network === 'wordpress') return { authorization: `Basic ${Buffer.from(token).toString('base64')}` };
  return { authorization: `Bearer ${token}` };
}

/** One HTTP call. Redirects are not followed, so a token can't end up at another address. */
export async function callApi(fetchImpl: typeof fetch, network: ApiId, req: ApiRequest): Promise<ApiResponse> {
  const method = req.method ?? 'GET';
  const url = new URL(req.url);
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.append(k, String(v));
  const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
  if (req.token) Object.assign(headers, tokenHeader(network, req.token));
  let body: RequestInit['body'];
  if (req.json !== undefined) {
    headers['content-type'] = 'application/json; charset=UTF-8';
    body = JSON.stringify(req.json);
  } else if (req.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(req.form).toString();
  } else if (req.body) {
    body = req.body as RequestInit['body'];
  }

  const attempt = async (): Promise<ApiResponse> => {
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(url.toString(), { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(req.timeoutMs ?? 30_000) });
      text = await res.text();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new ApiError(network, { kind: 'transient', message: `Network error calling ${LABELS[network]}: ${why}`, uncertain: req.publishes });
    }
    let parsed: any = {};
    try {
      if (text) parsed = JSON.parse(text, network === 'tiktok' ? exactly : undefined);
    } catch {
      parsed = undefined;
    }
    const good = res.ok && !(network === 'tiktok' && tiktokRefused(parsed));
    if (good || req.accept?.includes(res.status)) return { status: res.status, headers: res.headers, body: parsed ?? {} };
    throw errorFrom(network, res, parsed, req.publishes === true);
  };

  try {
    return await attempt();
  } catch (err) {
    if (req.publishes || !(err instanceof ApiError) || err.kind !== 'transient') throw err;
    await new Promise((r) => setTimeout(r, 750));
    return attempt();
  }
}

/** Google sends its counts as text. */
export const count = (v: unknown): number | null =>
  v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);

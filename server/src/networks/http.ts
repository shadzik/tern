import { LABELS, type OtherNetwork } from './types.js';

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
  readonly network: OtherNetwork;
  readonly kind: ErrorKind;
  readonly httpStatus: number;
  readonly code: string | undefined;
  /** True when something may have been published although no usable answer arrived. */
  readonly uncertain: boolean;

  constructor(network: OtherNetwork, o: { kind: ErrorKind; message: string; httpStatus?: number; code?: string; uncertain?: boolean }) {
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
    return this.code === 'invalid_client' || this.code === 'unauthorized_client';
  }

  /** What to do about it, for errors where that isn't obvious from the network's own words. */
  get hint(): string | undefined {
    const label = LABELS[this.network];
    if (this.wrongApp) return `${label} does not accept the app's client id and secret. Check them in the server's settings.`;
    if (this.kind === 'auth') return `The ${label} login must be reconnected.`;
    if (this.network === 'x' && this.httpStatus === 402) return 'X charges for API calls: the developer account needs credits (console.x.com).';
    if (this.kind === 'permission') return `The ${label} connection may lack a permission, or the account may not be allowed to do this.`;
    if (this.kind === 'rate_limit') return `${label} limit reached; try later.`;
    return undefined;
  }
}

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

/** Finds the code and message in the error formats of X, Google, LinkedIn and Facebook's upload address. */
function explain(body: any): { code?: string; reason?: string; message?: string } {
  if (!body || typeof body !== 'object') return {};
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/<[^>]+>/g, '').trim() : undefined);
  const e = body.error ?? body.debug_info;
  if (typeof e === 'string') return { code: e, message: text(body.error_description) ?? e };
  if (e && typeof e === 'object') {
    const reason = e.errors?.[0]?.reason ?? e.details?.find?.((d: any) => d?.reason)?.reason;
    return { code: text(e.status) ?? (e.code === undefined ? undefined : String(e.code)), reason: text(reason), message: text(e.message) };
  }
  const first = Array.isArray(body.errors) ? body.errors[0] : undefined;
  const message = text(first?.message) ?? text(first?.detail) ?? text(body.detail) ?? text(body.message) ?? text(body.title);
  const code = text(body.code) ?? (typeof body.serviceErrorCode === 'number' ? String(body.serviceErrorCode) : text(body.title));
  return { code, message };
}

function errorFrom(network: OtherNetwork, status: number, body: any, uncertainIfTransient: boolean): ApiError {
  const { code, reason, message } = explain(body);
  let kind: ErrorKind = 'rejected';
  if (status === 401 || code === 'invalid_grant') kind = 'auth';
  else if (status === 429 || (status === 403 && QUOTA.test(reason ?? ''))) kind = 'rate_limit';
  else if (status === 403) kind = 'permission';
  else if (status >= 500) kind = 'transient';
  return new ApiError(network, {
    kind,
    httpStatus: status,
    code: reason ?? code,
    message: message ?? `${LABELS[network]} answered with HTTP ${status}`,
    uncertain: kind === 'transient' && uncertainIfTransient,
  });
}

/** One HTTP call. Redirects are not followed, so a token can't end up at another address. */
export async function callApi(fetchImpl: typeof fetch, network: OtherNetwork, req: ApiRequest): Promise<ApiResponse> {
  const method = req.method ?? 'GET';
  const url = new URL(req.url);
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.append(k, String(v));
  const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
  if (req.token) headers['authorization'] = `Bearer ${req.token}`;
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
      if (text) parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (res.ok || req.accept?.includes(res.status)) return { status: res.status, headers: res.headers, body: parsed ?? {} };
    throw errorFrom(network, res.status, parsed, req.publishes === true);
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

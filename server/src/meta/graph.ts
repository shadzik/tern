import crypto from 'node:crypto';

export type GraphParams = Record<string, string | number | boolean | undefined | null>;

export class MetaApiError extends Error {
  readonly httpStatus: number;
  readonly code: number | undefined;
  readonly subcode: number | undefined;
  readonly type: string | undefined;
  readonly fbtraceId: string | undefined;
  readonly userMessage: string | undefined;
  /** A passing problem (network error, timeout, 5xx, Meta's codes 1 and 2) rather than a refusal: asking again may work. */
  readonly transient: boolean;
  /** True when a write may have taken effect although no usable reply arrived. Never set for reads. */
  readonly uncertain: boolean;

  constructor(opts: {
    message: string;
    httpStatus: number;
    code?: number;
    subcode?: number;
    type?: string;
    fbtraceId?: string;
    userMessage?: string;
    transient?: boolean;
    uncertain?: boolean;
  }) {
    super(opts.message);
    this.name = 'MetaApiError';
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.subcode = opts.subcode;
    this.type = opts.type;
    this.fbtraceId = opts.fbtraceId;
    this.userMessage = opts.userMessage;
    this.transient = opts.transient ?? false;
    this.uncertain = opts.uncertain ?? false;
  }

  /** Token expired, revoked, or the user changed their password: the connection must be redone. */
  get isAuthError(): boolean {
    return AUTH_CODES.has(this.code ?? -1);
  }

  get isRateLimit(): boolean {
    return RATE_LIMIT_CODES.has(this.code ?? -1) || this.httpStatus === 429;
  }

  get isPermissionError(): boolean {
    return isPermissionCode(this.code ?? -1);
  }

  toJSON(): Record<string, unknown> {
    return {
      message: this.message,
      httpStatus: this.httpStatus,
      code: this.code,
      subcode: this.subcode,
      type: this.type,
      fbtraceId: this.fbtraceId,
      userMessage: this.userMessage,
    };
  }
}

export interface GraphClientOptions {
  baseUrl: string;
  version: string;
  appSecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const AUTH_CODES = new Set([102, 190]);
export const isPermissionCode = (code: number): boolean => code === 10 || (code >= 200 && code <= 299);
export const TRANSIENT_CODES = new Set([1, 2]);
/** Those from 80000 on are limits per ad account, Page or Instagram account. */
export const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80000, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80014]);

export class GraphClient {
  readonly baseUrl: string;
  readonly version: string;
  private readonly appSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: GraphClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.version = opts.version;
    this.appSecret = opts.appSecret;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  appSecretProof(token: string): string {
    return crypto.createHmac('sha256', this.appSecret).update(token).digest('hex');
  }

  private buildParams(params: GraphParams, token: string | undefined): URLSearchParams {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null) continue;
      sp.set(k, typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v));
    }
    if (token) {
      sp.set('access_token', token);
      if (this.appSecret) sp.set('appsecret_proof', this.appSecretProof(token));
    }
    return sp;
  }

  private url(path: string): string {
    if (path.startsWith('/v') && /^\/v\d+\.\d+\//.test(path)) return `${this.baseUrl}${path}`;
    return `${this.baseUrl}/${this.version}/${path.replace(/^\/+/, '')}`;
  }

  async get<T = any>(path: string, params: GraphParams = {}, token?: string): Promise<T> {
    return this.request<T>('GET', path, params, token, true);
  }

  /**
   * `retry` repeats the call once after a passing error: only for calls that are harmless when they run twice.
   * `timeoutMs` is for calls during which Meta downloads a video.
   */
  async post<T = any>(
    path: string,
    params: GraphParams = {},
    token?: string,
    opts: { retry?: boolean; timeoutMs?: number; file?: { field: string; bytes: Uint8Array; type: string; name: string } } = {},
  ): Promise<T> {
    return this.request<T>('POST', path, params, token, opts.retry ?? false, opts);
  }

  async delete<T = any>(path: string, params: GraphParams = {}, token?: string): Promise<T> {
    return this.request<T>('DELETE', path, params, token, false);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: GraphParams,
    token: string | undefined,
    retry: boolean,
    opts: { timeoutMs?: number; file?: { field: string; bytes: Uint8Array; type: string; name: string } } = {},
  ): Promise<T> {
    const isWrite = method !== 'GET';
    const attempt = async (): Promise<T> => {
      const sp = this.buildParams(params, token);
      let url = this.url(path);
      const init: RequestInit = { method, signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs) };
      if (method === 'POST' && opts.file) {
        const form = new FormData();
        for (const [k, v] of sp) form.set(k, v);
        form.set(opts.file.field, new Blob([new Uint8Array(opts.file.bytes)], { type: opts.file.type }), opts.file.name);
        init.body = form;
      } else if (method === 'POST') {
        init.body = sp;
        init.headers = { 'content-type': 'application/x-www-form-urlencoded' };
      } else {
        url += `?${sp.toString()}`;
      }
      let res: Response;
      let text: string;
      try {
        res = await this.fetchImpl(url, init);
        // Reading the body can fail too (dropped connection, timeout) after Meta has already acted on the request.
        text = await res.text();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new MetaApiError({ message: `Network error calling Meta: ${msg}`, httpStatus: 0, transient: true, uncertain: isWrite });
      }
      let body: any = undefined;
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = undefined;
      }
      if (body && typeof body === 'object' && body.error) {
        const e = body.error;
        // Meta calls rate limits transient as well, but those are refusals: nothing happened, and asking again at once is wrong.
        const transient = !RATE_LIMIT_CODES.has(e.code) && (e.is_transient === true || res.status >= 500 || TRANSIENT_CODES.has(e.code));
        throw new MetaApiError({
          message: String(e.message ?? 'Meta API error'),
          httpStatus: res.status,
          code: typeof e.code === 'number' ? e.code : undefined,
          subcode: typeof e.error_subcode === 'number' ? e.error_subcode : undefined,
          type: typeof e.type === 'string' ? e.type : undefined,
          fbtraceId: typeof e.fbtrace_id === 'string' ? e.fbtrace_id : undefined,
          userMessage: typeof e.error_user_msg === 'string' ? e.error_user_msg : undefined,
          transient,
          uncertain: transient && isWrite,
        });
      }
      if (!res.ok || body === undefined) {
        const transient = res.status >= 500 || body === undefined;
        throw new MetaApiError({
          message: `Meta returned HTTP ${res.status}${body === undefined ? ' with a non-JSON body' : ''}`,
          httpStatus: res.status,
          transient,
          uncertain: transient && isWrite,
        });
      }
      return body as T;
    };

    try {
      return await attempt();
    } catch (err) {
      if (retry && err instanceof MetaApiError && err.transient) {
        await new Promise((r) => setTimeout(r, 750));
        return attempt();
      }
      throw err;
    }
  }

  /**
   * Follows Graph API cursor pagination until `limit` items are collected.
   * The `next` URL is never fetched as-is: its query is re-sent through this client so the
   * token stays out of logs and the request cannot leave the Graph host.
   */
  async paginate<T>(path: string, params: GraphParams, token: string, limit: number): Promise<T[]> {
    const items: T[] = [];
    let page: any = await this.get(path, params, token);
    for (;;) {
      const data: T[] = Array.isArray(page?.data) ? page.data : [];
      for (const it of data) {
        if (items.length >= limit) return items;
        items.push(it);
      }
      const next: string | undefined = page?.paging?.next;
      if (!next || items.length >= limit || data.length === 0) return items;
      const nextUrl = new URL(next);
      if (nextUrl.origin !== new URL(this.baseUrl).origin) return items;
      const nextParams: GraphParams = {};
      for (const [k, v] of nextUrl.searchParams) {
        if (k === 'access_token' || k === 'appsecret_proof') continue;
        nextParams[k] = v;
      }
      page = await this.get(nextUrl.pathname, nextParams, token);
    }
  }
}

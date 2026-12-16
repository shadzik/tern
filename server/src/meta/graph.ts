import crypto from 'node:crypto';

export type GraphParams = Record<string, string | number | boolean | undefined | null>;

export class MetaApiError extends Error {
  readonly httpStatus: number;
  readonly code: number | undefined;
  readonly subcode: number | undefined;
  readonly type: string | undefined;
  readonly fbtraceId: string | undefined;
  readonly userMessage: string | undefined;
  /** True when the request may or may not have reached Meta (network error, timeout, 5xx without a Graph error body). */
  readonly uncertain: boolean;

  constructor(opts: {
    message: string;
    httpStatus: number;
    code?: number;
    subcode?: number;
    type?: string;
    fbtraceId?: string;
    userMessage?: string;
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
    this.uncertain = opts.uncertain ?? false;
  }

  /** Token expired, revoked, or the user changed their password: the connection must be redone. */
  get isAuthError(): boolean {
    return this.code === 190 || this.code === 102;
  }

  get isRateLimit(): boolean {
    return [4, 17, 32, 613, 80001, 80002].includes(this.code ?? -1) || this.httpStatus === 429;
  }

  get isPermissionError(): boolean {
    return this.code === 10 || (this.code !== undefined && this.code >= 200 && this.code <= 299);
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

const TRANSIENT_CODES = new Set([1, 2]);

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

  async post<T = any>(path: string, params: GraphParams = {}, token?: string): Promise<T> {
    return this.request<T>('POST', path, params, token, false);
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
  ): Promise<T> {
    const attempt = async (): Promise<T> => {
      const sp = this.buildParams(params, token);
      let url = this.url(path);
      const init: RequestInit = { method, signal: AbortSignal.timeout(this.timeoutMs) };
      if (method === 'POST') {
        init.body = sp;
        init.headers = { 'content-type': 'application/x-www-form-urlencoded' };
      } else {
        url += `?${sp.toString()}`;
      }
      let res: Response;
      try {
        res = await this.fetchImpl(url, init);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new MetaApiError({ message: `Network error calling Meta: ${msg}`, httpStatus: 0, uncertain: true });
      }
      const text = await res.text();
      let body: any = undefined;
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = undefined;
      }
      if (body && typeof body === 'object' && body.error) {
        const e = body.error;
        throw new MetaApiError({
          message: String(e.message ?? 'Meta API error'),
          httpStatus: res.status,
          code: typeof e.code === 'number' ? e.code : undefined,
          subcode: typeof e.error_subcode === 'number' ? e.error_subcode : undefined,
          type: typeof e.type === 'string' ? e.type : undefined,
          fbtraceId: typeof e.fbtrace_id === 'string' ? e.fbtrace_id : undefined,
          userMessage: typeof e.error_user_msg === 'string' ? e.error_user_msg : undefined,
          uncertain: e.is_transient === true,
        });
      }
      if (!res.ok || body === undefined) {
        throw new MetaApiError({
          message: `Meta returned HTTP ${res.status}${body === undefined ? ' with a non-JSON body' : ''}`,
          httpStatus: res.status,
          uncertain: res.status >= 500 || body === undefined,
        });
      }
      return body as T;
    };

    try {
      return await attempt();
    } catch (err) {
      if (
        retry &&
        err instanceof MetaApiError &&
        (err.httpStatus === 0 || err.httpStatus >= 500 || TRANSIENT_CODES.has(err.code ?? -1))
      ) {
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

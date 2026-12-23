import type { AppContext } from '../context.js';
import { callApi } from '../networks/http.js';
import type { Session } from '../networks/session.js';
import type { Discovered, ServiceId, Tokens } from '../networks/types.js';
import { ToolError } from '../mcp/util.js';

/** Who logged in at Google. The services themselves don't say. */
export async function googleUser(ctx: AppContext, service: ServiceId, token: string): Promise<Discovered['account']> {
  const { body } = await callApi(ctx.fetch, service, { url: 'https://openidconnect.googleapis.com/v1/userinfo', token });
  return { id: String(body.sub ?? ''), name: String(body.email ?? '') };
}

type Get = (url: string, query: Record<string, string | number | undefined>) => Promise<any>;

/** Follows Google's page tokens until there are `limit` items or no more. */
export async function allPages(get: Get, url: string, query: Record<string, string | number | undefined>, key: string, limit = 2000): Promise<any[]> {
  const items: any[] = [];
  let pageToken: string | undefined;
  do {
    const body = await get(url, { ...query, pageToken });
    items.push(...(body[key] ?? []));
    pageToken = body.nextPageToken || undefined;
  } while (pageToken && items.length < limit);
  return items.slice(0, limit);
}

export const withToken =
  (ctx: AppContext, service: ServiceId, token: string): Get =>
  async (url, query) =>
    (await callApi(ctx.fetch, service, { url, query, token })).body;

export const withSession =
  (session: Session): Get =>
  (url, query) =>
    session.get(url, query);

/** Both dates are included, as in these services themselves. */
export function checkRange(a: { startDate: string; endDate: string }): void {
  if (a.endDate < a.startDate) throw new ToolError('invalid_argument', 'endDate must not be before startDate (both are included).');
}

/** Leaves out what wasn't given, so that a change touches nothing else. */
export const given = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Amounts of money that a service counts in millionths. */
export const toMicros = (amount: number): number => Math.round(amount * 1_000_000);
export const fromMicros = (v: unknown): number | null => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v) / 1_000_000);

// ---------- Services that are connected with keys ----------

/** A form in the web app: its fields, and what to do with them. */
export interface KeyLogin {
  fields: Record<string, 'text' | 'secret'>;
  login: (ctx: AppContext, values: Record<string, string>) => Promise<{ tokens: Tokens; found: Discovered }>;
}

/** Something the person typed can't be right. The web app explains it in their language. */
export class LoginProblem extends Error {
  constructor(readonly problem: 'address' | 'no_api' | 'user' | 'shop') {
    super(problem);
    this.name = 'LoginProblem';
  }
}

/** A key that works until somebody takes it back, or until the day the service gave. */
export const keyTokens = (accessToken: string, expiresAt: number | null = null): Tokens => ({
  accessToken,
  expiresAt,
  refreshToken: null,
  refreshExpiresAt: null,
  scopes: [],
});

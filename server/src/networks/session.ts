import { ConnectionError, type AppContext } from '../context.js';
import { ApiError, callApi, type ApiRequest, type ApiResponse } from './http.js';
import { refreshTokens, shopifyTokens, type PlainNetwork } from './oauth.js';
import { getNetworkConnection, markNetworkConnection, saveTokens, toConnection } from './store.js';
import { LABELS, type Channel, type Connection } from './types.js';

/** X replaces the refresh token with each use, so two refreshes at once would end the login. */
const refreshing = new Map<string, Promise<string>>();

export function connectionOf(ctx: AppContext, channel: Channel): Connection {
  const conn = getNetworkConnection(ctx.db, channel.connectionId);
  const label = LABELS[channel.network];
  if (!conn) throw new ConnectionError('not_connected', `This ${label} account is no longer connected.`, channel.workspaceId, channel.network);
  if (conn.status === 'needs_reconnect') throw reconnect(conn, conn.statusDetail);
  return conn;
}

function reconnect(conn: Connection, why: string | null): ConnectionError {
  return new ConnectionError(
    'reconnect_required',
    `The ${LABELS[conn.network]} login needs to be reconnected (${why ?? 'it is no longer valid'}).`,
    conn.workspaceId,
    conn.network,
  );
}

/** Records that a login stopped working, so tools and the web app can say "reconnect". */
export function loginFailed(ctx: AppContext, conn: Connection, why: string): ConnectionError {
  const detail = why.replace(/\.$/, '').slice(0, 300);
  // Several calls can fail at once, but the login breaks only once.
  if (getNetworkConnection(ctx.db, conn.id)?.status === 'connected') {
    ctx.db.audit(conn.workspaceId, null, 'connection.broken', { network: conn.network, connectionId: conn.id });
  }
  markNetworkConnection(ctx.db, conn.id, 'needs_reconnect', detail);
  ctx.log.warn('connection needs reconnect', { workspaceId: conn.workspaceId, network: conn.network, connectionId: conn.id });
  return reconnect(conn, detail);
}

/** A working access token. `refused` is a token the network has just turned down. */
async function accessToken(ctx: AppContext, channel: Channel, refused?: string): Promise<string> {
  const conn = connectionOf(ctx, channel);
  const token = ctx.keys.decrypt(conn.tokenEnc);
  const usable = conn.tokenExpiresAt === null || conn.tokenExpiresAt - 60_000 > Date.now();
  // A different token than the refused one means that another call has refreshed it meanwhile.
  return usable && token !== refused ? token : renew(ctx, conn, refused);
}

/** A new access token. Whoever asks while one is on its way gets that one. */
function renew(ctx: AppContext, conn: Connection, refused?: string): Promise<string> {
  let running = refreshing.get(conn.id);
  if (!running) {
    running = refresh(ctx, conn, refused).finally(() => refreshing.delete(conn.id));
    refreshing.set(conn.id, running);
  }
  return running;
}

/** Finds out whether the network still accepts a login. If it doesn't, the login is marked, and people see that they have to reconnect it. */
export async function checkLogin(ctx: AppContext, conn: Connection): Promise<void> {
  // A passing problem says nothing about the login.
  if (conn.refreshEnc) await renew(ctx, conn).catch(() => undefined);
}

const DAY = 86_400_000;
const RENEW_WITH_DAYS_LEFT = 30;
const PER_RUN = 100;

/**
 * Threads (60 days) and TikTok (180 days) renew a login only while it is valid, so a workspace that rests for longer would
 * lose it. The scheduler calls this every hour. TikTok is asked once a day at most, when the last access token has ended.
 */
export async function keepLogins(ctx: AppContext, o: { stopping: () => boolean }): Promise<void> {
  const now = Date.now();
  const due = ctx.db.all(
    `SELECT * FROM connections WHERE status = 'connected' AND (
       (network = 'threads' AND token_expires_at < ?1) OR (network = 'tiktok' AND refresh_expires_at < ?1 AND token_expires_at < ?2)
     ) ORDER BY COALESCE(refresh_expires_at, token_expires_at) LIMIT ?3`,
    now + RENEW_WITH_DAYS_LEFT * DAY,
    now,
    PER_RUN,
  );
  for (const row of due) {
    if (o.stopping()) return;
    await checkLogin(ctx, toConnection(row));
  }
}

async function refresh(ctx: AppContext, conn: Connection, refused: string | undefined): Promise<string> {
  if (!conn.refreshEnc) throw loginFailed(ctx, conn, refused ? 'the login was revoked or has ended' : 'the login has ended');
  try {
    const secret = ctx.keys.decrypt(conn.refreshEnc);
    // Whatever else is connected with keys, or at Meta, has no refresh token.
    const t = conn.network === 'shopify' ? await shopifyTokens(ctx.fetch, conn.externalId, secret) : await refreshTokens(ctx.fetch, ctx.cfg, conn.network as PlainNetwork, secret);
    saveTokens(ctx.db, ctx.keys, conn.id, t);
    return t.accessToken;
  } catch (err) {
    // Refused for good: Google and LinkedIn say invalid_grant, X invalid_request. Wrong app credentials are the server's problem.
    // Threads' login is renewed weeks before it ends, so there an odd answer doesn't mean that it is over.
    const inTime = conn.network === 'threads' && !refused && (conn.tokenExpiresAt ?? 0) > Date.now();
    if (err instanceof ApiError && !err.wrongApp && (err.kind === 'auth' || (err.kind === 'rejected' && !inTime))) {
      throw loginFailed(ctx, conn, err.message);
    }
    throw err;
  }
}

/** Calls to one network with the token of one channel. A refused token is renewed once; the refused call did nothing. */
export class Session {
  constructor(
    private readonly ctx: AppContext,
    readonly channel: Channel,
  ) {}

  async call(req: ApiRequest): Promise<ApiResponse> {
    const send = (token: string) => callApi(this.channel.network === 'wordpress' ? this.ctx.publicFetch : this.ctx.fetch, this.channel.network, { ...req, token });
    const token = await accessToken(this.ctx, this.channel);
    try {
      return await send(token);
    } catch (err) {
      if (!(err instanceof ApiError) || err.kind !== 'auth') throw err;
      const next = await accessToken(this.ctx, this.channel, token);
      try {
        return await send(next);
      } catch (again) {
        if (again instanceof ApiError && again.kind === 'auth') throw loginFailed(this.ctx, connectionOf(this.ctx, this.channel), again.message);
        throw again;
      }
    }
  }

  /** The same without the token, for upload addresses that carry their own permission. */
  callOpen(req: ApiRequest): Promise<ApiResponse> {
    return callApi(this.ctx.fetch, this.channel.network, req);
  }

  async get(url: string, query?: ApiRequest['query'], headers?: Record<string, string>): Promise<any> {
    return (await this.call({ url, query, headers })).body;
  }
}

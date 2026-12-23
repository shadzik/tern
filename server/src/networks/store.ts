import { newId, type Keyring } from '../crypto.js';
import type { Db } from '../db.js';
import type { Channel, Connection, Discovered, LoginId, Tokens } from './types.js';

export function toConnection(r: any): Connection {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    network: r.network,
    externalId: r.external_id,
    name: r.name,
    tokenEnc: r.token_enc,
    tokenExpiresAt: r.token_expires_at,
    refreshEnc: r.refresh_enc,
    refreshExpiresAt: r.refresh_expires_at,
    scopes: r.scopes ? r.scopes.split(' ') : [],
    status: r.status,
    statusDetail: r.status_detail,
    connectedBy: r.connected_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toChannel(r: any): Channel {
  return {
    workspaceId: r.workspace_id,
    network: r.network,
    id: r.external_id,
    connectionId: r.connection_id,
    name: r.name,
    handle: r.handle,
    url: r.url,
    tokenEnc: r.token_enc,
    followers: r.followers,
    data: JSON.parse(r.data),
    updatedAt: r.updated_at,
    checkedAt: r.checked_at,
  };
}

export function listNetworkConnections(db: Db, workspaceId: string): Connection[] {
  return db.all('SELECT * FROM connections WHERE workspace_id = ? ORDER BY created_at', workspaceId).map(toConnection);
}

export function getNetworkConnection(db: Db, id: string): Connection | undefined {
  const r = db.get('SELECT * FROM connections WHERE id = ?', id);
  return r ? toConnection(r) : undefined;
}

/** The logins that a person made, in all workspaces. */
export function networkConnectionsBy(db: Db, userId: string): Connection[] {
  return db.all('SELECT * FROM connections WHERE connected_by = ? ORDER BY created_at', userId).map(toConnection);
}

export function markNetworkConnection(db: Db, id: string, status: Connection['status'], detail: string | null): void {
  db.run('UPDATE connections SET status = ?, status_detail = ?, updated_at = ? WHERE id = ?', status, detail, Date.now(), id);
}

export function listChannels(db: Db, workspaceId: string, network?: LoginId): Channel[] {
  const rows = network
    ? db.all('SELECT * FROM channels WHERE workspace_id = ? AND network = ? ORDER BY name COLLATE NOCASE', workspaceId, network)
    : db.all('SELECT * FROM channels WHERE workspace_id = ? ORDER BY network, name COLLATE NOCASE', workspaceId);
  return rows.map(toChannel);
}

export function getChannel(db: Db, workspaceId: string, network: LoginId, id: string): Channel | undefined {
  const r = db.get('SELECT * FROM channels WHERE workspace_id = ? AND network = ? AND external_id = ?', workspaceId, network, id);
  return r ? toChannel(r) : undefined;
}

/** Keeps what a later call told about a channel, such as its current name and follower count. */
export function updateChannel(db: Db, c: Channel, p: { name?: string; handle?: string | null; followers?: number | null; data?: Record<string, unknown> }): void {
  db.run(
    `UPDATE channels SET name = COALESCE(?, name), handle = COALESCE(?, handle), followers = COALESCE(?, followers), data = ?, updated_at = ?
     WHERE workspace_id = ? AND network = ? AND external_id = ?`,
    p.name || null,
    p.handle ?? null,
    p.followers ?? null,
    JSON.stringify({ ...c.data, ...p.data }),
    Date.now(),
    c.workspaceId,
    c.network,
    c.id,
  );
}

/** Channels with a working login that the network has not confirmed since `before`, the oldest first. */
export function listDueChannels(db: Db, network: LoginId, before: number, limit: number): Channel[] {
  return db
    .all(
      `SELECT c.* FROM channels c JOIN connections k ON k.id = c.connection_id
       WHERE c.network = ? AND k.status = 'connected' AND c.checked_at < ? ORDER BY c.checked_at LIMIT ?`,
      network,
      before,
      limit,
    )
    .map(toChannel);
}

/** Replaces everything that is stored about a channel, also what the network no longer tells, and records that it is confirmed. */
export function replaceChannel(db: Db, c: Channel, fresh: Discovered['channels'][number]): void {
  const now = Date.now();
  db.run(
    `UPDATE channels SET name = ?, handle = ?, url = ?, followers = ?, data = ?, updated_at = ?, checked_at = ?
     WHERE workspace_id = ? AND network = ? AND external_id = ?`,
    fresh.name,
    fresh.handle ?? null,
    fresh.url ?? null,
    fresh.followers ?? null,
    JSON.stringify(fresh.data ?? {}),
    now,
    now,
    c.workspaceId,
    c.network,
    c.id,
  );
  db.run('UPDATE connections SET name = ? WHERE id = ? AND external_id = ?', fresh.name, c.connectionId, c.id);
}

/** Stores a finished login. The same login again replaces its tokens and its list of channels. */
export function saveConnection(
  db: Db,
  keys: Keyring,
  o: { workspaceId: string; userId: string; network: LoginId; tokens: Tokens; found: Discovered },
): string {
  const now = Date.now();
  const { tokens: t, found } = o;
  return db.transaction(() => {
    const id =
      db.get<{ id: string }>(
        'SELECT id FROM connections WHERE workspace_id = ? AND network = ? AND external_id = ?',
        o.workspaceId,
        o.network,
        found.account.id,
      )?.id ?? newId('conn');
    db.run(
      `INSERT INTO connections (id, workspace_id, network, external_id, name, token_enc, token_expires_at, refresh_enc, refresh_expires_at,
         scopes, status, connected_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, token_enc = excluded.token_enc, token_expires_at = excluded.token_expires_at,
         refresh_enc = excluded.refresh_enc, refresh_expires_at = excluded.refresh_expires_at, scopes = excluded.scopes,
         status = 'connected', status_detail = NULL, connected_by = excluded.connected_by, updated_at = excluded.updated_at`,
      id,
      o.workspaceId,
      o.network,
      found.account.id,
      found.account.name,
      keys.encrypt(t.accessToken),
      t.expiresAt,
      t.refreshToken ? keys.encrypt(t.refreshToken) : null,
      t.refreshExpiresAt,
      t.scopes.join(' '),
      o.userId,
      now,
      now,
    );
    // They have just allowed it again. Withdrawing the old permission now would end this login too.
    if (o.network === 'youtube') db.run('DELETE FROM revocations WHERE channel_id = ? AND user_id = ?', found.account.id, o.userId);
    db.run('DELETE FROM channels WHERE connection_id = ?', id);
    for (const c of found.channels) {
      db.run(
        `INSERT INTO channels (workspace_id, network, external_id, connection_id, name, handle, url, token_enc, followers, data, updated_at, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, network, external_id) DO UPDATE SET connection_id = excluded.connection_id, name = excluded.name,
           handle = excluded.handle, url = excluded.url, token_enc = excluded.token_enc, followers = excluded.followers,
           data = excluded.data, updated_at = excluded.updated_at, checked_at = excluded.checked_at`,
        o.workspaceId,
        o.network,
        c.id,
        id,
        c.name,
        c.handle ?? null,
        c.url ?? null,
        c.token ? keys.encrypt(c.token) : null,
        c.followers ?? null,
        JSON.stringify(c.data ?? {}),
        now,
        now,
      );
    }
    db.audit(o.workspaceId, o.userId, 'network.connect', { network: o.network, account: found.account.id, channels: found.channels.map((c) => c.id) });
    return id;
  });
}

/** A refreshed token. The old refresh token may already be dead, so this is stored before the new token is used. */
export function saveTokens(db: Db, keys: Keyring, id: string, t: Tokens): void {
  db.run(
    `UPDATE connections SET token_enc = ?, token_expires_at = ?, refresh_enc = COALESCE(?, refresh_enc),
       refresh_expires_at = COALESCE(?, refresh_expires_at), status = 'connected', status_detail = NULL, updated_at = ? WHERE id = ?`,
    keys.encrypt(t.accessToken),
    t.expiresAt,
    t.refreshToken ? keys.encrypt(t.refreshToken) : null,
    t.refreshExpiresAt,
    Date.now(),
    id,
  );
}

/** When this login ends for good and somebody has to log in again. Null: Tern can keep renewing it. */
export function loginEndsAt(c: Connection): number | null {
  return c.refreshEnc ? c.refreshExpiresAt : c.tokenExpiresAt;
}

import type { Db } from './db.js';
import { hashPassword, newId } from './crypto.js';
import type { Lang } from './web/i18n/index.js';

export type Role = 'owner' | 'member';

export interface User {
  id: string;
  email: string;
  name: string;
}

export interface Workspace {
  id: string;
  name: string;
  autoApprove: boolean;
}

export interface MembershipView extends Workspace {
  role: Role;
}

export interface IgAccount {
  workspaceId: string;
  igUserId: string;
  connectionId: string;
  pageId: string;
  pageName: string;
  pageTokenEnc: string | null;
  username: string;
  name: string;
  profilePictureUrl: string | null;
  followersCount: number | null;
  mediaCount: number | null;
  updatedAt: number;
}

export interface MetaConnection {
  id: string;
  workspaceId: string;
  fbUserId: string;
  fbUserName: string;
  userTokenEnc: string;
  userTokenExpiresAt: number | null;
  dataAccessExpiresAt: number | null;
  scopes: string[];
  status: 'connected' | 'needs_reconnect';
  statusDetail: string | null;
  connectedBy: string | null;
  createdAt: number;
  updatedAt: number;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email: string): string {
  const e = email.trim().toLowerCase();
  if (!EMAIL_RE.test(e)) throw new Error(`Not a valid email address: ${email}`);
  return e;
}

/** `lang` is the language of the emails that Tern sends them, until they open a page in another one. */
export async function createUser(db: Db, email: string, password: string, name = '', lang?: Lang): Promise<User> {
  if (password.length < 10) throw new Error('Password must be at least 10 characters.');
  const e = normalizeEmail(email);
  if (db.get('SELECT 1 FROM users WHERE email = ?', e)) throw new Error(`A user with email ${e} already exists.`);
  const user: User = { id: newId('usr'), email: e, name: name.trim() };
  db.run(
    'INSERT INTO users (id, email, name, password_hash, lang, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    user.id,
    user.email,
    user.name,
    await hashPassword(password),
    lang ?? null,
    Date.now(),
  );
  return user;
}

export async function setUserPassword(db: Db, userId: string, password: string): Promise<void> {
  if (password.length < 10) throw new Error('Password must be at least 10 characters.');
  const hash = await hashPassword(password);
  db.transaction(() => {
    db.run('UPDATE users SET password_hash = ? WHERE id = ?', hash, userId);
    // Changing a password signs the user out everywhere, revokes MCP tokens and voids codes not yet exchanged for one.
    db.run('DELETE FROM web_sessions WHERE user_id = ?', userId);
    db.run('DELETE FROM oauth_codes WHERE user_id = ? AND used_at IS NULL', userId);
    db.run('UPDATE oauth_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', Date.now(), userId);
  });
}

export function getUserById(db: Db, id: string): User | undefined {
  return db.get<User>('SELECT id, email, name FROM users WHERE id = ?', id);
}

export function getUserByEmail(db: Db, email: string): (User & { passwordHash: string }) | undefined {
  return db.get<User & { passwordHash: string }>(
    'SELECT id, email, name, password_hash AS passwordHash FROM users WHERE email = ?',
    email.trim().toLowerCase(),
  );
}

export const MAX_NAME = 80;

/**
 * A name for a workspace as somebody typed it: on one line, at a sensible length, and without characters that turn the text
 * around them backwards. Empty if there is nothing to see in it.
 */
export function cleanName(typed: unknown): string {
  if (typeof typed !== 'string') return '';
  const name = [...typed.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()].slice(0, MAX_NAME).join('').trim();
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(name) ? name : '';
}

export function createWorkspace(db: Db, name: string, ownerId: string): Workspace {
  const ws: Workspace = { id: newId('ws'), name: cleanName(name), autoApprove: false };
  if (!ws.name) throw new Error('Workspace name is required.');
  db.transaction(() => {
    db.run('INSERT INTO workspaces (id, name, auto_approve, created_at) VALUES (?, ?, 0, ?)', ws.id, ws.name, Date.now());
    db.run(
      'INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)',
      ws.id,
      ownerId,
      'owner',
      Date.now(),
    );
  });
  return ws;
}

export function setMembership(db: Db, workspaceId: string, userId: string, role: Role): void {
  db.run(
    `INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role`,
    workspaceId,
    userId,
    role,
    Date.now(),
  );
}

export function removeMembership(db: Db, workspaceId: string, userId: string): void {
  db.transaction(() => {
    db.run('DELETE FROM memberships WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
    db.run(
      'UPDATE oauth_tokens SET revoked_at = ? WHERE workspace_id = ? AND user_id = ? AND revoked_at IS NULL',
      Date.now(),
      workspaceId,
      userId,
    );
  });
}

function toWorkspace(r: { id: string; name: string; auto_approve: number }): Workspace {
  return { id: r.id, name: r.name, autoApprove: r.auto_approve === 1 };
}

export function getWorkspace(db: Db, id: string): Workspace | undefined {
  const r = db.get<{ id: string; name: string; auto_approve: number }>(
    'SELECT id, name, auto_approve FROM workspaces WHERE id = ?',
    id,
  );
  return r ? toWorkspace(r) : undefined;
}

export function listMemberships(db: Db, userId: string): MembershipView[] {
  return db
    .all<{ id: string; name: string; auto_approve: number; role: Role }>(
      `SELECT w.id, w.name, w.auto_approve, m.role FROM memberships m
       JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name COLLATE NOCASE`,
      userId,
    )
    .map((r) => ({ ...toWorkspace(r), role: r.role }));
}

export function getRole(db: Db, workspaceId: string, userId: string): Role | undefined {
  return db.get<{ role: Role }>('SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?', workspaceId, userId)
    ?.role;
}

export function listMembers(db: Db, workspaceId: string): Array<User & { role: Role }> {
  return db.all<User & { role: Role }>(
    `SELECT u.id, u.email, u.name, m.role FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? ORDER BY m.role DESC, u.email`,
    workspaceId,
  );
}

/** The time zone that this team plans in. */
export const planZone = (db: Db, workspaceId: string): string =>
  db.get<{ time_zone: string }>("SELECT time_zone FROM plans WHERE workspace_id = ? AND source = 'plan' ORDER BY created_at DESC LIMIT 1", workspaceId)?.time_zone ?? 'UTC';

export function setAutoApprove(db: Db, workspaceId: string, value: boolean): void {
  db.run('UPDATE workspaces SET auto_approve = ? WHERE id = ?', value, workspaceId);
}

// ---------- Meta connections & Instagram accounts ----------

type ConnRow = {
  id: string;
  workspace_id: string;
  fb_user_id: string;
  fb_user_name: string;
  user_token_enc: string;
  user_token_expires_at: number | null;
  data_access_expires_at: number | null;
  scopes: string;
  status: 'connected' | 'needs_reconnect';
  status_detail: string | null;
  connected_by: string | null;
  created_at: number;
  updated_at: number;
};

function toConnection(r: ConnRow): MetaConnection {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    fbUserId: r.fb_user_id,
    fbUserName: r.fb_user_name,
    userTokenEnc: r.user_token_enc,
    userTokenExpiresAt: r.user_token_expires_at,
    dataAccessExpiresAt: r.data_access_expires_at,
    scopes: r.scopes ? r.scopes.split(',').filter(Boolean) : [],
    status: r.status,
    statusDetail: r.status_detail,
    connectedBy: r.connected_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listConnections(db: Db, workspaceId: string): MetaConnection[] {
  return db
    .all<ConnRow>('SELECT * FROM meta_connections WHERE workspace_id = ? ORDER BY created_at', workspaceId)
    .map(toConnection);
}

export function getConnection(db: Db, id: string): MetaConnection | undefined {
  const r = db.get<ConnRow>('SELECT * FROM meta_connections WHERE id = ?', id);
  return r ? toConnection(r) : undefined;
}

export function markConnectionStatus(
  db: Db,
  connectionId: string,
  status: 'connected' | 'needs_reconnect',
  detail: string | null,
): void {
  db.run(
    'UPDATE meta_connections SET status = ?, status_detail = ?, updated_at = ? WHERE id = ?',
    status,
    detail,
    Date.now(),
    connectionId,
  );
}

export function deleteConnection(db: Db, workspaceId: string, connectionId: string): boolean {
  return db.run('DELETE FROM meta_connections WHERE id = ? AND workspace_id = ?', connectionId, workspaceId).changes > 0;
}

type IgRow = {
  workspace_id: string;
  ig_user_id: string;
  connection_id: string;
  page_id: string;
  page_name: string;
  page_token_enc: string | null;
  username: string;
  name: string;
  profile_picture_url: string | null;
  followers_count: number | null;
  media_count: number | null;
  updated_at: number;
};

function toIg(r: IgRow): IgAccount {
  return {
    workspaceId: r.workspace_id,
    igUserId: r.ig_user_id,
    connectionId: r.connection_id,
    pageId: r.page_id,
    pageName: r.page_name,
    pageTokenEnc: r.page_token_enc,
    username: r.username,
    name: r.name,
    profilePictureUrl: r.profile_picture_url,
    followersCount: r.followers_count,
    mediaCount: r.media_count,
    updatedAt: r.updated_at,
  };
}

export function listIgAccounts(db: Db, workspaceId: string): IgAccount[] {
  return db
    .all<IgRow>('SELECT * FROM ig_accounts WHERE workspace_id = ? ORDER BY username COLLATE NOCASE', workspaceId)
    .map(toIg);
}

export function getIgAccount(db: Db, workspaceId: string, igUserId: string): IgAccount | undefined {
  const r = db.get<IgRow>('SELECT * FROM ig_accounts WHERE workspace_id = ? AND ig_user_id = ?', workspaceId, igUserId);
  return r ? toIg(r) : undefined;
}

export function updateIgProfile(
  db: Db,
  workspaceId: string,
  igUserId: string,
  p: { username?: string; name?: string; followersCount?: number | null; mediaCount?: number | null; profilePictureUrl?: string | null },
): void {
  db.run(
    `UPDATE ig_accounts SET
       username = COALESCE(?, username), name = COALESCE(?, name),
       followers_count = COALESCE(?, followers_count), media_count = COALESCE(?, media_count),
       profile_picture_url = COALESCE(?, profile_picture_url), updated_at = ?
     WHERE workspace_id = ? AND ig_user_id = ?`,
    p.username ?? null,
    p.name ?? null,
    p.followersCount ?? null,
    p.mediaCount ?? null,
    p.profilePictureUrl ?? null,
    Date.now(),
    workspaceId,
    igUserId,
  );
}

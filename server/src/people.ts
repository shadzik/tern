import type { AppContext } from './context.js';
import { newId } from './crypto.js';
import type { Db } from './db.js';
import { listNetworkConnections } from './networks/store.js';
import type { ProviderId } from './networks/types.js';
import { dropLogins } from './networks/withdraw.js';
import { getRole, listMembers, removeMembership, setMembership, type Role } from './repo.js';

export const INVITATION_WORKS_MS = 7 * 86_400_000;

export interface Invitation {
  id: string;
  workspaceId: string;
  workspaceName: string;
  email: string;
  role: Role;
  /** The address of the owner who sent it. */
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
  /** The email could not be sent. */
  failed: boolean;
  accepted: boolean;
}

export class PeopleError extends Error {
  constructor(
    readonly problem: 'lastOwner' | 'busy',
    message: string,
  ) {
    super(message);
    this.name = 'PeopleError';
  }
}

// ---------- Invitations ----------

/** An invitation counts only as long as the person who sent it is an owner. */
const VALID = `
  SELECT i.id, i.workspace_id AS workspaceId, w.name AS workspaceName, i.email, i.role, u.email AS invitedBy,
    i.created_at AS createdAt, i.expires_at AS expiresAt, i.failed, i.accepted_at IS NOT NULL AS accepted
  FROM invitations i
  JOIN workspaces w ON w.id = i.workspace_id
  JOIN users u ON u.id = i.invited_by
  JOIN memberships m ON m.workspace_id = i.workspace_id AND m.user_id = i.invited_by AND m.role = 'owner'
  WHERE i.expires_at > ?`;
type Row = Omit<Invitation, 'failed' | 'accepted'> & { failed: number; accepted: number };
const view = (r: Row): Invitation => ({ ...r, failed: r.failed === 1, accepted: r.accepted === 1 });

const signature = (ctx: AppContext, i: Pick<Invitation, 'id' | 'email'>) => ctx.keys.sign(ctx.keys.invitationKey, `${i.id}.${i.email}`);

/** What the link in the email carries. It is never shown to the owner, because it proves that somebody reads that mailbox. */
export const invitationToken = (ctx: AppContext, i: Pick<Invitation, 'id' | 'email'>): string => `${i.id}.${signature(ctx, i)}`;

export function invitationOf(ctx: AppContext, token: unknown): Invitation | undefined {
  const [id, sent, ...more] = typeof token === 'string' ? token.split('.') : [];
  if (!id || !sent || more.length > 0) return undefined;
  const row = ctx.db.get<Row>(`${VALID} AND i.id = ?`, Date.now(), id);
  return row && ctx.keys.verify(ctx.keys.invitationKey, `${row.id}.${row.email}`, sent) ? view(row) : undefined;
}

export function listInvitations(db: Db, workspaceId: string): Invitation[] {
  return db.all<Row>(`${VALID} AND i.workspace_id = ? AND i.accepted_at IS NULL ORDER BY i.email`, Date.now(), workspaceId).map(view);
}

/** Invites an address, or renews the invitation that it already has. The link stays the same then, so an older email still works. */
export function invite(db: Db, workspaceId: string, ownerId: string, email: string, role: Role): Invitation {
  const now = Date.now();
  return db.transaction(() => {
    db.run(
      `INSERT INTO invitations (id, workspace_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace_id, email) DO UPDATE SET id = CASE WHEN accepted_at IS NULL THEN id ELSE excluded.id END,
         role = excluded.role, invited_by = excluded.invited_by, created_at = excluded.created_at, expires_at = excluded.expires_at, failed = 0, accepted_at = NULL`,
      newId('inv'),
      workspaceId,
      email,
      role,
      ownerId,
      now,
      now + INVITATION_WORKS_MS,
    );
    const invitation = listInvitations(db, workspaceId).find((i) => i.email === email);
    if (!invitation) throw new Error('Only an owner can invite people.');
    // The address stays out of the log: it may belong to somebody who never wants to have to do with Tern.
    db.audit(workspaceId, ownerId, 'member.invite', { invitationId: invitation.id, role });
    return invitation;
  });
}

export function markInvitationFailed(db: Db, id: string): void {
  db.run('UPDATE invitations SET failed = 1 WHERE id = ?', id);
}

/** Withdraws every open invitation that somebody sent, for example because their account is blocked. */
export function withdrawInvitationsBy(db: Db, userId: string): void {
  db.run('DELETE FROM invitations WHERE invited_by = ? AND accepted_at IS NULL', userId);
}

export function withdrawInvitation(db: Db, workspaceId: string, id: string, ownerId: string): void {
  if (db.run('DELETE FROM invitations WHERE workspace_id = ? AND id = ? AND accepted_at IS NULL', workspaceId, id).changes === 0) return;
  db.audit(workspaceId, ownerId, 'member.invite_withdraw', { invitationId: id });
}

/** Lets a person in. The caller has checked the link and that the account has the invited address. */
export function acceptInvitation(db: Db, i: Invitation, userId: string, newAccount = false): void {
  db.transaction(() => {
    if (db.run('UPDATE invitations SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL', Date.now(), i.id).changes === 0) return;
    // Somebody may have made them an owner in the meantime.
    if (getRole(db, i.workspaceId, userId) !== 'owner') setMembership(db, i.workspaceId, userId, i.role);
    db.audit(i.workspaceId, userId, 'member.join', { invitationId: i.id, role: i.role, ...(newAccount ? { newAccount } : {}) });
  });
}

// ---------- People in a workspace ----------

/** The networks and services that somebody has logged in to for a workspace. */
export function loginsBy(db: Db, workspaceId: string, userId: string): ProviderId[] {
  return db
    .all<{ network: ProviderId }>(
      `SELECT DISTINCT network FROM (
         SELECT 'meta_ig' AS network, workspace_id, connected_by FROM meta_connections UNION ALL SELECT network, workspace_id, connected_by FROM connections
       ) WHERE workspace_id = ? AND connected_by = ? ORDER BY network`,
      workspaceId,
      userId,
    )
    .map((c) => c.network);
}

export const isOnlyOwner = (db: Db, workspaceId: string, userId: string): boolean =>
  listMembers(db, workspaceId).every((m) => (m.role === 'owner') === (m.id === userId));

function keepAnOwner(db: Db, workspaceId: string, userId: string): void {
  if (isOnlyOwner(db, workspaceId, userId)) throw new PeopleError('lastOwner', 'A workspace needs at least one owner.');
}

export function changeRole(db: Db, workspaceId: string, userId: string, role: Role, ownerId: string): void {
  db.transaction(() => {
    const now = getRole(db, workspaceId, userId);
    if (!now || now === role) return;
    if (now === 'owner') keepAnOwner(db, workspaceId, userId);
    setMembership(db, workspaceId, userId, role);
    db.audit(workspaceId, ownerId, 'member.role', { userId, role });
  });
}

/** Takes a person out of a workspace. What they added stays, and so do the logins they made: the workspace depends on them. */
export function removePerson(db: Db, workspaceId: string, userId: string, ownerId: string): void {
  db.transaction(() => {
    if (!getRole(db, workspaceId, userId)) return;
    keepAnOwner(db, workspaceId, userId);
    removeMembership(db, workspaceId, userId);
    db.audit(workspaceId, ownerId, 'member.remove', { userId });
  });
}

/**
 * Leaves a workspace. The logins that the person made are theirs, so they take them along, as when they delete their account.
 * The caller then calls `withdrawGoogle`.
 */
export function leaveWorkspace(db: Db, workspaceId: string, userId: string): void {
  db.transaction(() => {
    if (!getRole(db, workspaceId, userId)) return;
    keepAnOwner(db, workspaceId, userId);
    if (loginsBy(db, workspaceId, userId).length > 0 && db.get("SELECT 1 FROM plans WHERE workspace_id = ? AND status = 'publishing'", workspaceId)) {
      throw new PeopleError('busy', 'A post is being published right now. Try again in a few minutes.');
    }
    db.run('DELETE FROM meta_connections WHERE workspace_id = ? AND connected_by = ?', workspaceId, userId);
    dropLogins(db, listNetworkConnections(db, workspaceId).filter((c) => c.connectedBy === userId));
    removeMembership(db, workspaceId, userId);
    db.audit(workspaceId, userId, 'member.leave');
  });
}

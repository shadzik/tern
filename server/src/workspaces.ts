import { rememberDeletions } from './backup.js';
import type { AppContext } from './context.js';
import { sha256Hex } from './crypto.js';
import type { Db } from './db.js';
import { listNetworkConnections } from './networks/store.js';
import type { ProviderId } from './networks/types.js';
import { dropLogins, withdrawGoogle } from './networks/withdraw.js';
import { createWorkspace, getRole, getWorkspace, listMembers, type Role, type User, type Workspace } from './repo.js';

/** Far more than anyone needs, but it keeps one account from filling up the server. The command line doesn't have this limit. */
export const MAX_OWNED = 50;

export class WorkspaceError extends Error {
  constructor(
    readonly problem: 'tooMany' | 'busy' | 'changed' | 'notOwner',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/** Creates a workspace for somebody who asked for it on the website. */
export function addWorkspace(db: Db, name: string, ownerId: string): Workspace {
  return db.transaction(() => {
    const { n } = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memberships WHERE user_id = ? AND role = 'owner'", ownerId)!;
    if (n >= MAX_OWNED) throw new WorkspaceError('tooMany', `Nobody can own more than ${MAX_OWNED} workspaces.`);
    const ws = createWorkspace(db, name, ownerId);
    db.audit(ws.id, ownerId, 'workspace.create');
    return ws;
  });
}

export function renameWorkspace(db: Db, workspaceId: string, name: string, ownerId: string): void {
  db.transaction(() => {
    const from = getWorkspace(db, workspaceId)?.name;
    if (from === undefined || from === name) return;
    db.run('UPDATE workspaces SET name = ? WHERE id = ?', name, workspaceId);
    db.audit(workspaceId, ownerId, 'workspace.rename', { from, to: name });
  });
}

// ---------- Deleting ----------

/** How much is in a workspace, for people who are about to delete it. */
export interface Contents {
  /** Posts that are scheduled or wait for approval. */
  posts: number;
  media: number;
}

export function contentsOf(db: Db, workspaceId: string): Contents {
  const count = (sql: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, workspaceId)!.n;
  return {
    posts: count("plans WHERE workspace_id = ? AND status IN ('approved', 'pending_approval')"),
    media: count("media WHERE workspace_id = ? AND status = 'ready'"),
  };
}

/** A post on its way out needs its files and its login until the network has answered. */
export const isPublishing = (db: Db, workspaceId: string): boolean => db.get("SELECT 1 FROM plans WHERE status = 'publishing' AND workspace_id = ?", workspaceId) !== undefined;

/**
 * Takes a workspace and everything in it out of the database, inside a transaction. The caller has checked that nothing is
 * being published, and calls `forgetDeleted` once the transaction is through.
 */
export function eraseWorkspace(db: Db, workspaceId: string): void {
  dropLogins(db, listNetworkConnections(db, workspaceId));
  db.run('INSERT INTO deleted_media (id, deleted_at) SELECT id, ? FROM media WHERE workspace_id = ?', Date.now(), workspaceId);
  db.run('DELETE FROM audit_log WHERE workspace_id = ?', workspaceId);
  db.run('DELETE FROM workspaces WHERE id = ?', workspaceId);
}

/** Withdraws permissions, and removes the files of deleted workspaces and the copies of their rows that SQLite would otherwise keep for a while. */
export async function forgetDeleted(ctx: AppContext): Promise<void> {
  await withdrawGoogle(ctx);
  // The write-ahead log would keep a copy until it is next overwritten.
  ctx.db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  await ctx.media.removeDeleted();
}

export interface Loss extends Contents {
  name: string;
  /** Everyone who loses the workspace. */
  members: Array<User & { role: Role }>;
  /** What is connected: the networks and services, each once. */
  connected: ProviderId[];
}

export function whatGoes(db: Db, workspaceId: string): Loss {
  return {
    name: getWorkspace(db, workspaceId)!.name,
    members: listMembers(db, workspaceId),
    connected: db
      .all<{ network: ProviderId }>(
        `SELECT network FROM (SELECT 'meta_ig' AS network, workspace_id FROM meta_connections UNION SELECT network, workspace_id FROM connections) WHERE workspace_id = ? ORDER BY network`,
        workspaceId,
      )
      .map((c) => c.network),
    ...contentsOf(db, workspaceId),
  };
}

/** Changes whenever an owner would want to think again, but not with every new post. */
export const lossFingerprint = (l: Loss): string => sha256Hex(JSON.stringify([l.name, l.members.map((m) => m.id), l.connected]));

/**
 * Deletes a workspace for everyone in it. It can't be undone. `seen` is the fingerprint of what the owner agreed to. Throws a
 * WorkspaceError, and changes nothing, if something is in the way. Returns what is gone.
 */
export async function deleteWorkspace(ctx: AppContext, workspaceId: string, ownerId: string, seen: string): Promise<Loss> {
  const { db } = ctx;
  const loss = db.transaction(() => {
    if (getRole(db, workspaceId, ownerId) !== 'owner') throw new WorkspaceError('notOwner', 'Only an owner can delete a workspace.');
    const now = whatGoes(db, workspaceId);
    if (seen !== lossFingerprint(now)) throw new WorkspaceError('changed', 'Something about the workspace has changed. Look at it again.');
    if (isPublishing(db, workspaceId)) throw new WorkspaceError('busy', 'A post is being published right now. Try again in a few minutes.');
    eraseWorkspace(db, workspaceId);
    // Its other entries are gone. This one stays with the person, without the name.
    db.audit(null, ownerId, 'workspace.delete', { workspaceId });
    return now;
  });
  rememberDeletions(ctx, [{ workspace: workspaceId }]);
  await forgetDeleted(ctx);
  ctx.log.info('workspace deleted', { workspaceId, userId: ownerId });
  return loss;
}

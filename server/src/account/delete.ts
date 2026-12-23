import type { AppContext } from '../context.js';
import { sha256Hex } from '../crypto.js';
import type { Db } from '../db.js';
import type { ProviderId } from '../networks/types.js';
import { listMembers, listMemberships, setMembership, type MembershipView, type User } from '../repo.js';

/** What happens to one of the person's workspaces when their account is deleted. */
export interface Leaving extends MembershipView {
  /** 'delete': nobody else uses it. 'keep': it has another owner. 'choose': others use it, but this person is the only owner. */
  fate: 'delete' | 'keep' | 'choose';
  others: User[];
  /** Posts that are scheduled or wait for approval. */
  posts: number;
  media: number;
  /** Logins to networks and services that this person made. They are theirs, so they go with them. */
  logins: ProviderId[];
}

export type DeleteProblem = 'choose' | 'busy' | 'changed';

export class AccountError extends Error {
  constructor(
    readonly problem: DeleteProblem,
    message: string,
  ) {
    super(message);
    this.name = 'AccountError';
  }
}

export function whatHappens(db: Db, userId: string): Leaving[] {
  const count = (sql: string, wsId: string) => db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, wsId)!.n;
  return listMemberships(db, userId).map((w) => {
    const others = listMembers(db, w.id).filter((m) => m.id !== userId);
    const stays = w.role !== 'owner' || others.some((o) => o.role === 'owner');
    return {
      ...w,
      others,
      fate: others.length === 0 ? 'delete' : stays ? 'keep' : 'choose',
      posts: count("plans WHERE workspace_id = ? AND status IN ('approved', 'pending_approval')", w.id),
      media: count("media WHERE workspace_id = ? AND status = 'ready'", w.id),
      logins: db
        .all<{ network: ProviderId }>(
          `SELECT DISTINCT network FROM (
             SELECT 'meta_ig' AS network, workspace_id, connected_by FROM meta_connections UNION ALL SELECT network, workspace_id, connected_by FROM connections
           ) WHERE workspace_id = ? AND connected_by = ? ORDER BY network`,
          w.id,
          userId,
        )
        .map((c) => c.network),
    };
  });
}

/** Changes whenever the person would have to decide again, but not with every new post. */
export const fingerprint = (list: readonly Leaving[]): string =>
  sha256Hex(JSON.stringify(list.map((w) => [w.id, w.fate, w.others.map((o) => o.id), w.logins])));

/**
 * Deletes a person's account with everything that only they use. It can't be undone.
 *
 * `choices` says for each workspace with the fate 'choose' who becomes its owner, or 'delete'. `seen` is the fingerprint of
 * what the person agreed to. Throws an AccountError, and changes nothing, if something is in the way.
 */
export async function deleteAccount(ctx: AppContext, userId: string, choices: ReadonlyMap<string, string> = new Map(), seen?: string): Promise<void> {
  const { db } = ctx;
  db.transaction(() => {
    const list = whatHappens(db, userId);
    if (seen !== undefined && seen !== fingerprint(list)) throw new AccountError('changed', 'Something about the workspaces has changed. Look at it again.');
    const now = Date.now();
    const deleted: string[] = [];
    // A post on its way out needs its files and its login until the network has answered.
    const checkNotBusy = (where: string, ...params: string[]): void => {
      if (db.get(`SELECT 1 FROM plans WHERE status = 'publishing' AND ${where}`, ...params)) {
        throw new AccountError('busy', 'A post is being published right now. Try again in a few minutes.');
      }
    };

    for (const w of list) {
      const choice = w.fate === 'choose' ? choices.get(w.id) : undefined;
      const heir = w.others.find((o) => o.id === choice);
      if (w.fate === 'choose' && !heir && choice !== 'delete') {
        throw new AccountError('choose', `"${w.name}" (${w.id}) has other members but no other owner. Decide what happens to it first.`);
      }
      if (heir) setMembership(db, w.id, heir.id, 'owner');
      if (w.fate !== 'delete' && choice !== 'delete') continue;
      checkNotBusy('workspace_id = ?', w.id);
      deleted.push(w.id);
      db.run('INSERT INTO deleted_media (id, deleted_at) SELECT id, ? FROM media WHERE workspace_id = ?', now, w.id);
      db.run('DELETE FROM audit_log WHERE workspace_id = ?', w.id);
      db.run('DELETE FROM workspaces WHERE id = ?', w.id);
    }

    checkNotBusy('workspace_id IN (SELECT workspace_id FROM meta_connections WHERE connected_by = ? UNION SELECT workspace_id FROM connections WHERE connected_by = ?)', userId, userId);
    db.run('DELETE FROM meta_connections WHERE connected_by = ?', userId);
    db.run('DELETE FROM connections WHERE connected_by = ?', userId);
    // What they did, and what others did to their account.
    db.run("DELETE FROM audit_log WHERE user_id = ? OR json_extract(detail, '$.userId') = ?", userId, userId);
    // Sessions, tokens and memberships go with the user; posts and files in the workspaces that stay forget who made them.
    if (db.run('DELETE FROM users WHERE id = ?', userId).changes !== 1) throw new Error(`No user ${userId}`);
    db.audit(null, null, 'account.delete', { userId, workspaceIds: deleted });
  });
  // Otherwise the write-ahead log would keep a copy until it is next overwritten.
  db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  await ctx.media.removeDeleted();
  ctx.log.info('account deleted', { userId });
}

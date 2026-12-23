import { rememberDeletions, type Deletion } from '../backup.js';
import type { AppContext } from '../context.js';
import { sha256Hex } from '../crypto.js';
import type { Db } from '../db.js';
import { networkConnectionsBy } from '../networks/store.js';
import type { ProviderId } from '../networks/types.js';
import { dropLogins } from '../networks/withdraw.js';
import { loginsBy } from '../people.js';
import { listMembers, listMemberships, setMembership, type MembershipView, type User } from '../repo.js';
import { contentsOf, eraseWorkspace, forgetDeleted, isPublishing, type Contents } from '../workspaces.js';

/** What happens to one of the person's workspaces when their account is deleted. */
export interface Leaving extends MembershipView, Contents {
  /** 'delete': nobody else uses it. 'keep': it has another owner. 'choose': others use it, but this person is the only owner. */
  fate: 'delete' | 'keep' | 'choose';
  others: User[];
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
  return listMemberships(db, userId).map((w) => {
    const others = listMembers(db, w.id).filter((m) => m.id !== userId);
    const stays = w.role !== 'owner' || others.some((o) => o.role === 'owner');
    return {
      ...w,
      others,
      fate: others.length === 0 ? 'delete' : stays ? 'keep' : 'choose',
      ...contentsOf(db, w.id),
      logins: loginsBy(db, w.id, userId),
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
 * what the person agreed to. Throws an AccountError, and changes nothing, if something is in the way. Returns the workspaces
 * that others have lost by it.
 */
export async function deleteAccount(ctx: AppContext, userId: string, choices: ReadonlyMap<string, string> = new Map(), seen?: string): Promise<Leaving[]> {
  const { db } = ctx;
  const noted: Deletion[] = [];
  const deleted = db.transaction(() => {
    const list = whatHappens(db, userId);
    if (seen !== undefined && seen !== fingerprint(list)) throw new AccountError('changed', 'Something about the workspaces has changed. Look at it again.');
    const deleted: Leaving[] = [];
    const checkNotBusy = (workspaceId: string): void => {
      if (isPublishing(db, workspaceId)) throw new AccountError('busy', 'A post is being published right now. Try again in a few minutes.');
    };

    for (const w of list) {
      const choice = w.fate === 'choose' ? choices.get(w.id) : undefined;
      const heir = w.others.find((o) => o.id === choice);
      if (w.fate === 'choose' && !heir && choice !== 'delete') {
        throw new AccountError('choose', `"${w.name}" (${w.id}) has other members but no other owner. Decide what happens to it first.`);
      }
      if (heir) {
        setMembership(db, w.id, heir.id, 'owner');
        noted.push({ workspace: w.id, owner: heir.id });
      }
      if (w.fate !== 'delete' && choice !== 'delete') continue;
      checkNotBusy(w.id);
      deleted.push(w);
      eraseWorkspace(db, w.id);
      noted.push({ workspace: w.id });
    }

    // Their logins go too, also from workspaces that they are no longer in.
    const loginsIn = db.all<{ id: string }>('SELECT workspace_id AS id FROM meta_connections WHERE connected_by = ? UNION SELECT workspace_id FROM connections WHERE connected_by = ?', userId, userId);
    for (const { id } of loginsIn) checkNotBusy(id);
    db.run('DELETE FROM meta_connections WHERE connected_by = ?', userId);
    dropLogins(db, networkConnectionsBy(db, userId));
    // What they did, and what others did to their account.
    db.run("DELETE FROM audit_log WHERE user_id = ? OR json_extract(detail, '$.userId') = ?", userId, userId);
    // Invitations to their address, whoever sent them.
    db.run('DELETE FROM invitations WHERE email = (SELECT email FROM users WHERE id = ?)', userId);
    // Sessions, tokens and memberships go with the user; posts and files in the workspaces that stay forget who made them.
    if (db.run('DELETE FROM users WHERE id = ?', userId).changes !== 1) throw new Error(`No user ${userId}`);
    db.audit(null, null, 'account.delete', { userId, workspaceIds: deleted.map((w) => w.id) });
    return deleted;
  });
  rememberDeletions(ctx, [...noted, { user: userId }]);
  await forgetDeleted(ctx);
  ctx.log.info('account deleted', { userId });
  return deleted.filter((w) => w.others.length > 0);
}

import type { AppContext } from '../context.js';
import type { Db } from '../db.js';
import type { StepResult } from '../plans/service.js';
import { listMemberships } from '../repo.js';
import { ApiError, callApi } from './http.js';
import { GOOGLE_LOGINS } from './oauth.js';
import { opsOf } from './ops.js';
import { checkLogin } from './session.js';
import { getChannel, toConnection } from './store.js';
import { ACCOUNT_ARGS, type Connection } from './types.js';

/**
 * What happens when a login goes. YouTube's rules ask for more than deleting the key: Tern has to withdraw the permission at
 * Google right away, and to delete what it has stored from YouTube within 7 days
 * (https://developers.google.com/youtube/terms/developer-policies, "Revocation").
 *
 * Google knows no smaller step than taking back everything that this Google account has allowed Tern's developer app. So a
 * login to Analytics, or to the same channel in another workspace, can stop too.
 */

const REVOKE = 'https://oauth2.googleapis.com/revoke';
/** The key itself is also something that has to be gone after 7 days, even if Google could not be reached. */
const GIVE_UP_MS = 6 * 86_400_000;
const WAIT_MS = 10_000;

/**
 * Deletes logins, inside a transaction. Every way in which one can go ends here. For YouTube, the key stays until Google has
 * confirmed that it is worthless: call `withdrawGoogle` once the transaction is through.
 */
export function dropLogins(db: Db, logins: readonly Connection[]): void {
  for (const c of logins) {
    if (c.network === 'youtube') {
      db.run(
        'INSERT INTO revocations (id, token_enc, channel_id, user_id, workspace_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        c.id,
        c.refreshEnc ?? c.tokenEnc,
        c.externalId,
        c.connectedBy,
        c.workspaceId,
        Date.now(),
      );
    }
    db.run('DELETE FROM connections WHERE id = ?', c.id);
  }
  if (logins.some((c) => c.network === 'youtube')) forgetYouTube(db);
}

// ---------- At Google ----------

type Gone = Pick<Connection, 'id' | 'externalId' | 'connectedBy' | 'workspaceId'>;

/**
 * Other logins that may stop when the permission behind this one is withdrawn. YouTube doesn't tell whose Google account it
 * is, so these are all that could be the same: by the same person, in the same workspace, or to the same channel.
 */
const mayStop = (db: Db, c: { [K in keyof Gone]: Gone[K] | null }): Connection[] =>
  db
    .all(
      `SELECT * FROM connections WHERE id <> ? AND status = 'connected' AND network IN (${GOOGLE_LOGINS.map(() => '?').join(', ')})
         AND (connected_by = ? OR workspace_id = ? OR (network = 'youtube' AND external_id = ?)) ORDER BY created_at, rowid`,
      c.id,
      ...GOOGLE_LOGINS,
      c.connectedBy,
      c.workspaceId,
      c.externalId,
    )
    .map(toConnection);

/** The same for people who are about to let `logins` go, as far as they may know about it: with the name of the workspace. */
export function alsoStops(db: Db, logins: readonly Connection[], userId: string): Array<{ login: Connection; workspace: string }> {
  const names = new Map(listMemberships(db, userId).map((w) => [w.id, w.name]));
  const going = new Set(logins.map((c) => c.id));
  const found = new Map(logins.filter((c) => c.network === 'youtube').flatMap((c) => mayStop(db, c).map((o) => [o.id, o] as const)));
  return [...found.values()].flatMap((login) => {
    const workspace = names.get(login.workspaceId);
    return workspace === undefined || going.has(login.id) ? [] : [{ login, workspace }];
  });
}

interface Revocation {
  id: string;
  token_enc: string;
  channel_id: string;
  user_id: string | null;
  workspace_id: string | null;
  created_at: number;
}

async function withdraw(ctx: AppContext, r: Revocation): Promise<void> {
  try {
    await callApi(ctx.fetch, 'youtube', { method: 'POST', url: REVOKE, form: { token: ctx.keys.decrypt(r.token_enc) } });
  } catch (err) {
    // Google no longer knows the token if the permission is withdrawn already, for example in the Google account.
    if (!(err instanceof ApiError && err.code === 'invalid_token')) {
      const last = r.created_at < Date.now() - GIVE_UP_MS;
      ctx.log[last ? 'error' : 'warn'](last ? 'permission at Google not withdrawn, giving up' : 'permission at Google not withdrawn yet', { connectionId: r.id, err: String(err) });
      if (last) ctx.db.run('DELETE FROM revocations WHERE id = ?', r.id);
      return;
    }
  }
  ctx.db.run('DELETE FROM revocations WHERE id = ?', r.id);
  // Whoever depends on another login should see now that it stopped, not when a post fails.
  await Promise.all(mayStop(ctx.db, { id: r.id, externalId: r.channel_id, connectedBy: r.user_id, workspaceId: r.workspace_id }).map((c) => checkLogin(ctx, c)));
}

/** Withdraws the permission of every login that is gone. Doesn't wait forever: the scheduler tries again every hour. */
export async function withdrawGoogle(ctx: AppContext, waitMs = WAIT_MS): Promise<void> {
  const rows = ctx.db.all<Revocation>('SELECT * FROM revocations');
  if (rows.length === 0) return;
  const all = Promise.all(rows.map((r) => withdraw(ctx, r))).catch((err: unknown) => ctx.log.error('withdrawing permissions at Google failed', { err: String(err) }));
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)));
  await Promise.race([all, patience]).finally(() => clearTimeout(timer));
}

/** Whether Google has confirmed that the permission of a login that is gone is withdrawn. */
export const isWithdrawn = (db: Db, connectionId: string): boolean => db.get('SELECT 1 FROM revocations WHERE id = ?', connectionId) === undefined;

// ---------- In Tern ----------

interface Forgotten {
  network: 'youtube' | 'threads';
  /** SQL that says whether an account is one of them. It stands once in each statement, and takes `params`. */
  gone: (workspace: string, account: string) => string;
  params: string[];
  isGone: (workspaceId: string, account: string) => boolean;
}

/** Removes what came from a network about such accounts: their ids, those of posts and comments, and the links. What people wrote themselves stays. */
function forget(db: Db, o: Forgotten): void {
  const key = ACCOUNT_ARGS[o.network];
  const ops = opsOf(o.network).map((op) => `'${op}'`).join(', ');
  const isGone = (workspaceId: string, account: unknown): account is string => typeof account === 'string' && o.isGone(workspaceId, account);
  const withoutId = (text: string, id: string) => text.replaceAll(`: ${id}`, '');
  const cleaned = (workspaceId: string, results: StepResult[]) =>
    results.map((r) => {
      if (!isGone(workspaceId, r.accountId)) return r;
      const { accountId, postId: _post, permalink: _link, ...rest } = r;
      return rest.error ? { ...rest, error: withoutId(rest.error, accountId) } : rest;
    });

  const plans = db.all<{ id: string; workspace_id: string; steps: string; result: string | null; error: string | null }>(
    `SELECT id, workspace_id, steps, result, error FROM plans p WHERE provider = '${o.network}' AND status NOT IN ('pending_approval', 'approved', 'publishing')
       AND EXISTS (SELECT 1 FROM json_each(p.steps) s WHERE ${o.gone('p.workspace_id', `json_extract(s.value, '$.args.${key}')`)})`,
    ...o.params,
  );
  for (const p of plans) {
    let error = p.error;
    const steps = (JSON.parse(p.steps) as Array<{ args: Record<string, unknown> }>).map((s) => {
      const { [key]: account, ...args } = s.args;
      if (!isGone(p.workspace_id, account)) return s;
      error = error && withoutId(error, account);
      return { ...s, args };
    });
    const result = p.result && JSON.stringify(cleaned(p.workspace_id, JSON.parse(p.result)));
    db.run('UPDATE plans SET steps = ?, result = ?, error = ? WHERE id = ?', JSON.stringify(steps), result, error, p.id);
  }

  // The plus keeps SQLite from going through every post of the log: far fewer were for this network.
  const entries = db.all<{ id: number; workspace_id: string; detail: string }>(
    `SELECT id, workspace_id, detail FROM audit_log a WHERE +action IN ('plan.published', 'plan.failed') AND instr(detail, '"op":"${o.network}_') > 0 AND EXISTS (
       SELECT 1 FROM json_each(a.detail, '$.results') r WHERE json_extract(r.value, '$.op') IN (${ops}) AND ${o.gone('a.workspace_id', "json_extract(r.value, '$.accountId')")})`,
    ...o.params,
  );
  for (const e of entries) {
    const detail = JSON.parse(e.detail) as { results: StepResult[] };
    db.run('UPDATE audit_log SET detail = ? WHERE id = ?', JSON.stringify({ ...detail, results: cleaned(e.workspace_id, detail.results) }), e.id);
  }
  db.run(
    `UPDATE audit_log AS a SET detail = json_remove(detail, '$.account', '$.channels', '$.commentId', '$.replyId', '$.postId')
     WHERE ((action >= '${o.network}.' AND action < '${o.network}/') OR (action = 'network.connect' AND json_extract(detail, '$.network') = '${o.network}')) AND ${o.gone('a.workspace_id', "json_extract(a.detail, '$.account')")}`,
    ...o.params,
  );
}

/**
 * For YouTube, that is every channel that no login of the workspace reaches any more. A post that has not gone out yet keeps its
 * channel, because it goes there if somebody connects the channel again; the scheduler calls this every hour, so it is removed
 * once the post is over.
 */
export function forgetYouTube(db: Db): void {
  forget(db, {
    network: 'youtube',
    gone: (workspace, channel) => `(${channel} IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM channels c WHERE c.workspace_id = ${workspace} AND c.network = 'youtube' AND c.external_id = ${channel}))`,
    params: [],
    isGone: (workspaceId, channelId) => !getChannel(db, workspaceId, 'youtube', channelId),
  });
}

/** Somebody wants their data deleted: their login goes from every workspace, and nothing waits for them any more. */
export function forgetThreads(db: Db, account: string): void {
  db.transaction(() => {
    dropLogins(db, db.all("SELECT * FROM connections WHERE network = 'threads' AND external_id = ?", account).map(toConnection));
    const canceled = db.all<{ id: string; workspace_id: string }>(
      `UPDATE plans SET status = 'canceled', updated_at = ? WHERE provider = 'threads' AND status IN ('pending_approval', 'approved')
         AND EXISTS (SELECT 1 FROM json_each(plans.steps) s WHERE json_extract(s.value, '$.args.threadsAccountId') = ?) RETURNING id, workspace_id`,
      Date.now(),
      account,
    );
    for (const p of canceled) db.audit(p.workspace_id, null, 'plan.cancel', { planId: p.id });
    forget(db, { network: 'threads', gone: (_, id) => `${id} = ?`, params: [account], isGone: (_, id) => id === account });
  });
}

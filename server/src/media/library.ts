import type { AppContext } from '../context.js';
import type { Db } from '../db.js';

const DAY = 86_400_000;
/** How many files the clean-up looks at before it lets others go first. */
const AT_ONCE = 100;

/** What a workspace has in its media library. Uploads count from the moment they are announced, with the size that was given. */
export interface Storage {
  files: number;
  bytes: number;
}

export function storageOf(db: Db, workspaceId: string): Storage {
  const { files, bytes } = db.get<{ files: number; bytes: number }>(
    `SELECT COUNT(*) FILTER (WHERE status = 'ready') AS files, COALESCE(SUM(CASE status WHEN 'ready' THEN byte_size ELSE declared_size END), 0) AS bytes
     FROM media WHERE workspace_id = ? AND status IN ('ready', 'uploading')`,
    workspaceId,
  )!;
  return { files, bytes };
}

/** Of `media m`: a post that has not gone out yet needs the file. */
export const MEDIA_IN_USE = `EXISTS (SELECT 1 FROM plans p WHERE p.workspace_id = m.workspace_id AND p.status IN ('pending_approval', 'approved', 'publishing') AND instr(p.steps, m.id) > 0)`;

/** Forgets files and notes that they have to go from the disk. Belongs in a transaction. */
function forget(db: Db, ids: readonly string[]): void {
  for (const id of ids) {
    db.run('INSERT INTO deleted_media (id, deleted_at) VALUES (?, ?)', id, Date.now());
    db.run('DELETE FROM media WHERE id = ?', id);
  }
}

/**
 * Deletes files of a workspace for good and says which ones. It leaves out what a post still needs, what is being uploaded
 * (that goes by itself after a day if nobody finishes it) and what isn't there.
 */
export async function deleteFiles(ctx: AppContext, workspaceId: string, mediaIds: readonly string[], userId: string): Promise<string[]> {
  const { db } = ctx;
  const deleted = db.transaction(() => {
    const ids = db
      .all<{ id: string }>(`SELECT m.id FROM media m WHERE m.workspace_id = ? AND m.id IN (SELECT value FROM json_each(?)) AND m.status <> 'uploading' AND NOT ${MEDIA_IN_USE}`, workspaceId, JSON.stringify(mediaIds))
      .map((r) => r.id);
    forget(db, ids);
    if (ids.length > 0) db.audit(workspaceId, userId, 'media.delete', { mediaIds: ids });
    return ids;
  });
  await ctx.media.removeDeleted(deleted);
  return deleted;
}

// ---------- Deleting the files of published posts after a while ----------

/** Files are deleted this many days after they were last used, counted from `since` at the earliest. */
export interface FileRule {
  days: number;
  since: number;
}

/**
 * The rule of this server, if it has one. `since` is when it was switched on or made shorter: people can see for all those days
 * what will be deleted, and keep it.
 */
export function fileRule(ctx: AppContext): FileRule | undefined {
  const { db, cfg } = ctx;
  const days = cfg.keepPublishedFilesDays;
  const known = db.get<{ days: number; since: number }>('SELECT days, since FROM file_rule');
  if (days === null) {
    // Switched on again later, it starts anew.
    if (known) db.run('DELETE FROM file_rule');
    return undefined;
  }
  if (known?.days === days) return { days, since: known.since };
  const since = known && known.days < days ? known.since : Date.now();
  db.run('INSERT INTO file_rule (id, days, since) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET days = excluded.days, since = excluded.since', days, since);
  return { days, since };
}

/** A post went out: the days of its files start, or start again. */
export function filesPublished(db: Db, planId: string, workspaceId: string, at: number): void {
  db.run("UPDATE media SET used_at = ? WHERE workspace_id = ? AND status = 'ready' AND instr((SELECT steps FROM plans WHERE id = ?), id) > 0", at, workspaceId, planId);
}

/** Somebody uses a file for something else, such as an ad. If it has been in a published post, its days start again. */
export function fileUsed(db: Db, mediaId: string): void {
  db.run('UPDATE media SET used_at = ? WHERE id = ? AND used_at IS NOT NULL', Date.now(), mediaId);
}

/**
 * When each of these files will be deleted. Those that are missing in the answer stay: no post with them has gone out, a post still
 * needs them, or an owner wants to keep them. A post that failed or was called off counts too, because somebody may try it again.
 */
export function endsOfFiles(ctx: AppContext, workspaceId: string, mediaIds: readonly string[]): Map<string, number> {
  const rule = fileRule(ctx);
  if (!rule) return new Map();
  const rows = ctx.db.all<{ id: string; used: number }>(
    `SELECT m.id, MAX(m.used_at, COALESCE((
       SELECT MAX(p.updated_at) FROM plans p WHERE p.workspace_id = m.workspace_id AND p.status IN ('failed', 'rejected', 'canceled', 'superseded') AND instr(p.steps, m.id) > 0
     ), 0)) AS used
     FROM media m WHERE m.workspace_id = ? AND m.id IN (SELECT value FROM json_each(?)) AND m.status = 'ready' AND m.used_at IS NOT NULL AND m.keep = 0 AND NOT ${MEDIA_IN_USE}`,
    workspaceId,
    JSON.stringify(mediaIds),
  );
  return new Map(rows.map((r) => [r.id, Math.max(r.used, rule.since) + rule.days * DAY]));
}

/** An owner wants these files to stay, or no longer does. Then their days start again. */
export function keepFiles(db: Db, workspaceId: string, mediaIds: readonly string[], keep: boolean, userId: string): string[] {
  return db.transaction(() => {
    const ids = db
      .all<{ id: string }>(
        `UPDATE media SET keep = ?, used_at = CASE WHEN used_at IS NULL THEN NULL ELSE ? END
         WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?)) AND status = 'ready' AND keep <> ? RETURNING id`,
        keep, Date.now(), workspaceId, JSON.stringify(mediaIds), keep,
      )
      .map((r) => r.id);
    if (ids.length > 0) db.audit(workspaceId, userId, 'media.keep', { mediaIds: ids, keep });
    return ids;
  });
}

/** Deletes the files whose days are over, and says how many. */
export async function deleteOldFiles(ctx: AppContext, stopping: () => boolean = () => false): Promise<number> {
  const { db, media } = ctx;
  const rule = fileRule(ctx);
  if (!rule) return 0;
  const now = Date.now();
  const before = now - rule.days * DAY;
  if (rule.since > before) return 0;
  let count = 0;
  let last = { used_at: 0, id: '' };
  while (!stopping()) {
    const some = db.all<{ id: string; workspace_id: string; used_at: number }>(
      'SELECT id, workspace_id, used_at FROM media WHERE used_at IS NOT NULL AND keep = 0 AND used_at <= ? AND (used_at, id) > (?, ?) ORDER BY used_at, id LIMIT ?',
      before, last.used_at, last.id, AT_ONCE,
    );
    if (some.length === 0) break;
    last = some.at(-1)!;
    const deleted: string[] = [];
    for (const workspaceId of new Set(some.map((f) => f.workspace_id))) {
      // Somebody is downloading all of them right now. The next hour is early enough.
      if (media.isHeld(workspaceId)) continue;
      const theirs = some.filter((f) => f.workspace_id === workspaceId).map((f) => f.id);
      db.transaction(() => {
        const ids = [...endsOfFiles(ctx, workspaceId, theirs)].flatMap(([id, ends]) => (ends <= now ? [id] : []));
        if (ids.length === 0) return;
        forget(db, ids);
        db.audit(workspaceId, null, 'media.expire', { mediaIds: ids });
        deleted.push(...ids);
      });
    }
    count += deleted.length;
    await media.removeDeleted(deleted);
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (count > 0) ctx.log.info('files of published posts deleted', { count, afterDays: rule.days });
  return count;
}

import type { AppContext } from '../context.js';
import type { Db } from '../db.js';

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
    for (const id of ids) {
      db.run('INSERT INTO deleted_media (id, deleted_at) VALUES (?, ?)', id, Date.now());
      db.run('DELETE FROM media WHERE id = ?', id);
    }
    if (ids.length > 0) db.audit(workspaceId, userId, 'media.delete', { mediaIds: ids });
    return ids;
  });
  await ctx.media.removeDeleted();
  return deleted;
}

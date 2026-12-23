import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountError, deleteAccount } from './account/delete.js';
import { BackupError, check, copyMedia, copyWhole, deletionsIn, mediaIn, namesIn, readFrom, sizeOf, takenAt, type Backup, type Noted } from './backup.js';
import type { Config } from './config.js';
import { createContext, type AppContext } from './context.js';
import { Keyring } from './crypto.js';
import { Db, SCHEMA_VERSION } from './db.js';
import type { Logger } from './log.js';
import { failInterrupted } from './plans/executor.js';
import { getRole, getUserById, getWorkspace, setMembership } from './repo.js';
import { eraseWorkspace, forgetDeleted } from './workspaces.js';

export interface BackupContents extends Backup {
  users: number;
  workspaces: number;
  posts: number;
  media: number;
  /** Files that are neither in the backup nor still in the data folder. */
  missing: number;
}

const SECRETS = [
  ['meta_connections', 'user_token_enc'],
  ['connections', 'token_enc'],
  ['two_factor', 'secret_enc'],
] as const;

/** Reads a backup and changes nothing. Throws a BackupError if it can't be used. */
export async function inspectBackup(cfg: Config, from: string): Promise<BackupContents> {
  const file = path.resolve(from);
  const at = takenAt(file);
  if (at === undefined) throw new BackupError('Name a file from your backup folder, such as tern-2026-12-23T03-00-00Z.db.');
  if (!fs.existsSync(file)) throw new BackupError(`There is no ${file}.`);
  const read = (db: DatabaseSync) => {
    check(db);
    const count = (what: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${what}`).get() as { n: number }).n;
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version > SCHEMA_VERSION) throw new BackupError('This backup was made by a newer version of Tern. Update Tern first.');
    const secrets = SECRETS.filter(([table]) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
      .map(([table, column]) => (db.prepare(`SELECT ${column} AS secret FROM ${table} WHERE ${column} IS NOT NULL LIMIT 1`).get() as { secret: string } | undefined)?.secret)
      .filter((s) => s !== undefined);
    return { users: count('users'), workspaces: count('workspaces'), posts: count("plans WHERE status = 'approved'"), media: mediaIn(db), secrets };
  };
  let found: ReturnType<typeof read>;
  try {
    found = readFrom(file, read);
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError(`This backup can't be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const { secrets, media, ...counts } = found;
  const keys = new Keyring(cfg.encryptionKey);
  for (const secret of secrets) {
    try {
      keys.decrypt(secret);
    } catch {
      throw new BackupError('ENCRYPTION_KEY in .env is not the one that this backup belongs to. Without the right key, every login would be lost.');
    }
  }
  let missing = 0;
  for (const m of media) {
    if ((await sizeOf(path.join(path.dirname(file), 'media', m.file))) === undefined && (await sizeOf(path.join(cfg.dataDir, 'media', m.file))) === undefined) missing++;
  }
  return { file, at, ...counts, media: media.length, missing };
}

/**
 * A running Tern uses the write-ahead log, and the header says so. Anything else is not opened at all: SQLite would remove
 * the log next to a damaged database, and with it perhaps the only copy of the last changes.
 */
const usesWal = (header: Buffer): boolean => header.toString('latin1', 0, 15) === 'SQLite format 3' && header[18] === 2;

/** SQLite only lets go of the write-ahead log when nobody else has the database open. */
async function checkStopped(database: string): Promise<void> {
  if (!fs.existsSync(database)) return;
  const header = Buffer.alloc(20);
  const file = await fsp.open(database);
  try {
    await file.read(header, 0, 20, 0);
  } finally {
    await file.close();
  }
  if (!usesWal(header)) return;
  try {
    const db = new DatabaseSync(database);
    try {
      db.exec('PRAGMA journal_mode = DELETE');
    } finally {
      db.close();
    }
  } catch (err) {
    const SQLITE_BUSY = 5;
    if ((err as { errcode?: number }).errcode === SQLITE_BUSY) throw new BackupError('Tern is still running. Stop it first, and then try again.');
    // A damaged database is a good reason for wanting the backup.
  }
}

/** `i18n/index.ts` recognizes this one. */
export const RESTORED_MESSAGE =
  'This post may be out already: Tern went back to a backup from before its publish time. Look at the profile first. If it is not there, approve it to publish it right away, or move it to a new time and approve it then.';

export interface Restored {
  /** Where the data from before is now. */
  moved: string;
  /** Posts that may be published already and wait for an owner. */
  held: number;
  /** Accounts and workspaces that had been deleted after the backup, and are deleted again. */
  deletedAgain: number;
  /** Accounts that should have been deleted again, but somebody has to decide something first. */
  undecided: string[];
}

/** Puts a backup in the place of the data. Tern must not be running. What was there before is moved aside, not deleted. */
export async function restoreBackup(cfg: Config, from: string, log: Logger): Promise<Restored> {
  const backup = await inspectBackup(cfg, from);
  const now = Date.now();
  const database = path.join(cfg.dataDir, 'tern.db');
  const prepared = path.join(cfg.dataDir, 'tern.db.restored');
  await fsp.mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });
  await checkStopped(database);

  // Everything that can go wrong with the backup itself goes wrong before the present data is touched.
  await Promise.all(['', '-wal', '-shm'].map((end) => fsp.rm(prepared + end, { force: true })));
  await copyWhole(backup.file, prepared);
  const db = new Db(prepared);
  const { held, known } = db.transaction(() => {
    // Whoever signed out or changed a password since then must not find the old sessions open.
    for (const table of ['web_sessions', 'oauth_pending', 'oauth_codes', 'connect_states', 'notices']) db.run(`DELETE FROM ${table}`);
    const held = db.all<{ id: string; workspace_id: string }>(
      `UPDATE plans SET status = 'pending_approval', approved_by = NULL, approved_at = NULL, error = ?, updated_at = ?
       WHERE publish_at <= ? AND (status = 'approved' OR (status = 'pending_approval' AND publish_at >= ?)) RETURNING id, workspace_id`,
      RESTORED_MESSAGE,
      now,
      now,
      backup.at,
    );
    return { held, known: new Set(db.all<{ id: string }>('SELECT id FROM media').map((m) => m.id)) };
  });
  const media = mediaIn(db.raw);
  db.close();

  const moved = path.join(cfg.dataDir, `before-restore-${new Date(now).toISOString().slice(0, 19).replaceAll(':', '-')}`);
  await fsp.mkdir(path.join(moved, 'media'), { recursive: true, mode: 0o700 });
  for (const end of ['', '-wal', '-shm']) {
    if (fs.existsSync(database + end)) await fsp.rename(database + end, path.join(moved, `tern.db${end}`));
  }
  await fsp.rename(prepared, database);
  // Files that the restored database knows nothing about would otherwise stay forever.
  for (const id of await namesIn(path.join(cfg.dataDir, 'media'))) {
    if (id.startsWith('med_') && !known.has(id)) await fsp.rename(path.join(cfg.dataDir, 'media', id), path.join(moved, 'media', id));
  }
  for (const m of media) await copyMedia(path.join(path.dirname(backup.file), 'media', m.file), path.join(cfg.dataDir, 'media', m.file));

  // Not as a deletion of today: it is noted next to the backups already.
  const ctx = createContext({ ...cfg, backup: null }, { log });
  try {
    failInterrupted(ctx.db);
    for (const p of held) ctx.db.audit(p.workspace_id, null, 'plan.missed', { planId: p.id, restored: true });
    const again = await deleteAgain(ctx, (await deletionsIn(path.dirname(backup.file))).filter((d) => d.at >= backup.at));
    return { moved, held: held.length, ...again };
  } finally {
    ctx.db.close();
  }
}

async function deleteAgain(ctx: AppContext, deletions: Noted[]): Promise<Pick<Restored, 'deletedAgain' | 'undecided'>> {
  let deletedAgain = 0;
  const undecided: string[] = [];
  for (const { user, workspace, owner } of deletions) {
    if (workspace && !getWorkspace(ctx.db, workspace)) continue;
    if (workspace && owner) {
      if (getRole(ctx.db, workspace, owner)) setMembership(ctx.db, workspace, owner, 'owner');
    } else if (workspace) {
      ctx.db.transaction(() => eraseWorkspace(ctx.db, workspace));
      await forgetDeleted(ctx);
      deletedAgain++;
    } else if (user && getUserById(ctx.db, user)) {
      try {
        await deleteAccount(ctx, user);
        deletedAgain++;
      } catch (err) {
        if (!(err instanceof AccountError)) throw err;
        undecided.push(getUserById(ctx.db, user)!.email);
      }
    }
  }
  return { deletedAgain, undecided };
}

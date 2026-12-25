import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './context.js';
import { makePrivate } from './db.js';
import type { Logger } from './log.js';
import { mediaFile } from './media/store.js';

/*
 * What is in the backup folder:
 *   tern-2026-12-23T03-00-00Z.db   the database at that moment, one file a day
 *   media/<id>/file.jpg            each picture and video once; they never change
 *   deleted.jsonl                  what was deleted since, so that a restored backup can forget it again
 * The encryption key is not in it. Without the key, the logins in a backup are useless.
 */

const DAY = 86_400_000;
const NAME = /^tern-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)Z\.db$/;
const DELETED = 'deleted.jsonl';

export class BackupError extends Error {
  override name = 'BackupError';
}

export interface Backup {
  file: string;
  /** When it was taken. */
  at: number;
}

const nameFor = (at: number): string => `tern-${new Date(at).toISOString().slice(0, 19).replaceAll(':', '-')}Z.db`;

export function takenAt(file: string): number | undefined {
  const m = NAME.exec(path.basename(file));
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : undefined;
}

export const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

export async function namesIn(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir);
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

/** The finished backups, newest first. */
export async function listBackups(dir: string): Promise<Backup[]> {
  const found = (await namesIn(dir)).flatMap((name) => {
    const at = takenAt(name);
    return at === undefined ? [] : [{ file: path.join(dir, name), at }];
  });
  return found.sort((a, b) => b.at - a.at);
}

export function readFrom<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** Throws if SQLite can't read all of it. */
export function check(db: DatabaseSync): void {
  const [row] = db.prepare('PRAGMA quick_check(1)').all() as Array<{ quick_check: string }>;
  if (row?.quick_check !== 'ok') throw new Error(`the database is damaged: ${row?.quick_check}`);
}

/** The files that belong to a database, relative to the media folder. */
export const mediaIn = (db: DatabaseSync): Array<{ id: string; file: string }> =>
  (db.prepare("SELECT id, COALESCE(mime_type, declared_mime) AS mime FROM media WHERE status = 'ready'").all() as Array<{ id: string; mime: string }>).map((m) => ({ id: m.id, file: mediaFile(m.id, m.mime) }));

export async function sizeOf(file: string): Promise<number | undefined> {
  try {
    return (await fsp.stat(file)).size;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

async function flush(file: string): Promise<void> {
  const handle = await fsp.open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The new file only gets its name once all of it is there. */
export async function copyWhole(from: string, to: string): Promise<void> {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  const part = `${to}.${process.pid}.part`;
  try {
    // Shares the space with the original where the file system can do that.
    await fsp.copyFile(from, part, fs.constants.COPYFILE_FICLONE);
    await flush(part);
    await fsp.rename(part, to);
  } catch (err) {
    await fsp.rm(part, { force: true });
    throw err;
  }
}

/** Copies a picture or video unless the copy is there already. Returns false if there is nothing to copy. */
export async function copyMedia(from: string, to: string): Promise<boolean> {
  const [size, copied] = await Promise.all([sizeOf(from), sizeOf(to)]);
  if (size === undefined) return copied !== undefined;
  if (size === copied) return true;
  try {
    await copyWhole(from, to);
    return true;
  } catch (err) {
    // Deleted at this very moment.
    if (isMissing(err) && (await sizeOf(from)) === undefined) return copied !== undefined;
    throw err;
  }
}

export interface BackupJob {
  dataDir: string;
  dir: string;
  keepDays: number;
  log: Logger;
  stopping?: () => boolean;
}

/** Copies the database and new pictures and videos, checks the copy, and removes backups that are too old. Works while Tern runs. */
export async function takeBackup({ dataDir, dir, keepDays, log, stopping }: BackupJob): Promise<Backup> {
  const source = path.join(dataDir, 'tern.db');
  if (!fs.existsSync(source)) throw new BackupError(`There is no database in ${dataDir}.`);
  const at = Math.floor(Date.now() / 1000) * 1000;
  const file = path.join(dir, nameFor(at));
  const part = `${file}.${process.pid}.part`;
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!makePrivate(dir)) log.warn('other users of this machine can read the backups: run chmod 700 on the folder', { dir });
  let media = 0;
  try {
    // SQLite writes into this empty file, which nobody else may read.
    await fsp.writeFile(part, '', { mode: 0o600 });
    readFrom(source, (db) => db.prepare('VACUUM INTO ?').run(part));
    await flush(part);
    const wanted = readFrom(part, (db) => {
      check(db);
      return mediaIn(db);
    });
    const missing: string[] = [];
    for (const m of wanted) {
      if (stopping?.()) throw new BackupError('Tern is being stopped.');
      if (await copyMedia(path.join(dataDir, 'media', m.file), path.join(dir, 'media', m.file))) media++;
      else missing.push(m.id);
    }
    // Some may have been deleted since the database was copied.
    const gone = readFrom(source, (db) => missing.filter((id) => db.prepare('SELECT 1 FROM media WHERE id = ?').get(id) !== undefined));
    if (gone.length > 0) log.error('pictures or videos are missing in the data folder', { count: gone.length, mediaIds: gone.slice(0, 10).join(', ') });
    await fsp.rename(part, file);
  } catch (err) {
    await fsp.rm(part, { force: true });
    throw err;
  }
  await removeOld(dir, keepDays, log);
  log.info('backup taken', { file, media });
  return { file, at };
}

/** Only called after a new backup, so there is always one left. */
async function removeOld(dir: string, keepDays: number, log: Logger): Promise<void> {
  for (const { file } of (await listBackups(dir)).filter((b) => b.at < Date.now() - keepDays * DAY)) await fsp.rm(file, { force: true });
  // This list has to come first: a file that another backup copies from now on is not in it, so it can't be taken for an old one.
  const files = await namesIn(path.join(dir, 'media'));
  const databases: string[] = [];
  for (const name of await namesIn(dir)) {
    const file = path.join(dir, name);
    if (NAME.test(name)) databases.push(file);
    else if (/^tern-.*\.part$/.test(name)) {
      // Another one that is being taken, or was interrupted.
      const age = Date.now() - ((await fsp.stat(file).catch(() => undefined))?.mtimeMs ?? 0);
      if (age < DAY) databases.push(file);
      else await fsp.rm(file, { force: true });
    }
  }
  const needed = new Set<string>();
  for (const file of databases) {
    try {
      for (const m of readFrom(file, mediaIn)) needed.add(m.id);
    } catch (err) {
      log.warn('cannot read an older backup, so no pictures and videos are removed from the backups', { file, err: String(err) });
      return;
    }
  }
  for (const id of files) if (id.startsWith('med_') && !needed.has(id)) await fsp.rm(path.join(dir, 'media', id), { recursive: true, force: true });
  await forgetDeletions(dir, (await listBackups(dir)).at(-1)!.at);
}

/** Takes a backup a day while Tern runs. */
export class Backups {
  private running: Promise<void> | undefined;
  private stopping = false;
  private nextLook = 0;
  /** What went wrong the last time. Undefined once a backup works again. */
  problem: { at: number; message: string } | undefined;

  constructor(private readonly ctx: AppContext) {}

  /** When the newest backup was taken. */
  async last(): Promise<number | undefined> {
    return this.ctx.cfg.backup ? (await listBackups(this.ctx.cfg.backup.dir))[0]?.at : undefined;
  }

  /** The scheduler calls this every few seconds and doesn't wait: copying videos can take minutes. */
  takeIfDue(): void {
    if (!this.ctx.cfg.backup || this.running || this.stopping || Date.now() < this.nextLook) return;
    this.running = this.look(this.ctx.cfg.backup).finally(() => (this.running = undefined));
  }

  /** The one that is being taken right now, if any. */
  async settled(): Promise<void> {
    await this.running;
  }

  private async look({ dir, keepDays }: { dir: string; keepDays: number }): Promise<void> {
    const { cfg, db, log } = this.ctx;
    try {
      let last = await this.last();
      if (last === undefined || last <= Date.now() - DAY) {
        last = (await takeBackup({ dataDir: cfg.dataDir, dir, keepDays, log, stopping: () => this.stopping })).at;
      }
      this.problem = undefined;
      // A clock that was wrong must not put it off for longer than a day.
      this.nextLook = Math.min(last, Date.now()) + DAY;
    } catch (err) {
      if (this.stopping) return;
      this.nextLook = Date.now() + 3600_000;
      const message = err instanceof Error ? err.message : String(err);
      log.error('no backup, trying again in an hour', { dir, err: message });
      if (!this.problem) db.audit(null, null, 'backup.failed', { error: message.slice(0, 300) });
      this.problem = { at: Date.now(), message };
    }
  }

  /** Doesn't wait for a long copy: an unfinished backup is not used and is removed by the next one. */
  async stop(): Promise<void> {
    this.stopping = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise<void>((resolve) => (timer = setTimeout(resolve, 5000)))]);
    clearTimeout(timer);
  }
}

// ---------- What was deleted ----------

/** `owner` took the workspace over from a person who deleted their account. */
export type Deletion = { user: string } | { workspace: string; owner?: string };

/** Notes a deletion next to the backups, which still contain what is gone. */
export function rememberDeletions(ctx: AppContext, deletions: readonly Deletion[]): void {
  const dir = ctx.cfg.backup?.dir;
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, DELETED), deletions.map((d) => `${JSON.stringify({ at: Date.now(), ...d })}\n`).join(''), { mode: 0o600 });
  } catch (err) {
    ctx.log.error('cannot note a deletion next to the backups: a restored backup would bring it back', { dir, err: String(err) });
  }
}

export type Noted = { at: number; user?: string; workspace?: string; owner?: string };

export async function deletionsIn(dir: string): Promise<Noted[]> {
  try {
    const lines = (await fsp.readFile(path.join(dir, DELETED), 'utf8')).split('\n').filter(Boolean);
    return lines.map((line) => JSON.parse(line) as Noted);
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

/** What went before the oldest backup is in none of them. */
async function forgetDeletions(dir: string, oldest: number): Promise<void> {
  const file = path.join(dir, DELETED);
  // Without a pause between reading and writing, so that no new line gets lost.
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const kept = lines.filter((line) => (JSON.parse(line) as Noted).at >= oldest);
  if (kept.length < lines.length) fs.writeFileSync(file, kept.map((line) => `${line}\n`).join(''), { mode: 0o600 });
}

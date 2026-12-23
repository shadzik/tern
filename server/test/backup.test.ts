/** A copy of the data a day, and the way back. */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { deleteAccount } from '../src/account/delete.js';
import { listBackups, readFrom, takeBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { createContext } from '../src/context.js';
import { inspectBackup, restoreBackup } from '../src/restore.js';
import { createUser, createWorkspace, getRole, getUserById, getWorkspace, setMembership } from '../src/repo.js';
import { deleteWorkspace, lossFingerprint, whatGoes } from '../src/workspaces.js';
import { DAY, HOUR, PASSWORD, startTern, tmpDir } from './support.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };

const testConfig = (env: Record<string, string>) => loadConfig({ PUBLIC_BASE_URL: 'http://localhost', ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), ...env });

async function open(env: Record<string, string> = {}) {
  const dir = path.join(tmpDir(), 'backups');
  const lines: string[] = [];
  const note = (m: string) => void lines.push(m);
  const t = await startTern({ env: { BACKUP_DIR: dir, ...env }, log: { ...silent, warn: note, error: note } });
  const { ctx } = t;
  const job = { dataDir: ctx.cfg.dataDir, dir, keepDays: 14, log: ctx.log };
  return {
    ...t, dir, lines, db: ctx.db, job, job2: { ...job, log: silent },
    names: () => fs.readdirSync(dir).filter((n) => n.startsWith('tern-')).sort(),
    media: () => (fs.existsSync(path.join(dir, 'media')) ? fs.readdirSync(path.join(dir, 'media')).sort() : []),
    /** A finished backup, as if it had been taken so many days ago. */
    old: (file: string, days: number) => {
      const to = path.join(dir, `tern-${new Date(Date.now() - days * DAY).toISOString().slice(0, 19).replaceAll(':', '-')}Z.db`);
      fs.renameSync(file, to);
      return to;
    },
    tick: async () => {
      await t.tern.scheduler.tick();
      await ctx.backups.settled();
    },
    approved: async (mediaId: string, publishAt: number) => {
      const id = await t.plan(mediaId, { caption: `for ${publishAt}` });
      ctx.db.run("UPDATE plans SET status = 'approved', approved_by = ?, approved_at = ?, publish_at = ? WHERE id = ?", t.owner.id, Date.now(), publishAt, id);
      return id;
    },
    /** Tern stops, and the backup comes back. */
    restore: async (file: string) => {
      await t.tern.scheduler.stop();
      ctx.db.close();
      const r = await restoreBackup(ctx.cfg, file, silent);
      return { ...r, after: createContext(ctx.cfg, { log: silent }) };
    },
  };
}

describe('a backup', () => {
  it('has the database and each file once, for nobody else to read', async () => {
    const t = await open();
    const photo = await t.image();
    const { file, at } = await takeBackup(t.job);
    expect([path.basename(file), Date.now() - at]).toEqual([expect.stringMatching(/^tern-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.db$/), expect.any(Number)]);
    const copy = new DatabaseSync(file, { readOnly: true });
    expect((copy.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBe(t.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n);
    copy.close();
    const saved = path.join(t.dir, 'media', photo.id, 'file.jpg');
    expect(fs.readFileSync(saved).equals(fs.readFileSync(t.ctx.media.filePath(photo)))).toBe(true);
    if (process.platform !== 'win32') expect([fs.statSync(t.dir).mode & 0o777, fs.statSync(file).mode & 0o777]).toEqual([0o700, 0o600]);
    expect(fs.readFileSync(file).includes(t.ctx.cfg.encryptionKey)).toBe(false);

    const before = fs.statSync(saved).mtimeMs;
    const second = await t.image();
    t.old(file, 1);
    fs.chmodSync(t.dir, 0o755);
    await takeBackup(t.job);
    expect([t.names().length, t.media(), fs.statSync(saved).mtimeMs]).toEqual([2, [photo.id, second.id].sort(), before]);
    // A copy that is cut off is replaced.
    fs.truncateSync(saved, 10);
    await takeBackup(t.job);
    expect(fs.statSync(saved).size).toBe(fs.statSync(t.ctx.media.filePath(photo)).size);
    if (process.platform !== 'win32') expect(fs.statSync(t.dir).mode & 0o777).toBe(0o700);
    expect(t.lines).toEqual([]);
  });

  it('goes after the days that were set, with the files that only it had', async () => {
    const t = await open();
    const [kept, gone] = [await t.image(), await t.image()];
    const first = t.old((await takeBackup(t.job)).file, 15);
    await t.ctx.media.discard(gone.id);
    const second = t.old((await takeBackup({ ...t.job, keepDays: 30 })).file, 13);
    expect(t.media()).toEqual([gone.id, kept.id].sort());
    const third = (await takeBackup(t.job)).file;
    expect(t.names()).toEqual([second, third].map((f) => path.basename(f)).sort());
    expect([t.media(), fs.existsSync(first)]).toEqual([[kept.id], false]);
    // After a long break there is still the last one.
    fs.rmSync(second);
    const last = t.old(third, 100);
    fs.writeFileSync(path.join(t.dir, 'notes.txt'), 'mine');
    fs.renameSync(path.join(t.ctx.cfg.dataDir, 'tern.db'), path.join(t.ctx.cfg.dataDir, 'away.db'));
    await expect(takeBackup(t.job)).rejects.toThrow('There is no database');
    expect([fs.existsSync(last), fs.existsSync(path.join(t.dir, 'notes.txt'))]).toEqual([true, true]);
  });

  it('keeps every file if an older backup cannot be read', async () => {
    const t = await open();
    const photo = await t.image();
    fs.writeFileSync(t.old((await takeBackup(t.job)).file, 1), 'not a database, not a database, not a database');
    await t.ctx.media.discard(photo.id);
    await takeBackup(t.job);
    expect([t.media(), t.lines]).toEqual([[photo.id], ['cannot read an older backup, so no pictures and videos are removed from the backups']]);
  });

  it('leaves alone what another one is copying, and clears away what was interrupted', async () => {
    const t = await open();
    const photo = await t.image();
    const { file } = await takeBackup(t.job);
    const part = `${file}.999.part`;
    fs.renameSync(file, part);
    await t.ctx.media.discard(photo.id);
    await takeBackup(t.job);
    expect([t.media(), fs.existsSync(part)]).toEqual([[photo.id], true]);
    fs.utimesSync(part, 1, 1);
    await takeBackup(t.job);
    expect([t.media(), fs.existsSync(part)]).toEqual([[], false]);
  });

  it('says which files are missing, and is not kept if it is damaged', async () => {
    const t = await open();
    const photo = await t.image();
    fs.rmSync(t.ctx.media.filePath(photo));
    await takeBackup(t.job);
    expect([t.names().length, t.lines]).toEqual([1, ['pictures or videos are missing in the data folder']]);
    fs.rmSync(t.dir, { recursive: true });
    fs.writeFileSync(t.dir, 'a file where the folder should be');
    await expect(takeBackup(t.job)).rejects.toThrow();
  });
});

describe('while Tern runs', () => {
  it('is taken once a day', async () => {
    const t = await open();
    await t.tick();
    expect(t.names()).toHaveLength(1);
    const again = () => ((t.ctx.backups as unknown as { nextLook: number }).nextLook = 0);
    await t.tick();
    t.old((await listBackups(t.dir))[0]!.file, 0.9);
    again();
    await t.tick();
    expect(t.names()).toHaveLength(1);
    t.old((await listBackups(t.dir))[0]!.file, 1.01);
    again();
    await t.tick();
    expect(t.names()).toHaveLength(2);
    expect(Date.now() - (await t.ctx.backups.last())!).toBeLessThan(HOUR);
    // The next look is in a day, not at each tick.
    fs.rmSync(t.dir, { recursive: true });
    await t.tick();
    expect(fs.existsSync(t.dir)).toBe(false);
  });

  it('is tried again after an hour if something is wrong, and noted once', async () => {
    const t = await open();
    fs.writeFileSync(t.dir, 'a file where the folder should be');
    const wait = () => (t.ctx.backups as unknown as { nextLook: number }).nextLook - Date.now();
    await t.tick();
    expect([t.lines, Math.round(wait() / HOUR)]).toEqual([['no backup, trying again in an hour'], 1]);
    await t.tick();
    expect(t.lines).toHaveLength(1);
    (t.ctx.backups as unknown as { nextLook: number }).nextLook = 0;
    await t.tick();
    expect(t.lines).toHaveLength(2);
    expect(t.db.all("SELECT detail FROM audit_log WHERE action = 'backup.failed'")).toHaveLength(1);
    expect(t.ctx.backups.problem?.message).toBeTruthy();
    fs.rmSync(t.dir);
    (t.ctx.backups as unknown as { nextLook: number }).nextLook = 0;
    await t.tick();
    expect([t.ctx.backups.problem, t.names().length]).toEqual([undefined, 1]);
  });

  it('is not taken without a folder, and stops with Tern', async () => {
    const t = await open({ BACKUP_DIR: '' });
    await t.tick();
    expect([await t.ctx.backups.last(), fs.existsSync(t.dir)]).toEqual([undefined, false]);
    const u = await open();
    await u.image();
    await u.ctx.backups.stop();
    await u.tick();
    expect(fs.existsSync(u.dir)).toBe(false);
    await expect(takeBackup({ ...u.job, stopping: () => true })).rejects.toThrow('being stopped');
    expect(u.names()).toEqual([]);
  });

  it('must be outside the data folder', () => {
    const dir = tmpDir();
    for (const [data, backup] of [[dir, dir], [dir, `${dir}/backups`], [`${dir}/data`, dir]]) {
      expect(() => testConfig({ DATA_DIR: data!, BACKUP_DIR: backup! })).toThrow('BACKUP_DIR');
    }
    expect(testConfig({ DATA_DIR: `${dir}/data`, BACKUP_DIR: `${dir}/data-backup`, BACKUP_KEEP_DAYS: '3' }).backup).toEqual({ dir: `${dir}/data-backup`, keepDays: 3 });
  });
});

describe('going back to a backup', () => {
  it('brings everything back, and moves aside what came later', async () => {
    const t = await open();
    const [photo, lost] = [await t.image(), await t.image()];
    const cookie = await t.login();
    const { file } = await takeBackup(t.job);
    const later = await t.image();
    t.db.run("UPDATE workspaces SET name = 'Changed' WHERE id = ?", t.a);
    fs.rmSync(path.dirname(t.ctx.media.filePath(lost)), { recursive: true });
    fs.truncateSync(t.ctx.media.filePath(photo), 5);

    const { after, moved, held, deletedAgain, undecided } = await t.restore(file);
    expect([held, deletedAgain, undecided]).toEqual([0, 0, []]);
    expect(getWorkspace(after.db, t.a)!.name).toBe('Brand A');
    for (const m of [photo, lost]) {
      const rec = after.media.get(t.a, m.id)!;
      expect(fs.statSync(after.media.filePath(rec)).size).toBe(rec.byteSize);
    }
    expect(fs.readdirSync(path.join(t.ctx.cfg.dataDir, 'media')).sort()).toEqual([photo.id, lost.id].sort());
    // Nobody stays signed in.
    expect(cookie).toContain('tern_session');
    expect(after.db.all('SELECT * FROM web_sessions')).toEqual([]);
    const aside = new DatabaseSync(path.join(moved, 'tern.db'), { readOnly: true });
    expect((aside.prepare('SELECT name FROM workspaces WHERE id = ?').get(t.a) as { name: string }).name).toBe('Changed');
    aside.close();
    expect(fs.readdirSync(path.join(moved, 'media'))).toEqual([later.id]);
    expect(fs.readdirSync(t.ctx.cfg.dataDir).filter((n) => n.includes('restored'))).toEqual([]);
    after.db.close();
  });

  it('publishes nothing a second time', async () => {
    const t = await open();
    const photo = (await t.image()).id;
    const [due, waiting, publishing, next] = [
      await t.approved(photo, Date.now() + 1000), await t.approved(photo, Date.now() + 1500), await t.approved(photo, Date.now()), await t.approved(photo, Date.now() + DAY),
    ];
    t.db.run("UPDATE plans SET status = 'pending_approval', approved_at = NULL WHERE id = ?", waiting);
    t.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", publishing);
    const overdue = await t.approved(photo, Date.now() - DAY);
    t.db.run("UPDATE plans SET status = 'pending_approval', approved_at = NULL WHERE id = ?", overdue);
    const { file } = await takeBackup(t.job);
    await new Promise((resolve) => setTimeout(resolve, 1700));
    const { after, held } = await t.restore(file);
    const plan = (id: string) => after.db.get<{ status: string; error: string | null }>('SELECT status, error FROM plans WHERE id = ?', id);
    const asks = { status: 'pending_approval', error: expect.stringMatching(/^This post may be out already/) };
    expect([held, plan(due), plan(waiting), plan(next), plan(overdue)]).toEqual([2, asks, asks, { status: 'approved', error: null }, { status: 'pending_approval', error: null }]);
    expect(plan(publishing)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^The server stopped/) });
    after.db.close();
  });

  it('deletes again what had been deleted since', async () => {
    const t = await open();
    const [solo, heir] = [await createUser(t.db, 'solo@example.test', PASSWORD), await createUser(t.db, 'heir@example.test', PASSWORD)];
    const [own, shared, other] = ['Own', 'Shared', 'Other'].map((name) => createWorkspace(t.db, name, solo.id).id) as [string, string, string];
    setMembership(t.db, shared, heir.id, 'member');
    setMembership(t.db, shared, t.member.id, 'member');
    setMembership(t.db, other, t.owner.id, 'owner');
    const { file } = await takeBackup(t.job);
    await deleteAccount(t.ctx, solo.id, new Map([[shared, heir.id]]));
    await deleteWorkspace(t.ctx, other, t.owner.id, lossFingerprint(whatGoes(t.db, other)));

    const { after, deletedAgain, undecided } = await t.restore(file);
    expect([deletedAgain, undecided]).toEqual([3, []]);
    expect([getUserById(after.db, solo.id), getWorkspace(after.db, own), getWorkspace(after.db, other)]).toEqual([undefined, undefined, undefined]);
    expect([getRole(after.db, shared, heir.id), getRole(after.db, shared, t.member.id)]).toEqual(['owner', 'member']);
    after.db.close();
    // The next backup without them makes the note superfluous.
    const notes = () => fs.readFileSync(path.join(t.dir, 'deleted.jsonl'), 'utf8').split('\n').filter(Boolean).length;
    expect(notes()).toBe(4);
    t.old(file, 20);
    fs.utimesSync(path.join(t.dir, 'deleted.jsonl'), 1, 1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await takeBackup(t.job2);
    expect([t.names().length, notes()]).toEqual([1, 0]);
  });

  it('asks for a decision if a workspace would have no owner', async () => {
    const t = await open();
    const solo = await createUser(t.db, 'solo@example.test', PASSWORD);
    const shared = createWorkspace(t.db, 'Shared', solo.id).id;
    setMembership(t.db, shared, t.member.id, 'member');
    const { file } = await takeBackup(t.job);
    // The first line is from before the backup, so the backup knows better.
    const notes = [{ at: Date.now() - DAY, workspace: t.a, owner: t.member.id }, { at: Date.now(), user: solo.id }];
    fs.writeFileSync(path.join(t.dir, 'deleted.jsonl'), notes.map((n) => `${JSON.stringify(n)}\n`).join(''));
    const { after, undecided } = await t.restore(file);
    expect(getRole(after.db, t.a, t.member.id)).toBe('member');
    expect([undecided, getUserById(after.db, solo.id)?.email]).toEqual([['solo@example.test'], 'solo@example.test']);
    after.db.close();
  });

  it('refuses a backup that does not fit, and changes nothing', async () => {
    const t = await open();
    const { file } = await takeBackup(t.job);
    const before = () => fs.readdirSync(t.ctx.cfg.dataDir).sort();
    const same = before();
    const other = testConfig({ DATA_DIR: t.ctx.cfg.dataDir, ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64') });
    await expect(restoreBackup(other, file, silent)).rejects.toThrow('ENCRYPTION_KEY');
    await expect(restoreBackup(t.ctx.cfg, path.join(t.dir, 'other.db'), silent)).rejects.toThrow('Name a file');
    await expect(restoreBackup(t.ctx.cfg, path.join(t.dir, 'tern-2020-01-01T00-00-00Z.db'), silent)).rejects.toThrow('There is no');
    const newer = t.old(file, 2);
    const db = new DatabaseSync(newer);
    db.exec('PRAGMA user_version = 999');
    db.close();
    await expect(restoreBackup(t.ctx.cfg, newer, silent)).rejects.toThrow('newer version');
    // One damaged page, in a table that nothing else looks at.
    const { rootpage, page_size } = readFrom(newer, (d) => ({ ...(d.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'audit_log'").get() as { rootpage: number }), ...(d.prepare('PRAGMA page_size').get() as { page_size: number }) }));
    const bytes = fs.readFileSync(newer);
    bytes.fill(0xff, (rootpage - 1) * page_size, rootpage * page_size);
    bytes.writeUInt32BE(1, 60);
    fs.writeFileSync(newer, bytes);
    await expect(restoreBackup(t.ctx.cfg, newer, silent)).rejects.toThrow("can't be read");
    // Tern still has the database open.
    await expect(restoreBackup(t.ctx.cfg, (await takeBackup(t.job)).file, silent)).rejects.toThrow('still running');
    expect(before()).toEqual(same);
    expect(t.db.get('PRAGMA journal_mode')).toEqual({ journal_mode: 'wal' });
  });

  it('works when the present database is damaged or gone', async () => {
    const t = await open();
    const { file } = await takeBackup(t.job);
    await t.tern.scheduler.stop();
    t.ctx.db.close();
    fs.writeFileSync(path.join(t.ctx.cfg.dataDir, 'tern.db'), 'broken '.repeat(1000));
    fs.writeFileSync(path.join(t.ctx.cfg.dataDir, 'tern.db-wal'), 'left behind');
    const { moved } = await restoreBackup(t.ctx.cfg, file, silent);
    expect(fs.readdirSync(moved).sort()).toEqual(['media', 'tern.db', 'tern.db-wal']);
    const elsewhere = { ...t.ctx.cfg, dataDir: path.join(tmpDir(), 'new', 'data') };
    expect((await inspectBackup(elsewhere, file)).missing).toBe(0);
    await restoreBackup(elsewhere, file, silent);
    for (const cfg of [t.ctx.cfg, elsewhere]) {
      const ctx = createContext(cfg, { log: silent });
      expect(getUserById(ctx.db, t.owner.id)?.email).toBe('owner@example.test');
      ctx.db.close();
    }
  });
});

describe('on the command line', () => {
  it('takes, lists and restores, but not while the server runs', async () => {
    const t = await open();
    const { cfg } = t.ctx;
    const env = { ...process.env, DATA_DIR: cfg.dataDir, BACKUP_DIR: t.dir, ENCRYPTION_KEY: cfg.encryptionKey.toString('base64'), PUBLIC_BASE_URL: 'http://localhost' };
    const root = path.join(import.meta.dirname, '..');
    const cwd = tmpDir();
    const cli = async (...args: string[]) => {
      const run = promisify(execFile)(path.join(root, 'node_modules/.bin/tsx'), [path.join(root, 'src/cli.ts'), ...args], { cwd, env });
      return run.then((r) => r.stdout.trim(), (err: { stderr: string }) => `failed: ${err.stderr.trim()}`);
    };
    const saved = await cli('backup');
    const file = saved.replace('Saved ', '');
    expect(await cli('backup:list')).toBe(file);
    expect(await cli('backup:restore', '--from', file)).toMatch(/2 users, 2 workspaces.*\nNothing was changed/);
    // Another process has the database open, as the server would.
    t.ctx.db.close();
    const server = spawn(process.execPath, ['-e', `const d = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(path.join(cfg.dataDir, 'tern.db'))}); d.exec('PRAGMA journal_mode = WAL'); d.prepare('SELECT 1 FROM users').all(); console.log('open'); setInterval(() => d, 1000);`]);
    await new Promise((resolve) => server.stdout.once('data', resolve));
    expect(await cli('backup:restore', '--from', file, '--yes')).toBe('failed: Tern is still running. Stop it first, and then try again.');
    server.kill();
    await new Promise((resolve) => server.once('exit', resolve));
    expect(await cli('backup:restore', '--from', file, '--yes')).toMatch(/Done\. You can start Tern again/);
    await t.tern.scheduler.stop();
  }, 30_000);
});

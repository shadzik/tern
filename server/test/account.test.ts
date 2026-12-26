import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { zip, zipSize, type ZipEntry } from '../src/account/zip.js';
import type { Extension } from '../src/extension.js';
import type { Letter } from '../src/mail.js';
import { invite } from '../src/people.js';
import { createUser, createWorkspace, getUserById, setMembership } from '../src/repo.js';
import { DAY, IG_A, PASSWORD, sleep, startTern, tmpDir } from './support.js';

const MEMBER = 'member@example.test';

/** Reads a ZIP file the way unpacking programs do: from the directory at its end. Checks what it says on the way. */
function unzip(file: Buffer): Map<string, Buffer> {
  const end = file.length - 22;
  expect(file.readUInt32LE(end)).toBe(0x06054b50);
  const out = new Map<string, Buffer>();
  let at = file.readUInt32LE(end + 16);
  for (let i = 0; i < file.readUInt16LE(end + 10); i++) {
    expect(file.readUInt32LE(at)).toBe(0x02014b50);
    const [crc, size, nameLength, extra, offset] = [file.readUInt32LE(at + 16), file.readUInt32LE(at + 24), file.readUInt16LE(at + 28), file.readUInt16LE(at + 30), file.readUInt32LE(at + 42)];
    const name = file.subarray(at + 46, at + 46 + nameLength).toString();
    expect(file.readUInt32LE(offset)).toBe(0x04034b50);
    // The header in front of the file says the same as the directory.
    expect(file.subarray(offset + 4, offset + 28)).toEqual(file.subarray(at + 6, at + 30));
    const start = offset + 30 + nameLength;
    const content = file.subarray(start, start + size);
    expect(crc32(content)).toBe(crc);
    expect(out.has(name)).toBe(false);
    out.set(name, content);
    at += 46 + nameLength + extra;
  }
  expect(at).toBe(end);
  return out;
}

async function open(o: Parameters<typeof startTern>[0] = {}) {
  const mails: Array<Letter & { to: string }> = [];
  const t = await startTern({ mail: { send: async (to, letter) => void mails.push({ to, ...letter }) }, ...o });
  const get = (path: string, cookie = '', headers: Record<string, string> = {}) => fetch(`${t.base}${path}`, { headers: { cookie, ...headers }, redirect: 'manual' });
  const { db } = t.ctx;
  /** Presses "Download" on the account page. */
  const download = async (cookie: string) => t.post('/account/export', { _csrf: (await t.open('/account', cookie))._csrf }, cookie);
  const exported = async (cookie: string) => {
    const files = unzip(Buffer.from(await (await download(cookie)).arrayBuffer()));
    return { files, text: files.get('data.json')!.toString(), data: JSON.parse(files.get('data.json')!.toString()) };
  };
  /** Fills in and sends the page for deleting the account. */
  const remove = async (cookie: string, choices: Record<string, string> = {}, password = PASSWORD) => {
    const { html, _csrf } = await t.open('/account/delete', cookie);
    const seen = /name="seen" value="([^"]+)"/.exec(html)![1]!;
    return t.post('/account/delete', { _csrf, seen, password, ...Object.fromEntries(Object.entries(choices).map(([ws, v]) => [`ws_${ws}`, v])) }, cookie);
  };
  const problemOf = async (r: Response) => [r.status, /role="alert">([^<.]+)/.exec(await r.text())?.[1]];
  const users = () => db.all<{ email: string }>('SELECT email FROM users ORDER BY email').map((u) => u.email);
  /** Every row of every table that has one of these texts somewhere in it. */
  const rowsWith = (...needles: string[]) =>
    db
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .flatMap(({ name }) => db.all(`SELECT * FROM ${name}`).map((row) => ({ table: name, ...row })))
      .filter((row) => needles.some((n) => JSON.stringify(row).includes(n)));
  /** An AI app that this person has connected. */
  const app = (userId: string, workspaceId: string, name = 'Claude') => {
    const id = `app_${crypto.randomBytes(4).toString('hex')}`;
    db.run('INSERT INTO oauth_clients (client_id, data, created_at) VALUES (?, ?, 1)', id, JSON.stringify({ client_name: name, client_secret: 'app-secret' }));
    db.run(
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, scopes, resource, family_id, created_at, expires_at) VALUES (?, 'refresh', ?, ?, ?, '', '', ?, ?, ?)",
      `hash-${id}`, id, userId, workspaceId, `family-${id}`, Date.now(), Date.now() + DAY,
    );
  };
  return { ...t, db, mails, get, download, exported, remove, problemOf, users, rowsWith, app };
}

describe('ZIP files', () => {
  const entry = (name: string, content: Buffer | string): ZipEntry => ({ name, size: Buffer.byteLength(content), read: () => [Buffer.from(content)] });
  const pack = async (entries: ZipEntry[]) => {
    const parts: Buffer[] = [];
    for await (const p of zip(entries, new Date(2026, 11, 23, 13, 45, 58))) parts.push(p);
    return Buffer.concat(parts);
  };

  it('come out whole, with the size announced before', async () => {
    const big = crypto.randomBytes(300_000);
    const entries = [entry('data.json', '{}'), entry('media/Café Łódź/ä.jpg', big), entry('empty', ''), { name: 'pieces', size: 6, read: async function* () { yield Buffer.from('abc'); yield Buffer.from('def'); } }];
    const file = await pack(entries);
    expect(file.length).toBe(zipSize(entries));
    expect([...unzip(file)].map(([name, content]) => [name, content.toString('base64')])).toEqual([
      ['data.json', Buffer.from('{}').toString('base64')],
      ['media/Café Łódź/ä.jpg', big.toString('base64')],
      ['empty', ''],
      ['pieces', Buffer.from('abcdef').toString('base64')],
    ]);
    // 23 December 2026, 13:45:58
    expect([file.readUInt16LE(12), file.readUInt16LE(10)]).toEqual([(46 << 9) | (12 << 5) | 23, (13 << 11) | (45 << 5) | 29]);
    expect((await pack([])).length).toBe(22);
  });

  it('break off instead of being wrong, if a file changes meanwhile', async () => {
    const changing = (...versions: string[]): ZipEntry => ({ name: 'x', size: 3, read: () => [Buffer.from(versions.shift()!)] });
    await expect(pack([changing('abc', 'abd')])).rejects.toThrow('Changed while it was packed: x');
    await expect(pack([changing('abc', 'ab')])).rejects.toThrow('Changed');
    await expect(pack([changing('abcd', 'abcd')])).rejects.toThrow('Changed');
    await expect(pack([{ name: 'x', size: 2 ** 32, read: () => [] }])).rejects.toThrow('Too big');
  });
});

describe('the account page', () => {
  it('is linked in the header and shows the account, in three languages', async () => {
    const t = await open();
    t.db.run("UPDATE users SET name = '<i>Mia</i>' WHERE id = ?", t.member.id);
    const cookie = await t.login(MEMBER);
    expect((await t.open('/app', cookie)).html).toContain(`>${MEMBER}</span><a href="/account">Account</a>`);
    expect((await t.get('/account')).headers.get('location')).toBe('/login?next=%2Faccount');
    for (const [lang, words] of [['en', ['Your account', 'Download ZIP file', 'member']], ['de', ['Dein Konto', 'ZIP-Datei herunterladen', 'Mitglied']], ['pl', ['Twoje konto', 'Pobierz plik ZIP', 'członek']]] as const) {
      const body = await (await t.get('/account', cookie, { 'accept-language': lang })).text();
      for (const w of [...words, '&lt;i&gt;Mia&lt;/i&gt;', `href="/app/w/${t.a}"`, '<a href="/account"']) expect(body, `${lang}: ${w}`).toContain(w);
      expect(body).not.toContain('Brand B');
      expect(body).not.toContain('undefined');
      expect(await (await t.get('/account/delete', cookie, { 'accept-language': lang })).text()).not.toContain('undefined');
    }
  });
});

describe('taking the data along', () => {
  it('gives an owner everything in their workspaces, but no secrets', async () => {
    const t = await open();
    const [photo, second] = [await t.image(), await t.image()];
    const clip = await t.video();
    await t.plan(photo.id, { caption: 'Grüße aus Łódź' });
    t.db.run('UPDATE media SET created_by = ? WHERE id = ?', t.member.id, second.id);
    t.db.run("UPDATE meta_connections SET fb_user_name = 'Olga Owner' WHERE id = ?", `conn_${IG_A}`);
    t.db.run("INSERT INTO connections (id, workspace_id, network, external_id, name, token_enc, refresh_enc, scopes, created_at, updated_at) VALUES ('c', ?, 'youtube', '1', 'olga@yt', 'secret-token', 'secret-refresh', 'a b', 1, 1)", t.a);
    t.db.run("INSERT INTO channels (workspace_id, network, external_id, connection_id, name, handle, token_enc, followers, updated_at) VALUES (?, 'youtube', 'UC1', 'c', 'Tennis', '@tennis', 'secret-channel', 12, 1)", t.a);
    t.app(t.owner.id, t.a);
    t.app(t.member.id, t.a, 'App of the member');
    invite(t.db, t.a, t.owner.id, 'guest@example.test', 'member');
    t.app(t.owner.id, t.a, 'Disconnected app');
    t.db.run("UPDATE oauth_tokens SET revoked_at = 1 WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE data LIKE '%Disconnected%')");

    const cookie = await t.login();
    const r = await t.download(cookie);
    expect([r.status, r.headers.get('content-type'), r.headers.get('cache-control')]).toEqual([200, 'application/zip', 'no-store']);
    expect(r.headers.get('content-disposition')).toBe(`attachment; filename="tern-${new Date().toISOString().slice(0, 10)}.zip"`);
    const bytes = Buffer.from(await r.arrayBuffer());
    expect(Number(r.headers.get('content-length'))).toBe(bytes.length);

    const { files, data, text } = await t.exported(cookie);
    expect([...files.keys()]).toEqual(['data.json', 'media/Brand A/a.jpg', 'media/Brand A/a (2).jpg', 'media/Brand A/a.mp4']);
    expect(files.get('media/Brand A/a.mp4')!.equals(clip.bytes)).toBe(true);
    expect(files.get('media/Brand A/a.jpg')!.equals(fs.readFileSync(t.ctx.media.filePath(photo)))).toBe(true);

    expect(data.account).toMatchObject({ id: t.owner.id, email: 'owner@example.test' });
    expect(data.aiApps).toMatchObject([{ name: 'Claude', workspace: 'Brand A' }]);
    expect(data.aiApps).toHaveLength(1);
    expect(data.activity.map((e: any) => e.action)).toEqual(expect.arrayContaining(['plan.submit', 'plan.approve', 'web.login', 'account.export']));
    const [a, b] = data.workspaces;
    expect(a).toMatchObject({ name: 'Brand A', role: 'owner', contains: 'everything', members: [{ email: 'owner@example.test' }, { email: MEMBER }], invitations: [{ email: 'guest@example.test', role: 'member', invitedBy: 'owner@example.test' }] });
    // Whom the owners invited is none of the other members' business.
    expect((await t.exported(await t.login(MEMBER))).text).not.toContain('guest@example.test');
    expect(a.posts).toMatchObject([{ status: 'approved', network: 'meta_ig', createdBy: 'owner@example.test', content: [{ args: { caption: 'Grüße aus Łódź', mediaId: photo.id } }] }]);
    expect(a.media.map((m: any) => [m.id, m.file, m.uploadedBy])).toEqual([
      [photo.id, 'media/Brand A/a.jpg', 'owner@example.test'],
      [second.id, 'media/Brand A/a (2).jpg', MEMBER],
      [clip.rec.id, 'media/Brand A/a.mp4', 'owner@example.test'],
    ]);
    expect(a.connections).toMatchObject([
      { network: 'meta_ig', login: 'Olga Owner', accounts: [{ handle: 'u101' }] },
      { network: 'meta_ig', accounts: [{ handle: 'u102' }] },
      { network: 'youtube', login: 'olga@yt', permissions: ['a', 'b'], accounts: [{ name: 'Tennis', handle: '@tennis', followers: 12 }] },
    ]);
    expect(b).toMatchObject({ name: 'Brand B', posts: [], media: [] });

    const { password_hash } = t.db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', t.owner.id)!;
    const sessions = t.db.all<{ id_hash: string; csrf_token: string }>('SELECT id_hash, csrf_token FROM web_sessions').flatMap((s) => [s.id_hash, s.csrf_token]);
    for (const secret of ['secret', '"v1.', 'hash-', 'scrypt', password_hash, 'App of the member', ...sessions]) expect(text, secret).not.toContain(secret);
  });

  it('contains what an extension stores about the person, and nothing if that fails', async () => {
    const extension = (exportData: Extension['exportData']) => ({ extensions: [{ name: 'quiet' }, { name: 'shop', exportData }, { name: 'none', exportData: () => undefined }] });
    const t = await open(extension((id, ctx) => ({ customer: getUserById(ctx.db, id)!.email })));
    expect((await t.exported(await t.login())).data.more).toEqual({ shop: { customer: 'owner@example.test' } });
    const without = await open();
    expect((await without.exported(await without.login())).data).not.toHaveProperty('more');

    const broken = await open(extension(() => { throw new Error('no table'); }));
    expect((await broken.download(await broken.login())).status).toBe(500);
  });

  it('gives a member only what they added themselves', async () => {
    const t = await open();
    const [theirs, own] = [await t.image(), await t.image()];
    await t.plan(theirs.id, { caption: 'not for the member' });
    const mine = await t.plan(own.id, { caption: 'by the member', approve: false });
    t.db.run('UPDATE media SET created_by = ? WHERE id = ?', t.member.id, own.id);
    t.db.run('UPDATE plans SET created_by = ? WHERE id = ?', t.member.id, mine);
    const { files, data, text } = await t.exported(await t.login(MEMBER));
    expect([...files.keys()]).toEqual(['data.json', 'media/Brand A/a.jpg']);
    expect(data.workspaces).toHaveLength(1);
    expect(data.workspaces[0]).toMatchObject({ role: 'member', contains: 'only what you added yourself', connections: [], posts: [{ id: mine }], media: [{ id: own.id }] });
    expect(data.workspaces[0].members).toBeUndefined();
    for (const other of ['not for the member', theirs.id, 'Brand B', 'u101']) expect(text).not.toContain(other);
    // What they connected while they were an owner is still theirs.
    t.db.run('UPDATE meta_connections SET connected_by = ? WHERE id = ?', t.member.id, `conn_${IG_A}`);
    expect((await t.exported(await t.login(MEMBER))).data.workspaces[0].connections).toMatchObject([{ accounts: [{ handle: 'u101' }] }]);
  });

  it('copes with odd names, equal names and files that are gone', async () => {
    const t = await open();
    const [first, lost] = [await t.image(), await t.image()];
    t.db.run("UPDATE workspaces SET name = '../../etc/ <Ünï>: \n.' WHERE id = ?", t.a);
    t.db.run("UPDATE workspaces SET name = '...' WHERE id = ?", t.b);
    t.db.run("UPDATE media SET filename = 'A.png' WHERE id = ?", first.id);
    fs.rmSync(path.dirname(t.ctx.media.filePath(lost)), { recursive: true });
    const inB = await t.image();
    t.db.run('UPDATE media SET workspace_id = ? WHERE id = ?', t.b, inB.id);
    const { files, data } = await t.exported(await t.login());
    expect([...files.keys()].sort()).toEqual(['data.json', 'media/Workspace/a.jpg', 'media/etc Ünï/A.jpg'].sort());
    expect(data.workspaces.flatMap((w: any) => w.media).find((m: any) => m.id === lost.id).file).toBeNull();
  });

  it('needs the form of the page, and has a limit', async () => {
    const t = await open();
    const cookie = await t.login();
    expect((await t.post('/account/export', {}, cookie)).status).toBe(403);
    expect((await t.post('/account/export', {})).headers.get('location')).toMatch(/^\/login/);
    expect((await t.get('/account/export', cookie)).status).toBe(404);
    for (let i = 0; i < 5; i++) expect((await t.download(cookie)).status).toBe(200);
    const sixth = await t.download(cookie);
    expect([sixth.status, sixth.headers.get('content-disposition')]).toEqual([429, null]);
    expect((await t.download(await t.login(MEMBER))).status).toBe(200);
  });
});

describe('where somebody signed in from', () => {
  it('is forgotten after 90 days, and nothing else', async () => {
    const t = await startTern();
    const add = (days: number, detail: Record<string, unknown>) =>
      t.ctx.db.run('INSERT INTO audit_log (workspace_id, user_id, action, detail, created_at) VALUES (NULL, ?, ?, ?, ?)', t.owner.id, 'test', JSON.stringify(detail), Date.now() - days * DAY);
    add(91, { ip: '203.0.113.7' });
    add(91, { ip: '203.0.113.7', method: 'backup' });
    add(91, { autoApprove: true });
    add(89, { ip: '203.0.113.7' });
    await t.tern.scheduler.tick();
    const left = t.ctx.db.all<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'test' ORDER BY id").map((r) => JSON.parse(r.detail) as unknown);
    expect(left).toEqual([{}, { method: 'backup' }, { autoApprove: true }, { ip: '203.0.113.7' }]);
  });
});

describe('deleting an account', () => {
  it('names the address for help in the email, if there is one', async () => {
    const t = await open({ extensions: [{ name: 'desk', contacts: { support: 'help@example.test' } }] });
    for (const lang of ['en', 'de', 'pl']) {
      const { id } = await createUser(t.db, `${lang}@example.test`, PASSWORD);
      expect((await t.remove(`${await t.login(`${lang}@example.test`)}; tern_lang=${lang}`)).status).toBe(303);
      expect(getUserById(t.db, id)).toBeUndefined();
    }
    expect(t.mails.map((m) => [m.lang, m.paragraphs.at(-1)])).toEqual([
      ['en', 'If this was not you, write to help@example.test.'],
      ['de', 'Wenn du das nicht warst, schreib an help@example.test.'],
      ['pl', 'Jeśli to nie Ty, napisz na adres help@example.test.'],
    ]);
  });

  it('leaves nothing behind, neither in the database nor on the disk', async () => {
    const t = await open();
    const solo = await createUser(t.db, 'solo.person@example.test', PASSWORD, 'Solo Person');
    const ws = createWorkspace(t.db, 'Solo Brand', solo.id).id;
    const photo = await t.image();
    const waiting = await t.plan(photo.id, { caption: 'solo caption' });
    const kept = await t.image();
    t.db.run('UPDATE media SET workspace_id = ?, created_by = ? WHERE id = ?', ws, solo.id, photo.id);
    t.db.run('UPDATE plans SET workspace_id = ?, created_by = ?, approved_by = ? WHERE id = ?', ws, solo.id, solo.id, waiting);
    t.db.run('UPDATE audit_log SET workspace_id = ?, user_id = ?', ws, solo.id);
    expect(t.db.run('UPDATE notices SET workspace_id = ?, user_id = ?', ws, solo.id).changes).toBe(1);
    t.db.run("INSERT INTO plan_changes (id, plan_id, kind, status, created_by, created_at) VALUES ('pc', ?, 'cancel', 'pending', ?, 1)", waiting, solo.id);
    t.db.run("INSERT INTO connections (id, workspace_id, network, external_id, name, token_enc, connected_by, created_at, updated_at) VALUES ('sc', ?, 'x', '1', 'solo on x', 'x', ?, 1, 1)", ws, solo.id);
    t.db.run("INSERT INTO channels (workspace_id, network, external_id, connection_id, name, updated_at) VALUES (?, 'x', '1', 'sc', 'solo on x', 1)", ws);
    t.db.run("INSERT INTO connect_states (state_hash, user_id, workspace_id, network, expires_at) VALUES ('st', ?, ?, 'x', 1)", solo.id, ws);
    t.app(solo.id, ws);
    t.db.audit(ws, solo.id, 'plan.submit', { planId: waiting });
    t.db.audit(ws, null, 'plan.missed', { planId: waiting });
    // Something that another person did to this account.
    t.db.audit(null, t.owner.id, 'other.action', { userId: solo.id, reason: 'about the solo person' });
    const rest = () => ['users', 'workspaces', 'memberships', 'media', 'plans', 'meta_connections', 'ig_accounts'].map((table) => t.db.all(`SELECT * FROM ${table}`));
    const [cookie, elsewhere] = [await t.login('solo.person@example.test'), await t.login('solo.person@example.test')];
    const folder = path.dirname(t.ctx.media.filePath(photo));
    const others = rest().map((rows) => rows.filter((r) => !JSON.stringify(r).match(new RegExp(`${solo.id}|${ws}`))));
    const link = t.ctx.media.signedUrl(photo, 600);
    expect((await fetch(link)).status).toBe(200);

    const r = await t.remove(cookie);
    expect([r.status, r.headers.get('location'), r.headers.get('set-cookie')]).toEqual([303, '/account/deleted', expect.stringMatching(/^tern_session=;/)]);
    expect(await (await t.get('/account/deleted')).text()).toContain('Your account is deleted');

    // Only one line says that there was an account, under a random number.
    expect(t.rowsWith(solo.id, ws, waiting, 'solo', 'Solo').filter((row) => row.table !== 'deleted_media')).toEqual([
      { table: 'audit_log', id: expect.any(Number), workspace_id: null, user_id: null, action: 'account.delete', detail: JSON.stringify({ userId: solo.id, workspaceIds: [ws] }), created_at: expect.any(Number) },
    ]);
    expect(rest()).toEqual(others);
    expect(fs.existsSync(folder)).toBe(false);
    expect(fs.existsSync(t.ctx.media.filePath(kept))).toBe(true);
    expect((await fetch(link)).status).toBe(404);
    // Not even in the parts of the file that SQLite no longer uses.
    const onDisk = Buffer.concat(fs.readdirSync(t.dataDir).filter((f) => f.startsWith('tern.db')).map((f) => fs.readFileSync(path.join(t.dataDir, f))));
    expect(onDisk.includes('owner@example.test')).toBe(true);
    for (const gone of ['solo.person', 'Solo Person', 'Solo Brand', 'solo caption', 'solo on x', 'about the solo person']) expect(onDisk.includes(gone), gone).toBe(false);

    for (const c of [cookie, elsewhere]) expect((await t.get('/app', c)).headers.get('location')).toMatch(/^\/login/);
    expect((await t.post('/login', { email: 'solo.person@example.test', password: PASSWORD })).status).toBe(401);
    expect(t.mails).toMatchObject([{ to: 'solo.person@example.test', lang: 'en', subject: 'Your Tern account is deleted', paragraphs: [expect.any(String), 'If this was not you, contact the people who run this service.'] }]);
    // The address can be used again, for a new and empty account.
    const again = await createUser(t.db, 'solo.person@example.test', PASSWORD);
    expect((await t.exported(await t.login('solo.person@example.test'))).data.workspaces).toEqual([]);
    expect(again.id).not.toBe(solo.id);
  });

  it('leaves a workspace with another owner as it is, except for the logins of the person', async () => {
    const t = await open();
    setMembership(t.db, t.a, t.member.id, 'owner');
    const photo = await t.image();
    const post = await t.plan(photo.id);
    t.db.run('UPDATE meta_connections SET connected_by = ? WHERE id = ?', t.owner.id, `conn_${IG_A}`);
    t.db.run('UPDATE meta_connections SET connected_by = ? WHERE id = ?', t.member.id, 'conn_102');
    t.db.run("INSERT INTO connections (id, workspace_id, network, external_id, token_enc, connected_by, created_at, updated_at) VALUES ('g', ?, 'ga4', '1', 'x', ?, 1, 1)", t.a, t.owner.id);
    const cookie = await t.login();
    const { html } = await t.open('/account/delete', cookie);
    expect(html).toMatch(/Brand A<\/strong>[^]*stays for the others[^]*Your logins are removed: Google Analytics, Instagram\.[^]*Brand B<\/strong>[^]*will be deleted/);
    expect((await t.remove(cookie)).status).toBe(303);
    expect(t.db.all('SELECT name FROM workspaces')).toEqual([{ name: 'Brand A' }]);
    expect(t.db.get('SELECT status, created_by, approved_by FROM plans WHERE id = ?', post)).toEqual({ status: 'approved', created_by: null, approved_by: null });
    expect(t.db.all('SELECT id FROM meta_connections')).toEqual([{ id: 'conn_102' }]);
    expect(t.db.all('SELECT id FROM connections')).toEqual([]);
    expect(fs.existsSync(t.ctx.media.filePath(photo))).toBe(true);
    expect(t.rowsWith(t.owner.id).map((r) => r.table)).toEqual(['audit_log']);
    expect((await t.get(`/app/w/${t.a}`, await t.login(MEMBER))).status).toBe(200);
  });

  it('asks what to do with a workspace that others still use', async () => {
    const t = await open();
    const outsider = await createUser(t.db, 'outsider@example.test', PASSWORD);
    const photo = await t.image();
    const cookie = await t.login();
    const page = (await t.open('/account/delete', cookie)).html;
    expect(page).toMatch(/Brand A<\/strong>[^]*your decision[^]*Pictures and videos: 1/);
    expect(page).toContain(`<option value="${t.member.id}" >Hand it over to ${MEMBER}</option>`);

    const before = JSON.stringify(t.db.all('SELECT * FROM workspaces, memberships'));
    for (const choices of [{}, { [t.a]: '' }, { [t.a]: outsider.id }, { [t.a]: t.owner.id }, { [t.a]: 'keep' }, { [t.b]: 'delete' }] as Array<Record<string, string>>) {
      expect(await t.problemOf(await t.remove(cookie, choices)), JSON.stringify(choices)).toEqual([422, 'Choose what should happen to each workspace']);
    }
    // Not even Brand B, which would have been deleted before the question came up.
    expect(JSON.stringify(t.db.all('SELECT * FROM workspaces, memberships'))).toBe(before);

    expect((await t.remove(cookie, { [t.a]: t.member.id })).status).toBe(303);
    expect(t.db.all('SELECT name FROM workspaces')).toEqual([{ name: 'Brand A' }]);
    expect(t.db.all('SELECT user_id, role FROM memberships')).toEqual([{ user_id: t.member.id, role: 'owner' }]);
    expect(fs.existsSync(t.ctx.media.filePath(photo))).toBe(true);
  });

  it('can delete a workspace for everyone, and keeps the choice when the password was wrong', async () => {
    const t = await open();
    const photo = await t.image();
    const cookie = await t.login();
    const wrong = await t.remove(cookie, { [t.a]: 'delete' }, 'not the password');
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toMatch(/not your password[^]*<option value="delete" selected>/);
    expect(t.users()).toHaveLength(2);
    expect((await t.remove(cookie, { [t.a]: 'delete' })).status).toBe(303);
    expect(t.db.all('SELECT * FROM workspaces')).toEqual([]);
    expect(fs.existsSync(path.dirname(t.ctx.media.filePath(photo)))).toBe(false);
    // The member keeps their account.
    expect(t.users()).toEqual([MEMBER]);
    expect((await t.get('/app', await t.login(MEMBER))).status).toBe(200);
  });

  it('lets a member go without touching the workspace', async () => {
    const t = await open();
    expect((await t.remove(await t.login(MEMBER))).status).toBe(303);
    expect(t.db.all('SELECT name FROM workspaces ORDER BY name')).toEqual([{ name: 'Brand A' }, { name: 'Brand B' }]);
    expect(t.db.all('SELECT DISTINCT user_id FROM memberships')).toEqual([{ user_id: t.owner.id }]);
    expect(t.db.all('SELECT id FROM meta_connections')).toHaveLength(3);
  });

  it('needs the password and the form, and stops people who guess', async () => {
    const t = await open();
    const cookie = await t.login(MEMBER);
    expect((await t.get('/account/delete')).headers.get('location')).toBe('/login?next=%2Faccount%2Fdelete');
    expect((await t.post('/account/delete', { password: PASSWORD }, cookie)).status).toBe(403);
    const { _csrf } = await t.open('/account/delete', await t.login());
    expect((await t.post('/account/delete', { password: PASSWORD, _csrf }, cookie)).status).toBe(403);
    for (let i = 0; i < 10; i++) expect(await t.problemOf(await t.remove(cookie, {}, i ? 'guess' : ''))).toEqual([401, 'That is not your password']);
    expect(await t.problemOf(await t.remove(cookie))).toEqual([429, 'Too many attempts']);
    expect(t.users()).toEqual([MEMBER, 'owner@example.test']);
    expect(t.mails).toEqual([]);
  });

  it('asks again if the workspaces have changed since the page was opened', async () => {
    const t = await open();
    const cookie = await t.login();
    const { html, _csrf } = await t.open('/account/delete', cookie);
    const form = { _csrf, seen: /name="seen" value="([^"]+)"/.exec(html)![1]!, password: PASSWORD, [`ws_${t.a}`]: 'delete' };
    // Brand B was only theirs when they looked.
    setMembership(t.db, t.b, t.member.id, 'member');
    expect(await t.problemOf(await t.post('/account/delete', form, cookie))).toEqual([409, 'Something has changed in your workspaces in the meantime']);
    expect(await t.problemOf(await t.post('/account/delete', { ...form, seen: '' }, cookie))).toEqual([409, 'Something has changed in your workspaces in the meantime']);
    expect(t.db.all('SELECT * FROM workspaces')).toHaveLength(2);
    // A new post is no reason to ask again.
    const fresh = await t.open('/account/delete', cookie);
    await t.plan((await t.image()).id);
    const seen = /name="seen" value="([^"]+)"/.exec(fresh.html)![1]!;
    expect((await t.post('/account/delete', { ...form, seen, [`ws_${t.b}`]: 'delete' }, cookie)).status).toBe(303);
  });

  it('waits for a post that is on its way out', async () => {
    const t = await open();
    const post = await t.plan((await t.image()).id);
    t.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", post);
    const cookie = await t.login();
    expect(await t.problemOf(await t.remove(cookie, { [t.a]: 'delete' }))).toEqual([409, 'A post is being published right now']);
    expect(t.users()).toHaveLength(2);
    // It doesn't concern someone who only leaves, unless the post uses their login.
    t.db.run('UPDATE meta_connections SET connected_by = ? WHERE id = ?', t.member.id, `conn_${IG_A}`);
    const member = await t.login(MEMBER);
    expect((await t.remove(member)).status).toBe(409);
    t.db.run('UPDATE meta_connections SET connected_by = NULL');
    expect((await t.remove(member)).status).toBe(303);
    t.db.run("UPDATE plans SET status = 'published' WHERE id = ?", post);
    expect((await t.remove(cookie)).status).toBe(303);
  });

  it('ends well after a double click', async () => {
    const t = await open();
    const cookie = await t.login(MEMBER);
    const { html, _csrf } = await t.open('/account/delete', cookie);
    const form = { _csrf, seen: /name="seen" value="([^"]+)"/.exec(html)![1]!, password: PASSWORD };
    const together = await Promise.all([t.post('/account/delete', form, cookie), t.post('/account/delete', form, cookie)]);
    const later = await t.post('/account/delete', form, cookie);
    expect([...together, later].map((r) => [r.status, r.headers.get('location')])).toEqual(Array(3).fill([303, '/account/deleted']));
    expect(t.mails).toHaveLength(1);
  });

  it('works without a mail server, and when the email fails', async () => {
    const errors: string[] = [];
    const log = { debug() {}, info() {}, warn() {}, error: (m: string, extra?: unknown) => void errors.push(`${m} ${JSON.stringify(extra)}`) };
    const without = await open({ mail: undefined, log });
    expect((await without.remove(await without.login(MEMBER))).status).toBe(303);
    expect(errors).toEqual([]);
    const failing = await open({ mail: { send: () => Promise.reject(new Error('mailbox full')) }, log });
    expect((await failing.remove(await failing.login(MEMBER))).status).toBe(303);
    await sleep(20);
    expect(errors).toEqual([expect.stringMatching(/^email about a deleted account not sent .*mailbox full/)]);
    expect(errors[0]).not.toContain(MEMBER);
  });

  it('looks again for files that came in at that moment', async () => {
    const t = await open();
    const photo = await t.image();
    const folder = path.dirname(t.ctx.media.filePath(photo));
    await t.remove(await t.login(), { [t.a]: 'delete' });
    // An upload that was still under way creates the folder again.
    fs.mkdirSync(path.join(folder, 'parts'), { recursive: true });
    await t.tern.scheduler.tick();
    expect(fs.existsSync(folder)).toBe(false);
    expect(t.db.all('SELECT id FROM deleted_media')).toEqual([{ id: photo.id }]);
    t.db.run('UPDATE deleted_media SET deleted_at = ?', Date.now() - 2 * DAY);
    await t.ctx.media.removeDeleted();
    expect(t.db.all('SELECT id FROM deleted_media')).toEqual([]);
  });

  it('is told to extensions, whose tables can go along', async () => {
    const heard: unknown[] = [];
    const t = await open({
      extensions: [{
        name: 'crm',
        migrations: ['CREATE TABLE crm_notes (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, note TEXT);'],
        onEvent: (e) => void (e.action.startsWith('account.') && heard.push([e.action, e.userId, e.detail])),
      }],
    });
    t.db.run("INSERT INTO crm_notes VALUES (?, 'x')", t.member.id);
    await t.remove(await t.login(MEMBER));
    await sleep(10);
    expect(t.db.all('SELECT * FROM crm_notes')).toEqual([]);
    expect(heard).toEqual([['account.delete', null, { userId: t.member.id, workspaceIds: [] }]]);
  });
});

describe('the command line', () => {
  it('exports and deletes an account', { timeout: 60_000 }, async () => {
    const t = await open();
    const photo = await t.image();
    const cwd = tmpDir();
    const cli = async (...args: string[]) => {
      const env = { ...process.env, DATA_DIR: t.dataDir, PUBLIC_BASE_URL: t.base, ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), LOG_LEVEL: 'error' };
      const run = promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), path.resolve('src/cli.ts'), ...args], { cwd, env });
      return run.then((r) => r.stdout, (err: { stderr: string }) => `failed: ${err.stderr}`);
    };
    const file = path.join(cwd, 'export.zip');
    expect(await cli('user:export', '--email', 'owner@example.test', '--to', file)).toMatch(/^Saved everything about owner@example.test/);
    expect([...unzip(fs.readFileSync(file)).keys()]).toEqual(['data.json', 'media/Brand A/a.jpg']);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(await cli('user:export', '--email', 'owner@example.test', '--to', file)).toMatch(/^failed: EEXIST/);

    expect(await cli('user:delete', '--email', 'owner@example.test', '--yes')).toMatch(/^failed: Nothing was deleted\. First make another member the owner/);
    setMembership(t.db, t.a, t.member.id, 'owner');
    const preview = await cli('user:delete', '--email', 'owner@example.test');
    expect(preview).toMatch(/Brand A .*stays for the other members\n.*Brand B .*will be deleted, with 0 scheduled posts and drafts and 0 pictures and videos\nNothing was deleted yet/);
    expect(t.users()).toHaveLength(2);
    expect(await cli('user:delete', '--email', 'owner@example.test', '--yes')).toContain('Deleted the account owner@example.test.');
    expect(t.users()).toEqual([MEMBER]);
    expect(fs.existsSync(t.ctx.media.filePath(photo))).toBe(true);
    expect(await cli('user:delete', '--email', MEMBER, '--yes')).toContain('Deleted');
    expect(fs.existsSync(t.ctx.media.filePath(photo))).toBe(false);
  });
});

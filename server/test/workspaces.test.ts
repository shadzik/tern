import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Letter } from '../src/mail.js';
import { invitationToken, invite } from '../src/people.js';
import { cleanName, createUser, createWorkspace, getWorkspace, listMemberships, setMembership } from '../src/repo.js';
import { MAX_OWNED } from '../src/workspaces.js';
import { DAY, PASSWORD, sleep, startTern } from './support.js';

const MEMBER = 'member@example.test';

async function open(o: Parameters<typeof startTern>[0] = {}) {
  const mails: Array<Letter & { to: string }> = [];
  const t = await startTern({ mail: { send: async (to, letter) => void mails.push({ to, ...letter }) }, ...o });
  const { db } = t.ctx;
  const get = (path: string, cookie = '', lang = 'en') => fetch(`${t.base}${path}`, { headers: { cookie, 'accept-language': lang }, redirect: 'manual' });
  const token = async (cookie: string) => (await t.open('/account', cookie))._csrf;
  const create = async (cookie: string, name: string) => t.post('/app/workspaces', { _csrf: await token(cookie), name }, cookie);
  const rename = async (cookie: string, ws: string, name: string) => t.post(`/app/w/${ws}/name`, { _csrf: await token(cookie), name }, cookie);
  /** Opens the page for deleting a workspace, and hands back what its form sends. */
  const form = async (cookie: string, ws: string) => {
    const { html, _csrf } = await t.open(`/app/w/${ws}/delete`, cookie);
    return { html, fields: { _csrf, seen: /name="seen" value="([^"]+)"/.exec(html)![1]!, password: PASSWORD } };
  };
  const remove = async (cookie: string, ws: string, more: Record<string, string> = {}) => t.post(`/app/w/${ws}/delete`, { ...(await form(cookie, ws)).fields, ...more }, cookie);
  const problemOf = async (r: Response) => [r.status, /role="alert">([^<.]+)/.exec(await r.text())?.[1]];
  const names = () => db.all<{ name: string }>('SELECT name FROM workspaces ORDER BY name').map((w) => w.name);
  const log = (action: string) => db.all<{ workspace_id: string | null; user_id: string; detail: string }>('SELECT workspace_id, user_id, detail FROM audit_log WHERE action = ?', action).map((r) => [r.workspace_id, r.user_id, JSON.parse(r.detail)]);
  return { ...t, db, mails, get, token, create, rename, form, remove, problemOf, names, log };
}

describe('names of workspaces', () => {
  it('stay on one line, at a sensible length and readable', () => {
    expect(cleanName('  Brand\n\tA \u0000 ')).toBe('Brand A');
    expect(cleanName('Nordlicht\u202e Kaffee')).toBe('Nordlicht Kaffee');
    expect(cleanName('👩‍👩‍👧 Café Łódź & Söhne')).toBe('👩‍👩‍👧 Café Łódź & Söhne');
    expect(cleanName('🦜'.repeat(100))).toBe('🦜'.repeat(80));
    expect(cleanName(`${'a'.repeat(79)} b`)).toBe('a'.repeat(79));
    for (const nothing of ['', '   ', '\u200b\u200d', '\u202e', undefined, null, 7, ['x'], { a: 1 }]) expect([nothing, cleanName(nothing)]).toEqual([nothing, '']);
  });
});

describe('creating a workspace', () => {
  it('is open to everyone with an account, who then owns it', async () => {
    const t = await open();
    const cookie = await t.login(MEMBER);
    expect((await t.open('/account', cookie)).html).toContain('href="/app/workspaces/new"');
    expect((await t.open(`/app/w/${t.a}`, cookie)).html).toContain('href="/app/workspaces/new"');
    const r = await t.create(cookie, '  New <b>Brand</b> ');
    const id = /^\/app\/w\/(ws_[\w-]+)\?msg=workspace_created$/.exec(r.headers.get('location')!)![1]!;
    expect(r.status).toBe(303);
    expect(getWorkspace(t.db, id)).toEqual({ id, name: 'New <b>Brand</b>', autoApprove: false });
    expect(listMemberships(t.db, t.member.id).map((w) => [w.name, w.role])).toEqual([['Brand A', 'member'], ['New <b>Brand</b>', 'owner']]);
    expect(t.log('workspace.create')).toEqual([[id, t.member.id, {}]]);
    const { html } = await t.open(r.headers.get('location')!, cookie);
    expect(html).toContain('<h1>New &lt;b&gt;Brand&lt;/b&gt;</h1>');
    expect(html).toContain('The workspace is ready.');
    // Nobody else gets in, not even the owner of the workspace that they share.
    expect((await t.get(`/app/w/${id}`, await t.login())).status).toBe(404);
  });

  it('helps somebody who is in no workspace', async () => {
    const t = await open();
    const lonely = await createUser(t.db, 'lonely@example.test', PASSWORD);
    const cookie = await t.login(lonely.email);
    const { html } = await t.open('/app', cookie);
    expect(html).toContain('You are not in any workspace. Create one');
    expect(html).toMatch(/<a class="btn" href="\/app\/workspaces\/new">/);
    await t.create(cookie, 'First');
    expect((await t.get('/app', cookie)).headers.get('location')).toMatch(/^\/app\/w\/ws_/);
  });

  it('needs a name, an account and the form of the page', async () => {
    const t = await open();
    const cookie = await t.login(MEMBER);
    for (const name of ['', '  ', '\u200b']) expect(await t.problemOf(await t.create(cookie, name))).toEqual([422, 'Give the workspace a name']);
    expect(await t.problemOf(await t.post('/app/workspaces', { _csrf: await t.token(cookie) }, cookie))).toEqual([422, 'Give the workspace a name']);
    expect((await t.post('/app/workspaces', { name: 'X' }, cookie)).status).toBe(403);
    expect((await t.post('/app/workspaces', { name: 'X', _csrf: await t.token(await t.login()) }, cookie)).status).toBe(403);
    expect((await t.post('/app/workspaces', { name: 'X' })).headers.get('location')).toMatch(/^\/login/);
    expect((await t.get('/app/workspaces/new')).headers.get('location')).toBe('/login?next=%2Fapp%2Fworkspaces%2Fnew');
    expect(t.names()).toEqual(['Brand A', 'Brand B']);
  });

  it('makes one workspace after a double click, and two if somebody else picks the same name', async () => {
    const t = await open();
    const [owner, member] = [await t.login(), await t.login(MEMBER)];
    const both = await Promise.all([t.create(owner, 'Same'), t.create(owner, 'Same')]);
    expect(new Set(both.map((r) => r.headers.get('location'))).size).toBe(1);
    expect((await t.create(member, 'Same')).headers.get('location')).not.toBe(both[0]!.headers.get('location'));
    expect(t.names()).toEqual(['Brand A', 'Brand B', 'Same', 'Same']);
  });

  it('has limits', async () => {
    const t = await open({ extensions: [{ name: 'desk', contacts: { support: 'help@example.test' } }] });
    const cookie = await t.login(MEMBER);
    for (let i = 0; i < 20; i++) expect((await t.create(cookie, `W${i}`)).status).toBe(303);
    expect(await t.problemOf(await t.create(cookie, 'One more'))).toEqual([429, 'You have created many workspaces today']);
    // Workspaces of others don't count, only one's own.
    const owner = await t.login();
    for (let i = 2; i < MAX_OWNED; i++) createWorkspace(t.db, `O${i}`, t.owner.id);
    for (let i = 0; i < 3; i++) setMembership(t.db, createWorkspace(t.db, `M${i}`, t.member.id).id, t.owner.id, 'member');
    expect(await t.problemOf(await t.create(owner, 'One more'))).toEqual([422, `You already own ${MAX_OWNED} workspaces`]);
    expect(t.names()).not.toContain('One more');
    for (const lang of ['en', 'de', 'pl']) {
      const page = await (await t.create(`${owner}; tern_lang=${lang}`, 'One more')).text();
      expect([lang, /role="alert">[^<]* help@example\.test\./.test(page)]).toEqual([lang, true]);
    }
    await t.remove(owner, t.b);
    expect((await t.create(owner, 'One more')).status).toBe(303);
  });
});

describe('renaming a workspace', () => {
  it('is up to its owners', async () => {
    const t = await open();
    const [owner, member] = [await t.login(), await t.login(MEMBER)];
    expect((await t.open(`/app/w/${t.a}`, owner)).html).toContain('name="name" value="Brand A"');
    const r = await t.rename(owner, t.a, 'Brand "Ä"');
    expect([r.status, r.headers.get('location')]).toEqual([303, `/app/w/${t.a}?msg=saved`]);
    expect(t.names()).toEqual(['Brand "Ä"', 'Brand B']);
    expect((await t.open(`/app/w/${t.a}`, owner)).html).toContain('name="name" value="Brand &quot;Ä&quot;"');
    expect(t.log('workspace.rename')).toEqual([[t.a, t.owner.id, { from: 'Brand A', to: 'Brand "Ä"' }]]);
    // Nothing happened, so there is nothing to write down.
    await t.rename(owner, t.a, ' Brand "Ä" ');
    expect(t.log('workspace.rename')).toHaveLength(1);

    expect((await t.open(`/app/w/${t.a}`, member)).html).not.toContain(`/app/w/${t.a}/name`);
    expect((await t.rename(member, t.a, 'Mine')).status).toBe(403);
    expect((await t.rename(member, t.b, 'Mine')).status).toBe(404);
    expect((await t.rename(owner, t.a, '\u200b')).status).toBe(422);
    expect((await t.post(`/app/w/${t.a}/name`, { name: 'Mine' }, owner)).status).toBe(403);
    expect(t.names()).toEqual(['Brand "Ä"', 'Brand B']);
  });
});

describe('deleting a workspace', () => {
  it('shows what goes, then leaves nothing behind and nothing else touched', async () => {
    const t = await open();
    const photo = await t.image();
    await t.plan(photo.id, { caption: 'the secret caption' });
    t.db.run("INSERT INTO connections (id, workspace_id, network, external_id, name, token_enc, connected_by, created_at, updated_at) VALUES ('g', ?, 'ga4', '1', 'x', 'x', ?, 1, 1)", t.a, t.owner.id);
    const invitation = `/invitation?token=${invitationToken(t.ctx, invite(t.db, t.a, t.owner.id, 'new@example.test', 'member'))}`;
    // A file in the other workspace.
    const bytes = fs.readFileSync(t.ctx.media.filePath(photo));
    const up = t.ctx.media.createUpload({ workspaceId: t.b, userId: t.owner.id, filename: 'b.jpg', mimeType: 'image/jpeg', byteSize: bytes.length, purposes: [] });
    await fetch(up.uploadUrl!, { method: 'PUT', body: new Uint8Array(bytes) });
    const other = (await t.ctx.media.complete(t.b, up.mediaId, undefined)).record;
    const app = (id: string, ws: string, all: number) => {
      t.db.run('INSERT INTO oauth_clients (client_id, data, created_at) VALUES (?, ?, 1)', id, '{}');
      t.db.run("INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, scopes, resource, family_id, all_workspaces, created_at, expires_at) VALUES (?, 'refresh', ?, ?, ?, '', '', ?, ?, 1, ?)", id, id, t.owner.id, ws, id, all, Date.now() + DAY);
    };
    app('here', t.a, 0);
    app('everywhere', t.a, 1);
    app('there', t.b, 0);
    const before = t.db.all('SELECT * FROM meta_connections WHERE workspace_id = ?', t.b);

    const cookie = await t.login();
    expect((await t.open(`/app/w/${t.a}`, cookie)).html).toContain(`href="/app/w/${t.a}/delete"`);
    const { html, fields } = await t.form(cookie, t.a);
    expect(html).toMatch(/<h2>Brand A<\/h2>[^]*Scheduled posts and drafts: 1<br>Pictures and videos: 1<br>Connected: Google Analytics, Instagram</);
    expect(html).toMatch(new RegExp(`Others lose it too[^]*<li>${MEMBER}</li>[^]*Tern tells them by email`));
    expect(html).not.toContain('<li>owner@example.test</li>');

    const r = await t.post(`/app/w/${t.a}/delete`, fields, cookie);
    expect([r.status, r.headers.get('location')]).toEqual([303, '/app?all=1&msg=workspace_deleted']);
    expect((await t.open('/app?all=1&msg=workspace_deleted', cookie)).html).toContain('The workspace is deleted.');
    expect(t.names()).toEqual(['Brand B']);
    expect(fs.existsSync(path.dirname(t.ctx.media.filePath(photo)))).toBe(false);
    // The only mention left is the entry that says so.
    const tables = t.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
    const left = tables.flatMap((name) => t.db.all(`SELECT * FROM ${name}`).filter((row) => JSON.stringify(row).includes(t.a)).map(() => name));
    expect(left).toEqual(['audit_log']);
    expect(t.log('workspace.delete')).toEqual([[null, t.owner.id, { workspaceId: t.a }]]);
    const onDisk = Buffer.concat(fs.readdirSync(t.dataDir).filter((f) => f.startsWith('tern.db')).map((f) => fs.readFileSync(path.join(t.dataDir, f))));
    expect([onDisk.includes('Brand B'), onDisk.includes('Brand A'), onDisk.includes('the secret caption')]).toEqual([true, false, false]);
    expect((await t.get(invitation)).status).toBe(410);

    // The other workspace, the people and the app that was connected there are as before.
    expect(t.db.all('SELECT * FROM meta_connections WHERE workspace_id = ?', t.b)).toEqual(before);
    expect(t.db.all('SELECT client_id FROM oauth_tokens')).toEqual([{ client_id: 'there' }]);
    expect(t.db.all('SELECT email FROM users ORDER BY email')).toEqual([{ email: MEMBER }, { email: 'owner@example.test' }]);
    expect((await t.get(`/app/w/${t.b}`, cookie)).status).toBe(200);
    expect(t.db.all('SELECT id FROM media')).toEqual([{ id: other.id }]);
    expect(fs.existsSync(t.ctx.media.filePath(other))).toBe(true);
    expect((await t.get(`/app/w/${t.a}`, await t.login(MEMBER))).status).toBe(404);
  });

  it('tells the others by email, but nobody who only shared another workspace', async () => {
    const t = await open();
    const second = await createUser(t.db, 'second@example.test', PASSWORD);
    const elsewhere = await createUser(t.db, 'elsewhere@example.test', PASSWORD);
    setMembership(t.db, t.a, second.id, 'owner');
    setMembership(t.db, t.b, elsewhere.id, 'member');
    await t.remove(await t.login(), t.a);
    expect(t.mails.map((m) => m.to).sort()).toEqual([MEMBER, 'second@example.test']);
    expect(t.mails[0]).toMatchObject({ lang: 'en', subject: 'A workspace on Tern was deleted' });
    expect(t.mails[0]!.paragraphs[0]).toBe('One of its owners has deleted the workspace "Brand A", with all posts, files and connected accounts in it.');
    // A name that looks like an address would become a link in the email.
    t.mails.length = 0;
    await t.rename(await t.login(), t.b, 'win at evil.example');
    await t.remove(await t.login(), t.b);
    expect(t.mails.map((m) => [m.to, m.paragraphs[0]])).toEqual([['elsewhere@example.test', 'One of its owners has deleted a workspace that you were in, with all posts, files and connected accounts in it.']]);
  });

  it('also tells them when it goes together with an account', async () => {
    const t = await open();
    const cookie = await t.login();
    const { html, _csrf } = await t.open('/account/delete', cookie);
    const seen = /name="seen" value="([^"]+)"/.exec(html)![1]!;
    expect((await t.post('/account/delete', { _csrf, seen, password: PASSWORD, [`ws_${t.a}`]: 'delete' }, cookie)).headers.get('location')).toBe('/account/deleted');
    expect(t.mails.map((m) => [m.to, m.subject])).toEqual([['owner@example.test', 'Your Tern account is deleted'], [MEMBER, 'A workspace on Tern was deleted']]);
  });

  it('works without a mail server, and when an email fails', async () => {
    const errors: string[] = [];
    const log = { debug() {}, info() {}, warn() {}, error: (m: string, extra?: unknown) => void errors.push(`${m} ${JSON.stringify(extra)}`) };
    const without = await open({ mail: undefined, log });
    const cookie = await without.login();
    expect((await without.form(cookie, without.a)).html).toContain('Tell them about it, because Tern does not');
    expect((await without.remove(cookie, without.a)).status).toBe(303);
    expect(errors).toEqual([]);
    const failing = await open({ mail: { send: () => Promise.reject(new Error('mailbox full')) }, log });
    expect((await failing.remove(await failing.login(), failing.a)).status).toBe(303);
    await sleep(20);
    expect(errors).toEqual([expect.stringMatching(/^email about a deleted workspace not sent .*mailbox full/)]);
    expect(errors[0]).not.toContain(MEMBER);
  });

  it('is up to its owners, with their password and the form of the page', async () => {
    const t = await open();
    const [owner, member] = [await t.login(), await t.login(MEMBER)];
    const { fields } = await t.form(owner, t.a);
    expect((await t.open(`/app/w/${t.a}`, member)).html).not.toContain(`/app/w/${t.a}/delete`);
    const mine = { ...fields, _csrf: await t.token(member) };
    for (const [ws, status] of [[t.a, 403], [t.b, 404], ['ws_none', 404]] as const) {
      expect([ws, (await t.get(`/app/w/${ws}/delete`, member)).status]).toEqual([ws, status]);
      expect([ws, (await t.post(`/app/w/${ws}/delete`, mine, member)).status]).toEqual([ws, status]);
    }
    expect((await t.post(`/app/w/${t.a}/delete`, { ...fields, _csrf: '' }, owner)).status).toBe(403);
    expect((await t.post(`/app/w/${t.a}/delete`, fields)).headers.get('location')).toMatch(/^\/login/);
    for (let i = 0; i < 10; i++) expect(await t.problemOf(await t.remove(owner, t.a, { password: i ? 'guess' : '' }))).toEqual([401, 'That is not your password']);
    expect(await t.problemOf(await t.remove(owner, t.a))).toEqual([429, 'Too many attempts']);
    expect(t.names()).toEqual(['Brand A', 'Brand B']);
    expect(t.mails).toEqual([]);
  });

  it('asks again if something has changed since the page was opened', async () => {
    const t = await open();
    const cookie = await t.login();
    const changed = [409, 'Something has changed in your workspaces in the meantime'];
    const newcomer = await createUser(t.db, 'newcomer@example.test', PASSWORD);
    for (const change of [
      () => setMembership(t.db, t.b, newcomer.id, 'member'),
      () => t.db.run("UPDATE workspaces SET name = 'Brand C' WHERE id = ?", t.b),
      () => t.db.run('DELETE FROM meta_connections WHERE workspace_id = ?', t.b),
    ]) {
      const { fields } = await t.form(cookie, t.b);
      change();
      expect(await t.problemOf(await t.post(`/app/w/${t.b}/delete`, fields, cookie))).toEqual(changed);
    }
    // What the page of one workspace says is no agreement to delete another, and neither is nothing at all.
    const { fields } = await t.form(cookie, t.a);
    for (const seen of [fields.seen, '']) expect(await t.problemOf(await t.post(`/app/w/${t.b}/delete`, { ...fields, seen }, cookie))).toEqual(changed);
    expect(t.names()).toEqual(['Brand A', 'Brand C']);
    // A new post is no reason to ask again.
    await t.plan((await t.image()).id);
    expect((await t.post(`/app/w/${t.a}/delete`, fields, cookie)).status).toBe(303);
  });

  it('waits for a post that is on its way out', async () => {
    const t = await open();
    const post = await t.plan((await t.image()).id);
    t.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", post);
    const cookie = await t.login();
    expect(await t.problemOf(await t.remove(cookie, t.a))).toEqual([409, 'A post is being published right now']);
    expect(t.names()).toEqual(['Brand A', 'Brand B']);
    // The other workspace has nothing to do with it.
    expect((await t.remove(cookie, t.b)).status).toBe(303);
    t.db.run("UPDATE plans SET status = 'published' WHERE id = ?", post);
    expect((await t.remove(cookie, t.a)).status).toBe(303);
  });

  it('ends well after a double click, and only once', async () => {
    const t = await open();
    const cookie = await t.login();
    const { fields } = await t.form(cookie, t.a);
    const send = () => t.post(`/app/w/${t.a}/delete`, fields, cookie);
    const together = await Promise.all([send(), send()]);
    expect([...together, await send()].map((r) => [r.status, r.headers.get('location')])).toEqual(Array(3).fill([303, '/app?all=1&msg=workspace_deleted']));
    expect(t.log('workspace.delete')).toHaveLength(1);
    expect(t.mails).toHaveLength(1);
  });

  it('is told to extensions, whose tables can go along', async () => {
    const heard: unknown[] = [];
    const t = await open({
      extensions: [{
        name: 'crm',
        migrations: ['CREATE TABLE crm_deals (workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, note TEXT);'],
        onEvent: (e) => void (e.action.startsWith('workspace.') && heard.push([e.action, e.workspaceId, e.userId, e.detail])),
      }],
    });
    const cookie = await t.login();
    const id = (await t.create(cookie, 'Deal')).headers.get('location')!.slice(7).split('?')[0]!;
    t.db.run("INSERT INTO crm_deals VALUES (?, 'x')", id);
    await t.rename(cookie, id, 'Done');
    await t.remove(cookie, id);
    await sleep(10);
    expect(t.db.all('SELECT * FROM crm_deals')).toEqual([]);
    expect(heard).toEqual([
      ['workspace.create', id, t.owner.id, {}],
      ['workspace.rename', id, t.owner.id, { from: 'Deal', to: 'Done' }],
      ['workspace.delete', null, t.owner.id, { workspaceId: id }],
    ]);
  });

  it('leaves nothing to an AI app that is still talking to Tern', async () => {
    const t = await open();
    const all = await t.tools(t.owner.id, true);
    const list = async () => (await all('tern_list_workspaces')).workspaces.map((w: { name: string }) => w.name);
    expect(await list()).toEqual(['Brand A', 'Brand B']);
    expect((await all('tern_schedule_list', { workspaceId: t.a })).ok).toBe(true);
    await t.remove(await t.login(), t.a);
    expect(await list()).toEqual(['Brand B']);
    for (const args of [{ workspaceId: t.a }, {}]) expect((await all('tern_schedule_list', args)).ok).toBe(false);
    expect((await all('tern_schedule_list', { workspaceId: t.b })).ok).toBe(true);
  });
});

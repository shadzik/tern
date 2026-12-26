import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../src/db.js';
import type { Letter } from '../src/mail.js';
import { MAX_PASSKEYS, findPasskey, passkeysOf, removeAllPasskeys, savePasskey } from '../src/passkeys.js';
import { getUserByEmail } from '../src/repo.js';
import { offeredSecret, codeAt, stepNow, turnOnTwoFactor } from '../src/two-factor.js';
import { prepareExport } from '../src/account/export.js';
import { sha256Hex } from '../src/crypto.js';
import { PASSKEY_SCRIPT } from '../src/web/passkey-script.js';
import { resetLinks } from '../src/web/password.js';
import { CAN_BE_COPIED, Device, HAS_KEY, PRESENT, inBytes, inText, passkeyForm, runScript, settle, soon, type Twist } from './authenticator.js';
import { PASSWORD, startTern, tmpDir } from './support.js';

const OWNER = 'owner@example.test';
const MEMBER = 'member@example.test';
const MINUTE = 60_000;

afterEach(() => void vi.restoreAllMocks());

const cookieIn = (r: Response, name: string) => r.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`) && !c.endsWith('=')) ?? '';
const sessionOf = (r: Response) => cookieIn(r, 'tern_session');
const where = (r: Response) => [r.status, r.headers.get('location')];
const messageIn = async (r: Response) => [r.status, /class="flash error"[^>]*>([^<]+)</.exec((await r.text()).replace(/<p[^>]*data-say[^]*?<\/p>/g, ''))?.[1]?.split('.')[0]];
const headingIn = async (r: Response) => [r.status, /<h1>([^<]+)/.exec(await r.text())?.[1]];

/** Tern at an address that can have passkeys, with a clock that only moves when told to. */
async function open(o: Parameters<typeof startTern>[0] = {}) {
  const mails: Array<Letter & { to: string }> = [];
  const t = await startTern({ host: 'localhost', mail: { send: async (to, letter) => void mails.push({ to, ...letter }) }, ...o });
  const { db } = t.ctx;
  const site = t.ctx.cfg.publicBaseUrl;
  let now = Math.floor(Date.now() / 30_000) * 30_000 + 5000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const wait = (ms: number) => void (now += ms);

  const get = (p: string, cookie = '', headers: Record<string, string> = {}) => fetch(`${t.base}${p}`, { headers: { cookie, ...headers }, redirect: 'manual' });
  const text = async (p: string, cookie = '') => (await get(p, cookie)).text();
  const act = async (p: string, body: Record<string, string>, cookie: string) => t.post(p, { _csrf: (await t.open('/account', cookie))._csrf, ...body }, cookie);

  /** The page that asks the browser for a new passkey. */
  const createPage = async (cookie: string, body: Record<string, string> = {}) => {
    const r = await act('/account/passkeys/new', { password: PASSWORD, ...body }, cookie);
    expect(r.status).toBe(200);
    return r.text();
  };
  /** Adds one all the way and gives the answer of the last step. */
  const add = async (cookie: string, device: Device, body: Record<string, string> = {}, twist: Twist = {}) => {
    const { fields, options, action } = passkeyForm(await createPage(cookie, body))!;
    return t.post(action, { ...fields, credential: inText(device.create(inBytes(options), site, twist)) }, cookie);
  };
  const added = async (cookie: string, device: Device, body: Record<string, string> = {}) => expect(where(await add(cookie, device, body))).toEqual([303, '/account/passkeys?msg=passkey_added']);
  /** Signs in from the page for it. */
  const enter = async (device: Device, twist: Twist = {}, next = '/app', change: (credential: any) => any = (c) => c) => {
    const { fields, options, action } = passkeyForm(await text(`/login?next=${encodeURIComponent(next)}`))!;
    const credential = change(JSON.parse(inText(device.get(inBytes(options), site, twist))));
    const sent = { ...fields, credential: JSON.stringify(credential) };
    return { r: await t.post(action, sent), sent };
  };
  const events = () => db.all<{ action: string; user_id: string; detail: string }>("SELECT action, user_id, detail FROM audit_log WHERE action LIKE 'account.%' OR action = 'web.login' ORDER BY id").map((e) => [e.action, JSON.parse(e.detail)]);
  return { ...t, db, site, mails, wait, get, text, act, createPage, add, added, enter, events };
}

describe('adding a passkey', () => {
  it('asks for the password, and signs in from then on', async () => {
    const t = await open({ extensions: [{ name: 'desk', contacts: { support: 'help@example.test' } }] });
    const cookie = await t.login();
    expect(await t.text('/account', cookie)).toMatch(/<h2>Passkeys<\/h2>[^]*class="btn" href="\/account\/passkeys">Add a passkey/);
    const page = await t.createPage(cookie);
    const { options, fields } = passkeyForm(page)!;
    expect(options).toMatchObject({
      rp: { id: 'localhost', name: 'Tern' },
      user: { name: OWNER, displayName: OWNER },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: [],
      attestation: 'none',
    });
    expect(Buffer.from(options.user.id, 'base64url').toString()).toBe(t.owner.id);
    expect(fields).toMatchObject({ name: '' });

    const device = new Device();
    await t.added(cookie, device);
    const [p] = passkeysOf(t.db, t.owner.id);
    expect(p).toMatchObject({ name: 'Apple Passwords', domain: 'localhost', usedAt: null, credentialId: device.held[0]!.id.toString('base64url') });
    const list = await t.text('/account/passkeys?msg=passkey_added', cookie);
    expect(list).toMatch(/Passkey added\.[^]*<strong>Apple Passwords<\/strong>[^]*Added on [^<]*Not used yet\./);
    expect(await t.text('/account', cookie)).toMatch(/pill ok">1 passkey<[^]*class="btn secondary" href="\/account\/passkeys">Manage passkeys/);
    expect(t.mails.map((m) => [m.to, m.subject, m.paragraphs.join(), m.button?.href, m.after?.join()])).toEqual([
      [OWNER, 'A passkey was added', 'From now on, the passkey “Apple Passwords” signs you in to Tern without a password.', `${t.site}/account/passkeys`, 'If this was not you, choose a new password at once and write to help@example.test.'],
    ]);

    t.wait(3 * 24 * 60 * MINUTE);
    const { r } = await t.enter(device, {}, `/app/w/${t.a}`);
    expect(where(r)).toEqual([303, `/app/w/${t.a}`]);
    expect((await t.get(`/app/w/${t.a}`, sessionOf(r))).status).toBe(200);
    expect(await t.text('/account', sessionOf(r))).toContain(OWNER);
    expect(passkeysOf(t.db, t.owner.id)[0]!.usedAt).toBe(Date.now());
    expect(await t.text('/account/passkeys', cookie)).toContain('Last used on');
    expect(t.events().map(([action, d]: any) => [action, d.passkey])).toEqual([['web.login', undefined], ['account.passkey_added', p!.id], ['web.login', p!.id]]);
  });

  it('takes the name that somebody chose, and finds one otherwise', async () => {
    const t = await open();
    const cookie = await t.login();
    await t.added(cookie, new Device(), { name: '  Work <b>\n laptop  ' });
    await t.added(cookie, new Device({ counts: true }));
    await t.added(cookie, new Device({ aaguid: 'ff'.repeat(16) }), { name: ' \u202e ' });
    await t.added(cookie, new Device({ aaguid: 'bada5566a7aa401fbd9645619a55120d' }));
    await t.added(cookie, new Device(), { name: '🐦'.repeat(70) });
    expect(passkeysOf(t.db, t.owner.id).map((p) => p.name)).toEqual(['Work <b> laptop', 'Passkey', 'Passkey', '1Password', '🐦'.repeat(60)]);
    expect(await t.text('/account/passkeys', cookie)).toContain('<strong>Work &lt;b&gt; laptop</strong>');
  });

  it('refuses a wrong password, a form from elsewhere and people who are not signed in', async () => {
    const t = await open();
    const cookie = await t.login();
    const start = (body: Record<string, string>) => t.act('/account/passkeys/new', body, cookie);
    expect(await messageIn(await start({ password: 'wrong', name: 'Phone' }))).toEqual([401, 'That is not your password']);
    expect(await (await start({ password: '', name: 'Phone' })).text()).toContain('value="Phone"');
    expect((await t.post('/account/passkeys/new', { password: PASSWORD }, cookie)).status).toBe(403);
    expect((await t.post('/account/passkeys/add', { credential: '{}' }, cookie)).status).toBe(403);
    for (const p of ['/account/passkeys/new', '/account/passkeys/add', '/account/passkeys/x/remove']) expect(where(await t.post(p, { password: PASSWORD }))[1]).toMatch(/^\/login/);
    for (const p of ['/account/passkeys', '/account/passkeys/x/remove']) expect(where(await t.get(p))).toEqual([303, `/login?next=${encodeURIComponent(p)}`]);
    for (let i = 0; i < 8; i++) await start({ password: 'wrong' });
    expect(await messageIn(await start({ password: PASSWORD }))).toEqual([429, 'Too many attempts']);
    expect(passkeysOf(t.db, t.owner.id)).toEqual([]);
  });

  it('asks for a code as well if the two-factor login is on, and then never again', async () => {
    const t = await open();
    const cookie = await t.login();
    const idHash = sha256Hex(cookie.split('=')[1]!);
    const secret = offeredSecret(t.ctx, idHash);
    turnOnTwoFactor(t.ctx, t.owner.id, idHash, codeAt(secret, stepNow()));
    t.wait(30_000);
    expect(await t.text('/account/passkeys', cookie)).toMatch(/name="code"[^]*name="password"/);
    const start = (body: Record<string, string>) => t.act('/account/passkeys/new', body, cookie);
    expect(await messageIn(await start({ password: PASSWORD }))).toEqual([401, 'This code is wrong, or it was already used']);
    expect(await messageIn(await start({ password: 'wrong', code: codeAt(secret, stepNow()) }))).toEqual([401, 'That is not your password']);
    const device = new Device();
    const body = { password: PASSWORD, code: codeAt(secret, stepNow()), _csrf: (await t.open('/account', cookie))._csrf };
    // A double click: the code only works once, but both get the page.
    const pages = await Promise.all([1, 2].map(() => t.post('/account/passkeys/new', body, cookie)));
    expect(pages.map((r) => r.status)).toEqual([200, 200]);
    const { fields, options, action } = passkeyForm(await pages[1]!.text())!;
    expect((await t.post(action, { ...fields, credential: inText(device.create(inBytes(options), t.site)) }, cookie)).status).toBe(303);
    const { r } = await t.enter(device);
    expect([...where(r), sessionOf(r) !== '']).toEqual([303, '/app', true]);
    // The code is for adding. To remove one, the password is enough, so a lost phone locks nobody out.
    const [p] = passkeysOf(t.db, t.owner.id);
    expect(await t.text(`/account/passkeys/${p!.id}/remove`, cookie)).not.toContain('name="code"');
    expect(where(await t.act(`/account/passkeys/${p!.id}/remove`, { password: PASSWORD }, cookie))).toEqual([303, '/account/passkeys?msg=passkey_removed']);
    expect(passkeysOf(t.db, t.owner.id)).toEqual([]);
    // With only the password, there is still the second step.
    expect(where(await t.post('/login', { email: OWNER, password: PASSWORD }))[1]).toMatch(/^\/login\/code/);
  });

  it('only counts in the session that gave the password, for ten minutes, once', async () => {
    const t = await open();
    const cookie = await t.login();
    const elsewhere = await t.login();
    const member = await t.login(MEMBER);
    const { fields, options, action } = passkeyForm(await t.createPage(cookie))!;
    const device = new Device();
    const credential = inText(device.create(inBytes(options), t.site));
    for (const other of [elsewhere, member]) expect(await headingIn(await t.act(action, { credential }, other))).toEqual([410, 'That took too long']);
    // The challenge of the sign-in page proves nothing about the password.
    const { options: signIn } = passkeyForm(await t.text('/login'))!;
    const sneaky = inText(new Device().create(inBytes({ ...options, challenge: signIn.challenge }), t.site));
    expect(await headingIn(await t.post(action, { ...fields, credential: sneaky }, cookie))).toEqual([410, 'That took too long']);
    for (const odd of ['', '{', 'null', '[]', '{"id":"x"}', '{"id":"x","clientDataJSON":"*","attestationObject":"x"}', '{"id":1,"clientDataJSON":"e30","attestationObject":"oA"}'])
      expect(await headingIn(await t.post(action, { ...fields, credential: odd }, cookie))).toEqual([422, 'The passkey was not saved']);
    expect(passkeysOf(t.db, t.owner.id)).toEqual([]);

    // A double click: saved once, and both are told so.
    const both = await Promise.all([1, 2].map(() => t.post(action, { ...fields, credential }, cookie)));
    expect(both.map(where)).toEqual([[303, '/account/passkeys?msg=passkey_added'], [303, '/account/passkeys?msg=passkey_added']]);
    expect([passkeysOf(t.db, t.owner.id).length, t.mails.length]).toEqual([1, 1]);

    const late = passkeyForm(await t.createPage(cookie))!;
    const answer = inText(new Device().create(inBytes(late.options), t.site));
    t.wait(10 * MINUTE);
    expect(await headingIn(await t.post(late.action, { ...late.fields, credential: answer }, cookie))).toEqual([410, 'That took too long']);
    const wrong = await t.add(cookie, new Device(), {}, { flags: PRESENT | HAS_KEY | CAN_BE_COPIED });
    expect(await headingIn(wrong)).toEqual([422, 'The passkey was not saved']);
    expect(passkeysOf(t.db, t.owner.id).length).toBe(1);
  });

  it('knows each passkey only once and has room for twenty', async () => {
    const t = await open();
    const cookie = await t.login();
    const device = new Device();
    await t.added(cookie, device);
    const { options } = passkeyForm(await t.createPage(cookie))!;
    expect(options.excludeCredentials).toEqual([{ type: 'public-key', id: device.held[0]!.id.toString('base64url') }]);
    // Somebody else claims to have the same one. It stays with its owner.
    const member = await t.login(MEMBER);
    expect(await headingIn(await t.add(member, new Device(), {}, { id: device.held[0]!.id }))).toEqual([409, 'The passkey was not saved']);
    expect(findPasskey(t.db, device.held[0]!.id.toString('base64url'))!.userId).toBe(t.owner.id);
    expect(passkeysOf(t.db, t.member.id)).toEqual([]);

    for (let i = 1; i < MAX_PASSKEYS; i++) savePasskey(t.db, t.owner.id, i > 10 ? 'old.example' : 'localhost', `P${i}`, { credentialId: `id${i}`, publicKey: 'x', counter: 0, aaguid: '' });
    const list = await t.text('/account/passkeys', cookie);
    expect(list).toMatch(/You have 20 passkeys[^]*/);
    expect(list).not.toContain('action="/account/passkeys/new"');
    expect(list.split('It only works at old.example').length).toBe(10);
    expect(where(await t.act('/account/passkeys/new', { password: PASSWORD }, cookie))).toEqual([303, '/account/passkeys']);
    t.db.run("DELETE FROM passkeys WHERE name = 'P1'");
    // Those of an earlier address are no reason to refuse a new one here.
    expect(passkeyForm(await t.createPage(cookie))!.options.excludeCredentials).toHaveLength(10);
  });
});

describe('signing in with a passkey', () => {
  it('refuses everything that is not from the owner of the passkey, here and now', async () => {
    const t = await open();
    const [mine, theirs] = [new Device(), new Device()];
    const cookie = await t.login();
    await t.added(cookie, mine);
    await t.added(await t.login(MEMBER), theirs);
    const unknown = [401, 'Tern does not know this passkey'];
    const refused = [401, 'This passkey was not accepted'];
    const attempt = async (device: Device, twist: Twist = {}, change?: (c: any) => any) => {
      const { r } = await t.enter(device, twist, '/app?all=1', change);
      expect([sessionOf(r), r.headers.get('cache-control')]).toEqual(['', 'no-store']);
      const page = await r.clone().text();
      // The page can be used again at once, and leads to the same place.
      expect(passkeyForm(page)!.fields['next']).toBe('/app?all=1');
      expect(page).toContain(`/language/de?next=${encodeURIComponent('/login/passkey?next=%2Fapp%3Fall%3D1')}`);
      return messageIn(r);
    };
    const stranger = new Device();
    stranger.create(inBytes(passkeyForm(await t.createPage(cookie))!.options), t.site);
    expect(await attempt(stranger)).toEqual(unknown);
    const handle = (id: string) => (c: any) => ({ ...c, userHandle: Buffer.from(id).toString('base64url') });
    expect(await attempt(mine, {}, handle(t.member.id))).toEqual(unknown);
    expect(await attempt(mine, {}, ({ userHandle: _, ...c }) => c)).toEqual(unknown);
    expect(await attempt(mine, {}, (c) => ({ ...c, id: [c.id] }))).toEqual(unknown);
    expect(await attempt(mine, {}, () => null)).toEqual(unknown);
    // My device signs, but claims to be the passkey of somebody else.
    expect(await attempt(mine, {}, (c) => ({ ...handle(t.member.id)(c), id: theirs.held[0]!.id.toString('base64url') }))).toEqual(refused);
    expect(await attempt(mine, { flags: PRESENT })).toEqual(refused);
    expect(await attempt(mine, { client: { origin: t.base } })).toEqual(refused);
    expect(await attempt(mine, { rpId: '127.0.0.1' })).toEqual(refused);
    expect(await attempt(mine, { client: { challenge: passkeyForm(await t.createPage(cookie))!.options.challenge } })).toEqual([410, 'This page was open for too long']);
    expect(where(await t.get('/login/passkey?next=%2Fapp%3Fall%3D1'))).toEqual([303, '/login?next=%2Fapp%3Fall%3D1']);
    expect(where(await t.get('/login/passkey?next=https://evil.example'))).toEqual([303, '/login?next=%2Fapp']);
    expect(where((await t.enter(mine, {}, '//evil.example')).r)).toEqual([303, '/app']);
    const { options } = passkeyForm(await t.text('/login'))!;
    const credential = inText(mine.get(inBytes(options), t.site));
    expect(where(await t.post('/login/passkey', { credential, next: 'https://evil.example' }))).toEqual([303, '/app']);
    const foreign = await fetch(`${t.base}/login/passkey`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, body: 'credential=x' });
    expect(foreign.status).toBe(403);
  });

  it('takes each answer once and not after a quarter of an hour', async () => {
    const t = await open();
    const device = new Device();
    await t.added(await t.login(), device);
    const { r, sent } = await t.enter(device);
    expect(r.status).toBe(303);
    // Sent twice by the same browser: fine if it is signed in by now. Anybody else gets nothing for it.
    expect(where(await t.post('/login/passkey', sent, sessionOf(r)))).toEqual([303, '/app']);
    const again = await t.post('/login/passkey', sent);
    expect([await messageIn(again), sessionOf(again)]).toEqual([[410, 'This page was open for too long'], '']);

    const { fields, options } = passkeyForm(await t.text('/login'))!;
    const old = inText(device.get(inBytes(options), t.site));
    t.wait(8 * MINUTE);
    const fresh = await t.get('/login/passkey/challenge');
    expect([fresh.headers.get('cache-control'), fresh.headers.get('content-type')]).toEqual(['no-store', 'application/json; charset=utf-8']);
    const { challenge } = (await fresh.json()) as { challenge: string };
    t.wait(7 * MINUTE);
    expect(await messageIn(await t.post('/login/passkey', { ...fields, credential: old }))).toEqual([410, 'This page was open for too long']);
    expect((await t.post('/login/passkey', { ...fields, credential: inText(device.get(inBytes({ ...options, challenge }), t.site)) })).status).toBe(303);
  });

  it('stops a visitor who fails too often, and forgets the times that worked', async () => {
    const t = await open();
    const device = new Device({ counts: true });
    await t.added(await t.login(), device);
    for (let i = 0; i < 35; i++) expect((await t.enter(device)).r.status).toBe(303);
    for (let i = 0; i < 30; i++) expect((await t.post('/login/passkey', { credential: 'x' })).status).toBe(401);
    expect(await messageIn((await t.enter(device)).r)).toEqual([429, 'Too many attempts']);
    // Passwords have their own limit.
    await t.login();
    t.wait(15 * MINUTE + 1);
    expect((await t.enter(device)).r.status).toBe(303);
  });

  it('turns away a copy of a passkey on a device that counts', async () => {
    const t = await open();
    const device = new Device({ counts: true });
    await t.added(await t.login(), device);
    expect((await t.enter(device, { counter: 9 })).r.status).toBe(303);
    expect(await messageIn((await t.enter(device, { counter: 9 })).r)).toEqual([401, 'This passkey was not accepted']);
    expect((await t.enter(device, { counter: 10 })).r.status).toBe(303);
  });

  it('lets a script run on its own pages only', async () => {
    const t = await open();
    const cookie = await t.login();
    await t.added(cookie, new Device());
    const policy = (r: Response) => r.headers.get('content-security-policy')!;
    for (const [p, c] of [['/account', cookie], ['/account/passkeys', cookie], [`/account/passkeys/${passkeysOf(t.db, t.owner.id)[0]!.id}/remove`, cookie], ['/password', ''], ['/app', cookie]] as const) {
      const r = await t.get(p, c);
      expect([p, r.status, policy(r).includes('script-src'), (await r.text()).includes('<script')]).toEqual([p, 200, false, false]);
    }
    const own = [await t.get('/login'), await t.act('/account/passkeys/new', { password: PASSWORD }, cookie)];
    for (const r of own) {
      expect(policy(r)).toMatch(/^default-src 'none';.*frame-ancestors 'none'; script-src 'self'; connect-src 'self'$/);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect((await r.text()).match(/<script[^>]*>/g)).toEqual(['<script src="/passkeys.js" defer>']);
    }
    const script = await t.get('/passkeys.js');
    expect([script.status, script.headers.get('content-type'), script.headers.get('x-content-type-options'), await script.text()]).toEqual([200, 'text/javascript; charset=utf-8', 'nosniff', PASSKEY_SCRIPT]);
  });

  it('is absent where browsers have no passkeys', async () => {
    const t = await open({ host: undefined });
    const cookie = await t.login();
    const page = await t.get('/login');
    expect(page.headers.get('content-security-policy')).not.toContain('script-src');
    const html = await page.text();
    expect([html.includes('passkey'), html.includes('webauthn'), html.includes('<script')]).toEqual([false, false, false]);
    expect(await t.text('/account', cookie)).not.toContain('passkey');
    for (const p of ['/account/passkeys', '/passkeys.js', '/login/passkey', '/login/passkey/challenge']) expect([p, (await t.get(p, cookie)).status]).toEqual([p, 404]);
  });
});

describe('removing a passkey', () => {
  it('asks for the password and signs out where it was used, but not here', async () => {
    const t = await open();
    const [phone, laptop] = [new Device(), new Device()];
    const byPassword = await t.login();
    await t.added(byPassword, phone, { name: 'Phone' });
    await t.added(byPassword, laptop, { name: 'Laptop' });
    const [a, b, other] = [sessionOf((await t.enter(phone)).r), sessionOf((await t.enter(phone)).r), sessionOf((await t.enter(laptop)).r)];
    const [p] = passkeysOf(t.db, t.owner.id);
    const url = `/account/passkeys/${p!.id}/remove`;
    expect(await t.text(url, a)).toMatch(/Remove this passkey\?[^]*<strong>Phone<\/strong>/);
    expect(await messageIn(await t.act(url, { password: 'wrong' }, a))).toEqual([401, 'That is not your password']);
    expect((await t.post(url, { password: PASSWORD }, a)).status).toBe(403);
    // Nobody else can, not even with their own password.
    const member = await t.login(MEMBER);
    expect(where(await t.get(url, member))).toEqual([303, '/account/passkeys']);
    await t.act(url, { password: PASSWORD }, member);
    expect(passkeysOf(t.db, t.owner.id).map((x) => x.name)).toEqual(['Phone', 'Laptop']);
    t.mails.length = 0;

    const body = { password: PASSWORD, _csrf: (await t.open('/account', a))._csrf };
    const both = await Promise.all([1, 2].map(() => t.post(url, body, a)));
    expect(both.map(where)).toEqual([[303, '/account/passkeys?msg=passkey_removed'], [303, '/account/passkeys?msg=passkey_removed']]);
    expect(await t.text('/account/passkeys?msg=passkey_removed', a)).toMatch(/Passkey removed\.[^]*<strong>Laptop/);
    expect(await Promise.all([a, b, other, byPassword].map(async (c) => (await t.get('/account', c)).status))).toEqual([200, 303, 200, 200]);
    expect(t.mails.map((m) => [m.to, m.subject, m.paragraphs.join()])).toEqual([[OWNER, 'A passkey was removed', 'The passkey “Phone” no longer signs you in to Tern.']]);
    expect(t.events().at(-1)).toEqual(['account.passkey_removed', { ip: '127.0.0.1', passkey: p!.id }]);
    expect(await messageIn((await t.enter(phone)).r)).toEqual([401, 'Tern does not know this passkey']);
    expect((await t.enter(laptop)).r.status).toBe(303);
  });

  it('is up to the owner after a new password, and part of the account otherwise', async () => {
    const t = await open();
    const device = new Device();
    await t.added(await t.login(), device, { name: 'Phone' });
    const session = sessionOf((await t.enter(device)).r);
    const link = (email: string) => `/password/new?token=${resetLinks(t.ctx).tokenFor(getUserByEmail(t.db, email)!)}`;
    expect(await t.text(link(OWNER))).toContain('Your passkeys go on working.');
    expect(await t.text(link(MEMBER))).not.toContain('passkeys');
    const done = await t.post(link(OWNER), { password: 'a new long password' });
    expect(done.status).toBe(303);
    expect((await t.get('/account', session)).status).toBe(303);
    expect((await t.enter(device)).r.status).toBe(303);

    const parts: Buffer[] = [];
    for await (const part of prepareExport(t.ctx, t.owner.id).stream()) parts.push(Buffer.from(part));
    // The file is not compressed: a name, its content, and the directory at the end.
    const file = Buffer.concat(parts).toString();
    const { since, usedAt } = passkeysOf(t.db, t.owner.id)[0]!;
    const { passkeys } = JSON.parse(file.slice(file.indexOf('data.json') + 'data.json'.length, file.indexOf('PK\x01\x02'))) as { passkeys: unknown };
    expect(passkeys).toEqual([{ name: 'Phone', domain: 'localhost', addedAt: new Date(since).toISOString(), lastUsedAt: new Date(usedAt!).toISOString() }]);
    await t.added(sessionOf((await t.enter(device)).r), new Device(), { password: 'a new long password' });
    expect(removeAllPasskeys(t.db, t.owner.id)).toBe(2);
    expect(t.db.all('SELECT 1 FROM web_sessions WHERE passkey_id IS NOT NULL')).toEqual([]);
    const member = await t.login(MEMBER);
    await t.added(member, new Device());
    const { html, _csrf } = await t.open('/account/delete', member);
    const seen = /name="seen" value="([^"]*)"/.exec(html)![1]!;
    expect(where(await t.post('/account/delete', { _csrf, seen, password: PASSWORD }, member))).toEqual([303, '/account/deleted']);
    expect(t.db.all('SELECT 1 FROM passkeys')).toEqual([]);
  });

  it('works on the command line', async () => {
    const cwd = tmpDir();
    const env = { ...process.env, DATA_DIR: path.join(cwd, 'data') };
    const cli = async (...args: string[]) => {
      const run = promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), path.resolve('src/cli.ts'), ...args], { cwd, env });
      return run.then((r) => r.stdout, (err: { stderr: string }) => `failed: ${err.stderr}`);
    };
    await cli('user:add', '--email', OWNER);
    expect(await cli('user:passkeys-off', '--email', OWNER)).toContain('owner@example.test has no passkeys.');
    const db = new Db(path.join(cwd, 'data', 'tern.db'));
    const { id } = getUserByEmail(db, OWNER)!;
    savePasskey(db, id, 'tern.example', 'Phone', { credentialId: 'x', publicKey: 'x', counter: 0, aaguid: '' });
    expect(await cli('list')).toMatch(/owner@example\.test {2}\(usr_[^)]+\) {2}passkeys/);
    expect(await cli('user:password', '--email', OWNER)).toContain('Their passkeys go on working.');
    expect(await cli('user:passkeys-off', '--email', OWNER)).toContain('Removed 1 passkey of owner@example.test');
    expect(passkeysOf(db, id)).toEqual([]);
    db.close();
  }, 30_000);
});

describe('the script', () => {
  const later = () => {
    let answer!: (v: unknown) => void;
    let refuse!: (err: Error) => void;
    const promise = new Promise((yes, no) => ([answer, refuse] = [yes, no]));
    return { promise, answer, refuse };
  };

  it('gets a passkey from the browser and saves it', async () => {
    const t = await open();
    const cookie = await t.login();
    const device = new Device();
    const page = runScript(PASSKEY_SCRIPT, await t.createPage(cookie, { name: 'Phone' }), { create: ({ publicKey }) => device.create(publicKey, t.site) });
    expect([page.button.hidden, page.said()]).toEqual([false, []]);
    await page.press();
    expect([page.button.disabled, page.sent.length]).toEqual([true, 1]);
    expect(where(await t.post(page.action, page.sent[0]!, cookie))).toEqual([303, '/account/passkeys?msg=passkey_added']);
    expect(passkeysOf(t.db, t.owner.id)[0]!.name).toBe('Phone');

    // The same device again: it has one already, says so, and can be asked again.
    const again = runScript(PASSKEY_SCRIPT, await t.createPage(cookie), { create: ({ publicKey }) => device.create(publicKey, t.site) });
    await again.press();
    expect([again.said(), again.button.disabled, again.sent]).toEqual([['exists'], false, []]);
    const canceled = runScript(PASSKEY_SCRIPT, await t.createPage(cookie), { create: () => Promise.reject(Object.assign(new Error(), { name: 'NotAllowedError' })) });
    await canceled.press();
    expect([canceled.said(), canceled.button.disabled]).toEqual([['failed'], false]);

    let asked = 0;
    const slow = runScript(PASSKEY_SCRIPT, await t.createPage(cookie), { create: () => ++asked });
    slow.clock.now += 4 * MINUTE + 1;
    await slow.press();
    expect([slow.said(), asked]).toEqual([['late'], 0]);
    await slow.comeBack();
    expect(slow.visited).toEqual(['/account/passkeys']);
    const old = runScript(PASSKEY_SCRIPT, await t.createPage(cookie), { supported: false });
    expect([old.said(), old.button.hidden]).toEqual([['unsupported'], true]);
  });

  it('signs in with the button, also after a no', async () => {
    const t = await open();
    const device = new Device({ alg: -257 });
    await t.added(await t.login(), device);
    let no = true;
    const seen: any[] = [];
    const page = runScript(PASSKEY_SCRIPT, await t.text('/login?next=%2Fapp%3Fall%3D1'), {
      get: (asked) => {
        seen.push(asked);
        if (no) throw Object.assign(new Error(), { name: 'NotAllowedError' });
        return device.get(asked.publicKey, t.site);
      },
    });
    await settle();
    expect([page.form.hidden, seen.length]).toEqual([false, 0]);
    await page.press();
    expect([page.said(), page.sent, seen.length]).toEqual([['failed'], [], 1]);
    no = false;
    await page.press();
    expect([page.said(), page.sent.length, seen[1].mediation]).toEqual([[], 1, undefined]);
    expect(seen[1].publicKey).toMatchObject({ rpId: 'localhost', userVerification: 'required' });
    await page.press();
    expect(seen.length).toBe(2);
    expect(where(await t.post(page.action, page.sent[0]!))).toEqual([303, '/app?all=1']);
    const old = runScript(PASSKEY_SCRIPT, await t.text('/login'), { supported: false });
    expect(old.form.hidden).toBe(true);
  });

  it('offers passkeys in the field for the email, and keeps the page fresh', async () => {
    const t = await open();
    const device = new Device();
    await t.added(await t.login(), device);
    const seen: Array<{ publicKey: any; mediation?: string; signal: AbortSignal; answer: (v: unknown) => void }> = [];
    let online = true;
    const page = runScript(PASSKEY_SCRIPT, await t.text('/login'), {
      offers: true,
      fetch: (p) => (online ? t.get(p) : Promise.reject(new Error('offline'))),
      get: (asked) => {
        const { promise, answer, refuse } = later();
        asked.signal!.addEventListener('abort', () => refuse(Object.assign(new Error(), { name: 'AbortError' })));
        seen.push({ publicKey: asked.publicKey, mediation: asked.mediation, signal: asked.signal!, answer });
        return promise;
      },
    });
    await settle();
    const state = () => seen.map((s) => [s.mediation, s.signal.aborted]);
    expect(state()).toEqual([['conditional', false]]);
    // The button takes over. Nothing complains about the offer that ends with it.
    const pressed = page.press();
    await settle();
    expect(state()).toEqual([['conditional', true], [undefined, false]]);
    seen[1]!.answer(Promise.reject(Object.assign(new Error(), { name: 'NotAllowedError' })));
    await pressed;
    await settle();
    expect([page.said(), state().at(-1)]).toEqual([['failed'], ['conditional', false]]);

    const tick = async (ms: number) => {
      page.clock.now += ms;
      t.wait(ms);
      await page.tick();
    };
    const until = (n: number) => soon(() => seen.length === n);
    await tick(7 * MINUTE);
    expect(seen.length).toBe(3);
    page.document.hidden = true;
    await tick(MINUTE);
    expect(seen.length).toBe(3);
    page.document.hidden = false;
    online = false;
    await tick(0);
    expect([seen.length, seen[2]!.signal.aborted]).toEqual([3, false]);
    online = true;
    await tick(8 * MINUTE);
    await until(4);
    expect([seen.length, seen[2]!.signal.aborted, seen[3]!.mediation]).toEqual([4, true, 'conditional']);
    expect(Buffer.from(seen[3]!.publicKey.challenge)).not.toEqual(Buffer.from(seen[2]!.publicKey.challenge));
    // Sixteen minutes after the page was opened, its first challenge is over. The new one works.
    seen[3]!.answer(device.get(seen[3]!.publicKey, t.site));
    await settle();
    expect(where(await t.post(page.action, page.sent[0]!))).toEqual([303, '/app']);
    await page.comeBack();
    await until(5);
    // Coming back while the browser still asks: nobody said no, so the page doesn't either.
    void page.press();
    await until(6);
    await page.comeBack();
    await until(7);
    expect([page.said(), seen[5]!.signal.aborted, seen[6]!.mediation]).toEqual([[], true, 'conditional']);
  });
});

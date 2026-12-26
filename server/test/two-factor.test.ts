import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Letter } from '../src/mail.js';
import { getUserByEmail, setUserPassword } from '../src/repo.js';
import { base32, codeAt, setupLink, stepNow, twoFactorOf } from '../src/two-factor.js';
import { resetLinks } from '../src/web/password.js';
import { qrSquares } from '../src/web/qr.js';
import { DAY, PASSWORD, startTern, tmpDir } from './support.js';

const OWNER = 'owner@example.test';
const MEMBER = 'member@example.test';
const MINUTE = 60_000;

afterEach(() => void vi.restoreAllMocks());

/** Tern with a clock that only moves when told to, because every code belongs to its half minute. */
async function open(o: Parameters<typeof startTern>[0] = {}) {
  const mails: Array<Letter & { to: string }> = [];
  const t = await startTern({ mail: { send: async (to, letter) => void mails.push({ to, ...letter }) }, ...o });
  const { db } = t.ctx;
  let now = Math.floor(Date.now() / 30_000) * 30_000 + 5000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const wait = (ms: number) => void (now += ms);

  const get = (p: string, cookie = '', headers: Record<string, string> = {}) => fetch(`${t.base}${p}`, { headers: { cookie, ...headers }, redirect: 'manual' });
  const text = async (p: string, cookie = '') => (await get(p, cookie)).text();
  const act = async (p: string, body: Record<string, string>, cookie: string) => t.post(p, { _csrf: (await t.open('/account', cookie))._csrf, ...body }, cookie);
  const offered = async (cookie: string) => /class="mono">([A-Z2-7 ]+)</.exec(await text('/account/two-factor', cookie))![1]!.replaceAll(' ', '');
  const codeOf = (key: string, steps = 0) => codeAt(unbase32(key), stepNow() + steps);
  const codesIn = (page: string) => [...page.matchAll(/<li>([a-z2-7]{5}-[a-z2-7]{5})<\/li>/g)].map((m) => m[1]!);

  /** Sets it up and moves on to the next code. Gives what the person then has. */
  const turnOn = async (email = OWNER) => {
    const cookie = await t.login(email);
    const key = await offered(cookie);
    const r = await act('/account/two-factor/on', { code: codeOf(key), password: PASSWORD }, cookie);
    expect(r.status).toBe(200);
    const page = await r.text();
    wait(30_000);
    return { cookie, key, codes: codesIn(page), page, code: (steps = 0) => codeOf(key, steps) };
  };
  /** The password alone, which leads to the page for the code. */
  const password = async (email = OWNER, next = '/app') => {
    const r = await t.post('/login', { email, password: PASSWORD, next });
    expect([r.status, r.headers.get('location'), sessionOf(r)]).toEqual([303, `/login/code?next=${encodeURIComponent(next)}`, '']);
    return cookieIn(r, 'tern_second_step');
  };
  const enter = (code: string, cookie: string, next = '/app') => t.post('/login/code', { code, next }, cookie);
  const events = () => db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action LIKE 'account.%' OR action = 'web.login' ORDER BY id");
  return { ...t, db, mails, wait, get, text, act, offered, codeOf, codesIn, turnOn, password, enter, events };
}

function unbase32(key: string): Buffer {
  const bits = [...key].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
}
const cookieIn = (r: Response, name: string) => r.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`) && !c.endsWith('=')) ?? '';
const sessionOf = (r: Response) => cookieIn(r, 'tern_session');
const where = (r: Response) => [r.status, r.headers.get('location')];
const alertIn = async (r: Response) => [r.status, /role="alert">([^<]+)/.exec(await r.text())?.[1]?.split(/[.,]/)[0]];

describe('codes', () => {
  it('are the ones that every authenticator app shows', () => {
    // The examples of RFC 6238, without their first two digits, and of RFC 4648.
    const secret = Buffer.from('12345678901234567890');
    const examples = [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']] as const;
    for (const [second, code] of examples) expect(codeAt(secret, stepNow(second * 1000)), `${second}`).toBe(code);
    for (const [plain, coded] of [['', ''], ['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']] as const) expect(base32(Buffer.from(plain))).toBe(coded);
  });

  it('get into the app through a QR code of any size', () => {
    // Apple's two readers read all of these on 23 December 2026. If this changes, have the pictures read again.
    const sizes = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412];
    const drawn = sizes.map((n) => qrSquares('otpauth://totp/Tern:'.padEnd(n, 'aB3/%').slice(0, n)));
    expect(drawn.map((rows) => (rows.length - 17) / 4)).toEqual(sizes.map((_, i) => i + 1));
    expect(crypto.createHash('sha256').update(JSON.stringify(drawn)).digest('hex')).toBe('33d8a9aa69d8f6c1019f8fc7c4161c2cdacbe7f478dc5426e28d52331b7e7a13');
    expect(() => qrSquares('x'.repeat(413))).toThrow('Too long');
    const link = (email: string) => setupLink(Buffer.alloc(20), email, 'usr_1');
    expect(link('a+b@example.test')).toBe(`otpauth://totp/Tern:a%2Bb%40example.test?secret=${'A'.repeat(32)}&issuer=Tern`);
    for (const email of [`${'+'.repeat(88)}@example.test`, `${'x'.repeat(300)}@example.test`, 'żółw🐢@example.test']) qrSquares(link(email));
    expect(link('żółw@example.test')).toContain('Tern:usr_1?');
  });
});

describe('turning on the two-factor login', () => {
  it('takes a code from the app and the password, and protects the next sign-in', async () => {
    const t = await open();
    const elsewhere = await t.login();
    expect(await t.text('/account', elsewhere)).toMatch(/Two-factor login[^]*pill warn">off[^]*Set it up/);
    const { cookie, codes, page, code } = await t.turnOn();
    expect(page).toContain('Two-factor login is on.');
    expect(new Set(codes).size).toBe(10);
    // Switching the language would lead away from the codes, which cannot be shown again.
    expect(page).not.toContain('/language/');
    expect(await t.text('/account/two-factor', cookie)).toContain('/language/de');
    expect(decodeURIComponent(/href="data:text\/plain;charset=utf-8,([^"]+)"/.exec(page)![1]!)).toContain(codes.join('\r\n'));
    expect(await t.text('/account', cookie)).toMatch(/pill ok">on[^]*href="\/account\/two-factor">Change/);
    // Whoever was signed in with just the password is out.
    expect(where(await t.get('/account', elsewhere))).toEqual([303, '/login?next=%2Faccount']);

    const half = await t.password(OWNER, `/app/w/${t.a}`);
    expect(await t.text(`/login/code?next=%2Fapp%2Fw%2F${t.a}`, half)).toMatch(/Enter your code[^]*inputmode="numeric" autocomplete="one-time-code"/);
    expect(await alertIn(await t.enter('000000' === code() ? '000001' : '000000', half))).toEqual([401, 'This code is wrong']);
    const done = await t.enter(` ${code().slice(0, 3)} ${code().slice(3)}`, half, `/app/w/${t.a}`);
    expect(where(done)).toEqual([303, `/app/w/${t.a}`]);
    expect((await t.get(`/app/w/${t.a}`, sessionOf(done))).status).toBe(200);
    expect(done.headers.getSetCookie().join()).toContain('tern_second_step=;');
    expect(t.mails.map((m) => [m.to, m.subject])).toEqual([[OWNER, 'Two-factor login is on']]);
    expect(t.events().map((e) => [e.action, JSON.parse(e.detail).code])).toEqual([['web.login', undefined], ['web.login', undefined], ['account.two_factor_on', undefined], ['web.login', 'app']]);
    // Nobody else is asked for a code.
    await t.login(MEMBER);
  });

  it('refuses a wrong code, a wrong password and a form from elsewhere', async () => {
    const t = await open();
    const cookie = await t.login();
    const key = await t.offered(cookie);
    const on = (body: Record<string, string>) => t.act('/account/two-factor/on', body, cookie);
    expect(await alertIn(await on({ code: t.codeOf(key, 5), password: PASSWORD }))).toEqual([422, 'This code does not match']);
    expect(await alertIn(await on({ code: '', password: PASSWORD }))).toEqual([422, 'This code does not match']);
    expect(await alertIn(await on({ code: t.codeOf(key), password: 'wrong' }))).toEqual([401, 'That is not your password']);
    expect((await t.post('/account/two-factor/on', { code: t.codeOf(key), password: PASSWORD }, cookie)).status).toBe(403);
    expect(where(await t.post('/account/two-factor/on', { code: t.codeOf(key), password: PASSWORD }))[1]).toMatch(/^\/login/);
    for (let i = 0; i < 9; i++) await on({ code: t.codeOf(key), password: 'wrong' });
    expect(await alertIn(await on({ code: t.codeOf(key), password: PASSWORD }))).toEqual([429, 'Too many attempts']);
    expect(twoFactorOf(t.db, t.owner.id)).toBeUndefined();
    await t.login();
  });

  it('offers a key that lasts as long as the session, and never the same one twice', async () => {
    const t = await open();
    const cookie = await t.login();
    const key = await t.offered(cookie);
    expect(await t.offered(cookie)).toBe(key);
    expect(await t.offered(await t.login())).not.toBe(key);
    expect(await t.offered(await t.login(MEMBER))).not.toBe(key);
    const r = await t.get('/account/two-factor', cookie);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.text()).toContain(`href="otpauth://totp/Tern:owner%40example.test?secret=${key}&amp;issuer=Tern"`);
    const on = await t.act('/account/two-factor/on', { code: t.codeOf(key), password: PASSWORD }, cookie);
    t.wait(30_000);
    await t.act('/account/two-factor/change', { do: 'off', code: t.codesIn(await on.text())[0]!, password: PASSWORD }, cookie);
    expect(await t.offered(cookie)).not.toBe(key);
  });

  it('keeps neither the key nor the backup codes readable', async () => {
    const t = await open();
    const { key, codes, cookie } = await t.turnOn();
    const everything = t.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => JSON.stringify(t.db.all(`SELECT * FROM ${name}`))).join();
    const secret = unbase32(key);
    for (const hidden of [key, secret.toString('hex'), secret.toString('base64'), secret.toString('base64url'), ...codes, ...codes.map((c) => c.replace('-', ''))]) expect(everything.toLowerCase().includes(hidden.toLowerCase()), hidden).toBe(false);
    const manage = await t.text('/account/two-factor', cookie);
    for (const hidden of [key, ...codes]) expect(manage).not.toContain(hidden);
  });
});

describe('the step between password and code', () => {
  it('opens nothing by itself', async () => {
    const t = await open();
    await t.turnOn();
    const half = await t.password();
    for (const p of ['/app', `/app/w/${t.a}`, '/account', '/account/two-factor', '/oauth/consent?req=x']) expect(where(await t.get(p, half))[1], p).toMatch(/^\/login\?next=/);
    expect(where(await t.get('/login/code'))).toEqual([303, '/login?next=%2Fapp']);
    expect((await t.get('/login/code', half)).headers.get('cache-control')).toBe('no-store');
    for (const bad of ['https://evil.test', '//evil.test', '/\\evil.test']) {
      expect(await t.text(`/login/code?next=${encodeURIComponent(bad)}`, half)).toContain('name="next" value="/app"');
      expect(where(await t.enter('wrong', half, bad))).toEqual([401, null]);
    }
  });

  it('cannot be made up, taken over or kept', async () => {
    const t = await open();
    const { code } = await t.turnOn();
    const half = await t.password();
    const [name, value] = half.split('=') as [string, string];
    const [id, until, signature] = value.split('.') as [string, string, string];
    const tries = {
      'no cookie': '',
      'no signature': `${name}=${id}.${until}`,
      'empty signature': `${name}=${id}.${until}.`,
      'a longer time': `${name}=${id}.${Number(until) + DAY}.${signature}`,
      'another person': `${name}=${t.member.id}.${until}.${signature}`,
      'a link for a new password': `${name}=${resetLinks(t.ctx).tokenFor(getUserByEmail(t.db, OWNER)!)}`,
      'more parts': `${half}.x`,
    };
    for (const [what, cookie] of Object.entries(tries)) {
      const r = await t.enter(code(), cookie);
      expect([what, r.status, sessionOf(r)]).toEqual([what, 410, '']);
    }
    t.wait(10 * MINUTE + 1);
    expect(await (await t.enter(code(), half)).text()).toContain('That took too long');
    // A new password ends it as well.
    const later = await t.password();
    await setUserPassword(t.db, t.owner.id, 'another password');
    expect((await t.enter(code(), later)).status).toBe(410);
    expect((await fetch(`${t.base}/login/code`, { method: 'POST', body: new URLSearchParams({ code: code() }), headers: { cookie: half, origin: 'https://evil.test' }, redirect: 'manual' })).status).toBe(403);
  });

  it('is not skipped by a link for a new password', async () => {
    const t = await open();
    const { code, cookie } = await t.turnOn();
    const link = `/password/new?token=${resetLinks(t.ctx).tokenFor(getUserByEmail(t.db, OWNER)!)}`;
    const saved = await t.post(link, { password: 'my new password' });
    expect([...where(saved), sessionOf(saved)]).toEqual([303, '/login/code?next=%2Fapp', '']);
    expect((await t.get('/account', cookie)).status).toBe(303);
    const done = await t.enter(code(), cookieIn(saved, 'tern_second_step'));
    expect((await t.get('/account', sessionOf(done))).status).toBe(200);
  });

  it('accepts each code once, and only around its time', async () => {
    const t = await open();
    const { code } = await t.turnOn();
    const half = await t.password();
    for (const far of [-3, -2, 2, 3]) expect((await t.enter(code(far), half)).status, `${far}`).toBe(401);
    t.wait(15 * MINUTE + 1);
    const fresh = await t.password();
    const first = code();
    // Now the last used code is long ago, so only the time speaks against this one.
    expect((await t.enter(code(-2), fresh)).status).toBe(401);
    expect((await t.enter(first, fresh)).status).toBe(303);
    // Somebody who looked over the shoulder, a moment later.
    t.wait(1000);
    const other = await t.password();
    expect((await t.enter(first, other)).status).toBe(401);
    expect((await t.enter(code(-1), other)).status).toBe(401);
    // The clock of the phone may be a little ahead.
    expect((await t.enter(code(1), other)).status).toBe(303);
    expect((await t.enter(first, await t.password())).status).toBe(401);
  });

  it('ends well after a double click', async () => {
    const t = await open();
    const { code } = await t.turnOn();
    const half = await t.password();
    const both = await Promise.all([t.enter(code(), half), t.enter(code(), half)]);
    for (const r of both) {
      expect(where(r)).toEqual([303, '/app']);
      expect((await t.get('/account', sessionOf(r))).status).toBe(200);
    }
    // Going back and pressing the button again.
    expect(where(await t.enter('123456', sessionOf(both[0]!)))).toEqual([303, '/app']);
    expect(where(await t.get('/login/code?next=%2Faccount', sessionOf(both[0]!)))).toEqual([303, '/account']);
  });

  it('goes back to the password if it was turned off meanwhile', async () => {
    const t = await open();
    const { code } = await t.turnOn();
    const half = await t.password();
    t.db.run('DELETE FROM two_factor');
    const r = await t.enter(code(), half);
    expect([...where(r), sessionOf(r)]).toEqual([303, '/login?next=%2Fapp', '']);
  });
});

describe('backup codes', () => {
  it('sign in once each, and only their owner', async () => {
    const t = await open();
    const { codes } = await t.turnOn();
    await t.turnOn(MEMBER);
    t.mails.length = 0;
    const half = await t.password();
    expect(await t.text('/login/code?with=backup', half)).toMatch(/Backup code<\/label><input[^>]*autocomplete="off"/);
    expect((await t.enter(codes[0]!, await t.password(MEMBER))).status).toBe(401);
    expect((await t.enter(` ${codes[0]!.toUpperCase().replace('-', ' ')} `, half)).status).toBe(303);
    expect(t.mails).toMatchObject([{ to: OWNER, subject: 'A backup code was used', paragraphs: [expect.stringMatching(/Codes left: 9\.$/)] }]);
    t.wait(20_000);
    expect(await alertIn(await t.enter(codes[0]!, await t.password()))).toEqual([401, 'This code is wrong']);
    expect((await t.enter(codes[1]!, await t.password())).status).toBe(303);
    expect(twoFactorOf(t.db, t.owner.id)?.backupCodes).toBe(8);
    expect(twoFactorOf(t.db, t.member.id)?.backupCodes).toBe(10);
    for (const nothing of ['', '-', '%', "' OR 1=1"]) expect((await t.enter(nothing, await t.password())).status).toBe(401);
  });

  it('can be replaced with the password and a code', async () => {
    const t = await open();
    const { codes, cookie, code } = await t.turnOn();
    const change = (body: Record<string, string>) => t.act('/account/two-factor/change', { do: 'codes', ...body }, cookie);
    expect(await alertIn(await change({ code: code(), password: 'wrong' }))).toEqual([401, 'That is not your password']);
    expect(await alertIn(await change({ code: 'wrong', password: PASSWORD }))).toEqual([401, 'This code is wrong']);
    expect((await t.post('/account/two-factor/change', { do: 'codes', code: code(), password: PASSWORD }, cookie)).status).toBe(403);
    const both = await Promise.all([change({ code: code(), password: PASSWORD }), change({ code: code(), password: PASSWORD })]);
    const [fresh, same] = [t.codesIn(await both[0]!.text()), t.codesIn(await both[1]!.text())];
    expect(fresh).toHaveLength(10);
    expect(same).toEqual(fresh);
    expect(fresh.filter((c) => codes.includes(c))).toEqual([]);
    expect((await t.enter(codes[0]!, await t.password())).status).toBe(401);
    expect((await t.enter(fresh[9]!, await t.password())).status).toBe(303);
  });
});

describe('turning it off', () => {
  it('takes the password and a code', async () => {
    const t = await open();
    const { codes, cookie } = await t.turnOn();
    const off = (body: Record<string, string>) => t.act('/account/two-factor/change', { do: 'off', ...body }, cookie);
    expect((await off({ code: codes[0]!, password: 'wrong' })).status).toBe(401);
    expect((await off({ code: '123', password: PASSWORD })).status).toBe(401);
    expect(twoFactorOf(t.db, t.owner.id)?.backupCodes).toBe(10);
    t.mails.length = 0;
    const both = await Promise.all([off({ code: codes[0]!, password: PASSWORD }), off({ code: codes[0]!, password: PASSWORD })]);
    for (const r of both) expect(where(r)).toEqual([303, '/account?msg=two_factor_off']);
    expect(await t.text('/account?msg=two_factor_off', cookie)).toMatch(/Two-factor login is off\.[^]*Set it up/);
    expect(t.db.all('SELECT * FROM backup_codes')).toEqual([]);
    expect(t.mails.map((m) => m.subject)).toEqual(['Two-factor login is off']);
    expect(t.events().at(-1)!.action).toBe('account.two_factor_off');
    await t.login();
  });

  it('is possible for the server admin', async () => {
    const cwd = tmpDir();
    const env = { ...process.env, DATA_DIR: path.join(cwd, 'data') };
    const cli = async (...args: string[]) => {
      const run = promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), path.resolve('src/cli.ts'), ...args], { cwd, env });
      return run.then((r) => r.stdout, (err: { stderr: string }) => `failed: ${err.stderr}`);
    };
    const { Db } = await import('../src/db.js');
    await cli('user:add', '--email', OWNER);
    expect(await cli('user:two-factor-off', '--email', OWNER)).toContain('failed: owner@example.test does not use');
    const db = new Db(path.join(cwd, 'data', 'tern.db'));
    db.run("INSERT INTO two_factor (user_id, secret_enc, last_step, created_at) SELECT id, 'x', 0, 1 FROM users");
    expect(await cli('list')).toMatch(/owner@example\.test {2}\(usr_[^)]+\) {2}two-factor login/);
    expect(await cli('user:password', '--email', OWNER)).toContain('still need a code');
    expect(await cli('user:two-factor-off', '--email', OWNER)).toContain('Two-factor login is off for owner@example.test');
    expect(db.all('SELECT * FROM two_factor')).toEqual([]);
    expect(db.all("SELECT * FROM audit_log WHERE action = 'account.two_factor_off'")).toHaveLength(1);
    db.close();
  }, 30_000);
});

describe('guessing', () => {
  it('stops after a few wrong codes, and the owner hears about it once', async () => {
    const t = await open();
    const { code, codes } = await t.turnOn();
    t.mails.length = 0;
    const half = await t.password();
    const guess = async (cookie = half) => (await t.enter('wrong', cookie)).status;
    for (let i = 0; i < 5; i++) expect(await guess()).toBe(401);
    // Now even the right one is refused, also after entering the password again.
    expect(await alertIn(await t.enter(code(), half))).toEqual([429, 'Too many wrong codes']);
    expect((await t.enter(codes[0]!, await t.password())).status).toBe(429);
    expect(t.mails).toMatchObject([{ to: OWNER, subject: 'Someone may know your Tern password', button: { href: `${t.base}/password` } }]);

    // A quarter of an hour later there are five more, but no more than twenty a day.
    for (let round = 0; round < 3; round++) {
      t.wait(15 * MINUTE + 1);
      const again = await t.password();
      for (let i = 0; i < 5; i++) expect(await guess(again)).toBe(401);
      expect(await guess(again)).toBe(429);
    }
    t.wait(15 * MINUTE + 1);
    expect((await t.enter(code(), await t.password())).status).toBe(429);
    expect(t.mails).toHaveLength(1);
    t.wait(DAY);
    expect((await t.enter(code(), await t.password())).status).toBe(303);
  });

  it('never locks the owner out for good: a new password helps at once', async () => {
    const t = await open();
    const { code } = await t.turnOn();
    const half = await t.password();
    for (let i = 0; i < 7; i++) await t.enter('wrong', half);
    const link = `/password/new?token=${resetLinks(t.ctx).tokenFor(getUserByEmail(t.db, OWNER)!)}`;
    const saved = await t.post(link, { password: 'my new password' });
    expect((await t.enter(code(), cookieIn(saved, 'tern_second_step'))).status).toBe(303);
  });

  it('is limited on the account page too', async () => {
    const t = await open();
    const { cookie, code } = await t.turnOn();
    const off = (c: string) => t.act('/account/two-factor/change', { do: 'off', code: c, password: PASSWORD }, cookie);
    for (let i = 0; i < 5; i++) expect((await off('wrong')).status).toBe(401);
    expect(await alertIn(await off(code()))).toEqual([429, 'Too many wrong codes']);
    expect(twoFactorOf(t.db, t.owner.id)).toBeDefined();
  });
});

it('is part of the data that people take along, without the secrets, and goes with the account', async () => {
  const t = await open();
  const { cookie, key, codes } = await t.turnOn(MEMBER);
  const file = Buffer.from(await (await t.act('/account/export', {}, cookie)).arrayBuffer());
  expect(file.includes('"backupCodesLeft": 10')).toBe(true);
  for (const hidden of [key, ...codes, 'secret_enc']) expect(file.includes(hidden), hidden).toBe(false);
  const { html, _csrf } = await t.open('/account/delete', cookie);
  await t.post('/account/delete', { _csrf, seen: /name="seen" value="([^"]+)"/.exec(html)![1]!, password: PASSWORD }, cookie);
  expect([t.db.all('SELECT * FROM two_factor'), t.db.all('SELECT * FROM backup_codes')]).toEqual([[], []]);
});

it('names the address for help, if there is one, to whoever is locked out or surprised by an email', async () => {
  const LANGS = ['en', 'de', 'pl'];
  for (const support of ['help@example.test', undefined]) {
    const t = await open(support ? { extensions: [{ name: 'desk', contacts: { support } }] } : {});
    const { codes } = await t.turnOn();
    const half = await t.password();
    t.mails.length = 0;
    for (const [i, lang] of LANGS.entries()) {
      const page = await t.text('/login/code?with=backup', `${half}; tern_lang=${lang}`);
      expect([lang, page.includes('<a href="mailto:help@example.test">help@example.test</a>'), page.includes('undefined')]).toEqual([lang, support !== undefined, false]);
      expect((await t.enter(codes[i]!, `${await t.password()}; tern_lang=${lang}`)).status).toBe(303);
    }
    expect(t.mails.map((m) => [m.lang, m.after!.join().includes(' help@example.test'), m.after!.join().includes('undefined')])).toEqual(LANGS.map((lang) => [lang, support !== undefined, false]));
    if (!support) expect(t.mails[0]!.after).toEqual(['If this was not you, choose a new password at once and contact the people who run this service.']);
  }
});

it('shows the backup codes in the language of the person', async () => {
  const t = await open();
  for (const [lang, email, title] of [['de', OWNER, 'Deine Ersatzcodes'], ['pl', MEMBER, 'Twoje kody zapasowe']] as const) {
    const cookie = `${await t.login(email)}; tern_lang=${lang}`;
    const { _csrf, html } = await t.open('/account/two-factor', cookie);
    const page = await (await t.post('/account/two-factor/on', { _csrf, code: t.codeOf(/secret=([A-Z2-7]+)/.exec(html)![1]!), password: PASSWORD }, cookie)).text();
    expect(page).toContain(title);
    expect(page).not.toMatch(/Two-factor|Download<|I have saved|undefined/);
  }
  expect(t.mails.map((m) => m.lang)).toEqual(['de', 'pl']);
});

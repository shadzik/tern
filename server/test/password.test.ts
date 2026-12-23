/** "Forgot your password?": the pages, the email and the link in it. */
import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Keyring } from '../src/crypto.js';
import type { AuditEvent } from '../src/db.js';
import type { Letter } from '../src/mail.js';
import { setUserPassword } from '../src/repo.js';
import { resetLinks } from '../src/web/password.js';
import { networkOf } from '../src/web/session.js';
import { HOUR, PASSWORD, sleep, startTern } from './support.js';

const OWNER = 'owner@example.test';
const NEW = 'a brand new password';

afterEach(() => void vi.restoreAllMocks());

async function open(o: { refuse?: boolean } = {}) {
  const mails: Array<Letter & { to: string }> = [];
  const logged: string[] = [];
  const events: AuditEvent[] = [];
  const note = (msg: string, extra?: Record<string, unknown>) => void logged.push(`${msg} ${JSON.stringify(extra)}`);
  const t = await startTern({
    env: { TRUST_PROXY: 'loopback' },
    log: { debug: note, info: note, warn: note, error: note },
    extensions: [{ name: 'ear', onEvent: (e) => void events.push(e) }],
    mail: {
      async send(to, letter) {
        if (o.refuse) throw new Error('mail server is down');
        mails.push({ to, ...letter });
      },
    },
  });
  const send = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${t.base}${path}`, { method: 'POST', body: new URLSearchParams(body), headers, redirect: 'manual' });
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${t.base}${path}`, { headers, redirect: 'manual' });
  const ask = (email: string, more: Record<string, string> = {}, headers: Record<string, string> = {}) => send('/password', { email, ...more }, headers);
  const link = async (email = OWNER) => {
    expect((await ask(email)).status).toBe(200);
    return mails.at(-1)!.button!.href.slice(t.base.length);
  };
  const signIn = async (password: string, email = OWNER) => (await send('/login', { email, password })).status;
  return { ...t, mails, logged, events, send, get, ask, link, signIn };
}

const cookieOf = (r: Response, name = 'tern_session') =>
  r.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`) && !c.endsWith('=')) ?? '';

describe('a forgotten password', () => {
  it('is replaced through a link in an email, and everything else is signed out', async () => {
    const t = await open();
    const [phone, member] = [await t.login(), await t.login('member@example.test')];
    for (const [hash, user] of [['mine', t.owner.id], ['theirs', t.member.id]] as const) {
      t.ctx.db.run(
        "INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, scopes, resource, family_id, created_at, expires_at) VALUES (?, 'refresh', 'c', ?, ?, '', '', 'f', 1, ?)",
        hash, user, t.a, Date.now() + HOUR,
      );
    }
    expect(await (await t.get('/login?next=%2Fapp%3Fall%3D1')).text()).toContain('<a href="/password?next=%2Fapp%3Fall%3D1">Forgot your password?</a>');
    expect(await (await t.get('/password?next=%2Fapp%3Fall%3D1')).text()).toContain('name="next" value="/app?all=1"');

    const asked = await t.ask(' Owner@Example.test ', { next: '/app?all=1' });
    expect(await asked.text()).toContain('>owner@example.test</strong>');
    expect(t.mails).toHaveLength(1);
    expect(t.mails[0]).toMatchObject({ to: OWNER, lang: 'en', subject: 'Choose a new password' });
    expect(JSON.stringify(t.mails)).not.toContain('all=1');
    expect(asked.headers.getSetCookie().join()).toMatch(/^tern_next=%2Fapp%3Fall%3D1; .*HttpOnly/);

    // Opening the link changes nothing yet, since mail programs do that too.
    const path = t.mails[0]!.button!.href.slice(t.base.length);
    for (let i = 0; i < 2; i++) expect(await (await t.get(path)).text()).toContain(`value="${OWNER}" autocomplete="username" readonly`);
    expect(await t.signIn(PASSWORD)).toBe(303);

    const done = await t.send(path, { password: NEW }, { cookie: cookieOf(asked, 'tern_next') });
    expect([done.status, done.headers.get('location')]).toEqual([303, '/app?all=1']);
    expect((await t.get('/app?all=1', { cookie: cookieOf(done) })).status).toBe(200);
    expect([await t.signIn(PASSWORD), await t.signIn(NEW)]).toEqual([401, 303]);

    // The phone and the AI app of this person are out, everyone else stays in.
    expect((await t.get('/app', { cookie: phone })).headers.get('location')).toBe('/login?next=%2Fapp');
    expect((await t.get('/app', { cookie: member })).headers.get('location')).toBe(`/app/w/${t.a}`);
    expect(t.ctx.db.all('SELECT token_hash FROM oauth_tokens WHERE revoked_at IS NULL').map((r) => r['token_hash'])).toEqual(['theirs']);
    expect(t.events.filter((e) => e.action === 'web.password_reset')).toMatchObject([{ userId: t.owner.id, workspaceId: null }]);
  });

  it('works right after too many wrong ones', async () => {
    const t = await open();
    for (let i = 0; i < 11; i++) await t.signIn('wrong');
    expect(await t.signIn(PASSWORD)).toBe(429);
    const done = await t.send(await t.link(), { password: NEW });
    expect((await t.get(`/app/w/${t.a}`, { cookie: cookieOf(done) })).status).toBe(200);
  });

  it('is handled in the language of the visitor', async () => {
    const t = await open();
    for (const [lang, title, subject, save] of [
      ['de', 'Passwort zurücksetzen', 'Lege ein neues Passwort fest', 'Passwort speichern'],
      ['pl', 'Zresetuj hasło', 'Ustaw nowe hasło', 'Zapisz hasło'],
    ] as const) {
      const headers = { 'accept-language': lang };
      expect(await (await t.get('/password', headers)).text()).toContain(`<h1>${title}</h1>`);
      await t.ask(OWNER, {}, headers);
      expect(t.mails.at(-1)).toMatchObject({ lang, subject });
      const path = t.mails.at(-1)!.button!.href.slice(t.base.length);
      expect(await (await t.get(path, headers)).text()).toContain(`<button type="submit">${save}</button>`);
      expect(await (await t.send(path, { password: 'short' }, headers)).text()).toContain(`/language/en?next=${encodeURIComponent(path)}`);
    }
  });

  it('needs a new one of a sensible length', async () => {
    const t = await open();
    const path = await t.link();
    for (const [password, problem] of [['123456789', 'at least 10 characters'], ['x'.repeat(201), 'at most 200 characters']] as const) {
      const r = await t.send(path, { password });
      const body = await r.text();
      expect([r.status, cookieOf(r)]).toEqual([422, '']);
      expect(body).toMatch(new RegExp(`role="alert">[^<]*${problem}`));
      expect(body).not.toContain(password);
    }
    expect(await t.signIn(PASSWORD)).toBe(303);
  });

  it('is saved once after a double click, and both get in', async () => {
    const t = await open();
    const path = await t.link();
    const answers = await Promise.all([1, 2].map(() => t.send(path, { password: NEW })));
    answers.push(await t.send(path, { password: 'too late to change it' }));
    for (const r of answers) {
      expect(r.status).toBe(303);
      expect((await t.get(`/app/w/${t.a}`, { cookie: cookieOf(r) })).status).toBe(200);
    }
    expect([await t.signIn(NEW), await t.signIn('too late to change it')]).toEqual([303, 401]);
    expect(t.events.filter((e) => e.action === 'web.password_reset')).toHaveLength(1);
  });
});

describe('the link', () => {
  const refused = async (t: Awaited<ReturnType<typeof open>>, path: string) => {
    for (const r of [await t.get(path), await t.send(path, { password: NEW })]) {
      expect([r.status, cookieOf(r)], path).toEqual([410, '']);
      expect(await r.text()).toContain('<a class="btn" href="/password">');
    }
  };

  it('cannot be made up or changed', async () => {
    const t = await open();
    const path = await t.link();
    const [id, until, signature] = path.split('=')[1]!.split('.') as [string, string, string];
    expect(id).toBe(t.owner.id);
    const token = (...parts: string[]) => `/password/new?token=${parts.join('.')}`;
    for (const p of [
      '/password/new',
      '/password/new?token=',
      '/password/new?token[]=a',
      `${path}&token=b`,
      token(t.member.id, until, signature),
      token(id, String(Number(until) + 1), signature),
      token(id, '1e99', signature),
      token(id, until, ''),
      token(id, until, `${signature}x`),
      token(id, until, signature, 'x'),
      token('usr_nobody', until, signature),
    ]) await refused(t, p);
    const stranger = { ...t.ctx, keys: new Keyring(crypto.randomBytes(32)) };
    const { passwordHash } = t.ctx.db.get<{ passwordHash: string }>('SELECT password_hash AS passwordHash FROM users WHERE id = ?', id)!;
    await refused(t, token(resetLinks(stranger).tokenFor({ id, email: OWNER, passwordHash })));
    expect(await t.signIn(PASSWORD)).toBe(303);
    expect((await t.get(path)).status).toBe(200);
  });

  it('works for an hour', async () => {
    const t = await open();
    const path = await t.link();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(now + HOUR - 2000);
    expect((await t.get(path)).status).toBe(200);
    clock.mockReturnValue(now + HOUR + 1);
    await refused(t, path);
  });

  it('ends with any change of the password', async () => {
    const t = await open();
    const first = await t.link();
    await sleep(2); // Links from the same millisecond are identical.
    const second = await t.link();
    expect((await t.send(second, { password: NEW })).status).toBe(303);
    await refused(t, first);
    const third = await t.link();
    // The server admin's command does the same.
    await setUserPassword(t.ctx.db, t.owner.id, NEW);
    await refused(t, third);
  });
});

describe('strangers', () => {
  it('do not learn who has an account', async () => {
    const t = await open();
    const read = async (email: string) => {
      const r = await t.ask(email, { next: '/app?all=1' });
      return [r.status, r.headers.getSetCookie(), (await r.text()).replaceAll(email, 'X')];
    };
    expect(await read('nobody@example.test')).toEqual(await read(OWNER));
    expect(t.mails.map((m) => m.to)).toEqual([OWNER]);

    // Not even when the email can't be sent. The log says so, without the address or the link.
    const broken = await open({ refuse: true });
    expect((await broken.ask(OWNER)).status).toBe(200);
    await sleep(20);
    expect(broken.logged.filter((l) => l.startsWith('password email not sent'))).toHaveLength(1);
    expect(broken.logged.join()).not.toMatch(/owner@|token/);
  });

  it('cannot fill anyone’s inbox, or keep others from asking', async () => {
    const t = await open();
    const status = async (email: string, ip: string) => (await t.ask(email, {}, { 'x-forwarded-for': ip })).status;
    const same = [];
    for (let i = 0; i < 4; i++) same.push(await status(OWNER, `198.51.100.${i}`));
    expect(same).toEqual([200, 200, 200, 429]);
    expect(t.mails).toHaveLength(3);
    const one = [];
    for (let i = 0; i < 11; i++) one.push(await status(`a${i}@example.test`, `2001:db8:1:2:${i + 1}::5`));
    expect(one).toEqual([...Array(10).fill(200), 429]);
    expect(await status('member@example.test', '203.0.113.1')).toBe(200);
  });

  it('cannot pick the page that opens afterwards, or use the forms from elsewhere', async () => {
    const t = await open();
    await t.ask(OWNER, { next: '/oauth/consent?req=evil' });
    expect(JSON.stringify(t.mails)).not.toContain('evil');
    const path = t.mails[0]!.button!.href.slice(t.base.length);
    const headers = { origin: 'https://evil.example' };
    expect((await t.ask(OWNER, {}, headers)).status).toBe(403);
    expect((await t.send(path, { password: NEW }, headers)).status).toBe(403);
    expect(t.mails).toHaveLength(1);
    // A cookie that somebody managed to plant can't lead away from Tern either.
    const done = await t.send(path, { password: NEW }, { origin: t.base, cookie: `tern_next=${encodeURIComponent('//evil.example')}` });
    expect([done.status, done.headers.get('location')]).toEqual([303, '/app']);
  });

  it('get no email for something that is not an address', async () => {
    const t = await open();
    for (const email of ['', 'owner', 'a b@example.test', `${OWNER}\r\nBcc: x@example.test`]) expect((await t.ask(email)).status, email).toBe(422);
    expect(t.mails).toEqual([]);
  });
});

it('is not offered by a server that cannot send emails', async () => {
  const t = await startTern();
  expect(await (await fetch(`${t.base}/login`)).text()).not.toContain('/password');
  for (const path of ['/password', '/password/new?token=x']) expect((await fetch(`${t.base}${path}`)).status).toBe(404);
});

it('one connection counts as one visitor', () => {
  expect(networkOf('203.0.113.7')).toBe('203.0.113.7');
  expect(networkOf('::ffff:203.0.113.7')).toBe('::ffff:203.0.113.7');
  expect(networkOf('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::');
  expect(networkOf('2001:db8:1:2::9')).toBe('2001:db8:1:2::');
  expect(networkOf('2001:db8:1:3::9')).toBe('2001:db8:1:3::');
});

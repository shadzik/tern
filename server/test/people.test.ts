import { describe, expect, it } from 'vitest';
import type { Letter } from '../src/mail.js';
import { languageOf } from '../src/notices.js';
import { acceptInvitation, invitationOf, invitationToken, listInvitations } from '../src/people.js';
import { createUser, getRole, listMembers, removeMembership, setMembership } from '../src/repo.js';
import { nameForEmail } from '../src/web/people.js';
import { html } from '../src/web/html.js';
import { DAY, HOUR, IG_A, PASSWORD, sleep, startTern } from './support.js';

const OWNER = 'owner@example.test';
const MEMBER = 'member@example.test';
const NEW = 'new@example.test';
const NEW_PASSWORD = 'a long enough one';

async function open(o: Parameters<typeof startTern>[0] = {}, deliver?: () => Promise<void> | undefined) {
  const mails: Array<Letter & { to: string }> = [];
  const mail = {
    async send(to: string, letter: Letter) {
      await deliver?.();
      mails.push({ to, ...letter });
    },
  };
  const t = await startTern({ mail, ...o });
  const { db } = t.ctx;
  const owner = await t.login();
  const people = (ws = t.a) => `/app/w/${ws}/people`;
  const get = (path: string, cookie = '', headers: Record<string, string> = {}) => fetch(`${t.base}${path}`, { headers: { cookie, ...headers }, redirect: 'manual' });
  /** Sends a form as the page at `from` would. */
  const act = async (path: string, body: Record<string, string> = {}, cookie = owner, from = '/account') => t.post(path, { _csrf: (await t.open(from, cookie))._csrf, ...body }, cookie);
  const invite = (email = NEW, role = 'member', cookie = owner, ws = t.a) => act(`${people(ws)}/invitations`, { email, role }, cookie);
  /** Invites somebody and gives the address in the email, without the server's name. */
  const link = async (email = NEW, role = 'member') => {
    expect((await invite(email, role)).headers.get('location')).toBe(`${people()}?msg=invited`);
    expect(mails.at(-1)!.to).toBe(email);
    const { href } = mails.at(-1)!.button!;
    expect(href.startsWith(`${t.base}/invitation?token=inv_`)).toBe(true);
    return href.slice(t.base.length);
  };
  const members = (ws = t.a) => listMembers(db, ws).map((m) => `${m.email} ${m.role}`).sort();
  const events = (like = 'member.%') => db.all<{ action: string; user_id: string; detail: string }>('SELECT action, user_id, detail FROM audit_log WHERE action LIKE ? ORDER BY id', like);
  return { ...t, db, mails, ownerCookie: owner, people, get, act, invite, link, members, events };
}

const where = (r: Response) => [r.status, r.headers.get('location')];
const alertIn = async (r: Response) => [r.status, /role="alert">([^<]+)/.exec(await r.text())?.[1]];
const sessionOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => /^tern_session=./.test(c)) ?? '';

describe('inviting', () => {
  it('tells strangers where to report misuse, if there is an address for it', async () => {
    const t = await open({ extensions: [{ name: 'desk', contacts: { support: 'help@example.test', abuse: 'abuse@example.test' } }] });
    for (const lang of ['en', 'de', 'pl']) await t.invite(`${lang}@example.test`, 'member', `${t.ownerCookie}; tern_lang=${lang}`);
    expect(t.mails.map((m) => [m.lang, m.after!.join().includes(' abuse@example.test'), m.after!.join().includes('help@')])).toEqual([['en', true, false], ['de', true, false], ['pl', true, false]]);
    const without = await open();
    await without.invite();
    expect(without.mails[0]!.after).toEqual(['The link works for 7 days, and only for this email address. If you do not know the sender, ignore this email.']);
  });

  it('leads somebody new from the email into the workspace', async () => {
    const t = await open();
    const path = await t.link();
    expect(t.mails[0]).toMatchObject({ to: NEW, lang: 'en', subject: 'You are invited to a workspace on Tern', button: { label: 'View invitation' } });
    expect(t.mails[0]!.paragraphs).toEqual([`${OWNER} invites you to the workspace "Brand A" on Tern. That is where you plan social media posts together.`]);
    expect(t.members()).toEqual([`${MEMBER} member`, `${OWNER} owner`]);

    const list = (await t.open(t.people(), t.ownerCookie)).html;
    expect(list).toMatch(/Open invitations[^]*new@example\.test[^]*member, the link works until/);
    const page = await (await t.get(path)).text();
    expect(page).toMatch(/You are invited[^]*owner@example\.test[^]*Brand A[^]*Role: member[^]*value="new@example\.test"[^]*Create account and join/);

    const joined = await t.post(path, { password: NEW_PASSWORD });
    expect(where(joined)).toEqual([303, `/app/w/${t.a}?msg=joined`]);
    const home = await (await t.get(`/app/w/${t.a}?msg=joined`, sessionOf(joined))).text();
    expect(home).toContain('You are in. Welcome to the workspace.');
    expect(t.members()).toEqual([`${MEMBER} member`, `${NEW} member`, `${OWNER} owner`]);
    expect(t.members(t.b)).toEqual([`${OWNER} owner`]);
    expect((await t.post('/login', { email: NEW, password: NEW_PASSWORD })).status).toBe(303);

    // The link is used up: it only leads to the workspace now, where one has to sign in.
    expect(where(await t.get(path))).toEqual([303, `/app/w/${t.a}`]);
    expect(where(await t.get(`/app/w/${t.a}`))).toEqual([303, `/login?next=%2Fapp%2Fw%2F${t.a}`]);
    expect((await t.open(t.people(), t.ownerCookie)).html).not.toContain('Open invitations');
    const user = t.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', NEW)!.id;
    expect(t.events().map((e) => [e.action, e.user_id])).toEqual([['member.invite', t.owner.id], ['member.join', user]]);
    expect(JSON.parse(t.events('member.join')[0]!.detail)).toEqual({ invitationId: expect.any(String), role: 'member', newAccount: true });
    // The log says nothing about addresses.
    expect(JSON.stringify(t.events())).not.toContain('example.test');
  });

  it('writes to a new person in the language of the page where they joined', async () => {
    const t = await open();
    await fetch(`${t.base}${await t.link()}`, { method: 'POST', body: new URLSearchParams({ password: NEW_PASSWORD }), headers: { 'accept-language': 'pl' }, redirect: 'manual' });
    expect(languageOf(t.ctx, t.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', NEW)!.id)).toBe('pl');
  });

  it('lets somebody with an account sign in and agree first', async () => {
    const t = await open();
    const other = await createUser(t.db, NEW, PASSWORD);
    const path = await t.link(NEW, 'owner');
    const page = await (await t.get(path)).text();
    expect(page).toMatch(/You already have an account[^]*action="\/login"[^]*Sign in to join/);
    expect(page).not.toContain('type="password"');
    // Without signing in, nothing sets a password or lets anyone in.
    const tried = await t.post(path, { password: NEW_PASSWORD });
    expect([tried.status, sessionOf(tried)]).toEqual([200, '']);
    expect((await t.post('/login', { email: NEW, password: NEW_PASSWORD })).status).toBe(401);
    const next = /name="next" value="([^"]+)"/.exec(page)![1]!.replaceAll('&amp;', '&');
    expect(next).toBe(path);
    const signedIn = await t.post('/login', { email: NEW, password: PASSWORD, next });
    expect(signedIn.headers.get('location')).toBe(path);

    const cookie = sessionOf(signedIn);
    expect((await t.open(path, cookie)).html).toContain('Join workspace');
    // Looking is not agreeing, and neither is a form from somewhere else.
    expect(getRole(t.db, t.a, other.id)).toBeUndefined();
    expect((await t.post(path, {}, cookie)).status).toBe(403);
    expect(getRole(t.db, t.a, other.id)).toBeUndefined();
    expect(where(await t.act(path, {}, cookie))).toEqual([303, `/app/w/${t.a}?msg=joined`]);
    expect(getRole(t.db, t.a, other.id)).toBe('owner');
    expect(t.events('member.join')[0]!.detail).not.toContain('newAccount');
    expect(where(await t.act(path, {}, cookie))).toEqual([303, `/app/w/${t.a}`]);
  });

  it('works only for the invited address', async () => {
    const t = await open();
    const path = await t.link();
    const member = await t.login(MEMBER);
    setMembership(t.db, t.b, t.member.id, 'member');
    removeMembership(t.db, t.a, t.member.id);
    const { html: page } = await t.open(path, member);
    expect(page).toMatch(/This invitation is for[^]*new@example\.test[^]*signed in as[^]*member@example\.test[^]*Sign out and continue/);
    expect(page).not.toContain('Join workspace');
    expect((await t.act(path, {}, member)).status).toBe(403);
    expect(getRole(t.db, t.a, t.member.id)).toBeUndefined();
    // Signing out leads back to the invitation, and never to another site.
    expect((await t.act('/logout', { next: path }, member)).headers.get('location')).toBe(path);
    expect((await t.act('/logout', { next: 'https://evil.test' }, await t.login(MEMBER))).headers.get('location')).toBe('/login');
    expect((await t.act('/logout', {}, await t.login(MEMBER))).headers.get('location')).toBe('/login');
  });

  it('is for owners only', async () => {
    const t = await open();
    const member = await t.login(MEMBER);
    for (const [path, body] of [['/invitations', { email: NEW, role: 'owner' }], [`/${t.owner.id}/role`, { role: 'member' }], [`/${t.owner.id}/remove`, {}], [`/${t.member.id}/role`, { role: 'owner' }]] as const) {
      expect((await t.act(t.people() + path, body, member)).status, path).toBe(403);
      // Not even whether there is such a workspace.
      expect((await t.act(t.people(t.b) + path, body, member)).status, path).toBe(404);
      expect((await t.post(t.people() + path, body, t.ownerCookie)).status, path).toBe(403);
      expect(where(await t.post(t.people() + path, body))[1], path).toMatch(/^\/login/);
    }
    await t.link();
    const [i] = listInvitations(t.db, t.a);
    for (const action of ['send', 'withdraw']) {
      expect((await t.act(`${t.people()}/invitations/${i!.id}/${action}`, {}, member)).status).toBe(403);
      // Nor through another workspace of one's own.
      setMembership(t.db, t.b, t.member.id, 'owner');
      await t.act(`${t.people(t.b)}/invitations/${i!.id}/${action}`, {}, member);
      removeMembership(t.db, t.b, t.member.id);
    }
    expect(t.mails).toHaveLength(1);
    expect(listInvitations(t.db, t.a)).toHaveLength(1);
    expect(t.members()).toEqual([`${MEMBER} member`, `${OWNER} owner`]);
    const page = (await t.open(t.people(), member)).html;
    expect(page).toContain(OWNER);
    for (const hidden of [NEW, 'Invite someone', 'Open invitations', `/people/${t.owner.id}`]) expect(page, hidden).not.toContain(hidden);
    expect((await t.get(`${t.people()}/${t.owner.id}`, member)).status).toBe(403);
    expect((await t.get(t.people(t.b), member)).status).toBe(404);
  });

  it('never shows the link to the owner', async () => {
    const t = await open();
    const path = await t.link();
    const signature = path.split('.')[1]!;
    expect(signature.length).toBeGreaterThan(20);
    for (const page of [t.people(), `/app/w/${t.a}`, '/account']) expect((await t.open(page, t.ownerCookie)).html).not.toContain(signature);
    expect(JSON.stringify(t.db.all('SELECT * FROM invitations'))).not.toContain(signature);
    expect(JSON.stringify(t.events())).not.toContain(signature);
  });

  it('refuses links that are made up, changed, old or withdrawn', async () => {
    const t = await open();
    const path = await t.link();
    const [id, signature] = path.split('token=')[1]!.split('.') as [string, string];
    const stranger = await open();
    const refused = async (token: string, why: string) => {
      const url = `/invitation?token=${encodeURIComponent(token)}`;
      expect([why, (await t.get(url)).status]).toEqual([why, 410]);
      expect([why, (await t.post(url, { password: NEW_PASSWORD })).status]).toEqual([why, 410]);
    };
    await refused('', 'nothing');
    await refused(id, 'no signature');
    await refused(`${id}.`, 'empty signature');
    await refused(`${id}.${signature.slice(0, -2)}AA`, 'changed signature');
    await refused(`${id}.${signature}.x`, 'more');
    await refused(invitationToken(stranger.ctx, { id, email: NEW }), 'another server');
    await refused(invitationToken(t.ctx, { id, email: 'evil@example.test' }), 'another address');
    await t.link('second@example.test');
    const second = listInvitations(t.db, t.a).find((i) => i.email.startsWith('second'))!;
    await refused(`${second.id}.${signature}`, 'another invitation');
    expect((await t.get(`/invitation?token=${id}.${signature}&token=x`)).status).toBe(410);

    t.db.run('UPDATE invitations SET expires_at = ? WHERE id = ?', Date.now() - 1, id);
    await refused(`${id}.${signature}`, 'old');
    t.db.run('UPDATE invitations SET expires_at = ? WHERE id = ?', Date.now() + HOUR, id);
    expect((await t.get(path)).status).toBe(200);
    expect(where(await t.act(`${t.people()}/invitations/${id}/withdraw`))).toEqual([303, `${t.people()}?msg=invite_withdrawn`]);
    await refused(`${id}.${signature}`, 'withdrawn');
    // A new invitation doesn't bring the withdrawn link back.
    await t.link();
    await refused(`${id}.${signature}`, 'withdrawn, then invited again');
    expect(t.db.get('SELECT 1 FROM users WHERE email = ?', NEW)).toBeUndefined();
  });

  it('counts only while the person who sent it is an owner', async () => {
    const t = await open();
    setMembership(t.db, t.a, t.member.id, 'owner');
    const member = await t.login(MEMBER);
    await t.invite('friend@example.test', 'owner', member);
    const path = t.mails.at(-1)!.button!.href.slice(t.base.length);
    expect((await t.get(path)).status).toBe(200);
    expect(where(await t.act(`${t.people()}/${t.member.id}/remove`))).toEqual([303, `${t.people()}?msg=person_removed`]);
    // Nobody who was thrown out comes back through an invitation they sent before.
    expect((await t.get(path)).status).toBe(410);
    expect((await t.post(path, { password: NEW_PASSWORD })).status).toBe(410);
    expect(listInvitations(t.db, t.a)).toEqual([]);
    setMembership(t.db, t.a, t.member.id, 'member');
    expect((await t.get(path)).status).toBe(410);
  });

  it('can be renewed, with the same link and another role', async () => {
    const t = await open();
    const path = await t.link();
    t.db.run('UPDATE invitations SET expires_at = ?', Date.now() + HOUR);
    expect(await t.link(NEW, 'owner')).toBe(path);
    const [i, ...more] = listInvitations(t.db, t.a);
    expect(more).toEqual([]);
    expect([i!.role, i!.expiresAt > Date.now() + 6 * DAY]).toEqual(['owner', true]);
    await t.act(`${t.people()}/invitations/${i!.id}/send`);
    expect(t.mails.map((m) => m.button!.href)).toEqual(Array(3).fill(t.base + path));
    await t.post(path, { password: NEW_PASSWORD });
    expect(t.members()).toContain(`${NEW} owner`);
    // Somebody who was removed needs a new link.
    const id = t.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', NEW)!.id;
    await t.act(`${t.people()}/${id}/remove`);
    const cookie = sessionOf(await t.post('/login', { email: NEW, password: NEW_PASSWORD }));
    expect(where(await t.act(path, {}, cookie))).toEqual([303, `/app/w/${t.a}`]);
    expect(getRole(t.db, t.a, id)).toBeUndefined();
    const again = await t.act(`${t.people()}/invitations`, { email: NEW, role: 'member' });
    expect([again.status, getRole(t.db, t.a, id)]).toEqual([429, undefined]);
    const b = await open();
    const first = await b.link();
    await b.post(first, { password: NEW_PASSWORD });
    const joined = b.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', NEW)!.id;
    await b.act(`${b.people()}/${joined}/remove`);
    expect(await b.link()).not.toBe(first);
    expect((await b.get(first)).status).toBe(410);
  });

  it('lets somebody in only once, even if two requests overlap', async () => {
    const t = await open();
    const other = await createUser(t.db, NEW, PASSWORD);
    const seen = invitationOf(t.ctx, (await t.link()).split('token=')[1])!;
    acceptInvitation(t.db, seen, other.id);
    expect(getRole(t.db, t.a, other.id)).toBe('member');
    removeMembership(t.db, t.a, other.id);
    // The second request still has what it read before the first one was done.
    acceptInvitation(t.db, seen, other.id);
    expect(getRole(t.db, t.a, other.id)).toBeUndefined();
    expect(t.events('member.join')).toHaveLength(1);
  });

  it('never makes an owner a member', async () => {
    const t = await open();
    const other = await createUser(t.db, NEW, PASSWORD);
    const path = await t.link();
    setMembership(t.db, t.a, other.id, 'owner');
    await t.act(path, {}, sessionOf(await t.post('/login', { email: NEW, password: PASSWORD })));
    expect(getRole(t.db, t.a, other.id)).toBe('owner');
  });

  it('checks the address and the password', async () => {
    const t = await open();
    for (const email of ['', 'x', 'x@y', 'a@b.test, c@d.test', 'a@b.test\r\nBcc: c@d.test', 'аdmin@example.test', '<a@b.test>', `${'x'.repeat(250)}@b.test`]) {
      expect(await alertIn(await t.invite(email)), email).toEqual([422, 'Enter a complete email address, such as name@example.com.']);
    }
    expect(await alertIn(await t.invite(' Member@Example.test '))).toEqual([422, 'This person is already in the workspace.']);
    expect(t.mails).toEqual([]);
    // Whatever else is sent as a role counts as a member.
    await t.invite(' New@Example.test ', 'admin');
    expect(listInvitations(t.db, t.a)).toMatchObject([{ email: NEW, role: 'member' }]);
    const path = t.mails[0]!.button!.href.slice(t.base.length);
    expect(await alertIn(await t.post(path, { password: 'short' }))).toEqual([422, 'The password needs at least 10 characters.']);
    expect(await alertIn(await t.post(path, { password: 'x'.repeat(201) }))).toEqual([422, 'The password can have at most 200 characters.']);
    const foreign = await fetch(t.base + path, { method: 'POST', body: new URLSearchParams({ password: NEW_PASSWORD }), headers: { origin: 'https://evil.test' }, redirect: 'manual' });
    expect(foreign.status).toBe(403);
    expect(t.db.get('SELECT 1 FROM users WHERE email = ?', NEW)).toBeUndefined();
  });

  it('gives the same answer with and without an account', async () => {
    const t = await open();
    await createUser(t.db, 'known@example.test', PASSWORD);
    const seen = async (email: string) => [where(await t.invite(email)), t.mails.at(-1)!.paragraphs, (await t.open(t.people(), t.ownerCookie)).html.includes('not sent')];
    expect(await seen('known@example.test')).toEqual(await seen('nobody@example.test'));
  });

  it('has limits for one address, one person and all together', async () => {
    const t = await open();
    const status = async (email: string, cookie?: string) => (await t.invite(email, 'member', cookie)).status;
    expect([await status(NEW), await status(NEW), await status(NEW), await status(NEW)]).toEqual([303, 303, 303, 429]);
    // Three of the first four, and the refused one, count for the person.
    for (let i = 0; i < 26; i++) expect(await status(`p${i}@example.test`), `${i}`).toBe(303);
    expect(await alertIn(await t.invite('p26@example.test'))).toEqual([429, 'Too many invitations. Try again later.']);
    const [i] = listInvitations(t.db, t.a);
    expect((await t.act(`${t.people()}/invitations/${i!.id}/send`)).status).toBe(429);
    setMembership(t.db, t.a, t.member.id, 'owner');
    expect(await status('p27@example.test', await t.login(MEMBER))).toBe(303);
    expect(t.mails).toHaveLength(30);
    // Many accounts together cannot use Tern to flood the world either.
    for (let person = 0; person < 3; person++) {
      const { id, email } = await createUser(t.db, `owner${person}@example.test`, PASSWORD);
      setMembership(t.db, t.a, id, 'owner');
      const cookie = await t.login(email);
      for (let i = 0; i < 25; i++) await t.invite(`q${person}-${i}@example.test`, 'member', cookie);
    }
    expect(t.mails).toHaveLength(100);
  }, 20_000);

  it('says so when the email could not be sent, also later', async () => {
    let result: Promise<void> | undefined = Promise.reject(new Error('550 no such mailbox'));
    result.catch(() => undefined);
    const errors: string[] = [];
    const log = { debug() {}, info() {}, warn() {}, error: (m: string, extra?: unknown) => void errors.push(`${m} ${JSON.stringify(extra)}`) };
    const t = await open({ log }, () => result);
    const list = async () => (await t.open(t.people(), t.ownerCookie)).html;
    expect(where(await t.invite())).toEqual([303, `${t.people()}?msg=invite_failed`]);
    expect(await list()).toContain('email not sent');
    expect(errors).toEqual([expect.stringMatching(/^invitation not sent .*550/)]);

    // A slow mail server keeps nobody waiting.
    let fail = (_: Error) => {};
    result = new Promise<void>((_, reject) => (fail = reject));
    const [i] = listInvitations(t.db, t.a);
    const started = Date.now();
    expect(where(await t.act(`${t.people()}/invitations/${i!.id}/send`))).toEqual([303, `${t.people()}?msg=invited`]);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await list()).not.toContain('email not sent');
    fail(new Error('Timeout'));
    await sleep(20);
    expect(await list()).toContain('email not sent');
  }, 10_000);

  it('ends well after a double click', async () => {
    const t = await open();
    const path = await t.link();
    const both = await Promise.all([t.post(path, { password: NEW_PASSWORD }), t.post(path, { password: NEW_PASSWORD })]);
    const later = await t.post(path, { password: NEW_PASSWORD });
    for (const r of [...both, later]) {
      expect(where(r)).toEqual([303, `/app/w/${t.a}?msg=joined`]);
      expect((await t.get(`/app/w/${t.a}`, sessionOf(r))).status).toBe(200);
    }
    expect(t.db.all('SELECT 1 FROM users WHERE email = ?', NEW)).toHaveLength(1);
    expect(t.events('member.join')).toHaveLength(1);
  });

  it('creates no account if the invitation is withdrawn at that moment', async () => {
    const t = await open();
    const path = await t.link();
    const joining = t.post(path, { password: NEW_PASSWORD });
    // The password takes a while to be made safe.
    for (let i = 0; i < 200 && t.db.get('SELECT 1 FROM invitations'); i++) {
      await sleep(5);
      t.db.run('DELETE FROM invitations');
    }
    expect((await joining).status).toBe(410);
    expect(t.db.get('SELECT 1 FROM users WHERE email = ?', NEW)).toBeUndefined();
  });

  it('puts nothing into emails that could pass for a message of its own', async () => {
    expect(['Brand A', 'St. Moritz Café & Söhne', '  Two\n lines '].map(nameForEmail)).toEqual(['Brand A', 'St. Moritz Café & Söhne', 'Two lines']);
    for (const name of ['Win at evil.com', 'https://evil', 'WWW evil', 'evil@example', 'evil/now', 'Prize: call', 'x'.repeat(61)]) expect(nameForEmail(name), name).toBeNull();
    const t = await open();
    t.db.run("UPDATE workspaces SET name = 'Free money at evil.com' WHERE id = ?", t.a);
    const path = await t.link();
    expect(JSON.stringify(t.mails)).not.toContain('evil');
    expect(t.mails[0]!.paragraphs[0]).toBe(`${OWNER} invites you to a workspace on Tern. That is where you plan social media posts together.`);
    t.db.run("UPDATE workspaces SET name = '<b>Bold</b>' WHERE id = ?", t.a);
    const page = await (await t.get(path)).text();
    expect(page).toContain('&lt;b&gt;Bold&lt;/b&gt;');
    expect(page).not.toContain('<b>Bold');
  });

  it('needs a mail server', async () => {
    const t = await open({ mail: undefined });
    const page = (await t.open(t.people(), t.ownerCookie)).html;
    expect(page).toContain('npm run cli -- workspace:member');
    expect(page).not.toContain('type="email"');
    expect((await t.invite()).status).toBe(404);
    expect(where(await t.act(`${t.people()}/${t.member.id}/role`, { role: 'owner' }))).toEqual([303, `${t.people()}?msg=role_changed`]);
  });

  it('shows what an extension wants people to agree to, but only when they create an account', async () => {
    const t = await open({ extensions: [{ name: 'shop', signUpNote: (lang) => html`<p>Terms in ${lang}</p>` }] });
    expect(await (await t.get(await t.link(), '', { 'accept-language': 'de' })).text()).toContain('<p>Terms in de</p>');
    await createUser(t.db, 'known@example.test', PASSWORD);
    expect(await (await t.get(await t.link('known@example.test'))).text()).not.toContain('Terms in');
  });

  it('is forgotten when it has run out, and when the account is deleted', async () => {
    const t = await open();
    await t.link('late@example.test');
    t.db.run('UPDATE invitations SET expires_at = ?', Date.now() - 1);
    await t.tern.scheduler.tick();
    expect(t.db.all('SELECT * FROM invitations')).toEqual([]);
    const path = await t.link();
    const cookie = sessionOf(await t.post(path, { password: NEW_PASSWORD }));
    const { html: page, _csrf } = await t.open('/account/delete', cookie);
    await t.post('/account/delete', { _csrf, seen: /name="seen" value="([^"]+)"/.exec(page)![1]!, password: NEW_PASSWORD }, cookie);
    expect(t.db.all('SELECT * FROM invitations')).toEqual([]);
    expect((await t.get(path)).status).toBe(410);
  });
});

describe('managing people', () => {
  it('changes roles, but always leaves an owner', async () => {
    const t = await open();
    const page = async (id: string) => (await t.open(`${t.people()}/${id}`, t.ownerCookie)).html;
    // The only owner can neither step down nor leave.
    expect(await page(t.owner.id)).toContain('A workspace needs at least one owner.');
    expect(await page(t.owner.id)).not.toContain('type="submit">Leave');
    expect((await t.act(`${t.people()}/${t.owner.id}/role`, { role: 'member' })).status).toBe(409);
    expect((await t.act(`${t.people()}/${t.owner.id}/remove`)).status).toBe(409);
    expect(t.members()).toEqual([`${MEMBER} member`, `${OWNER} owner`]);

    expect(await page(t.member.id)).toMatch(/Role: member[^]*Make owner[^]*Remove from the workspace/);
    expect(where(await t.act(`${t.people()}/${t.member.id}/role`, { role: 'owner' }))).toEqual([303, `${t.people()}?msg=role_changed`]);
    expect(t.members()).toEqual([`${MEMBER} owner`, `${OWNER} owner`]);
    expect(await page(t.owner.id)).toMatch(/Give up ownership[^]*Leave workspace/);
    await t.act(`${t.people()}/${t.owner.id}/role`, { role: 'member' });
    expect(t.members()).toEqual([`${MEMBER} owner`, `${OWNER} member`]);
    // From then on, it takes the other one.
    expect((await t.act(`${t.people()}/${t.owner.id}/role`, { role: 'owner' })).status).toBe(403);
    expect(t.events().map((e) => [e.action, e.user_id, JSON.parse(e.detail)])).toEqual([
      ['member.role', t.owner.id, { userId: t.member.id, role: 'owner' }],
      ['member.role', t.owner.id, { userId: t.owner.id, role: 'member' }],
    ]);
  });

  it('takes away all access at once, but keeps what the person added', async () => {
    const t = await open();
    setMembership(t.db, t.b, t.member.id, 'member');
    const member = await t.login(MEMBER);
    const post = await t.plan((await t.image()).id);
    t.db.run('UPDATE plans SET created_by = ? WHERE id = ?', t.member.id, post);
    t.db.run('UPDATE meta_connections SET connected_by = ? WHERE id = ?', t.member.id, `conn_${IG_A}`);
    const token = (name: string, ws: string, all = 0) =>
      t.db.run(
        "INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, all_workspaces, scopes, resource, family_id, created_at, expires_at) VALUES (?, 'refresh', 'c', ?, ?, ?, '', '', ?, 1, ?)",
        name, t.member.id, ws, all, name, Date.now() + DAY,
      );
    token('here', t.a);
    token('there', t.b, 1);
    const everywhere = await t.tools(t.member.id, true);
    const names = async () => (await everywhere('tern_list_workspaces')).workspaces.map((w: { name: string }) => w.name);
    expect(await names()).toEqual(['Brand A', 'Brand B']);

    expect((await t.open(`${t.people()}/${t.member.id}`, t.ownerCookie)).html).toContain('The logins that they made stay connected: Instagram.');
    expect(where(await t.act(`${t.people()}/${t.member.id}/remove`))).toEqual([303, `${t.people()}?msg=person_removed`]);
    expect((await t.get(`/app/w/${t.a}`, member)).status).toBe(404);
    expect((await t.get(`/app/plans/${post}`, member)).status).toBe(404);
    expect((await t.get(`/app/w/${t.b}`, member)).status).toBe(200);
    expect(await names()).toEqual(['Brand B']);
    expect(t.db.all('SELECT token_hash FROM oauth_tokens WHERE revoked_at IS NOT NULL')).toEqual([{ token_hash: 'here' }]);
    expect(t.status(post)).toBe('approved');
    expect(t.db.all('SELECT id FROM meta_connections')).toHaveLength(3);
    expect((await t.get(`${t.people()}/${t.member.id}`, t.ownerCookie)).status).toBe(404);
    expect((await t.act(`${t.people()}/${t.member.id}/remove`)).status).toBe(404);
    expect(t.events().map((e) => [e.action, e.user_id, e.detail])).toEqual([['member.remove', t.owner.id, JSON.stringify({ userId: t.member.id })]]);
  });

  it('lets people leave with their own logins', async () => {
    const t = await open();
    setMembership(t.db, t.a, t.member.id, 'owner');
    const member = await t.login(MEMBER);
    t.db.run('UPDATE meta_connections SET connected_by = ? WHERE id IN (?, ?)', t.member.id, `conn_${IG_A}`, 'conn_202');
    t.db.run("INSERT INTO connections (id, workspace_id, network, external_id, token_enc, connected_by, created_at, updated_at) VALUES ('mine', ?, 'youtube', '1', 'x', ?, 1, 1), ('other', ?, 'ga4', '1', 'x', ?, 1, 1)", t.a, t.member.id, t.a, t.owner.id);
    const url = `${t.people()}/${t.member.id}`;
    expect((await t.open(url, member)).html).toMatch(/Your logins are removed: Instagram, YouTube\./);
    const post = await t.plan((await t.image()).id);
    t.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", post);
    expect(await alertIn(await t.act(`${url}/remove`, {}, member))).toEqual([409, 'A post is being published right now. Try again in a few minutes.']);
    expect(t.members()).toContain(`${MEMBER} owner`);
    t.db.run("UPDATE plans SET status = 'published' WHERE id = ?", post);
    expect(where(await t.act(`${url}/remove`, {}, member))).toEqual([303, '/app?all=1&msg=left']);
    expect((await t.open('/app?all=1&msg=left', member)).html).toMatch(/You have left the workspace[^]*Create one, or ask an owner/);
    expect(t.db.all('SELECT id FROM meta_connections ORDER BY id')).toEqual([{ id: 'conn_102' }, { id: 'conn_202' }]);
    expect(t.db.all('SELECT id FROM connections')).toEqual([{ id: 'other' }]);
    expect(t.events().map((e) => [e.action, e.user_id])).toEqual([['member.leave', t.member.id]]);
  });

  it('shows members how to leave, and who the others are', async () => {
    const t = await open();
    const member = await t.login(MEMBER);
    expect((await t.open(`/app/w/${t.a}`, member)).html).toContain(`href="${t.people()}/${t.member.id}">Leave workspace`);
    const { html: page } = await t.open(`${t.people()}/${t.member.id}`, member);
    expect(page).toContain('You lose access at once');
    expect(page).not.toContain('Make owner');
    expect((await t.open(`/app/w/${t.a}`, t.ownerCookie)).html).toContain(`href="${t.people()}">Invite and manage`);
  });
});

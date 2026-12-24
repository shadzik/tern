/** Emails about what happens while nobody is looking. */
import { describe, expect, it } from 'vitest';
import type { Extension } from '../src/extension.js';
import { letterHtml, letterText, type Letter } from '../src/mail.js';
import { getNetworkConnection, markNetworkConnection, saveConnection } from '../src/networks/store.js';
import type { LoginId } from '../src/networks/types.js';
import { chooseEmails } from '../src/notices.js';
import { createUser, removeMembership, setAutoApprove, setMembership } from '../src/repo.js';
import { DAY, HOUR, IG_A, PASSWORD, startTern } from './support.js';

const [OWNER, MEMBER] = ['owner@example.test', 'member@example.test'];
const MINUTE = 60_000;

async function open(o: { mail?: false; extensions?: Extension[] } = {}) {
  const sent: Array<Letter & { to: string }> = [];
  const lines: string[] = [];
  const server = { answer: undefined as (() => Promise<void>) | undefined };
  const mail = { send: async (to: string, letter: Letter) => { await server.answer?.(); sent.push({ to, ...letter }); } };
  const log = { debug() {}, info() {}, warn() {}, error: (m: string) => void lines.push(m) };
  const t = await startTern({ log, env: { SCHEDULER_INTERVAL_MS: '60000' }, ...(o.mail === false ? { extensions: [{ name: 'ears', onEvent() {} }] } : { mail, extensions: o.extensions }) });
  const { db, notices } = t.ctx;
  const { plans } = t.tern;
  const media = (await t.image()).id;
  const connect = (network: LoginId, ends: { access?: number; refresh?: number } = {}) =>
    saveConnection(db, t.ctx.keys, {
      workspaceId: t.a, userId: t.owner.id, network,
      tokens: { accessToken: 'at', expiresAt: ends.access ?? null, refreshToken: ends.refresh ? 'rt' : null, refreshExpiresAt: ends.refresh ?? null, scopes: [] },
      found: { account: { id: '1', name: 'Coach' }, channels: [{ id: '1', name: 'Coach' }] },
    });
  return {
    ...t, db, sent, lines, server, connect, plans, media,
    submit: async (summary: string, by = t.owner.id) =>
      (await plans.submit({ workspaceId: t.a, userId: by, clientId: null, provider: 'meta_ig', steps: [{ id: 's', op: 'ig_publish_image', args: { igAccountId: IG_A, mediaId: media, caption: summary } }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'Europe/Berlin', summary, additional: true } as Parameters<typeof plans.submit>[0])).plan.id,
    decide: (id: string, decision: 'approve' | 'reject') => plans.decide(id, t.owner.id, decision, plans.get(id)!.updatedAt),
    waiting: () => db.all<{ user_id: string; kind: string }>('SELECT user_id, kind FROM notices ORDER BY id').map((n) => [n.user_id === t.owner.id ? 'owner' : 'member', n.kind]),
    age: (ms: number, where = '1') => db.run(`UPDATE notices SET created_at = created_at - ? WHERE ${where}`, ms),
    /** As if it had been quiet for long enough, and no email had gone out lately. */
    send: async () => {
      db.run('UPDATE notices SET created_at = created_at - ?', 3 * MINUTE);
      (notices as unknown as { next: Map<string, unknown> }).next.clear();
      await notices.send();
      return sent.splice(0);
    },
  };
}

describe('a post that waits for approval', () => {
  it('is announced to the owners, with a link to it', async () => {
    const t = await open();
    const second = await createUser(t.db, 'second@example.test', PASSWORD);
    setMembership(t.db, t.a, second.id, 'owner');
    const id = await t.submit('  Summer\n sale ');
    expect(t.waiting()).toHaveLength(2);
    const mails = await t.send();
    expect(mails.map((m) => m.to).sort()).toEqual([OWNER, 'second@example.test'].sort());
    expect(mails[0]).toMatchObject({ lang: 'en', subject: 'A post is waiting for your approval', button: { label: 'Take a look', href: `${t.base}/app/plans/${id}` } });
    expect(mails[0]!.paragraphs[0]).toContain('“Brand A”');
    expect(mails[0]!.items).toEqual([{ title: 'Summer sale', text: expect.stringMatching(/^Instagram, .*Europe\/Berlin\)?\.$/) }]);
    expect(mails[0]!.after![0]).toContain(`${t.base}/account`);
    expect([t.waiting(), await t.send()]).toEqual([[], []]);
  });

  it('is one of many in the same email', async () => {
    const t = await open();
    for (let i = 1; i <= 12; i++) await t.submit(i === 12 ? '' : `Post ${i}`);
    // They are still coming in.
    await t.ctx.notices.send();
    expect(t.sent).toEqual([]);
    const [mail, ...more] = await t.send();
    expect(more).toEqual([]);
    expect(mail).toMatchObject({ subject: '12 posts are waiting for your approval', button: { href: `${t.base}/app/w/${t.a}` } });
    expect(mail!.items!.map((i) => i.title)).toEqual([...Array.from({ length: 10 }, (_, i) => `Post ${i + 1}`), 'and 2 more']);
  });

  it('is announced after ten minutes even if there is always a new one, and then not again for half an hour', async () => {
    const t = await open();
    await t.submit('First');
    t.age(11 * MINUTE);
    await t.submit('Second');
    await t.ctx.notices.send();
    expect(t.sent.splice(0).map((m) => m.items!.length)).toEqual([2]);
    await t.submit('Third');
    t.age(29 * MINUTE);
    await t.ctx.notices.send();
    expect([t.sent, t.waiting()]).toEqual([[], [['owner', 'approval']]]);
  });

  it('is not announced if it is settled by then, or needs no approval', async () => {
    const t = await open();
    const [approved, canceled] = [await t.submit('A'), await t.submit('B')];
    t.decide(approved, 'approve');
    t.plans.requestChange({ workspaceId: t.a, userId: t.owner.id, planId: canceled, kind: 'cancel' });
    expect(await t.send()).toEqual([]);
    setAutoApprove(t.db, t.a, true);
    await t.submit('C');
    expect(t.waiting()).toEqual([]);
  });

  it('is announced again when it missed its time, with the reason', async () => {
    const t = await open();
    const id = await t.submit('Late');
    await t.send();
    t.decide(id, 'approve');
    t.db.run('UPDATE plans SET publish_at = 1, approved_at = 1 WHERE id = ?', id);
    await t.tern.scheduler.tick();
    const [mail] = await t.send();
    expect(mail!.items![0]!.text).toContain('Tern could not start it within an hour');
  });

  it('can also be a change that needs an owner', async () => {
    const t = await open();
    const [a, b] = [await t.submit('Moves'), await t.submit('Goes')];
    for (const id of [a, b]) t.decide(id, 'approve');
    await t.send();
    const move = t.plans.requestChange({ workspaceId: t.a, userId: t.member.id, planId: a, kind: 'move', publishAt: '2030-01-02T10:00', timeZone: 'Europe/Berlin' });
    let [mail] = await t.send();
    expect([mail!.to, mail!.button!.href]).toEqual([OWNER, `${t.base}/app/changes/${(move as { changeId: string }).changeId}`]);
    expect(mail!.items![0]!.text).toMatch(/It should be moved to .*2030/);
    t.plans.requestChange({ workspaceId: t.a, userId: t.member.id, planId: b, kind: 'cancel' });
    [mail] = await t.send();
    expect(mail!.items![0]!.text).toContain('It should be canceled.');
  });
});

describe('a post that did not go out', () => {
  it('is announced to the owners and to whoever planned it, in their own language', async () => {
    const t = await open();
    const id = await t.submit('Broken', t.member.id);
    t.decide(id, 'approve');
    await t.send();
    const cookie = await t.login(MEMBER);
    await fetch(`${t.base}/app`, { headers: { cookie, 'accept-language': 'de' } });
    t.meta.state.override = () => new Response(JSON.stringify({ error: { message: 'Bad picture', code: 100 } }), { status: 400 });
    t.db.run('UPDATE plans SET publish_at = ? WHERE id = ?', Date.now() - 1000, id);
    await t.tern.scheduler.tick();
    const mails = await t.send();
    expect(mails.map((m) => [m.to, m.lang, m.subject]).sort()).toEqual([[MEMBER, 'de', 'Ein Beitrag ist nicht erschienen'], [OWNER, 'en', 'A post was not published']]);
    for (const m of mails) expect(m.items![0]!.text).toContain('Bad picture');
    expect(mails[0]!.button!.href).toBe(`${t.base}/app/plans/${id}`);
  });

  it('is not announced to somebody who has the answer in their chat', async () => {
    const t = await open();
    t.meta.state.override = () => new Response(JSON.stringify({ error: { message: 'Bad picture', code: 100 } }), { status: 400 });
    const call = await t.tools(t.owner.id);
    expect((await call('meta_ig_publish_image', { mediaId: t.media, igAccountId: IG_A, caption: 'c', confirm: true })).status).toBe('failed');
    expect(t.waiting()).toEqual([]);
    // It took so long that the chat only got a job id.
    const { id } = t.db.get<{ id: string }>("SELECT id FROM plans WHERE source = 'direct'")!;
    t.db.run('UPDATE plans SET created_at = created_at - 60000 WHERE id = ?', id);
    t.db.audit(t.a, null, 'plan.failed', { planId: id });
    expect(t.waiting()).toEqual([['owner', 'failed']]);
  });

  it('is announced to its author if an owner rejected it', async () => {
    const t = await open();
    const [theirs, own] = [await t.submit('Theirs', t.member.id), await t.submit('Own')];
    await t.send();
    t.decide(theirs, 'reject');
    t.decide(own, 'reject');
    const mails = await t.send();
    expect(mails.map((m) => [m.to, m.subject])).toEqual([[MEMBER, 'Your post was rejected']]);
    expect(mails[0]!.items![0]).toEqual({ title: 'Theirs', text: expect.stringMatching(/^Instagram, .*\.$/) });
  });
});

describe('a login', () => {
  it('that stopped is announced to the owners, unless it works again by then', async () => {
    const t = await open();
    const id = t.connect('youtube');
    const broken = () => {
      markNetworkConnection(t.db, id, 'needs_reconnect', 'the login was revoked or has ended');
      t.db.audit(t.a, null, 'connection.broken', { network: 'youtube', connectionId: id });
    };
    broken();
    const [mail, ...more] = await t.send();
    expect([mail!.to, mail!.subject, mail!.button!.href, more]).toEqual([OWNER, 'YouTube has to be connected again', `${t.base}/app/w/${t.a}`, []]);
    expect(mail!.items![0]).toEqual({ title: 'YouTube: Coach', text: expect.stringMatching(/^The login was revoked or has ended\. If nobody reconnects it by .* Tern has to delete/) });
    broken();
    t.connect('youtube');
    expect(await t.send()).toEqual([]);
    // Instagram's logins are kept in another table.
    t.db.run("UPDATE meta_connections SET status = 'needs_reconnect', fb_user_name = 'Olga', status_detail = 'Session expired' WHERE id = ?", `conn_${IG_A}`);
    t.db.audit(t.a, null, 'connection.broken', { network: 'meta_ig', connectionId: `conn_${IG_A}` });
    expect((await t.send())[0]).toMatchObject({ subject: 'Instagram has to be connected again', items: [{ title: 'Instagram: Olga', text: 'Session expired.' }] });
  });

  it('that ends soon is announced once, a week before', async () => {
    const t = await open();
    const hourly = async () => {
      (t.tern.scheduler as unknown as { lastCleanup: number }).lastCleanup = 0;
      await t.tern.scheduler.tick();
      return t.waiting();
    };
    const linkedin = t.connect('linkedin_pages', { access: Date.now() + 8 * DAY });
    // This one is renewed whenever its access token is over, for as long as the refresh token lasts.
    t.connect('ga4', { access: Date.now() + HOUR, refresh: Date.now() + 90 * DAY });
    t.connect('gsc', { access: Date.now() + HOUR });
    t.db.run("UPDATE connections SET refresh_enc = 'x' WHERE network = 'gsc'");
    expect(await hourly()).toEqual([]);
    const ends = Date.now() + 6.9 * DAY;
    t.db.run('UPDATE connections SET token_expires_at = ? WHERE id = ?', ends, linkedin);
    expect(await hourly()).toEqual([['owner', 'ending']]);
    const [mail] = await t.send();
    expect(mail).toMatchObject({ subject: 'Your LinkedIn Page login ends soon', items: [{ title: 'LinkedIn Page: Coach', text: expect.stringMatching(/^This login ends on .*20\d\d\. Reconnect/) }] });
    expect(await hourly()).toEqual([]);
    // Connected again, it is a new date.
    t.db.run('UPDATE connections SET token_expires_at = ? WHERE id = ?', ends + 1000, linkedin);
    expect(await hourly()).toEqual([['owner', 'ending']]);
    t.db.run('UPDATE connections SET token_expires_at = ? WHERE id = ?', Date.now() + 60 * DAY, linkedin);
    markNetworkConnection(t.db, linkedin, 'needs_reconnect', 'x');
    expect(await t.send()).toEqual([]);
    expect(getNetworkConnection(t.db, linkedin)!.status).toBe('needs_reconnect');
  });

  it('shares one email with other logins', async () => {
    const t = await open();
    for (const n of ['youtube', 'x'] as const) {
      const id = t.connect(n);
      markNetworkConnection(t.db, id, 'needs_reconnect', null);
      t.db.audit(t.a, null, 'connection.broken', { network: n, connectionId: id });
    }
    const mails = await t.send();
    expect(mails.map((m) => [m.subject, m.items!.map((i) => i.title)])).toEqual([['2 logins need your attention', ['YouTube: Coach', 'X: Coach']]]);
  });
});

describe('who gets the emails', () => {
  it('is decided on the account page', async () => {
    const t = await open();
    const cookie = await t.login();
    const { html, _csrf } = await t.open('/account', cookie);
    expect(html).toContain('name="posts" value="1" checked');
    expect(html).toContain('name="logins" value="1" checked');
    expect((await t.post('/account/emails', { _csrf, logins: '1' }, cookie)).headers.get('location')).toBe('/account?msg=saved');
    const after = (await t.open('/account?msg=saved', cookie)).html;
    expect([after.includes('name="posts" value="1" checked'), after.includes('name="logins" value="1" checked'), after.includes('Saved.')]).toEqual([false, true, true]);
    await t.submit('Quiet');
    expect(await t.send()).toEqual([]);
    const id = t.connect('x');
    markNetworkConnection(t.db, id, 'needs_reconnect', null);
    t.db.audit(t.a, null, 'connection.broken', { network: 'x', connectionId: id });
    expect(await t.send()).toHaveLength(1);
    // Everybody decides for themselves.
    expect((await t.open('/account', await t.login(MEMBER))).html).toContain('name="posts" value="1" checked');
    expect((await t.post('/account/emails', { _csrf: 'wrong' }, cookie)).status).toBe(403);
    expect((await fetch(`${t.base}/account/emails`, { method: 'POST', redirect: 'manual' })).status).not.toBe(200);
  });

  it('is checked again before they go out', async () => {
    const t = await open();
    const second = await createUser(t.db, 'second@example.test', PASSWORD);
    setMembership(t.db, t.a, second.id, 'owner');
    await t.submit('X');
    setMembership(t.db, t.a, second.id, 'member');
    expect((await t.send()).map((m) => m.to)).toEqual([OWNER]);
    setMembership(t.db, t.a, second.id, 'owner');
    await t.submit('Y');
    removeMembership(t.db, t.a, second.id);
    expect((await t.send()).map((m) => m.to)).toEqual([OWNER]);
    // Somebody who is no longer in the workspace doesn't hear about their old posts either.
    const id = await t.submit('Z', t.member.id);
    t.db.run("UPDATE plans SET status = 'failed' WHERE id = ?", id);
    t.db.audit(t.a, null, 'plan.failed', { planId: id });
    removeMembership(t.db, t.a, t.member.id);
    expect((await t.send()).map((m) => [m.to, m.subject])).toEqual([[OWNER, 'A post was not published']]);
  });

  it('is also decided by extensions, and a mistake there holds up nobody else', async () => {
    const answer: Record<string, () => boolean> = {};
    const t = await open({ extensions: [{ name: 'blocks', mayEmail: (userId) => answer[userId]?.() ?? true }] });
    const second = await createUser(t.db, 'second@example.test', PASSWORD);
    const third = await createUser(t.db, 'third@example.test', PASSWORD);
    for (const u of [second, third]) setMembership(t.db, t.a, u.id, 'owner');
    answer[second.id] = () => false;
    answer[t.owner.id] = () => {
      throw new Error('oops');
    };
    await t.submit('X');
    expect((await t.send()).map((m) => m.to)).toEqual(['third@example.test']);
    expect(t.lines).toEqual(['email about a workspace not sent, trying again later']);
    // What failed is tried again, what was refused isn't.
    answer[t.owner.id] = answer[second.id] = () => true;
    expect((await t.send()).map((m) => m.to)).toEqual([OWNER]);
  });

  it('is nobody without a mail server', async () => {
    const t = await open({ mail: false });
    await t.submit('X');
    t.connect('linkedin_pages', { access: Date.now() + DAY });
    await t.tern.scheduler.tick();
    expect(t.waiting()).toEqual([]);
    expect((await t.open('/account', await t.login())).html).not.toContain('/account/emails');
  });

  it('is in the download of their data', async () => {
    const t = await open();
    const cookie = await t.login();
    await fetch(`${t.base}/app`, { headers: { cookie, 'accept-language': 'pl' } });
    chooseEmails(t.ctx, t.owner.id, { posts: false, logins: true, report: true });
    const { _csrf } = await t.open('/account', cookie);
    const zip = Buffer.from(await (await t.post('/account/export', { _csrf }, cookie)).arrayBuffer()).toString('latin1');
    expect(zip).toMatch(/"emails": \{\s*"posts": false,\s*"logins": true,\s*"report": true\s*\}/);
  });
});

describe('a mail server that has trouble', () => {
  it('gets the email again later, and Tern stops after a day', async () => {
    const t = await open();
    await t.submit('X');
    t.age(3 * MINUTE);
    t.server.answer = () => Promise.reject(new Error('refused'));
    await t.ctx.notices.send();
    expect([t.lines, t.waiting()]).toEqual([['email about a workspace not sent, trying again later'], [['owner', 'approval']]]);
    // Not at once.
    await t.ctx.notices.send();
    expect(t.lines).toHaveLength(1);
    t.server.answer = undefined;
    expect(await t.send()).toHaveLength(1);
    t.server.answer = () => Promise.reject(new Error('refused'));
    await t.submit('Y');
    t.age(DAY);
    await t.send();
    expect([t.lines.at(-1), t.waiting()]).toEqual(['email about a workspace not sent, giving up', []]);
  });

  it('delays neither posts nor the end of the server, and gets nothing twice', async () => {
    const t = await open();
    let calls = 0;
    let finish = () => {};
    t.server.answer = () => new Promise((resolve) => (calls++, (finish = resolve)));
    await t.submit('X');
    t.age(3 * MINUTE);
    await t.tern.scheduler.tick();
    await t.tern.scheduler.tick();
    expect([calls, t.sent]).toEqual([1, []]);
    finish();
    await expect.poll(t.waiting).toEqual([]);
    await t.submit('Y');
    expect(t.waiting()).toHaveLength(1);
  });

  it('does not keep the server from stopping', async () => {
    const t = await open();
    t.server.answer = () => new Promise(() => {});
    await t.submit('X');
    t.age(3 * MINUTE);
    void t.ctx.notices.send();
    const started = Date.now();
    await t.ctx.notices.stop();
    expect(Date.now() - started).toBeLessThan(6000);
    expect(t.waiting()).toHaveLength(1);
  }, 10_000);
});

it('shows the list in both versions of an email', () => {
  const letter: Letter = { lang: 'en', subject: 'S', paragraphs: ['P'], items: [{ title: '<b>T</b>', text: 'Text' }, { title: 'Only', text: '' }] };
  expect(letterText(letter, 'https://t.example')).toBe('P\n\n- <b>T</b>\n  Text\n\n- Only\n\nTern\nhttps://t.example\n');
  const page = letterHtml(letter, 'https://t.example');
  expect(page).toContain('<strong>&lt;b&gt;T&lt;/b&gt;</strong><br>');
  expect(page).toContain('<strong>Only</strong></div>');
});

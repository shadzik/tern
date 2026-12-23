/** Extensions that have a say in who and what is added to a workspace: logins to networks, and people. */
import { describe, expect, it } from 'vitest';
import type { Extension, NewLogin, NewMember } from '../src/extension.js';
import type { Letter } from '../src/mail.js';
import { invitationOf } from '../src/people.js';
import { listConnections, listMembers, removeMembership, setMembership } from '../src/repo.js';
import { listNetworkConnections } from '../src/networks/store.js';
import { SOURCES, type ProviderId } from '../src/networks/types.js';
import { PlanError } from '../src/plans/common.js';
import { ENV, fakeNetworks } from './mock-networks.js';
import { json, startTern } from './support.js';

const FULL = 'No room for more.';
const VOLL = 'Mehr passt nicht hinein.';
const says = { problem: (text: string, lang: string) => (text === FULL && lang === 'de' ? VOLL : undefined) };

async function start(extension: Partial<Extension>) {
  const net = fakeNetworks();
  const mails: Array<Letter & { to: string }> = [];
  const errors: string[] = [];
  const t = await startTern({
    net: async (url, init) => {
      if (url.hostname !== 'api.github.com') return net.net(url, init);
      state.logins++;
      return json({ id: state.github, login: 'evacodes' });
    },
    env: ENV,
    mail: { send: async (to: string, letter: Letter) => void mails.push({ to, ...letter }) },
    log: { debug() {}, info() {}, warn() {}, error: (m: string) => void errors.push(m) },
    extensions: [{ name: 'limits', ...says, ...extension }],
  });
  const state = { github: 5, facebook: 'fb-new', logins: 0 };
  t.meta.state.override = (call) =>
    call.path === 'oauth/access_token' ? json({ access_token: 'LONG', expires_in: 5_000_000 })
    : call.path === 'debug_token' ? json({ data: { is_valid: true, user_id: state.facebook, scopes: [], expires_at: 0 } })
    : call.path === 'me' ? json({ id: state.facebook, name: 'Eva' })
    : call.path === 'me/accounts' ? json({ data: [{ id: 'p1', name: 'Page', access_token: 'PAGE', instagram_business_account: { id: '303', username: 'third' } }] })
    : undefined;
  const cookie = await t.login();
  const get = (url: string, as = cookie) => fetch(new URL(url, t.base), { redirect: 'manual', headers: { cookie: as } });
  /** Goes to a network's login page and gives the address that leads back. */
  const leave = async (network: ProviderId) => {
    const r = await get(`/app/w/${t.a}/connect/${SOURCES[network]}`);
    if (r.status !== 303) return { status: r.status, html: await r.text(), back: '' };
    const login = new URL(r.headers.get('location')!);
    net.state.challenge = login.searchParams.get('code_challenge') ?? '';
    const back = new URL(login.searchParams.get('redirect_uri')!);
    back.searchParams.set('code', 'good');
    back.searchParams.set('state', login.searchParams.get('state')!);
    return { status: r.status, html: '', back: back.toString() };
  };
  const answer = async (r: Response) => ({ status: r.status, to: r.headers.get('location'), html: await r.text() });
  const connect = async (network: ProviderId) => {
    const { back, ...refused } = await leave(network);
    return back ? answer(await get(back)) : { ...refused, to: null };
  };
  const act = async (path: string, body: Record<string, string>, as = cookie) => answer(await t.post(path, { _csrf: (await t.open('/account', as))._csrf, ...body }, as));
  const invite = (email: string) => act(`/app/w/${t.a}/people/invitations`, { email, role: 'member' });
  const link = () => mails.at(-1)!.button!.href.slice(t.base.length);
  const members = () => listMembers(t.ctx.db, t.a).map((m) => m.email).sort();
  const accounts = () => t.ctx.db.all<{ email: string }>('SELECT email FROM users ORDER BY email').map((u) => u.email);
  return { t, state, errors, mails, cookie, get, leave, connect, answer, act, invite, link, members, accounts };
}

describe('a say in new logins', () => {
  /** Refuses logins while `full`, and writes down what it was asked. */
  const limits = () => {
    const asked: NewLogin[] = [];
    const o = { full: true };
    const beforeConnect = (login: NewLogin) => {
      asked.push(login);
      if (o.full) throw new PlanError('full', FULL);
    };
    return { asked, o, beforeConnect };
  };

  it('refuses a new network before the owner is sent there', async () => {
    const { asked, o, beforeConnect } = limits();
    const s = await start({ beforeConnect });
    for (const network of ['x', 'youtube', 'meta_pages', 'github'] as const) {
      const r = await s.connect(network);
      expect([network, r.status, r.html.includes(FULL), r.html.includes(`href="/app/w/${s.t.a}"`)]).toEqual([network, 403, true, true]);
    }
    expect(asked).toEqual((['x', 'youtube', 'meta_pages', 'github'] as const).map((network) => ({ workspaceId: s.t.a, userId: s.t.owner.id, network })));
    expect((await s.get(`/app/w/${s.t.a}/connect/x`, `${s.cookie}; tern_lang=de`).then(s.answer)).html).toContain(VOLL);
    expect(s.t.ctx.db.all('SELECT * FROM connect_states')).toEqual([]);
    o.full = false;
    expect((await s.connect('x')).to).toBe(`/app/w/${s.t.a}?msg=connected`);
  });

  it('is asked again when the owner comes back, but not about a login that is there already', async () => {
    const { asked, o, beforeConnect } = limits();
    const s = await start({ beforeConnect });
    const { db } = s.t.ctx;
    o.full = false;
    const { back } = await s.leave('x');
    o.full = true;
    const late = await s.answer(await s.get(back));
    expect([late.status, late.html.includes(FULL), listNetworkConnections(db, s.t.a)]).toEqual([403, true, []]);

    o.full = false;
    await s.connect('x');
    expect(listNetworkConnections(db, s.t.a)).toHaveLength(1);
    // Connecting the same account again always works.
    o.full = true;
    asked.length = 0;
    expect((await s.connect('x')).to).toBe(`/app/w/${s.t.a}?msg=connected`);
    expect(asked).toEqual([]);
    // Another account at the same network is a new one. Tern only knows that once the owner comes back.
    db.run("UPDATE connections SET external_id = 'somebody-else'");
    expect((await s.connect('x')).status).toBe(403);
    expect(asked).toHaveLength(1);
    expect(listNetworkConnections(db, s.t.a).map((c) => c.externalId)).toEqual(['somebody-else']);
    // Nor does it matter what other workspaces have.
    db.run('UPDATE connections SET workspace_id = ?', s.t.b);
    expect((await s.connect('x')).status).toBe(403);
  });

  it('goes for Instagram too', async () => {
    const { asked, o, beforeConnect } = limits();
    const s = await start({ beforeConnect });
    const { db } = s.t.ctx;
    const before = listConnections(db, s.t.a).map((c) => c.fbUserId).sort();
    const refused = await s.connect('meta_ig');
    expect([refused.status, refused.html.includes(FULL)]).toEqual([403, true]);
    expect(listConnections(db, s.t.a).map((c) => c.fbUserId).sort()).toEqual(before);
    expect(db.get("SELECT 1 FROM ig_accounts WHERE ig_user_id = '303'")).toBeUndefined();
    expect(asked).toEqual([{ workspaceId: s.t.a, userId: s.t.owner.id, network: 'meta_ig' }]);

    s.state.facebook = before[0]!;
    asked.length = 0;
    expect((await s.connect('meta_ig')).status).toBe(303);
    expect(asked).toEqual([]);
    o.full = false;
    s.state.facebook = 'fb-new';
    expect((await s.connect('meta_ig')).status).toBe(303);
    expect(listConnections(db, s.t.a)).toHaveLength(before.length + 1);
  });

  it('goes for keys too', async () => {
    const { o, beforeConnect } = limits();
    const s = await start({ beforeConnect });
    const at = `/app/w/${s.t.a}/connect/github`;
    const known = () => listNetworkConnections(s.t.ctx.db, s.t.a).map((c) => c.externalId);
    expect(await s.act(at, { token: 'one' })).toMatchObject({ status: 403, html: expect.stringContaining(FULL) });
    // Tern doesn't even try out a key that it wouldn't keep.
    expect(s.state.logins).toBe(0);
    o.full = false;
    expect((await s.act(at, { token: 'one' })).status).toBe(303);
    o.full = true;
    expect((await s.get(at)).status).toBe(200);
    // What is connected elsewhere says nothing about another network.
    expect((await s.leave('x')).status).toBe(403);
    expect((await s.act(at, { token: 'new key, same account' })).status).toBe(303);
    s.state.github = 6;
    expect(await s.act(at, { token: 'other' })).toMatchObject({ status: 403, html: expect.stringContaining(FULL) });
    expect(known()).toEqual(['5']);
  });

  it('lets nothing through if it fails', async () => {
    let calls = 0;
    const s = await start({ beforeConnect: () => { if (++calls > 1) throw new Error('mistake'); } });
    expect((await s.connect('x')).status).toBe(502);
    expect((await s.connect('x')).status).toBe(500);
    expect(listNetworkConnections(s.t.ctx.db, s.t.a)).toEqual([]);
  });
});

describe('a say in new people', () => {
  /** Has room for `places` people, counted when they join. */
  const limits = () => {
    const asked: string[] = [];
    const o = { invite: true, join: true };
    const beforeMember = ({ step }: NewMember) => {
      asked.push(step);
      if (!o[step]) throw new PlanError('full', FULL);
    };
    return { asked, o, beforeMember };
  };

  it('refuses to invite somebody new, and says so in place of the form', async () => {
    const { o, beforeMember } = limits();
    const s = await start({ beforeMember });
    const people = `/app/w/${s.t.a}/people`;
    expect((await s.t.open(people, s.cookie)).html).toContain('name="email"');
    expect((await s.invite('eva@example.test')).to).toBe(`${people}?msg=invited`);
    o.invite = false;
    const page = (await s.t.open(people, s.cookie)).html;
    expect([page.includes(FULL), page.includes('name="email"')]).toEqual([true, false]);
    expect((await s.t.open(people, `${s.cookie}; tern_lang=de`)).html).toContain(VOLL);
    // Members can't invite anybody, so it is no news for them.
    expect((await s.t.open(people, await s.t.login('member@example.test'))).html).not.toContain(FULL);

    const refused = await s.invite('jo@example.test');
    expect([refused.status, refused.html.split(FULL).length - 1]).toEqual([403, 1]);
    expect(s.mails.map((m) => m.to)).toEqual(['eva@example.test']);
    // Whoever is invited already can get the email again.
    expect((await s.invite('eva@example.test')).to).toBe(`${people}?msg=invited`);
    const id = /invitations\/(inv_[^/]+)\/send/.exec(page)![1]!;
    expect((await s.act(`${people}/invitations/${id}/send`, {})).to).toBe(`${people}?msg=invited`);
    expect(s.mails).toHaveLength(3);
  });

  it('is asked again when somebody new opens the link, and when they join', async () => {
    const { asked, o, beforeMember } = limits();
    const s = await start({ beforeMember });
    await s.invite('eva@example.test');
    const link = s.link();
    o.join = false;
    const closed = await s.answer(await s.get(link, ''));
    expect([closed.status, closed.html.includes(FULL), closed.html.includes('name="password"')]).toEqual([403, true, false]);
    const late = await s.answer(await s.t.post(link, { password: 'a long enough one' }));
    expect([late.status, late.html.includes(FULL)]).toEqual([403, true]);
    expect(s.accounts()).toEqual(['member@example.test', 'owner@example.test']);
    o.join = true;
    expect((await s.answer(await s.t.post(link, { password: 'a long enough one' }))).to).toBe(`/app/w/${s.t.a}?msg=joined`);
    expect(s.members()).toContain('eva@example.test');
    expect(asked.filter((a) => a === 'join')).toHaveLength(4);
    // The link only leads to the workspace now.
    o.join = false;
    expect((await s.get(link, '')).status).toBe(303);
  });

  it('leaves no account behind if the last place is taken while it is created', async () => {
    let joins = 0;
    const s = await start({ beforeMember: ({ step }) => { if (step === 'join' && ++joins > 1) throw new PlanError('full', FULL); } });
    await s.invite('eva@example.test');
    const r = await Promise.all([1, 2].map(async () => s.answer(await s.t.post(s.link(), { password: 'a long enough one' }))));
    for (const one of r) expect([one.status, one.html.includes(FULL)]).toEqual([403, true]);
    expect(s.accounts()).toEqual(['member@example.test', 'owner@example.test']);
    expect(invitationOf(s.t.ctx, s.link().split('token=')[1])).toMatchObject({ accepted: false });
    expect(s.errors).toEqual([]);
  });

  it('goes for people with an account too, unless they are in the workspace already', async () => {
    const { o, beforeMember } = limits();
    const s = await start({ beforeMember });
    const { db } = s.t.ctx;
    const { member } = s.t;
    removeMembership(db, s.t.a, member.id);
    await s.invite(member.email);
    const cookie = await s.t.login(member.email);
    o.join = false;
    expect((await s.get(s.link(), cookie)).status).toBe(403);
    const refused = await s.act(s.link(), {}, cookie);
    expect([refused.status, refused.html.includes(FULL), s.members()]).toEqual([403, true, ['owner@example.test']]);
    // Somebody added them by hand in the meantime, so the invitation takes no place.
    setMembership(db, s.t.a, member.id, 'member');
    expect((await s.get(s.link(), cookie)).status).toBe(200);
    expect((await s.act(s.link(), {}, cookie)).to).toBe(`/app/w/${s.t.a}?msg=joined`);
  });

  it('lets nobody through if it fails', async () => {
    let broken = false;
    const s = await start({ beforeMember: () => { if (broken) throw new Error('mistake'); } });
    await s.invite('eva@example.test');
    broken = true;
    expect((await s.invite('jo@example.test')).status).toBe(500);
    expect((await s.t.post(s.link(), { password: 'a long enough one' })).status).toBe(500);
    expect([s.members(), s.accounts(), s.mails.length]).toEqual([['member@example.test', 'owner@example.test'], ['member@example.test', 'owner@example.test'], 1]);
  });
});

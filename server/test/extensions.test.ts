/** What another project can add to Tern, and that Tern stays as it is without it. */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Db,
  PlanError,
  ToolError,
  createContext,
  createWorkspace,
  csrfField,
  currentSession,
  form,
  html,
  loadConfig,
  page,
  requireCsrf,
  requireLogin,
  sameLanguage,
  setMembership,
  speak,
  type AuditEvent,
  type Extension,
  type ToolCall,
} from '../src/lib.js';
import { HOUR, IG_A, IG_A2, PASSWORD, cleanups, json, sleep, startTern, tmpDir } from './support.js';

const metaSays = (code: number) => json({ error: { message: 'Meta said this.', code } }, 400);

/** An extension that writes down what it hears, and the log lines of the server. */
function listener(extra: Partial<Extension> = {}) {
  const events: AuditEvent[] = [];
  const problems: Array<[string, Record<string, unknown> | undefined]> = [];
  const extension: Extension = { name: 'ears', onEvent: (e) => void events.push(e), ...extra };
  const log = { debug() {}, info() {}, warn() {}, error: (m: string, d?: Record<string, unknown>) => void problems.push([m, d]) };
  const heard = async (action: string) => {
    await sleep(0);
    return events.filter((e) => e.action === action);
  };
  return { events, problems, extension, log, heard };
}

describe('without extensions', () => {
  it('adds nothing to the database, the pages or the tools', async () => {
    const t = await startTern();
    expect(t.ctx.db.all("SELECT name FROM sqlite_master WHERE name = 'extension_versions'")).toEqual([]);
    expect(t.ctx.db.onAudit).toBeUndefined();
    expect(t.ctx.extensions.checkTools).toBe(false);
    expect((await t.open('/login', '')).html).toContain('Accounts are created by the server admin');
    const { html: body } = await t.open(`/app/w/${t.a}`, await t.login());
    expect(body).not.toContain('class="menu"');
    expect(body).not.toContain('class="links"');
    expect(body).toContain('<div class="bar">');
  });
});

describe('names', () => {
  it('refuses names that are unusable or taken', () => {
    const cfg = loadConfig({ PUBLIC_BASE_URL: 'http://localhost:1', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), DATA_DIR: tmpDir() });
    const create = (...names: string[]) => {
      const ctx = createContext(cfg, { extensions: names.map((name) => ({ name })) });
      ctx.db.close();
    };
    for (const name of ['', 'My Shop', '1st', 'a-b', "x'"]) expect(() => create(name)).toThrow('Not a usable extension name');
    expect(() => create('cloud', 'cloud')).toThrow('Two extensions have the same name');
    expect(() => create('cloud', 'cloud_2')).not.toThrow();
  });
});

describe('own tables', () => {
  const FIRST = 'CREATE TABLE cloud_accounts (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, plan TEXT NOT NULL);';
  const SECOND = "ALTER TABLE cloud_accounts ADD COLUMN note TEXT NOT NULL DEFAULT 'new';";

  it('counts versions apart from Tern and runs each script once', () => {
    const file = path.join(tmpDir(), 'tern.db');
    const coreVersion = (db: Db) => db.get<{ user_version: number }>('PRAGMA user_version')!.user_version;
    const versions = (db: Db) => db.all('SELECT name, version FROM extension_versions ORDER BY name').map((r) => ({ ...r }));
    const open = (work: (db: Db) => void) => {
      const db = new Db(file);
      try {
        work(db);
      } finally {
        db.close();
      }
    };
    let before = 0;
    open((db) => {
      before = coreVersion(db);
      db.migrateExtension('cloud', [FIRST]);
      db.migrateExtension('other', ['CREATE TABLE other_things (id TEXT);']);
      db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES ('u', 'u@example.test', 'x', 1)");
      db.run("INSERT INTO cloud_accounts (user_id, plan) VALUES ('u', 'trial')");
    });
    // Tern alone still opens the same database.
    open((db) => expect(coreVersion(db)).toBe(before));
    open((db) => {
      db.migrateExtension('cloud', [FIRST, SECOND]);
      db.migrateExtension('cloud', [FIRST, SECOND]);
      expect(versions(db)).toEqual([{ name: 'cloud', version: 2 }, { name: 'other', version: 1 }]);
      expect(coreVersion(db)).toBe(before);
      expect({ ...db.get('SELECT * FROM cloud_accounts') }).toEqual({ user_id: 'u', plan: 'trial', note: 'new' });
      db.run("DELETE FROM users WHERE id = 'u'");
      expect(db.all('SELECT * FROM cloud_accounts')).toEqual([]);
    });
  });

  it('keeps nothing of a script that fails, and runs it again next time', () => {
    const db = new Db(':memory:');
    cleanups.push(() => db.close());
    expect(() => db.migrateExtension('cloud', [FIRST, 'CREATE TABLE cloud_half (id TEXT); CREATE TABLE nonsense'])).toThrow();
    expect(db.all("SELECT name FROM sqlite_master WHERE name LIKE 'cloud%' AND type = 'table'").map((r) => r['name'])).toEqual(['cloud_accounts']);
    db.migrateExtension('cloud', [FIRST, 'CREATE TABLE cloud_half (id TEXT);']);
    expect(db.get<{ version: number }>('SELECT version FROM extension_versions')!.version).toBe(2);
  });
});

describe('own pages', () => {
  const pages: Extension = {
    name: 'cloud',
    signUpUrl: '/signup',
    migrations: ['CREATE TABLE cloud_notes (text TEXT NOT NULL);'],
    menu: ({ user, lang }) => [
      { label: { en: 'Account', de: 'Konto & mehr', pl: 'Konto' }[lang], href: '/account' },
      ...(user.email.startsWith('owner') ? [{ label: 'Admin', href: '/admin' }] : []),
    ],
    web: (r, { ctx }) => {
      const csrf = requireCsrf(ctx);
      r.get('/', (_req, res) => void res.type('text').send('sales page'));
      r.get('/account', requireLogin, (_req, res) => {
        const s = currentSession(res)!;
        page(res, 'Account', html`<h1>Account of ${s.user.email}</h1><form method="post" action="/account">${csrfField(s)}<input name="text"></form>`);
      });
      r.post('/account', form, requireLogin, csrf, (req, res) => {
        ctx.db.run('INSERT INTO cloud_notes (text) VALUES (?)', String(req.body.text));
        res.redirect(303, '/account');
      });
      r.post('/join', form, (_req, res) => page(res, 'Join', html`<h1>Join</h1>`, 422, undefined, 'signin'));
      r.use('/app', (_req, res, next) => (currentSession(res)?.user.email.startsWith('member') ? page(res, 'Suspended', html`<h1>Suspended</h1>`, 403) : next()));
    },
  };

  it('come with sign-in, form protection, language and a link in the header', async () => {
    const t = await startTern({ extensions: [pages] });
    const get = (p: string, headers: Record<string, string> = {}) => fetch(`${t.base}${p}`, { headers, redirect: 'manual' });
    const anonymous = await get('/account');
    expect([anonymous.status, anonymous.headers.get('location')]).toEqual([303, '/login?next=%2Faccount']);

    const cookie = await t.login();
    const own = await t.open('/account', cookie);
    expect(own.html).toContain('Account of owner@example.test');
    expect(own.html).toContain('<nav class="menu" aria-label="Menu"><a href="/account" aria-current="page">Account</a><a href="/admin">Admin</a></nav>');
    expect((await get('/account', { cookie })).headers.get('content-security-policy')).toContain("default-src 'none'");
    // Tern's own pages have the links too, in the visitor's language.
    const german = await (await get(`/app/w/${t.a}`, { cookie, 'accept-language': 'de' })).text();
    expect(german).toContain('aria-label="Menü"><a href="/account">Konto &amp; mehr</a>');

    expect((await t.post('/account', { text: 'no token' }, cookie)).status).toBe(403);
    expect((await t.post('/account', { text: 'hello', _csrf: own._csrf }, cookie)).status).toBe(303);
    expect(t.ctx.db.all('SELECT text FROM cloud_notes').map((r) => r['text'])).toEqual(['hello']);

    // Switching the language on the answer to a form leads to the same address, not to the sign-in page.
    const answer = async (p: string, body: Record<string, string>) => /language\/de\?next=([^"]+)/.exec(await (await t.post(p, body)).text())![1]!;
    expect(decodeURIComponent(await answer('/join?token=a', {}))).toBe('/join?token=a');
    expect(decodeURIComponent(await answer('/join?token=a', { next: '/app?all=1' }))).toBe('/join?next=%2Fapp%3Fall%3D1');
    expect(decodeURIComponent(await answer('/join', { next: '//evil.example' }))).toBe('/join?next=%2Fapp');
  });

  it('can replace a page of Tern or stand in front of it', async () => {
    const t = await startTern({ extensions: [pages] });
    expect(await (await fetch(`${t.base}/`)).text()).toBe('sales page');
    expect((await fetch(`${t.base}/healthz`)).status).toBe(200);
    const member = await t.login('member@example.test');
    const blocked = await fetch(`${t.base}/app/w/${t.a}`, { headers: { cookie: member } });
    expect([blocked.status, (await blocked.text()).includes('Suspended')]).toEqual([403, true]);
    expect((await t.open(`/app/w/${t.a}`, await t.login())).html).toContain('Brand A');
  });

  it('offer a sign-up on the sign-in page that leads back to where the visitor wanted to go', async () => {
    const t = await startTern({ extensions: [pages] });
    const { html: body } = await t.open('/login?next=/oauth/consent?req=a%26b', '');
    expect(body).toContain('No account yet? <a href="/signup?next=%2Foauth%2Fconsent%3Freq%3Da%26b">Create one</a>');
    expect(body).not.toContain('user:add');
    // Nobody is signed in, so there is nobody to show the links to.
    expect(body).not.toContain('class="menu"');
  });

  it('go on without the links if those fail', async () => {
    const ears = listener({ menu: () => { throw new Error('no menu'); } });
    const t = await startTern({ extensions: [ears.extension, { name: 'fine', menu: () => [{ label: 'Fine', href: '/fine' }] }], log: ears.log });
    const { html: body } = await t.open(`/app/w/${t.a}`, await t.login());
    expect(body).toContain('Brand A');
    expect(body).toContain('>Fine</a>');
    expect(ears.problems).toEqual([['extension failed on the menu', { extension: 'ears', err: 'Error: no menu' }]]);
  });

  it('show visitors links in the header, but not on pages with a single question', async () => {
    const ears = listener({ visitorMenu: () => { throw new Error('no menu'); } });
    const shop: Extension = {
      name: 'shop',
      menu: () => [{ label: 'My plan', href: '/plan' }],
      visitorMenu: (lang) => [
        { label: { en: 'Prices & plans', de: 'Preise', pl: 'Cennik' }[lang], href: '/prices' },
        { label: 'Sign in', href: '/login', end: 'link' },
        { label: 'Try it', href: '/signup', end: 'button' },
      ],
      web: (r) => {
        r.get('/prices', (_req, res) => page(res, 'Prices', html`<h1>Prices</h1>`, 200, undefined, 'wide'));
        r.get('/one', (_req, res) => page(res, 'One', html`<h1>One</h1>`, 200, undefined, 'center'));
      },
    };
    const t = await startTern({ extensions: [ears.extension, shop], log: ears.log });
    const visitor = (await t.open('/prices', '')).html;
    expect(visitor).toContain('<nav class="menu" aria-label="Menu"><a href="/prices" aria-current="page">Prices &amp; plans</a></nav>');
    expect(visitor).toContain('<div class="who"><a href="/login">Sign in</a><a class="btn slim" href="/signup">Try it</a></div>');
    expect(visitor).toContain('<body class="wide">');
    expect(visitor).toContain('<a class="brand" href="/">');
    expect(ears.problems).toEqual([['extension failed on the menu', { extension: 'ears', err: 'Error: no menu' }]]);
    for (const path of ['/one', '/login']) expect([path, (await t.open(path, '')).html.includes('Prices &amp; plans')]).toEqual([path, false]);
    // Whoever is signed in has a menu of their own.
    const { html: member } = await t.open('/prices', await t.login());
    expect(member).toContain('>My plan</a>');
    expect(member).not.toContain('Prices &amp; plans');
    expect(member).not.toContain('Try it');
    expect(member).toContain('<a class="brand" href="/app">');
  });

  it('tells the menu for visitors which page they are on', async () => {
    const site: Extension = {
      name: 'site',
      visitorMenu: (_lang, _ctx, path) => [{ label: 'Prices', href: path === '/' || path === '/de' ? '#prices' : '/#prices' }],
      web: (r) => void r.get(['/', '/de', '/news'], (req, res) => {
        if (req.path === '/de') speak(res, 'de');
        page(res, 'Start', html`<h1>Start</h1>`, 200, undefined, 'wide');
      }),
    };
    const t = await startTern({ extensions: [site] });
    const menu = async (path: string) => /<nav class="menu"[^>]*>(.*?)<\/nav>/.exec(await (await fetch(`${t.base}${path}`, { headers: { 'accept-language': 'en' } })).text())?.[1];
    // What comes after the question mark is not part of it.
    for (const path of ['/', '/de', '/?utm_source=x']) expect([path, await menu(path)]).toEqual([path, '<a href="#prices">Prices</a>']);
    expect(await menu('/news')).toBe('<a href="/#prices">Prices</a>');
  });

  it('can add something of its own to the header of a page', async () => {
    const site: Extension = {
      name: 'site',
      visitorMenu: () => [{ label: 'Sign in', href: '/login', end: 'link' }, { label: 'Prices', href: '/prices' }],
      web: (r) => {
        r.get('/', (_req, res) => page(res, 'Start', html`<h1>Start</h1>`, 200, undefined, 'wide', { bar: html`<i class="mine" aria-hidden="true">${'<b>'}</i>` }));
        r.get('/news', (_req, res) => page(res, 'News', html`<h1>News</h1>`, 200, undefined, 'wide'));
      },
    };
    const t = await startTern({ extensions: [site] });
    const header = async (path: string) => /<header>([^]*?)<\/header>/.exec((await t.open(path, '')).html)![1]!;
    expect(await header('/')).toMatch(/<a href="\/login">Sign in<\/a><\/div><i class="mine" aria-hidden="true">&lt;b&gt;<\/i><\/div>$/);
    expect(await header('/news')).toMatch(/<a href="\/login">Sign in<\/a><\/div><\/div>$/);
  });

  it('can show a page in the language that its address names', async () => {
    const site: Extension = {
      name: 'site',
      visitorMenu: (lang) => [{ label: lang, href: '/prices#top' }, { label: 'Shop', href: 'https://shop.example.test/' }],
      footer: () => [{ label: 'Terms', href: '/terms' }],
      web: (r) => void r.get('/de', (_req, res) => {
        speak(res, 'de');
        page(res, 'Start', html`<h1>Start</h1><a href="${sameLanguage(res, '/signup')}">Los</a>`, 200, undefined, 'wide', { head: html`<meta name="description" content="Hallo">`, addresses: { en: '/en', de: '/de', pl: '/pl' } });
      }),
    };
    const t = await startTern({ extensions: [site] });
    const open = async (lang: string, cookie = '') => (await fetch(`${t.base}/de`, { headers: { 'accept-language': lang, cookie } })).text();
    const foreign = await open('en');
    expect(foreign).toContain('<html lang="de">');
    expect(foreign).toContain('<title>Start · Tern</title><meta name="description" content="Hallo">');
    // The rest of the website would otherwise go on in English.
    for (const href of ['/language/de?next=%2Fsignup', '/language/de?next=%2Fprices%23top', '/language/de?next=%2Fterms', '/language/de?next=%2F']) expect(foreign).toContain(`href="${href}"`);
    expect(foreign).toContain('href="https://shop.example.test/"');
    expect(foreign).toContain('<a href="/language/pl?next=%2Fpl"');
    const own = await open('de');
    for (const href of ['/signup', '/prices#top', '/terms', '/']) expect(own).toContain(`href="${href}"`);
    // Reading one page in German doesn't turn somebody's own Tern German.
    const member = await open('en', await t.login());
    expect(member).toContain('<html lang="de">');
    expect(member).not.toContain('/language/de?');
  });

  it('put links at the bottom of every page, for everyone and in their language', async () => {
    const ears = listener({ footer: () => { throw new Error('no footer'); } });
    const legal: Extension = {
      name: 'legal',
      footer: (lang) => [{ label: { en: 'Terms & more', de: 'Bedingungen', pl: 'Warunki' }[lang], href: '/terms' }, { label: 'Privacy', href: '/privacy' }],
      web: (r) => void r.get('/terms', (_req, res) => page(res, 'Terms', html`<h1>Terms</h1>`)),
    };
    const t = await startTern({ extensions: [ears.extension, legal], log: ears.log });
    const links = '<nav class="links" aria-label="About this service"><a href="/terms">Terms &amp; more</a><a href="/privacy">Privacy</a></nav>';
    for (const [path, cookie] of [['/login', ''], [`/app/w/${t.a}`, await t.login()], ['/terms', '']] as const) {
      const { html: body } = await t.open(path, cookie);
      expect([path, body.replace(' aria-current="page">Terms', '>Terms').includes(links)]).toEqual([path, true]);
      expect(body.includes('<a href="/terms" aria-current="page">Terms &amp; more</a>')).toBe(path === '/terms');
    }
    expect(await (await fetch(`${t.base}/login`, { headers: { 'accept-language': 'de' } })).text()).toContain('aria-label="Über diesen Dienst"><a href="/terms">Bedingungen</a>');
    expect(ears.problems[0]).toEqual(['extension failed on the footer', { extension: 'ears', err: 'Error: no footer' }]);
  });
});

describe('a line at the top', () => {
  it('knows the workspace of the page, and leaves out pages with a single message', async () => {
    const seen: Array<string | undefined> = [];
    const trial: Extension = {
      name: 'trial',
      notice({ user, lang, workspaceId }) {
        seen.push(workspaceId);
        return workspaceId ? { kind: 'error', text: `${lang}: ${user.email} has <3 days left.`, link: { label: 'Plans & prices', href: '/plans' } } : undefined;
      },
      web: (r) => void r.get('/pricing', (_req, res) => page(res, 'Prices', html`<h1>Prices</h1>`)),
    };
    const t = await startTern({ extensions: [trial] });
    const cookie = await t.login();
    const photo = await t.image();
    const id = await t.plan(photo.id, { approve: false });
    const line = '<main><div class="flash error">en: owner@example.test has &lt;3 days left. <a href="/plans">Plans &amp; prices</a></div>';
    for (const p of [`/app/w/${t.a}`, `/app/plans/${id}`, `/app/w/${t.a}/files`, `/app/w/${t.a}/people`]) expect([p, (await t.open(p, cookie)).html.includes(line)]).toEqual([p, true]);
    expect(new Set(seen)).toEqual(new Set([t.a]));
    seen.length = 0;
    for (const p of ['/app?all=1', '/account', '/pricing']) expect((await t.open(p, cookie)).html).not.toContain('days left');
    expect(seen).toEqual([undefined, undefined, undefined]);
    // A workspace that the visitor is not in, a message on its own, and visitors who are not signed in.
    seen.length = 0;
    const member = await t.login('member@example.test');
    expect((await t.open(`/app/w/${t.b}`, member)).html).not.toContain('days left');
    expect((await t.open('/login', '')).html).not.toContain('days left');
    expect((await t.open('/pricing', '')).html).not.toContain('days left');
    expect(seen).toEqual([]);
  });

  it('is left out if it fails', async () => {
    const ears = listener({ notice: () => { throw new Error('no line'); } });
    const t = await startTern({ extensions: [ears.extension, { name: 'fine', notice: () => ({ kind: 'info', text: 'All good.' }) }], log: ears.log });
    expect((await t.open(`/app/w/${t.a}`, await t.login())).html).toContain('<main><div class="flash ">All good.</div><h1>Brand A</h1>');
    expect(ears.problems).toEqual([['extension failed on the notice', { extension: 'ears', err: 'Error: no line' }]]);
  });
});

describe('a check before each tool', () => {
  it('knows who uses which tool where, and can refuse it', async () => {
    const calls: ToolCall[] = [];
    let refuse: Error | undefined;
    const ears = listener();
    const t = await startTern({
      log: ears.log,
      extensions: [{ name: 'limits', beforeTool: async (call) => { calls.push(call); await sleep(1); if (refuse) throw refuse; } }],
    });
    const member = await t.tools(t.member.id);
    expect((await member('tern_list_workspaces')).ok).toBe(true);
    expect((await member('channel_submit_plan', { workspaceId: t.a, provider: 'meta_ig', steps: [{ op: 'ig_publish_image', args: {} }], publishAt: 'x', timeZone: 'UTC' })).ok).toBe(false);
    expect(calls.map(({ tool, readOnly, workspaceId, userId, clientId }) => [tool, readOnly, workspaceId, userId, clientId])).toEqual([
      ['tern_list_workspaces', true, t.a, t.member.id, 'c'],
      ['channel_submit_plan', false, t.a, t.member.id, 'c'],
    ]);
    expect(calls[1]!.args).toMatchObject({ provider: 'meta_ig', timeZone: 'UTC' });

    // Someone who is not in the workspace gets Tern's own answer; the extension isn't asked.
    expect((await member('tern_health', { workspaceId: t.b })).error).toBe('workspace_forbidden');
    expect(calls).toHaveLength(2);

    refuse = new ToolError('paused', 'This account is paused.', { helpUrl: 'https://example.test/billing' });
    const before = t.meta.state.calls.length;
    expect(await member('tern_health')).toEqual({ ok: false, error: 'paused', message: 'This account is paused.', helpUrl: 'https://example.test/billing' });
    // A mistake in the extension must not let everything through.
    refuse = new Error('bug');
    expect((await member('tern_health')).error).toBe('internal_error');
    expect(ears.problems.map(([m]) => m)).toEqual(['tool crashed']);
    expect(t.meta.state.calls).toHaveLength(before);
  });
});

describe('a check before each post', () => {
  it('stops scheduled and direct posts before the network hears of them', async () => {
    let stopped = true;
    const t = await startTern({
      extensions: [{ name: 'limits', beforePublish: (plan) => { if (stopped) throw new PlanError('paused', `Posts of ${plan.workspaceId} are paused.`); } }],
    });
    const rec = await t.image();
    const id = await t.plan(rec.id, { dueInMs: -1000 });
    await t.tern.scheduler.tick();
    expect(t.tern.plans.get(id)).toMatchObject({ status: 'failed', error: `Posts of ${t.a} are paused.` });
    const owner = await t.tools(t.owner.id);
    const direct = () => owner('meta_ig_publish_image', { igAccountId: IG_A, mediaId: rec.id, caption: 'x', confirm: true });
    expect(await direct()).toMatchObject({ ok: false, error: 'publish_failed', message: `Posts of ${t.a} are paused.` });
    expect(t.meta.state.calls).toEqual([]);
    stopped = false;
    expect(await direct()).toMatchObject({ ok: true, published: true });
    expect(t.meta.published()).toHaveLength(1);
  });

  it('can say in every language why it stopped one', async () => {
    const ears = listener({
      beforePublish: () => { throw new PlanError('paused', 'This is paused.'); },
      problem: (text, lang) => (text === 'This is paused.' ? { en: text, de: 'Das ruht gerade.', pl: 'To jest wstrzymane.' }[lang] : undefined),
    });
    const t = await startTern({ extensions: [{ name: 'broken', problem: () => { throw new Error('no words'); } }, ears.extension], log: ears.log });
    const rec = await t.image();
    const id = await t.plan(rec.id, { dueInMs: -1000 });
    await t.tern.scheduler.tick();
    const cookie = await t.login();
    const read = async (lang: string) => (await fetch(`${t.base}/app/plans/${id}`, { headers: { cookie, 'accept-language': lang } })).text();
    expect(await read('de')).toContain('<p class="flash error">Das ruht gerade.</p>');
    expect(await read('pl')).toContain('<p class="flash error">To jest wstrzymane.</p>');
    // Tern's own texts are translated as before.
    t.ctx.db.run("UPDATE plans SET error = 'the login has ended' WHERE id = ?", id);
    const own = await read('de');
    expect(own).not.toContain('the login has ended');
    expect(ears.problems[0]).toEqual(['extension failed on the problem', { extension: 'broken', err: 'Error: no words' }]);
  });
});

describe('posts that have to wait', () => {
  it('go out afterwards, and back to an owner if that took too long', async () => {
    let held = true;
    const ears = listener({ holdPosts: () => held });
    const t = await startTern({ extensions: [{ name: 'other' }, ears.extension] });
    const rec = await t.image();
    const soon = await t.plan(rec.id, { dueInMs: -1000 });
    const late = await t.plan(rec.id, { dueInMs: -3 * HOUR });
    await t.tern.scheduler.tick();
    // Nothing happens to the late one either: nobody could approve it now.
    expect([t.status(soon), t.status(late)]).toEqual(['approved', 'approved']);
    expect(await ears.heard('plan.missed')).toEqual([]);
    // What somebody does at that moment goes on.
    const direct = await (await t.tools(t.owner.id))('meta_ig_publish_image', { igAccountId: IG_A, mediaId: rec.id, caption: 'x', confirm: true });
    expect(direct).toMatchObject({ ok: true, published: true });

    held = false;
    await t.tern.scheduler.tick();
    expect([t.status(soon), t.status(late)]).toEqual(['published', 'pending_approval']);
    expect(t.meta.published()).toHaveLength(2);
  });

  it('wait too if they are next in line when it starts', async () => {
    let held = false;
    const t = await startTern({ extensions: [{ name: 'other', holdPosts: () => held, beforePublish: () => void (held = true) }] });
    const rec = await t.image();
    const first = await t.plan(rec.id, { dueInMs: -2000 });
    const second = await t.plan(rec.id, { dueInMs: -1000 });
    await t.tern.scheduler.tick();
    expect([t.status(first), t.status(second)]).toEqual(['published', 'approved']);
  });

  it('wait if the extension fails, and everything else goes on', async () => {
    let broken = true;
    const ears = listener({ holdPosts: () => { if (broken) throw new Error('no idea'); return false; } });
    const t = await startTern({ extensions: [ears.extension], log: ears.log });
    const id = await t.plan((await t.image()).id, { dueInMs: -1000 });
    t.ctx.db.run("INSERT INTO web_sessions (id_hash, user_id, csrf_token, created_at, expires_at) VALUES ('old', ?, 'x', 1, 2)", t.owner.id);
    await t.tern.scheduler.tick();
    expect(t.status(id)).toBe('approved');
    expect(ears.problems).toEqual([['extension failed on the scheduled posts, so they wait', { extension: 'ears', err: 'Error: no idea' }]]);
    expect(t.ctx.db.get("SELECT 1 FROM web_sessions WHERE id_hash = 'old'")).toBeUndefined();
    broken = false;
    await t.tern.scheduler.tick();
    expect(t.status(id)).toBe('published');
  });
});

describe('deleting a workspace or an account', () => {
  it('shows what else goes with it, before anything is deleted', async () => {
    const seen: string[] = [];
    const ears = listener({
      deletionNote({ user, lang, workspaceId, fate }) {
        seen.push(`${user.email} ${lang} ${workspaceId} ${fate}`);
        return fate === 'keep' ? undefined : `The <plan> of ${workspaceId} ends (${fate}).`;
      },
    });
    const t = await startTern({ extensions: [{ name: 'broken', deletionNote: () => { throw new Error('no note'); } }, ears.extension], log: ears.log });
    const shared = createWorkspace(t.ctx.db, 'Shared', t.owner.id).id;
    setMembership(t.ctx.db, shared, t.member.id, 'owner');
    const cookie = await t.login();
    const read = async (path: string) => (await fetch(`${t.base}${path}`, { headers: { cookie, 'accept-language': 'de' } })).text();
    expect(await read(`/app/w/${t.b}/delete`)).toContain(`<p>The &lt;plan&gt; of ${t.b} ends (delete).</p>`);
    const account = await read('/account/delete');
    // A has a member but no other owner, B has nobody else, and the third has another owner.
    expect(account).toContain(`<p>The &lt;plan&gt; of ${t.a} ends (choose).</p>`);
    expect(account).toContain(`<p>The &lt;plan&gt; of ${t.b} ends (delete).</p>`);
    expect(account).not.toContain(`of ${shared} ends`);
    const who = 'owner@example.test de';
    expect(seen).toHaveLength(4);
    expect(new Set(seen)).toEqual(new Set([`${who} ${t.b} delete`, `${who} ${t.a} choose`, `${who} ${shared} keep`]));
    expect(ears.problems[0]).toEqual(['extension failed on the page for deleting', { extension: 'broken', err: 'Error: no note' }]);
  });
});

describe('events', () => {
  it('tell about every step of a post', async () => {
    const ears = listener();
    const t = await startTern({ extensions: [ears.extension] });
    const rec = await t.image();
    const good = await t.plan(rec.id, { dueInMs: -1000 });
    await t.tern.scheduler.tick();
    expect(await ears.heard('plan.submit')).toMatchObject([{ workspaceId: t.a, userId: t.owner.id, detail: { planId: good, autoApproved: false } }]);
    expect(await ears.heard('plan.approve')).toMatchObject([{ userId: t.owner.id, detail: { planId: good } }]);
    expect(await ears.heard('plan.published')).toMatchObject([{ workspaceId: t.a, detail: { planId: good } }]);

    t.meta.state.override = (c) => (c.path.endsWith('/media_publish') ? metaSays(100) : undefined);
    const bad = await t.plan(rec.id, { dueInMs: -1000 });
    await t.tern.scheduler.tick();
    expect(await ears.heard('plan.failed')).toMatchObject([{ detail: { planId: bad, results: [{ status: 'failed' }] } }]);

    const late = await t.plan(rec.id, { dueInMs: -3 * HOUR });
    await t.tern.scheduler.tick();
    expect(await ears.heard('plan.missed')).toMatchObject([{ workspaceId: t.a, detail: { planId: late } }]);

    const cut = await t.plan(rec.id);
    t.ctx.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", cut);
    expect(t.tern.scheduler.recoverInterrupted()).toBe(1);
    expect((await ears.heard('plan.failed')).at(-1)).toMatchObject({ workspaceId: t.a, detail: { planId: cut, interrupted: true } });

    const moved = await t.plan(rec.id);
    const { changeId } = t.tern.plans.requestChange({ workspaceId: t.a, userId: t.member.id, planId: moved, kind: 'cancel' });
    expect(await ears.heard('plan.change_requested')).toMatchObject([{ userId: t.member.id, detail: { planId: moved, changeId, kind: 'cancel' } }]);
    // They are the lines of the activity log, in the same order.
    const lines = t.ctx.db.all<{ action: string }>('SELECT action FROM audit_log ORDER BY id').map((r) => r.action);
    expect(ears.events.map((e) => e.action)).toEqual(lines);
  });

  it('tell once that a login stopped working', async () => {
    const ears = listener();
    const t = await startTern({ extensions: [ears.extension] });
    t.meta.state.override = () => metaSays(190);
    const owner = await t.tools(t.owner.id);
    await Promise.all([1, 2, 3].map(() => owner('meta_ig_list_media', { igAccountId: IG_A })));
    await owner('meta_ig_list_media', { igAccountId: IG_A });
    expect(await ears.heard('connection.broken')).toMatchObject([{ workspaceId: t.a, userId: null, detail: { network: 'meta_ig', connectionId: `conn_${IG_A}` } }]);
    await owner('meta_ig_list_media', { igAccountId: IG_A2 });
    expect(await ears.heard('connection.broken')).toHaveLength(2);
  });

  it('come after the change is saved, and never for one that was undone', async () => {
    const seen: unknown[] = [];
    const ears = listener({ onEvent: (e, ctx) => void seen.push([e.action, ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?', e.action)!.n]) });
    const { ctx } = await startTern({ extensions: [ears.extension] });
    expect(() =>
      ctx.db.transaction(() => {
        ctx.db.audit(null, null, 'undone');
        throw new Error('stop');
      }),
    ).toThrow('stop');
    ctx.db.transaction(() => {
      ctx.db.audit(null, null, 'outer');
      ctx.db.transaction(() => ctx.db.audit(null, null, 'inner'));
      expect(seen).toEqual([]);
    });
    await sleep(0);
    expect(seen).toEqual([['outer', 1], ['inner', 1]]);
  });

  it('cannot break or hold up what happened, and are finished before the server stops', async () => {
    const ears = listener();
    const order: string[] = [];
    const t = await startTern({
      log: ears.log,
      extensions: [
        { name: 'broken', onEvent: () => { throw new Error('no mail server'); }, stop: () => { throw new Error('stuck'); } },
        { name: 'slow', onEvent: async () => { await sleep(80); order.push('event'); }, stop: () => void order.push('stop') },
      ],
    });
    const rec = await t.image();
    const id = await t.plan(rec.id, { dueInMs: -1000 });
    await t.tern.scheduler.tick();
    expect(t.status(id)).toBe('published');
    expect(order).not.toContain('stop');
    await t.ctx.extensions.stop();
    expect(order).toEqual(['event', 'event', 'event', 'stop']);
    expect(ears.problems.filter(([m]) => m === 'extension failed on an event')).toHaveLength(3);
    expect(ears.problems.at(-1)).toEqual(['extension did not stop cleanly', { extension: 'broken', err: 'Error: stuck' }]);
  });
});

describe('errors in the log', () => {
  it('reach the extensions without secrets, but not what only concerns one customer', async () => {
    const heard: unknown[] = [];
    const ears = listener({ migrations: ['CREATE TABLE ears_errors (message TEXT)'], onError: ({ message, detail }, ctx) => void (ctx.db.run('INSERT INTO ears_errors VALUES (?)', message), heard.push([message, detail])) });
    const t = await startTern({ log: ears.log, extensions: [ears.extension], mail: { send: async () => { throw new Error('mailbox full'); } } });
    // The network refuses a post. Its owner hears about that, and it is only a warning.
    t.meta.state.override = (c) => (c.path.endsWith('/media_publish') ? metaSays(100) : undefined);
    const id = await t.plan((await t.image()).id, { dueInMs: -1000 });
    await t.tern.scheduler.tick();
    expect([t.status(id), heard]).toEqual(['failed', []]);

    t.ctx.log.error('no luck', { workspaceId: t.a, apiToken: 'abc', err: 'Error: down' });
    t.ctx.log.error('nothing more to say');
    expect(heard).toEqual([['no luck', { workspaceId: t.a, apiToken: '[redacted]', err: 'Error: down' }], ['nothing more to say', {}]]);
    expect(t.ctx.db.all('SELECT message FROM ears_errors')).toHaveLength(2);
    // They are in the log as before.
    expect(ears.problems.map(([m]) => m)).toEqual(['no luck', 'nothing more to say']);
  });

  it('do not go in circles if an extension fails on one', async () => {
    const ears = listener();
    let calls = 0;
    const t = await startTern({ log: ears.log, extensions: [{ name: 'broken', onError: () => { calls++; throw new Error('no mail server'); } }, { name: 'works', onError: () => void calls++ }] });
    t.ctx.log.error('no luck');
    expect(calls).toBe(2);
    expect(ears.problems).toEqual([['no luck', undefined], ['extension failed on an error', { extension: 'broken', err: 'Error: no mail server' }]]);
  });
});

describe('a server of its own', () => {
  /** Runs a program that starts Tern with an extension, in a folder of its own, like another project would. */
  async function run(body: string, stopWhen: string) {
    const dir = tmpDir();
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    const lib = JSON.stringify(pathToFileURL(path.resolve('src/lib.ts')).href);
    fs.writeFileSync(path.join(dir, '.env'), 'GREETING=from .env\n');
    fs.writeFileSync(path.join(dir, 'main.mts'), `import { start } from ${lib};\nconst say = (s) => console.log('EXT ' + s);\nstart(() => [${body}]);\n`);
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), 'main.mts'], {
      cwd: dir,
      env: { PATH: process.env['PATH'], PORT: String(port), HOST: '127.0.0.1', PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), DATA_DIR: path.join(dir, 'data') },
    });
    cleanups.push(() => void child.kill('SIGKILL'));
    let out = '';
    const collect = (d: Buffer) => {
      out += d;
      if (out.includes(stopWhen)) child.kill('SIGTERM');
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const code = await new Promise<number | null>((r) => child.on('close', r));
    return { code, out, said: out.split('\n').filter((l) => l.startsWith('EXT ')).map((l) => l.slice(4)) };
  }

  it('reads .env first, starts and stops the extension with Tern', async () => {
    const r = await run(
      `{ name: 'a', web: () => say('web ' + process.env.GREETING), start: async (ctx) => { const res = await fetch(ctx.cfg.publicBaseUrl + '/healthz'); say('start ' + res.status); }, stop: (ctx) => say('stop ' + ctx.db.all('SELECT 1').length) }`,
      'EXT start',
    );
    expect([r.code, r.said]).toEqual([0, ['web from .env', 'start 200', 'stop 1']]);
  }, 20_000);

  it('stops with an error if the extension cannot start', async () => {
    const r = await run(`{ name: 'a', start: () => { throw new Error('no billing key'); } }`, 'never');
    expect(r.code).toBe(1);
    expect(r.out).toContain('no billing key');
  }, 20_000);
});

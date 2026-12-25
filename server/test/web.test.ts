/** The web app: its pages, icons and languages. */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { createMcpServer } from '../src/mcp/tools.js';
import { invitationToken, invite } from '../src/people.js';
import { passkeyUsed, passkeysOf, savePasskey } from '../src/passkeys.js';
import { createUser, getUserByEmail, markConnectionStatus } from '../src/repo.js';
import { assetFiles, reportLogo } from '../src/web/brand.js';
import { Raw, esc, raw } from '../src/web/html.js';
import { LANGUAGES, translation, type Lang } from '../src/web/i18n/index.js';
import { resetLinks } from '../src/web/password.js';
import { HOUR, IG_A, IG_B, PASSWORD, json, startTern } from './support.js';

describe('web pages', () => {
  it('puts posts that wait for an owner first, and only for owners', async () => {
    const t = await startTern();
    const rec = await t.image();
    const waiting = await t.plan(rec.id, { approve: false });
    const scheduled = await t.plan(rec.id);
    const owner = (await t.open(`/app/w/${t.a}`, await t.login())).html;
    const [first, upcoming] = [owner.indexOf('Waiting for your approval'), owner.indexOf('<h2>Upcoming</h2>')];
    expect(first).toBeGreaterThan(0);
    expect(owner.slice(first, upcoming)).toContain(`/app/plans/${waiting}" aria-label="Review`);
    expect(owner.slice(first, upcoming)).not.toContain(scheduled);
    expect(owner.slice(upcoming)).toContain(scheduled);
    expect(owner.slice(upcoming)).not.toContain(waiting);
    // The picture comes from Tern itself, through a signed address.
    expect(owner).toContain(`<img src="${t.base}/m/${rec.id}/`);
    const member = (await t.open(`/app/w/${t.a}`, await t.login('member@example.test'))).html;
    expect(member).not.toContain('Waiting for your approval');
    expect(member.slice(member.indexOf('<h2>Upcoming</h2>'))).toContain(waiting);
  });

  it('says what to do when Instagram is not connected, or no longer', async () => {
    const t = await startTern();
    const cookie = await t.login();
    t.ctx.db.run("UPDATE meta_connections SET status = 'needs_reconnect', status_detail = 'The token expired' WHERE id = ?", `conn_${IG_B}`);
    const link = `<a href="/app/w/${t.b}/connect/instagram">Reconnect now</a>`;
    const broken = (await t.open(`/app/w/${t.b}`, cookie)).html;
    expect(broken).toContain(`stopped working: The token expired. ${link}`);
    expect(broken).not.toContain('Connect an account to get started');
    t.ctx.db.run('DELETE FROM meta_connections WHERE workspace_id = ?', t.b);
    const empty = (await t.open(`/app/w/${t.b}`, cookie)).html;
    expect(empty).toContain('Connect an account to get started');
    expect(empty).toContain(`href="/app/w/${t.b}/connect/instagram">Connect Instagram</a>`);
    expect((await t.open(`/app/w/${t.a}`, cookie)).html).not.toContain('stopped working');
  });

  it('serves its icons to everyone and offers one to AI apps', async () => {
    const t = await startTern();
    const page = (await t.open('/login', '')).html;
    for (const [file, size] of [['favicon.ico', 48], ['apple-touch-icon.png', 180], ['icon.png', 512]] as const) {
      const r = await fetch(`${t.base}/${file}`);
      expect([file, r.status, r.headers.get('content-type')]).toEqual([file, 200, 'image/png']);
      const { width, height } = await sharp(Buffer.from(await r.arrayBuffer())).metadata();
      expect([width, height]).toEqual([size, size]);
      if (file !== 'icon.png') expect(page).toContain(`href="/${file}"`);
    }
    const cover = await fetch(`${t.base}/cover.png`);
    expect(cover.headers.get('content-type')).toBe('image/png');
    const { width, height } = await sharp(Buffer.from(await cover.arrayBuffer())).metadata();
    expect([width, height]).toEqual([1200, 630]);
    expect((await fetch(`${t.base}/icon.svg`)).headers.get('content-type')).toContain('image/svg+xml');
    const mcp = createMcpServer({ ctx: t.ctx, plans: t.tern.plans, executor: t.tern.executor }, { userId: t.owner.id, workspaceId: t.a, allWorkspaces: false, clientId: 'c' });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await mcp.connect(x);
    const client = new Client({ name: 't', version: '1' });
    await client.connect(y);
    expect(client.getServerVersion()?.icons).toEqual([{ src: `${t.base}/icon.png`, mimeType: 'image/png', sizes: ['512x512'] }]);
  });

  it('shows the same logo in the files, the reports and the porting script (fix: npm run assets)', () => {
    const repo = fileURLToPath(new URL('../../', import.meta.url));
    const read = (file: string) => fs.readFileSync(repo + file, 'utf8');
    for (const [name, content] of Object.entries(assetFiles())) expect([name, read(`assets/${name}`)]).toEqual([name, `${content}\n`]);
    const reports = fs.globSync('plugin/skills/*/*.html', { cwd: repo }).filter((f) => read(f).includes('class="brand"'));
    expect(reports.length).toBe(13);
    for (const file of [...reports, 'plugin/porting/port_skills.py']) expect([file, read(file).split(reportLogo()).length]).toEqual([file, 2]);
  });
});

type Tern = Awaited<ReturnType<typeof startTern>>;
const OTHERS = ['de', 'pl'] as const;

/** Every text in the tree with its place, functions called with marked arguments. */
function allTexts(node: unknown, place = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[place, node]];
  if (node instanceof Raw) return [[place, node.value]];
  if (typeof node === 'function') {
    // These get a function that turns some words into a link.
    if (place === 'password.sentHelp' || place === 'account.final') return allTexts(node((label: string) => raw(`<1>${label}`)), place);
    return allTexts(node(...['<1>', '<2>', '<3>', '<4>'].slice(0, node.length).map((x) => (place === 'workspace.autoApproveIs' ? true : raw(x)))), place);
  }
  return Object.entries(node ?? {}).flatMap(([k, v]) => allTexts(v, place ? `${place}.${k}` : k));
}

describe('languages', () => {
  const read = async (t: Tern, path: string, lang: string, cookie = '') => {
    const r = await fetch(`${t.base}${path}`, { headers: { cookie, 'accept-language': lang }, redirect: 'manual' });
    return { r, html: await r.text() };
  };

  it('uses the choice of the visitor, then the browser, then English', async () => {
    const t = await startTern();
    const langOf = async (accept: string, cookie = '') => /<html lang="(\w+)">/.exec((await read(t, '/login', accept, cookie)).html)?.[1];
    expect(await langOf('de-AT,de;q=0.9,en;q=0.8')).toBe('de');
    expect(await langOf('pl')).toBe('pl');
    expect(await langOf('fr-FR,pl;q=0.7,en;q=0.3')).toBe('pl');
    expect(await langOf('fr,it')).toBe('en');
    expect(await langOf('*')).toBe('en');
    expect(await langOf('de', 'tern_lang=pl')).toBe('pl');
    expect(await langOf('de', 'tern_lang=xx')).toBe('de');
    expect((await read(t, '/login', 'de')).r.headers.get('vary')).toContain('Accept-Language');
  });

  it('switches the language and returns to the same page, never to another site', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const path = `/app/w/${t.a}?msg=saved`;
    const { html } = await read(t, path, 'en', cookie);
    const link = `/language/pl?next=${encodeURIComponent(path)}`;
    expect(html).toContain(`href="${link}"`);
    expect(html).toContain('<strong lang="en" aria-current="true">English</strong>');
    const { r } = await read(t, link, 'en', cookie);
    expect([r.status, r.headers.get('location')]).toEqual([303, path]);
    const chosen = r.headers.get('set-cookie')!.split(';')[0]!;
    expect((await read(t, path, 'en', `${cookie}; ${chosen}`)).html).toContain('Zapisano.');
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example']) {
      const to = (await read(t, `/language/de?next=${encodeURIComponent(bad)}`, 'en')).r.headers.get('location')!;
      expect([bad, new URL(to, t.base).origin]).toEqual([bad, t.base]);
    }
    const unknown = (await read(t, '/language/xx?next=/login', 'en')).r;
    expect([unknown.status, unknown.headers.get('set-cookie')]).toEqual([303, null]);
    // A failed sign-in answers a form, which can't be opened again: the links lead back to the form.
    const failed = await (await t.post('/login', { email: 'x@example.test', password: 'wrong', next: '/app?all=1' })).text();
    expect(failed).toContain(`/language/de?next=${encodeURIComponent('/login?next=%2Fapp%3Fall%3D1')}`);
  });

  it('translates every text and keeps what is filled in', () => {
    const en = new Map(allTexts(translation('en').t));
    // Names and words that are the same in both languages.
    const services = ['chatgpt_ads', 'ga4', 'github', 'google_ads', 'gsc', 'linkedin_ads', 'meta_ads', 'shopify', 'vercel', 'wordpress', 'x_ads'];
    const names = [...['meta_ig', 'meta_pages', 'threads', 'tiktok', 'x', 'youtube', ...services].map((n) => `network.${n}`), 'keys.field.github.token', 'keys.field.vercel.token', 'post.tiktok.branded', 'post.tiktok.music'];
    const same = {
      de: [...names, 'account.name', 'network.gtm', 'workspace.group.websites', 'workspaces.title', 'workspaces.name', 'consent.workspace', 'post.text', 'post.detail.format', 'post.detail.link', 'post.detail.tags', 'twoFactor.status', 'passkeys.title', 'passkeys.unnamed'],
      pl: [...names, 'menu', 'keys.field.shopify.clientId', 'keys.field.shopify.clientSecret', 'post.detail.format', 'post.detail.link'],
    };
    for (const lang of OTHERS) {
      const texts = allTexts(translation(lang).t).filter(([place]) => !place.startsWith('stored.'));
      expect(texts.map(([place]) => place)).toEqual([...en.keys()]);
      expect([lang, texts.filter(([place, text]) => text === en.get(place)).map(([place]) => place).sort()]).toEqual([lang, same[lang].sort()]);
      for (const [place, text] of texts) {
        const marks = (s: string) => (place === 'workspace.followers' || place === 'workspace.subscribers' ? [] : ['1', '2', '3', '4'].filter((n) => s.includes(`<${n}>`)));
        expect([lang, place, marks(text)]).toEqual([lang, place, marks(en.get(place)!)]);
        expect([lang, place, text]).toEqual([lang, place, text.trim()]);
      }
    }
  });

  it('shows no English on German and Polish pages', async () => {
    const t = await startTern({ host: 'localhost', mail: { send: async () => undefined } });
    const reset = `/password/new?token=${resetLinks(t.ctx).tokenFor(getUserByEmail(t.ctx.db, 'owner@example.test')!)}`;
    const owner = await t.login();
    const rec = await t.image();
    const waiting = await t.plan(rec.id, { approve: false, caption: '' });
    const late = await t.plan(rec.id, { approve: false, dueInMs: -HOUR });
    const scheduled = await t.plan(rec.id);
    const failed = await t.plan(rec.id);
    t.ctx.db.run("UPDATE plans SET status = 'failed' WHERE id = ?", failed);
    const call = await t.tools(t.owner.id);
    const { changeId } = await call('tern_schedule_move', { planId: scheduled, publishAt: '2027-06-01T09:00', timeZone: 'UTC', reason: 'x' });
    expect(changeId).toMatch(/^chg_/);
    markConnectionStatus(t.ctx.db, `conn_${IG_B}`, 'needs_reconnect', 'zzz');
    const member = await t.login('member@example.test');
    const invitation = `/invitation?token=${invitationToken(t.ctx, invite(t.ctx.db, t.a, t.owner.id, 'new@example.test', 'member'))}`;
    // Somebody with the two-factor login: signed in, and halfway there.
    const careful = await createUser(t.ctx.db, 'careful@example.test', PASSWORD);
    const inside = await t.login(careful.email);
    t.ctx.db.run("INSERT INTO two_factor (user_id, secret_enc, last_step, created_at) VALUES (?, 'x', 0, 1)", careful.id);
    const halfway = (await t.post('/login', { email: careful.email, password: PASSWORD })).headers.get('set-cookie')!.split(';')[0]!;
    for (const [id, domain] of [['one', 'localhost'], ['two', 'old.example']] as const) savePasskey(t.ctx.db, careful.id, domain, 'zzz', { credentialId: id, publicKey: 'x', counter: 0, aaguid: '' });
    const [passkey] = passkeysOf(t.ctx.db, careful.id);
    passkeyUsed(t.ctx.db, passkey!.id, 0);
    const pages: Array<[string, string]> = [
      ['/account/passkeys', owner], ['/account/passkeys', inside], [`/account/passkeys/${passkey!.id}/remove`, inside],
      ['/account/two-factor', owner], ['/account/two-factor', inside], ['/account', inside], ['/login/code', halfway], ['/login/code?with=backup', halfway],
      ['/login', ''], ['/password', ''], [reset, ''], ['/password/new', ''], ['/app?all=1', owner], [`/app/w/${t.a}`, owner], [`/app/w/${t.a}`, member], [`/app/w/${t.b}`, owner],
      [`/app/plans/${waiting}`, owner], [`/app/plans/${late}`, owner], [`/app/plans/${failed}`, owner], [`/app/plans/${waiting}`, member], [`/app/plans/${scheduled}`, owner],
      [`/app/plans/${waiting}/edit`, owner], [`/app/plans/${late}/edit`, owner], [`/app/plans/${scheduled}/edit`, owner], [`/app/plans/${scheduled}/edit`, member], [`/app/plans/${failed}/edit`, owner], [`/app/plans/${scheduled}/cancel`, owner],
      [`/app/w/${t.a}/calendar`, owner], [`/app/w/${t.a}/calendar?month=2027-06`, member], [`/app/w/${t.a}/calendar?month=2031-01`, member],
      [`/app/changes/${changeId}`, owner], ['/app/plans/none', owner], ['/app/w/none', owner], ['/app/changes/none', owner],
      [`/app/w/${t.a}/people`, owner], [`/app/w/${t.a}/people`, member], [`/app/w/${t.a}/people/${t.member.id}`, owner], [`/app/w/${t.a}/people/${t.member.id}`, member], [`/app/w/${t.a}/people/${t.owner.id}`, owner], [`/app/w/${t.a}/people/none`, owner],
      [invitation, ''], [invitation, owner], ['/invitation', ''],
      ['/app/workspaces/new', owner], [`/app/w/${t.a}/delete`, owner], [`/app/w/${t.a}/delete`, member], ['/app', inside],
      ['/account', owner], ['/account/delete', owner], ['/account/delete', member], ['/account/deleted', ''],
      ['/oauth/consent?req=none', owner], ['/connect/meta/callback', owner], ['/nothing-here', owner],
      ...Object.keys(translation('en').t.done).map((msg): [string, string] => [`/app/w/${t.a}?msg=${msg}`, owner]),
    ];
    const english = new Map(allTexts(translation('en').t).filter(([, text]) => !text.includes('<')).map(([place, text]) => [text, place]));
    for (const lang of OTHERS) {
      const own = new Set(allTexts(translation(lang).t).map(([, text]) => text));
      for (const [path, cookie] of pages) {
        const { html } = await read(t, path, lang, cookie);
        const shown = [...html.replace(/<style>[^]*?<\/style>/, '').matchAll(/>([^<>]+)<|aria-label="([^"]+)"/g)].map((m) => (m[1] ?? m[2]!).trim()).filter(Boolean);
        if (shown.length === 0) shown.push(html);
        const left = shown.filter((text) => [...english.keys()].some((e) => esc(e) === text && !own.has(e)));
        expect([lang, path, left]).toEqual([lang, path, []]);
        expect([lang, path, / (AM|PM) |undefined|\[object/.test(html)]).toEqual([lang, path, false]);
      }
    }
  });

  it('translates the problems Tern stores, and leaves the words of Meta alone', async () => {
    const t = await startTern({ containerTimeoutSeconds: 1 });
    const rec = await t.image();
    const metaSays = (code: number, extra = {}) => json({ error: { message: 'Meta said this.', code, ...extra } }, 400);
    const onPublish = (answer: () => Response) => (c: { path: string }) => (c.path.endsWith('/media_publish') ? answer() : undefined);
    const onStatus = (status: Record<string, unknown>) => (c: { method: string; path: string }) => (c.method === 'GET' && /^7\d*$/.test(c.path) ? json(status) : undefined);
    const problems: Record<string, string> = {};
    const fail = async (name: string, override: NonNullable<typeof t.meta.state.override>, before?: () => void) => {
      const id = await t.plan(rec.id);
      t.meta.state.override = override;
      before?.();
      const plan = await t.tern.executor.run(id);
      t.meta.state.override = undefined;
      expect([name, plan?.status]).toEqual([name, 'failed']);
      problems[name] = plan!.error!;
    };
    await fail('meta', onPublish(() => metaSays(100)));
    await fail('permission', onPublish(() => metaSays(10)));
    await fail('rate', onPublish(() => metaSays(4)));
    await fail('login', onPublish(() => metaSays(190)));
    await fail('needsReconnect', () => undefined);
    markConnectionStatus(t.ctx.db, `conn_${IG_A}`, 'connected', null);
    await fail('limit', (c) => (c.path.endsWith('content_publishing_limit') ? json({ data: [{ quota_usage: 100, config: { quota_total: 100 } }] }) : undefined));
    await fail('badFile', onStatus({ status_code: 'ERROR', status: 'Error: 2207026 (codec)' }));
    await fail('slow', onStatus({ status_code: 'IN_PROGRESS' }));
    await fail('noAnswer', (c) => (c.method === 'GET' && /^7\d*$/.test(c.path) ? json({ error: { message: 'busy', code: 2 } }, 500) : undefined));
    await fail('uncertain', onPublish(() => json({ error: { message: 'busy', code: 2 } }, 500)));
    await fail('mediaGone', () => undefined, () => t.ctx.db.run("UPDATE media SET status = 'failed' WHERE id = ?", rec.id));
    t.ctx.db.run("UPDATE media SET status = 'ready' WHERE id = ?", rec.id);
    const missed = await t.plan(rec.id, { dueInMs: -3 * HOUR });
    await t.tern.scheduler.tick();
    problems['missed'] = t.tern.plans.get(missed)!.error!;
    const stopped = await t.plan(rec.id);
    t.ctx.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", stopped);
    t.tern.scheduler.recoverInterrupted();
    problems['interrupted'] = t.tern.plans.get(stopped)!.error!;
    await fail('accountGone', () => undefined, () => t.ctx.db.run('DELETE FROM ig_accounts WHERE ig_user_id = ?', IG_A));

    for (const lang of OTHERS) {
      const seen = new Set<string>();
      for (const [name, text] of Object.entries(problems)) {
        const shown = translation(lang).problem(text);
        expect([lang, name, shown === text || seen.has(shown), /undefined|null/.test(shown)]).toEqual([lang, name, false, false]);
        seen.add(shown);
      }
      expect(translation(lang).problem(problems['login']!)).toContain('Meta said this.');
      expect(translation(lang).problem(problems['badFile']!)).toContain('2207026 (codec)');
      expect(translation(lang).problem('Something new.')).toBe('Something new.');
    }
    const cookie = await t.login();
    expect((await read(t, `/app/plans/${missed}`, 'de', cookie)).html).toContain('Tern konnte ihn nicht innerhalb einer Stunde');
    expect((await read(t, `/app/plans/${missed}`, 'en', cookie)).html).toContain('Tern could not start it within an hour');
    expect(Object.keys(LANGUAGES) satisfies string[] as Lang[]).toEqual(['en', 'de', 'pl']);
  });

  it('explains in the language of the visitor why a decision was not saved', async () => {
    const t = await startTern();
    const rec = await t.image();
    const id = await t.plan(rec.id, { approve: false });
    const cookie = `${await t.login()}; tern_lang=de`;
    const page = await t.open(`/app/plans/${id}`, cookie);
    const decide = async (what: string, form: Record<string, string>) => (await t.post(`/app/plans/${id}/${what}`, form, cookie)).text();
    expect(await decide('approve', { _csrf: page._csrf, version: '1' })).toContain('Dieser Beitrag wurde geändert, nachdem du die Seite geöffnet hast.');
    expect(await decide('approve', { version: page.version })).toContain('Das Formular ist abgelaufen.');
    await decide('approve', { _csrf: page._csrf, version: page.version });
    expect(await decide('reject', { _csrf: page._csrf, version: page.version })).toContain('Sein Status ist jetzt „geplant“.');
  });
});

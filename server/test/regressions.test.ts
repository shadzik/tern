/**
 * One test per bug found in the December 2026 code review, and at the end tests of the web pages. Each app here is a real Tern on its own data folder;
 * only Meta is replaced, by a small function the test controls.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createContext } from '../src/context.js';
import { sha256Hex } from '../src/crypto.js';
import { Db } from '../src/db.js';
import { createMcpServer } from '../src/mcp/tools.js';
import { downloadPublicFile, isPublicAddress } from '../src/media/download.js';
import { GraphClient } from '../src/meta/graph.js';
import { listComments } from '../src/meta/instagram.js';
import { publishContainer, waitForContainer } from '../src/meta/publish.js';
import { createUser, createWorkspace, setAutoApprove, setMembership, setUserPassword } from '../src/repo.js';
import { endOfDayInZone, parseDateTimeInZone } from '../src/time.js';
import { assetFiles, reportLogo } from '../src/web/brand.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const PASSWORD = 'correct horse battery';
const IG_A = '101';
const IG_A2 = '102';
const IG_B = '202';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tern-reg-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface MetaCall {
  method: string;
  path: string;
  params: Record<string, string>;
}
type Handler = (call: MetaCall) => Response | undefined | Promise<Response | undefined>;

/** Answers like Meta when all goes well; `override` can answer first, or throw to simulate a dead connection. */
function fakeMeta() {
  const state = { calls: [] as MetaCall[], override: undefined as Handler | undefined };
  const containers = new Map<string, Record<string, string>>();
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const params = Object.fromEntries(init.method === 'POST' ? new URLSearchParams(String(init.body)) : url.searchParams);
    const call = { method: init.method ?? 'GET', path: url.pathname.replace('/v27.0/', ''), params };
    state.calls.push(call);
    const own = await state.override?.(call);
    if (own) return own;
    const [a, b] = call.path.split('/');
    if (b === 'content_publishing_limit') return json({ data: [{ quota_usage: 0, config: { quota_total: 100 } }] });
    if (b === 'media' && call.method === 'POST') {
      const id = `7${containers.size}`;
      containers.set(id, params);
      return json({ id });
    }
    if (b === 'media_publish') return json({ id: '900' });
    if (containers.has(a!)) return json({ status_code: 'FINISHED' });
    if (a === '900') return json({ id: '900', permalink: 'https://www.instagram.com/p/x/' });
    return json({ id: a, data: [] });
  }) as unknown as typeof fetch;
  return { state, fetchImpl, published: () => state.calls.filter((c) => c.path.endsWith('/media_publish')) };
}

async function startTern(o: { dataDir?: string; download?: typeof downloadPublicFile } = {}) {
  const dataDir = o.dataDir ?? tmpDir();
  const meta = fakeMeta();
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cfg = loadConfig({
    PUBLIC_BASE_URL: base,
    ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    DATA_DIR: dataDir,
    META_APP_ID: '1',
    META_APP_SECRET: 's',
    ALLOW_PRIVATE_MEDIA_URLS: 'true',
    CONTAINER_POLL_MS: '10',
    LOG_LEVEL: 'error',
  });
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const ctx = createContext(cfg, { fetchImpl: meta.fetchImpl, downloadImpl: o.download, log: quiet });
  const tern = createApp(ctx);
  server.on('request', tern.app);
  cleanups.push(async () => {
    await tern.scheduler.stop();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    ctx.db.close();
  });

  const owner = await createUser(ctx.db, 'owner@example.test', PASSWORD);
  const member = await createUser(ctx.db, 'member@example.test', PASSWORD);
  const a = createWorkspace(ctx.db, 'Brand A', owner.id).id;
  const b = createWorkspace(ctx.db, 'Brand B', owner.id).id;
  setMembership(ctx.db, a, member.id, 'member');
  for (const [ws, ig] of [[a, IG_A], [a, IG_A2], [b, IG_B]] as const) {
    ctx.db.run(
      `INSERT INTO meta_connections (id, workspace_id, fb_user_id, user_token_enc, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'connected', 1, 1)`,
      `conn_${ig}`, ws, `fb${ig}`, ctx.keys.encrypt('token'),
    );
    ctx.db.run(
      "INSERT INTO ig_accounts (workspace_id, ig_user_id, connection_id, page_id, username, updated_at) VALUES (?, ?, ?, 'p', ?, 1)",
      ws, ig, `conn_${ig}`, `u${ig}`,
    );
  }

  const tools = async (userId: string, allWorkspaces = false) => {
    const mcp = createMcpServer({ ctx, plans: tern.plans, executor: tern.executor }, { userId, workspaceId: a, allWorkspaces, clientId: 'c' });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await mcp.connect(x);
    const client = new Client({ name: 't', version: '1' });
    await client.connect(y);
    return async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
      const r: any = await client.callTool({ name, arguments: args });
      return JSON.parse(r.content[0].text);
    };
  };

  const image = async () => {
    const bytes = await sharp({ create: { width: 1080, height: 1080, channels: 3, background: '#336699' } }).jpeg().toBuffer();
    const up = ctx.media.createUpload({ workspaceId: a, userId: owner.id, filename: 'a.jpg', mimeType: 'image/jpeg', byteSize: bytes.length, purposes: [] });
    expect((await fetch(up.uploadUrl!, { method: 'PUT', body: new Uint8Array(bytes) })).status).toBe(200);
    return (await ctx.media.complete(a, up.mediaId, undefined)).record;
  };

  /** A plan that is due `dueInMs` from now; approved unless said otherwise. */
  const plan = async (mediaId: string, o2: { dueInMs?: number; ig?: string; caption?: string; approve?: boolean } = {}) => {
    const { plan: p } = await tern.plans.submit({
      workspaceId: a,
      userId: owner.id,
      clientId: null,
      provider: 'meta_ig',
      steps: [{ op: 'ig_publish_image', args: { igAccountId: o2.ig ?? IG_A, mediaId, caption: o2.caption ?? 'x' } }],
      publishAt: new Date(Date.now() + 7 * DAY).toISOString(),
      timeZone: 'UTC',
      additional: true,
    });
    if (o2.approve !== false) tern.plans.decide(p.id, owner.id, 'approve', p.updatedAt);
    if (o2.dueInMs !== undefined) {
      // As if it had been approved well before its time.
      ctx.db.run('UPDATE plans SET publish_at = ?, approved_at = CASE WHEN approved_at IS NULL THEN NULL ELSE ? END WHERE id = ?', Date.now() + o2.dueInMs, Date.now() - 30 * DAY, p.id);
    }
    return p.id;
  };
  const status = (id: string) => tern.plans.get(id)!.status;

  const post = (p: string, form: Record<string, string>, cookie = '') =>
    fetch(`${base}${p}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams(form),
    });
  const login = async (email = owner.email) => {
    const r = await post('/login', { email, password: PASSWORD });
    expect(r.status).toBe(303);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  const open = async (p: string, cookie: string) => {
    const html = await (await fetch(`${base}${p}`, { headers: { cookie } })).text();
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1] ?? '';
    return { html, _csrf: field('_csrf'), version: field('version'), req: field('req') };
  };

  return { ctx, tern, meta, base, dataDir, owner, member, a, b, tools, image, plan, status, post, login, open };
}

/** A real HTTP server in Meta's place, for failures that happen below `fetch`. */
async function rawServer(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => {
    s.closeAllConnections();
    return new Promise<void>((r) => s.close(() => r()));
  });
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

describe('publishing never reports a live post as failed', () => {
  const live = (publish: (res: http.ServerResponse) => void, recentFails = false): http.RequestListener => (req, res) => {
    const url = req.url!;
    if (req.method === 'POST') return publish(res);
    if (url.includes('/media?')) {
      if (!recentFails) return void res.end('{"data":[{"id":"55","caption":"c"}]}');
      res.statusCode = 500;
      return void res.end('{"error":{"message":"busy","code":2}}');
    }
    if (url.includes('status_code')) return void res.end('{"status_code":"PUBLISHED"}');
    res.end('{"id":"55","permalink":"https://www.instagram.com/p/x/"}');
  };
  const publish = async (handler: http.RequestListener) =>
    publishContainer(new GraphClient({ baseUrl: await rawServer(handler), version: 'v27.0', appSecret: 's' }), 't', '1', '2', 'c');

  it('when the reply is cut off half way', async () => {
    const r = await publish(live((res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('{"id":');
      setTimeout(() => res.destroy(), 20);
    }));
    expect(r.mediaId).toBe('55');
  });

  it('when Meta answers 500 with an error body, or a temporary error code', async () => {
    for (const [status, code] of [[500, 99], [400, 2]] as const) {
      const r = await publish(live((res) => {
        res.statusCode = status;
        res.end(JSON.stringify({ error: { message: 'An unknown error occurred', code } }));
      }));
      expect(r.mediaId).toBe('55');
    }
  });

  it('when looking up the new post fails', async () => {
    const r = await publish(live((res) => res.destroy(), true));
    expect(r.mediaId).toBeNull();
    expect(r.note).toMatch(/published/);
  });

  it('but still reports a refusal as a failure', async () => {
    const refused = publish(live((res) => {
      res.statusCode = 400;
      res.end('{"error":{"message":"Media ID is not available","code":9007}}');
    }));
    await expect(refused).rejects.toThrow('Media ID is not available');
  });
});

describe('waiting for Instagram to process media', () => {
  const graph = (meta: ReturnType<typeof fakeMeta>) => new GraphClient({ baseUrl: 'https://g.example', version: 'v27.0', appSecret: 's', fetchImpl: meta.fetchImpl });

  it('survives an outage and a rate limit', async () => {
    const meta = fakeMeta();
    let n = 0;
    meta.state.override = () => {
      n++;
      if (n <= 2) throw new TypeError('fetch failed');
      return n === 3 ? json({ error: { message: 'limit', code: 4 } }, 400) : json({ status_code: 'FINISHED' });
    };
    await waitForContainer(graph(meta), 't', '7', { pollMs: 10, timeoutMs: 10_000 });
    expect(n).toBe(4);
  });

  it('gives up at the deadline, and at once when the token is dead', async () => {
    const meta = fakeMeta();
    meta.state.override = () => json({ error: { message: 'busy', code: 4 } }, 400);
    await expect(waitForContainer(graph(meta), 't', '7', { pollMs: 10, timeoutMs: 60 })).rejects.toThrow(/did not say whether the media was ready.*Nothing was published/);
    meta.state.calls.length = 0;
    meta.state.override = () => json({ error: { message: 'expired', code: 190 } }, 400);
    await expect(waitForContainer(graph(meta), 't', '7', { pollMs: 10, timeoutMs: 10_000 })).rejects.toThrow('expired');
    expect(meta.state.calls).toHaveLength(1);
  });
});

describe('scheduler', () => {
  it('a second start on the same port exits with an error and leaves running jobs alone', async () => {
    const dataDir = tmpDir();
    const db = new Db(path.join(dataDir, 'tern.db'));
    cleanups.push(() => db.close());
    db.run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_1', 'W', 1)");
    db.run(`INSERT INTO plans (id, workspace_id, provider, steps, publish_at, time_zone, status, source, created_at, updated_at)
            VALUES ('plan_1', 'ws_1', 'meta_ig', '[]', 1, 'UTC', 'publishing', 'plan', 1, 1)`);
    const port = new URL(await rawServer((_req, res) => res.end())).port;
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/index.ts', import.meta.url))], {
      cwd: dataDir,
      env: { PATH: process.env['PATH'], PUBLIC_BASE_URL: `http://localhost:${port}`, PORT: port, DATA_DIR: dataDir, ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') },
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const code = await new Promise((r) => child.on('close', r));
    expect(code).toBe(1);
    expect(output).toContain('EADDRINUSE');
    expect(output).not.toContain('tern listening');
    expect(db.get<any>("SELECT status FROM plans WHERE id = 'plan_1'").status).toBe('publishing');
  }, 30_000);

  it('stopping waits for the running post and does not start the next one', async () => {
    const t = await startTern();
    const media = (await t.image()).id;
    const first = await t.plan(media, { dueInMs: -2000 });
    const second = await t.plan(media, { dueInMs: -1000 });
    t.meta.state.override = async (c) => {
      if (c.path.endsWith('/media_publish')) await sleep(100);
      return undefined;
    };
    void t.tern.scheduler.tick();
    await sleep(30);
    expect(t.status(first)).toBe('publishing');
    await t.tern.scheduler.stop();
    expect([t.status(first), t.status(second)]).toEqual(['published', 'approved']);
  });

  it('a slow post holds up later ones for its own account only, and those stay in order', async () => {
    const t = await startTern();
    const media = (await t.image()).id;
    const slow = await t.plan(media, { dueInMs: -4000, caption: 'slow' });
    const next = await t.plan(media, { dueInMs: -3000, caption: 'next' });
    const last = await t.plan(media, { dueInMs: -2000, caption: 'last' });
    const other = await t.plan(media, { dueInMs: -1000, caption: 'other', ig: IG_A2 });
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    t.meta.state.override = async (c) => {
      if (c.params['caption'] === 'slow') await gate;
      return undefined;
    };
    const tick = t.tern.scheduler.tick();
    await expect.poll(() => t.status(other)).toBe('published');
    expect([slow, next, last].map(t.status)).toEqual(['publishing', 'approved', 'approved']);
    // A post that becomes due while the slow one is still running goes out on the next tick.
    const late = await t.plan(media, { dueInMs: -10, ig: IG_A2 });
    void t.tern.scheduler.tick();
    await expect.poll(() => t.status(late)).toBe('published');
    release();
    await tick;
    expect([slow, next, last].map(t.status)).toEqual(['published', 'published', 'published']);
    const order = t.meta.state.calls.filter((c) => c.path === `${IG_A}/media` && c.method === 'POST').map((c) => c.params['caption']);
    expect(order).toEqual(['slow', 'next', 'last']);
  });

  it('runs at most five posts at a time', async () => {
    const t = await startTern();
    const media = (await t.image()).id;
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const ig = `30${i}`;
      t.ctx.db.run("INSERT INTO ig_accounts (workspace_id, ig_user_id, connection_id, page_id, username, updated_at) VALUES (?, ?, ?, 'p', ?, 1)", t.a, ig, `conn_${IG_A}`, ig);
      ids.push(await t.plan(media, { dueInMs: -1000 + i, ig }));
    }
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    t.meta.state.override = async () => void (await gate);
    const tick = t.tern.scheduler.tick();
    await sleep(20);
    expect(ids.map(t.status).filter((s) => s === 'publishing')).toHaveLength(5);
    release();
    await tick;
    expect(ids.map(t.status)).toEqual(Array(7).fill('published'));
  });

  it('sends a post that missed its time back for approval, and publishes it once approved again', async () => {
    const t = await startTern();
    const media = (await t.image()).id;
    const old = await t.plan(media, { dueInMs: -2 * HOUR });
    const recent = await t.plan(media, { dueInMs: -HOUR / 2 });
    await t.tern.scheduler.tick();
    expect([t.status(old), t.status(recent)]).toEqual(['pending_approval', 'published']);
    const listed = await (await t.tools(t.owner.id))('tern_schedule_list');
    expect(listed.plans[0]).toMatchObject({ planId: old, scheduled: false, approveUrl: `${t.base}/app/plans/${old}` });
    expect(listed.plans[0].error).toMatch(/was not published/);

    // A new draft replaces an earlier draft, but not a post that had been approved.
    const draft = { provider: 'meta_ig', steps: [{ op: 'ig_publish_image', args: { igAccountId: IG_A, mediaId: media } }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC' };
    expect((await (await t.tools(t.owner.id))('channel_submit_plan', draft)).status).toBe('pending_approval');
    expect(t.status(old)).toBe('pending_approval');

    const cookie = await t.login();
    const page = await t.open(`/app/plans/${old}`, cookie);
    expect(page.html).toContain('Tern could not start it within an hour');
    expect((await t.post(`/app/plans/${old}/approve`, page, cookie)).status).toBe(303);
    await t.tern.scheduler.tick();
    expect(t.tern.plans.get(old)).toMatchObject({ status: 'published', error: null });
  });
});

describe('approvals', () => {
  it('refuses an approval when the post was moved after the page was opened', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false });
    const cookie = await t.login();
    const seen = await t.open(`/app/plans/${id}`, cookie);
    const moved = await (await t.tools(t.member.id))('tern_schedule_move', { planId: id, publishAt: new Date(Date.now() + 2 * 60_000).toISOString() });
    expect(moved.applied).toBe(true);
    for (const form of [seen, { _csrf: seen._csrf }]) {
      const r = await t.post(`/app/plans/${id}/approve`, form, cookie);
      expect(r.status).toBe(409);
      expect(await r.text()).toContain('was changed after you opened the page');
    }
    expect(t.status(id)).toBe('pending_approval');
    const again = await t.open(`/app/plans/${id}`, cookie);
    expect((await t.post(`/app/plans/${id}/approve`, again, cookie)).status).toBe(303);
    expect(t.status(id)).toBe('approved');
  });

  it('refuses to confirm a move to a time that has passed', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id);
    const before = t.tern.plans.get(id)!.publishAt;
    const { changeId } = t.tern.plans.requestChange({ workspaceId: t.a, userId: t.member.id, planId: id, kind: 'move', publishAt: new Date(Date.now() + DAY).toISOString() });
    const cookie = await t.login();
    const fresh = await t.open(`/app/changes/${changeId}`, cookie);
    expect(fresh.html).toContain('>Confirm</button>');
    t.ctx.db.run('UPDATE plan_changes SET new_publish_at = ? WHERE id = ?', Date.now() - DAY, changeId!);
    expect((await t.open(`/app/changes/${changeId}`, cookie)).html).not.toContain('>Confirm</button>');
    const r = await t.post(`/app/changes/${changeId}/confirm`, fresh, cookie);
    expect(r.status).toBe(409);
    expect(await r.text()).toContain('already passed');
    expect(t.tern.plans.getChange(changeId!).status).toBe('obsolete');
    await t.tern.scheduler.tick();
    expect(t.tern.plans.get(id)).toMatchObject({ status: 'approved', publishAt: before });
  });

  it('copies external images at submission, so a later swap changes nothing', async () => {
    const picture = (background: string) => sharp({ create: { width: 1080, height: 1080, channels: 3, background } }).png().toBuffer();
    let served = await picture('#00ff00');
    const t = await startTern({ download: async () => served });
    const call = await t.tools(t.member.id);
    const submit = (steps: unknown[]) => call('channel_submit_plan', { provider: 'meta_ig', steps, publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true });
    const r = await submit([
      { op: 'ig_publish_image', args: { igAccountId: IG_A, imageUrl: 'https://example.com/one.png', altText: 'Green' } },
      { op: 'ig_publish_carousel', args: { igAccountId: IG_A, imageUrls: ['a', 'b', 'c', 'd', 'e'].map((n) => `https://example.com/${n}.png`) } },
    ]);
    expect(r.status).toBe('pending_approval');
    served = await picture('#ff0000');

    const [image, carousel] = t.tern.plans.get(r.planId)!.steps as any[];
    expect(image.args.imageUrl).toBeUndefined();
    expect(image.args.altText).toBe('Green');
    expect(carousel.args.mediaIds.map((id: string) => t.ctx.media.get(t.a, id)!.filename[0])).toEqual(['a', 'b', 'c', 'd', 'e']);
    const rec = t.ctx.media.get(t.a, image.args.mediaId)!;
    const pixel = await sharp(t.ctx.media.filePath(rec)).extract({ left: 5, top: 5, width: 1, height: 1 }).raw().toBuffer();
    expect(pixel[1]).toBeGreaterThan(200);
    expect(pixel[0]).toBeLessThan(60);
    expect((await t.open(`/app/plans/${r.planId}`, await t.login())).html).toContain(`<img src="${t.base}/m/${rec.id}/`);

    // A refused plan leaves nothing in the library.
    const before = t.ctx.media.list(t.a, undefined, 50).length;
    served = await sharp({ create: { width: 1080, height: 1920, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    expect((await submit([{ op: 'ig_publish_image', args: { igAccountId: IG_A, imageUrl: 'https://example.com/tall.jpg' } }])).error).toBe('bad_aspect_ratio');
    served = Buffer.from('<html>not an image</html>');
    expect((await submit([{ op: 'ig_publish_image', args: { igAccountId: IG_A, imageUrl: 'https://example.com/page' } }])).error).toBe('unsupported_type');
    expect(t.ctx.media.list(t.a, undefined, 50)).toHaveLength(before);
  });
});

describe('downloading from user-supplied addresses', () => {
  it('knows public addresses from private ones', () => {
    for (const ip of ['8.8.8.8', '46.4.78.55', '172.32.0.1', '2606:4700::1111']) expect([ip, isPublicAddress(ip)]).toEqual([ip, true]);
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', 'nonsense'])
      expect([ip, isPublicAddress(ip)]).toEqual([ip, false]);
  });

  it('never connects to this machine or its network', async () => {
    let hits = 0;
    const port = new URL(await rawServer((_req, res) => { hits++; res.end('secret'); })).port;
    for (const host of ['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '2130706433', 'localhost'])
      await expect(downloadPublicFile(`https://${host}:${port}/`, { maxBytes: 100 })).rejects.toThrow('not on the public internet');
    await expect(downloadPublicFile(`http://example.com/`, { maxBytes: 100 })).rejects.toThrow('only https');
    expect(hits).toBe(0);
  });

  it('follows redirects, and limits size, time and hops', async () => {
    const base = await rawServer((req, res) => {
      if (req.url === '/moved') return void res.writeHead(302, { location: '/file' }).end();
      if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
      if (req.url === '/missing') return void res.writeHead(404).end();
      if (req.url === '/slow') return;
      res.write('0123456789'); // no content-length
      res.end('0123456789');
    });
    const get = (p: string, maxBytes = 20) => downloadPublicFile(base + p, { maxBytes, timeoutMs: 300, allowPrivate: true });
    expect((await get('/moved')).toString()).toBe('01234567890123456789');
    await expect(get('/file', 19)).rejects.toThrow('larger than 19 bytes');
    await expect(get('/loop')).rejects.toThrow('too many redirects');
    await expect(get('/missing')).rejects.toThrow('HTTP 404');
    await expect(get('/slow')).rejects.toThrow('no complete answer');
  });
});

describe('MCP tools', () => {
  it('warns that a comment reply may have been posted when no answer arrives', async () => {
    const t = await startTern();
    const call = await t.tools(t.owner.id);
    t.meta.state.override = (c) => {
      if (c.path.endsWith('/replies') || c.path === `${IG_A}/media`) throw new TypeError('fetch failed');
      return undefined;
    };
    const reply = await call('meta_ig_reply_comment', { igAccountId: IG_A, commentId: '5', message: 'hi', confirm: true });
    expect(reply).toMatchObject({ ok: false, uncertain: true });
    expect(reply.hint).toMatch(/may have gone through/);
    expect(t.meta.state.calls.filter((c) => c.path === '5/replies')).toHaveLength(1);
    const read = await call('meta_ig_list_media', { igAccountId: IG_A });
    expect(read.ok).toBe(false);
    expect(read.uncertain).toBeUndefined();
    // Meta flags rate limits as transient too, but then the reply was refused: no doubt about it, and no second try.
    t.meta.state.calls.length = 0;
    t.meta.state.override = () => json({ error: { message: 'limit', code: 4, is_transient: true } }, 400);
    const limited = await call('meta_ig_reply_comment', { igAccountId: IG_A, commentId: '5', message: 'hi', confirm: true });
    expect(limited.uncertain).toBeUndefined();
    expect(limited.hint).toMatch(/rate limit/);
    await call('meta_ig_list_media', { igAccountId: IG_A });
    expect(t.meta.state.calls).toHaveLength(2);
  });

  it('lets only owners publish directly, unless the workspace auto-approves', async () => {
    const t = await startTern();
    const mediaId = (await t.image()).id;
    const member = await t.tools(t.member.id);
    const args = { igAccountId: IG_A, confirm: true };
    for (const [name, extra] of [
      ['meta_ig_publish_image', { mediaId }],
      ['meta_ig_publish_carousel', { mediaIds: [mediaId, 'med_other'] }],
      ['meta_ig_publish_reel', { mediaId }],
    ] as const)
      expect((await member(name, { ...args, ...extra })).error).toBe('owner_required');
    expect(t.meta.published()).toHaveLength(0);
    expect((await (await t.tools(t.owner.id))('meta_ig_publish_image', { ...args, mediaId })).published).toBe(true);
    setAutoApprove(t.ctx.db, t.a, true);
    expect((await member('meta_ig_publish_image', { ...args, mediaId })).published).toBe(true);
  });

  it('links to the workspace whose connection broke', async () => {
    const t = await startTern();
    t.ctx.db.run("UPDATE meta_connections SET status = 'needs_reconnect' WHERE workspace_id = ?", t.b);
    const r = await (await t.tools(t.owner.id, true))('meta_ig_list_media', { workspaceId: t.b });
    expect(r).toMatchObject({ error: 'reconnect_required', connectLink: `${t.base}/app/w/${t.b}/connect/instagram` });
  });

  it('lists the newest posts first and says when the list is cut', async () => {
    const t = await startTern();
    const upcoming = await t.plan((await t.image()).id);
    for (let i = 0; i < 60; i++)
      t.ctx.db.run(
        `INSERT INTO plans (id, workspace_id, provider, steps, publish_at, time_zone, status, source, created_at, updated_at)
         VALUES (?, ?, 'meta_ig', '[]', ?, 'UTC', 'published', 'plan', 1, 1)`,
        `plan_old${i}`, t.a, Date.now() - (i + 1) * DAY,
      );
    const call = await t.tools(t.owner.id);
    const all = await call('tern_schedule_list', { status: 'all' });
    expect([all.count, all.hasMore, all.plans[0].planId]).toEqual([50, true, upcoming]);
    expect(await call('tern_schedule_list', { status: 'all', limit: 61 })).toMatchObject({ count: 61, hasMore: false });
  });

  it('includes the last day of a date range', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id);
    const call = await t.tools(t.owner.id);
    const count = async (at: string) => {
      t.ctx.db.run('UPDATE plans SET publish_at = ? WHERE id = ?', Date.parse(at), id);
      return (await call('tern_schedule_list', { from: '2027-01-01', to: '2027-01-31', timeZone: 'Europe/Berlin' })).count;
    };
    expect(await count('2027-01-31T23:59:00+01:00')).toBe(1);
    expect(await count('2027-02-01T00:00:00+01:00')).toBe(0);
    expect((await call('tern_schedule_list', { to: '2027-02-30' })).error).toBe('invalid_argument');
  });

  it('reads long comment threads in full and marks the ones it cuts', async () => {
    const meta = fakeMeta();
    const replies = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));
    let total = 60;
    meta.state.override = (c) => {
      if (c.path === '9/comments')
        return json({ data: [{ id: '1', replies: { data: replies(25), paging: { cursors: { after: 'x' } } } }, { id: '2', replies: { data: replies(3), paging: { cursors: { after: 'x' } } } }, { id: '3' }] });
      const start = Number(c.params['after'] ?? 0);
      return json({ data: replies(total).slice(start, start + 50), paging: start + 50 < total ? { next: `https://g.example/v27.0/1/replies?limit=50&after=${start + 50}` } : {} });
    };
    const graph = new GraphClient({ baseUrl: 'https://g.example', version: 'v27.0', appSecret: 's', fetchImpl: meta.fetchImpl });
    const rows = await listComments(graph, 't', '9', 50, true);
    expect(rows.map((r) => [r.replies!.length, r.repliesTruncated])).toEqual([[60, undefined], [3, undefined], [0, undefined]]);
    expect(meta.state.calls.map((c) => c.path)).toEqual(['9/comments', '1/replies', '1/replies']);
    total = 500;
    const cut = (await listComments(graph, 't', '9', 50, true))[0]!;
    expect([cut.replies!.length, cut.repliesTruncated]).toEqual([200, true]);
    // A thread that can't be read in full keeps its first page; the other comments still arrive.
    const answer = meta.state.override;
    const failWith = (code: number) => (meta.state.override = (c) => (c.path === '1/replies' ? json({ error: { message: 'no', code } }, 400) : answer(c)));
    failWith(100);
    const partial = await listComments(graph, 't', '9', 50, true);
    expect(partial.map((r) => [r.replies!.length, r.repliesTruncated])).toEqual([[25, true], [3, undefined], [0, undefined]]);
    failWith(4);
    await expect(listComments(graph, 't', '9', 50, true)).rejects.toThrow('no');
  });
});

describe('access', () => {
  it('limits an app to the workspace picked at sign-in, unless all are allowed', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const client: any = { client_id: 'cid', client_name: 'App', redirect_uris: ['https://x.example/cb'] };
    t.ctx.db.run('INSERT INTO oauth_clients (client_id, data, created_at) VALUES (?, ?, 1)', 'cid', JSON.stringify(client));
    const connect = async (extra: Record<string, string>) => {
      let to = '';
      await t.tern.oauth.authorize(client, { redirectUri: client.redirect_uris[0], codeChallenge: 'c' } as any, { redirect: (_: number, u: string) => (to = u) } as any);
      const page = await t.open(to, cookie);
      expect(page.html).toContain('The app can use only this workspace, unless you tick the box.');
      const r = await t.post('/oauth/consent', { _csrf: page._csrf, req: page.req, workspace: t.a, action: 'approve', ...extra }, cookie);
      const tokens = await t.tern.oauth.exchangeAuthorizationCode(client, new URL(r.headers.get('location')!).searchParams.get('code')!);
      // The choice must survive a refresh.
      return (await t.tern.oauth.exchangeRefreshToken(client, tokens.refresh_token!)).access_token;
    };
    const call = async (token: string, name: string, args = {}) => {
      const r = await fetch(`${t.base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return JSON.parse(((await r.json()) as any).result.content[0].text);
    };
    const one = await connect({});
    expect((await call(one, 'tern_list_workspaces')).workspaces.map((w: any) => w.id)).toEqual([t.a]);
    const refused = await call(one, 'meta_ig_reply_comment', { workspaceId: t.b, commentId: '5', message: 'hi', confirm: true });
    expect(refused.error).toBe('workspace_not_allowed');
    expect(t.meta.state.calls).toHaveLength(0);
    const all = await connect({ all_workspaces: '1' });
    expect((await call(all, 'tern_list_workspaces')).workspaces.map((w: any) => w.id)).toEqual([t.a, t.b]);
    expect((await call(all, 'meta_page_list', { workspaceId: t.b })).ok).toBe(true);
    // The wider grant can be seen and revoked from every workspace it reaches.
    expect((await t.open(`/app/w/${t.b}`, cookie)).html).toContain('(all your workspaces)');
  });

  it('upgrades an existing database, limiting old connections to the workspace they picked', async () => {
    const dataDir = tmpDir();
    const file = path.join(dataDir, 'tern.db');
    new Db(file).close();
    // Back to the first version's tables, with a connection made then.
    const old = new DatabaseSync(file);
    old.exec(`ALTER TABLE oauth_codes DROP COLUMN all_workspaces; ALTER TABLE oauth_tokens DROP COLUMN all_workspaces; PRAGMA user_version = 1;
      INSERT INTO users (id, email, password_hash, created_at) VALUES ('usr_old', 'old@example.test', 'x', 1);
      INSERT INTO workspaces (id, name, created_at) VALUES ('ws_old', 'Old', 1);
      INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES ('ws_old', 'usr_old', 'owner', 1);`);
    old.prepare(`INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, scopes, resource, family_id, created_at, expires_at)
      VALUES (?, 'access', 'cid', 'usr_old', 'ws_old', '["mcp"]', 'https://t.example/mcp', 'fam_old', 1, ?)`).run(sha256Hex('old-token'), Date.now() + HOUR);
    old.close();
    const t = await startTern({ dataDir });
    const auth = await t.tern.oauth.verifyAccessToken('old-token');
    expect(auth.extra).toEqual({ userId: 'usr_old', workspaceId: 'ws_old', allWorkspaces: false });
  });

  it('keeps counting wrong passwords when another account signs in', async () => {
    const t = await startTern();
    const guess = async () => (await t.post('/login', { email: t.owner.email, password: 'wrong password' })).status;
    const codes: number[] = [];
    for (let i = 0; i < 14; i++) {
      if (i % 4 === 3) await t.post('/login', { email: t.member.email, password: PASSWORD });
      codes.push(await guess());
    }
    expect(codes.filter((c) => c === 401)).toHaveLength(10);
    expect(codes.slice(10)).toEqual([429, 429, 429, 429]);
  });

  it('does not count successful sign-ins against an address', async () => {
    const t = await startTern();
    for (let i = 0; i < 12; i++) await t.login();
  });

  it('voids unused sign-in codes when the password changes', async () => {
    const t = await startTern();
    const client: any = { client_id: 'cid', redirect_uris: ['https://x.example/cb'] };
    let to = '';
    await t.tern.oauth.authorize(client, { redirectUri: client.redirect_uris[0], codeChallenge: 'c' } as any, { redirect: (_: number, u: string) => (to = u) } as any);
    const code = new URL(t.tern.oauth.approvePending(new URL(to, t.base).searchParams.get('req')!, t.owner.id, t.a)).searchParams.get('code')!;
    await setUserPassword(t.ctx.db, t.owner.id, 'another password');
    await expect(t.tern.oauth.exchangeAuthorizationCode(client, code)).rejects.toThrow('Invalid authorization code');
  });

  it('keeps the data folder private, also one that was created before', async () => {
    const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
    const fresh = path.join(tmpDir(), 'data');
    await startTern({ dataDir: fresh });
    expect(mode(fresh)).toBe('700');
    const old = path.join(tmpDir(), 'data');
    fs.mkdirSync(old);
    fs.chmodSync(old, 0o755);
    await startTern({ dataDir: old });
    expect(mode(old)).toBe('700');
  });
});

describe('media library', () => {
  it('gives two simultaneous media_complete calls the same result', async () => {
    const t = await startTern();
    const video = Buffer.alloc(33 * 1024 * 1024);
    video.write('ftypisom', 4, 'latin1');
    const up = t.ctx.media.createUpload({ workspaceId: t.a, userId: t.owner.id, filename: 'v.mp4', mimeType: 'video/mp4', byteSize: video.length, purposes: [] });
    for (const p of up.multipart!.parts) await fetch(p.url, { method: 'PUT', body: new Uint8Array(video.subarray(p.byteStart, p.byteEnd + 1)) });
    const complete = () => t.ctx.media.complete(t.a, up.mediaId, undefined);
    const first = complete();
    const second = complete();
    // Joining a running completion must not let another workspace in.
    await expect(t.ctx.media.complete(t.b, up.mediaId, undefined)).rejects.toThrow('in this workspace');
    await sleep(5);
    const results = await Promise.all([first, second, complete()]);
    expect(results.map((r) => r.record.status)).toEqual(['ready', 'ready', 'ready']);
    expect(fs.statSync(t.ctx.media.filePath(results[0]!.record)).size).toBe(video.length);
  });

  it('serves media when the data folder has a dot in its path', async () => {
    const t = await startTern({ dataDir: path.join(tmpDir(), '.tern') });
    const rec = await t.image();
    const r = await fetch(t.ctx.media.signedUrl(rec, 60));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/jpeg');
    expect((await r.arrayBuffer()).byteLength).toBe(rec.byteSize);
  });
});

describe('publish times', () => {
  it('refuses dates and times that do not exist', () => {
    for (const s of ['2027-02-30T09:00', '2027-02-31T09:00:00Z', '2027-04-31T09:00:00+02:00', '2027-01-10T25:00', '2027-13-01T09:00', '2027-01-10T09:60', '2027-02-29T09:00'])
      expect(() => parseDateTimeInZone(s, 'Europe/Warsaw')).toThrow('does not exist');
    expect(parseDateTimeInZone('2028-02-29T09:00', 'UTC')).toBe(Date.parse('2028-02-29T09:00:00Z'));
  });

  it('accepts only ISO dates, with or without an offset', () => {
    for (const s of ['12-20-2026', '01-02-2027', 'Dec 20 2026 09:00 -0600', '2026-12-20', '2026-12-20T09:00+15:00', '2026-12-20T09:00+01:75'])
      expect(() => parseDateTimeInZone(s, 'America/Los_Angeles')).toThrow(RangeError);
    const at = Date.parse('2026-12-20T09:00:00Z');
    for (const s of ['2026-12-20T09:00Z', '2026-12-20T10:00+01:00', '2026-12-20T10:00:00+0100', '2026-12-20 03:00:00.123-06:00', '2026-12-20T14:30+05:30', '2026-12-20T05:30-03:30'])
      expect([s, parseDateTimeInZone(s, 'Asia/Tokyo')]).toEqual([s, at]);
  });

  it('ends a day at the next midnight of its zone', () => {
    expect(endOfDayInZone('2027-12-31', 'UTC')).toBe(Date.parse('2028-01-01T00:00:00Z'));
    // Clocks go forward that night: the day has 23 hours.
    expect(endOfDayInZone('2027-03-28', 'Europe/Berlin')).toBe(Date.parse('2027-03-28T22:00:00Z'));
  });
});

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
    const link = `<a href="/app/w/${t.b}/connect/instagram">Reconnect Instagram</a>`;
    const broken = (await t.open(`/app/w/${t.b}`, cookie)).html;
    expect(broken).toContain(`stopped working: The token expired. ${link}`);
    expect(broken).not.toContain('Connect Instagram to get started');
    t.ctx.db.run('DELETE FROM meta_connections WHERE workspace_id = ?', t.b);
    const empty = (await t.open(`/app/w/${t.b}`, cookie)).html;
    expect(empty).toContain('Connect Instagram to get started');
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
    expect(reports.length).toBe(12);
    for (const file of [...reports, 'plugin/porting/port_skills.py']) expect([file, read(file).split(reportLogo()).length]).toEqual([file, 2]);
  });
});

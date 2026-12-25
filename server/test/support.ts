/** A real Tern on its own data folder; only the networks are replaced, by small functions the test controls. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import sharp from 'sharp';
import { afterEach, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createContext } from '../src/context.js';
import type { Db } from '../src/db.js';
import type { Extension } from '../src/extension.js';
import { createMcpServer } from '../src/mcp/tools.js';
import type { Logger } from '../src/log.js';
import type { Mailer } from '../src/mail.js';
import { downloadPublicFile } from '../src/media/download.js';
import { createUser, createWorkspace, setMembership } from '../src/repo.js';

export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
export const PASSWORD = 'correct horse battery';
export const IG_A = '101';
export const IG_A2 = '102';
export const IG_B = '202';

export const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const closed = (db: Db): boolean => {
  try {
    db.get('SELECT 1');
    return false;
  } catch {
    return true;
  }
};

/** They grow with everything that people do. */
export const BIG_TABLES = ['plans', 'audit_log', 'oauth_tokens', 'media', 'memberships', 'web_sessions'];

/** Notes every statement from now on. Then returns those that go through all rows of a big table, or nearly all, and how. */
export function slowQueries(db: Db, tables = BIG_TABLES): () => string[] {
  const seen = new Set<string>();
  const prepare = db.raw.prepare.bind(db.raw);
  db.raw.prepare = (sql) => (seen.add(sql), prepare(sql));
  return () =>
    [...seen].flatMap((sql) => {
      const steps = /^\s*(SELECT|UPDATE|DELETE|WITH)/i.test(sql) ? (prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail) : [];
      const names = new Map([...sql.matchAll(/\b(?:FROM|JOIN|UPDATE)\s+(\w+)(?:\s+AS)?\s+(\w+)/gi)].map((m) => [m[2]!, m[1]!]));
      const slow = steps.filter((s) => {
        const [, how, table, key] = /^(SCAN|SEARCH) (\w+)(?:.* \((\w+)[^)]*\)$)?/.exec(s) ?? [];
        if (table === undefined || !tables.includes(names.get(table) ?? table)) return false;
        // Most posts are published or scheduled, so that alone narrows nothing. Only counting them is quick, without a look at the rows.
        const mostPosts = /^(status|action)$/.test(key ?? '') && !/AND \w+[=<>]| COVERING /.test(s) && /'(plan\.)?(published|approved)'/.test(sql);
        // An index with a WHERE holds few rows.
        return mostPosts || (how === 'SCAN' && !/ USING (COVERING )?INDEX (plans_youtube|plans_tiktok_later|audit_youtube|audit_ip|media_unfinished)$/.test(s));
      });
      return slow.length > 0 ? [`${sql.replace(/\s+/g, ' ')} -> ${slow.join(', ')}`] : [];
    });
}

/** SQL that takes away the indexes migration 14 and later ones add, for tests that turn a new database into an old one. */
export function dropNewIndexes(): string {
  const [, since] = fs.readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8').split('\n  // 14: ');
  return [...since!.matchAll(/CREATE INDEX (\w+)/g)].map(([, name]) => `DROP INDEX ${name};`).join(' ');
}

export function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tern-reg-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface MetaCall {
  method: string;
  path: string;
  params: Record<string, string>;
}
export type Handler = (call: MetaCall) => Response | undefined | Promise<Response | undefined>;
/** Answers a call to any address other than Meta's Graph API. */
export type NetHandler = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** Answers like Meta when all goes well; `override` can answer first, or throw to simulate a dead connection. */
export function fakeMeta(net?: NetHandler) {
  const state = { calls: [] as MetaCall[], override: undefined as Handler | undefined };
  const containers = new Map<string, Record<string, string>>();
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (net && url.hostname !== 'graph.facebook.com') return net(url, init);
    const body = init.body instanceof FormData ? [...init.body].map(([k, v]) => [k, typeof v === 'string' ? v : `file:${v.type}`] as const) : new URLSearchParams(String(init.body ?? ''));
    const params = Object.fromEntries(init.method === 'POST' ? body : url.searchParams);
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

export async function startTern(
  /** `host`: the name in Tern's own address. Passkeys need one, such as localhost. */
  o: { host?: string; dataDir?: string; download?: typeof downloadPublicFile; containerTimeoutSeconds?: number; net?: NetHandler; env?: Record<string, string>; extensions?: Extension[]; log?: Logger; mail?: Mailer } = {},
) {
  const dataDir = o.dataDir ?? tmpDir();
  const meta = fakeMeta(o.net);
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cfg = loadConfig({
    PUBLIC_BASE_URL: o.host ? base.replace('127.0.0.1', o.host) : base,
    ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    DATA_DIR: dataDir,
    META_APP_ID: '1',
    META_APP_SECRET: 's',
    ALLOW_PRIVATE_MEDIA_URLS: 'true',
    CONTAINER_POLL_MS: '10',
    ...(o.containerTimeoutSeconds ? { CONTAINER_TIMEOUT_SECONDS: String(o.containerTimeoutSeconds) } : {}),
    LOG_LEVEL: 'error',
    ...o.env,
  });
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const ctx = createContext(cfg, { fetchImpl: meta.fetchImpl, downloadImpl: o.download, log: o.log ?? quiet, mail: o.mail, extensions: o.extensions });
  const tern = createApp(ctx);
  server.on('request', tern.app);
  cleanups.push(async () => {
    await tern.scheduler.stop();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    if (!closed(ctx.db)) ctx.db.close();
  });

  const owner = await createUser(ctx.db, 'owner@example.test', PASSWORD);
  const member = await createUser(ctx.db, 'member@example.test', PASSWORD);
  const a = createWorkspace(ctx.db, 'Brand A', owner.id).id;
  const b = createWorkspace(ctx.db, 'Brand B', owner.id).id;
  setMembership(ctx.db, a, member.id, 'member');
  for (const [ws, ig] of [[a, IG_A], [a, IG_A2], [b, IG_B]] as const) {
    ctx.db.run(
      `INSERT INTO meta_connections (id, workspace_id, fb_user_id, user_token_enc, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'connected', ?, 1)`,
      `conn_${ig}`, ws, `fb${ig}`, ctx.keys.encrypt('token'), Date.now(),
    );
    ctx.db.run(
      "INSERT INTO ig_accounts (workspace_id, ig_user_id, connection_id, page_id, username, updated_at) VALUES (?, ?, ?, 'p', ?, 1)",
      ws, ig, `conn_${ig}`, `u${ig}`,
    );
  }

  const connect = async (userId: string, allWorkspaces: boolean) => {
    const mcp = createMcpServer({ ctx, plans: tern.plans, executor: tern.executor }, { userId, workspaceId: a, allWorkspaces, clientId: 'c' });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await mcp.connect(x);
    const client = new Client({ name: 't', version: '1' });
    await client.connect(y);
    return client;
  };
  const tools = async (userId: string, allWorkspaces = false) => {
    const client = await connect(userId, allWorkspaces);
    return async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
      const r: any = await client.callTool({ name, arguments: args });
      return JSON.parse(r.content[0].text);
    };
  };
  /** Everything that a tool answers with, not only its text. */
  const content = async (userId: string, name: string, args: Record<string, unknown>) =>
    ((await (await connect(userId, false)).callTool({ name, arguments: args })) as { content: Array<{ type: string; data?: string; mimeType?: string }> }).content;

  const image = async (width = 1080, height = 1080) => {
    const bytes = await sharp({ create: { width, height, channels: 3, background: '#336699' } }).jpeg().toBuffer();
    const up = ctx.media.createUpload({ workspaceId: a, userId: owner.id, filename: 'a.jpg', mimeType: 'image/jpeg', byteSize: bytes.length, purposes: [] });
    expect((await fetch(up.uploadUrl!, { method: 'PUT', body: new Uint8Array(bytes) })).status).toBe(200);
    return (await ctx.media.complete(a, up.mediaId, undefined)).record;
  };

  /** A file that Tern takes for an MP4, without repeating bytes at round offsets, so a part in the wrong place shows. */
  const video = async (size = 100_000) => {
    const bytes = Buffer.alloc(size, Buffer.from(Array.from({ length: 251 }, (_, i) => i)));
    Buffer.from('0000001c667479706d703432', 'hex').copy(bytes, 0);
    return { rec: await library(bytes), bytes };
  };
  /** A video whose header tells its length and its size. */
  const clip = async (facts: Parameters<typeof mp4>[0] = {}, padding = 90_000) => library(mp4(facts, padding));
  const library = async (bytes: Buffer) => {
    const size = bytes.length;
    const up = ctx.media.createUpload({ workspaceId: a, userId: owner.id, filename: 'a.mp4', mimeType: 'video/mp4', byteSize: size, purposes: [] });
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

  return { ctx, tern, meta, base, dataDir, owner, member, a, b, tools, content, image, video, clip, plan, status, post, login, open };
}

/** The boxes of an MP4 file, as far as Tern looks at them. */
export function mp4(o: { seconds?: number; width?: number; height?: number; turned?: boolean; long?: boolean } = {}, padding = 0): Buffer {
  const { seconds = 10, width = 1080, height = 1920 } = o;
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length + 8, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const numbers = (...n: number[]) => {
    const buf = Buffer.alloc(n.length * 4);
    n.forEach((x, i) => buf.writeInt32BE(x | 0, i * 4));
    return buf;
  };
  const one = 65536;
  const matrix = o.turned ? [0, one, 0, -one, 0, 0, 0, 0, 0x40000000] : [one, 0, 0, 0, one, 0, 0, 0, 0x40000000];
  const mvhd = o.long ? numbers(0x01000000, 0, 0, 0, 0, 1000, 0, Math.round(seconds * 1000), one) : numbers(0, 0, 0, 1000, Math.round(seconds * 1000), one);
  const track = (w: number, h: number) => box('trak', box('tkhd', numbers(7, 0, 0, 1, 0, Math.round(seconds * 1000), 0, 0, 0, 0, ...matrix, w * one, h * one)));
  return Buffer.concat([
    Buffer.from('0000001c667479706d703432000000006d70343269736f6d61766331', 'hex'),
    box('moov', box('mvhd', mvhd), track(0, 0), track(width, height)),
    box('mdat', Buffer.alloc(padding, 7)),
  ]);
}

/** A real HTTP server in Meta's place, for failures that happen below `fetch`. */
export async function rawServer(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => {
    s.closeAllConnections();
    return new Promise<void>((r) => s.close(() => r()));
  });
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

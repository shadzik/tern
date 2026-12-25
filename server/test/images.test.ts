/** Pictures that an AI makes: what OpenAI is asked, what ends up in the library, limits, refusals, and the label on posts. */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Charge, Extension, NewImage } from '../src/extension.js';
import { INTERRUPTED } from '../src/media/images.js';
import { saveConnection } from '../src/networks/store.js';
import type { OtherNetwork } from '../src/networks/types.js';
import { PlanError } from '../src/plans/common.js';
import { deleteWorkspace, lossFingerprint, whatGoes } from '../src/workspaces.js';
import { ENV, fakeNetworks } from './mock-networks.js';
import { DAY, IG_A, json, sleep, startTern } from './support.js';

// Nothing here takes long, and a picture that is never finished should not hold up the others for half a minute.
vi.setConfig({ testTimeout: 5000 });

const KEY = 'sk-test-0123456789';
const DONE = { usage: { input_tokens: 61, output_tokens: 1449, input_tokens_details: { text_tokens: 61, image_tokens: 0 } } };

/** What OpenAI sends: a JPEG of the size that was asked for, with a mark in it that Tern has to leave alone. */
async function painted(size: string, color = '#a04020'): Promise<Buffer> {
  const [width, height] = size.split('x').map(Number) as [number, number];
  return sharp({ create: { width, height, channels: 3, background: color } }).withExif({ IFD0: { Software: 'made-by-ai' } }).jpeg().toBuffer();
}

interface Asked {
  path: string;
  headers: Headers;
  body: any;
  signal: AbortSignal;
}

async function start(o: { env?: Record<string, string>; extension?: Partial<Extension>; answer?: (a: Asked, n: number) => Response | undefined | Promise<Response | undefined> } = {}) {
  const asked: Asked[] = [];
  const sent: Buffer[] = [];
  const net = fakeNetworks();
  const charges: Charge[] = [];
  const problems: Array<[string, Record<string, unknown> | undefined]> = [];
  const extension: Extension = { name: 'ears', onCharge: (c) => void charges.push(c), ...o.extension };
  const t = await startTern({
    env: { ...ENV, OPENAI_IMAGE_KEY: KEY, ...o.env },
    extensions: [extension],
    log: { debug() {}, info() {}, warn() {}, error: (m, d) => void problems.push([m, d]) },
    net: async (url, init) => {
      if (url.hostname !== 'api.openai.com') return net.net(url, init);
      const a: Asked = { path: `${init.method} ${url.pathname}`, headers: new Headers(init.headers), body: JSON.parse(String(init.body)), signal: init.signal! };
      asked.push(a);
      // Like a real connection, it ends when Tern doesn't want to wait any more.
      const given = new Promise<never>((_, reject) => a.signal.addEventListener('abort', () => reject(a.signal.reason)));
      given.catch(() => {});
      const own = await Promise.race([o.answer?.(a, asked.length), given]);
      if (own) return own;
      const bytes = await painted(a.body.size);
      sent.push(bytes);
      return json({ created: 1, data: [{ b64_json: bytes.toString('base64') }], ...DONE });
    },
  });
  const call = await t.tools(t.owner.id);
  const make = (args: Record<string, unknown> = {}) => call('media_create_image', { prompt: 'An empty clay court at sunrise, soft light', shape: 'portrait', ...args });
  const file = (id: string) => fs.readFileSync(t.ctx.media.filePath(t.ctx.media.get(t.a, id)!));
  return { t, net, asked, sent, charges, problems, call, make, file };
}
const ok = (r: any) => {
  expect(r.error).toBeUndefined();
  return r;
};
/** Resolves once `released` is called. */
function gate() {
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  return { open, release };
}
const no = (status: number, error: Record<string, unknown>, headers: Record<string, string> = {}) => new Response(JSON.stringify({ error: { message: 'No.', type: 'invalid_request_error', code: null, param: null, ...error } }), { status, headers });
const until = async (test: () => boolean) => {
  for (let i = 0; i < 200 && !test(); i++) await sleep(10);
  expect(test()).toBe(true);
};

describe('without a key', () => {
  it('offers nothing', async () => {
    const { t, call } = await start({ env: { OPENAI_IMAGE_KEY: ' ' } });
    expect(t.ctx.images).toBeUndefined();
    const client = await call('tern_health', { checkMeta: false });
    expect(client.capabilities.createPictures).toBe(false);
    await expect(call('media_create_image', { prompt: 'A court', shape: 'square' })).rejects.toThrow();
  });

  it('knows its settings', () => {
    const base = { PUBLIC_BASE_URL: 'https://tern.example', ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') };
    expect(loadConfig(base).images).toBeNull();
    expect(loadConfig({ ...base, OPENAI_IMAGE_KEY: 'k' }).images).toEqual({ key: 'k', model: 'gpt-image-2.6-flare', quality: 'medium' });
    expect(loadConfig({ ...base, OPENAI_IMAGE_KEY: 'k', OPENAI_IMAGE_MODEL: 'gpt-image-2.6-sunburst', OPENAI_IMAGE_QUALITY: 'high' }).images).toEqual({ key: 'k', model: 'gpt-image-2.6-sunburst', quality: 'high' });
    expect(() => loadConfig({ ...base, OPENAI_IMAGE_KEY: 'k', OPENAI_IMAGE_QUALITY: 'best' })).toThrow('OPENAI_IMAGE_QUALITY');
  });
});

describe('making a picture', () => {
  it('asks OpenAI, keeps the file as it came and shows it', async () => {
    const { t, call, make, asked, sent, charges, file } = await start();
    expect((await call('tern_health', { checkMeta: false })).capabilities.createPictures).toBe(true);
    const r = ok(await make());
    expect(r.media).toMatchObject({ filename: 'ai-an-empty-clay-court-at-sunrise.jpg', kind: 'image', mimeType: 'image/jpeg', width: 1088, height: 1360, status: 'ready', convertedFrom: null, madeWithAi: true });
    expect(r.media.url).toContain('/m/med_');
    expect(asked).toHaveLength(1);
    expect(asked[0]!.path).toBe('POST /v1/images/generations');
    expect(asked[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    const { safety_identifier: who, ...body } = asked[0]!.body;
    expect(body).toEqual({ model: 'gpt-image-2.6-flare', prompt: 'An empty clay court at sunrise, soft light', size: '1088x1360', quality: 'medium', output_format: 'jpeg', output_compression: 90 });
    // The same person every time, but nobody can tell who that is.
    expect(who).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(asked[0]!.body)).not.toContain(t.owner.id);
    ok(await make({ shape: 'square' }));
    expect(asked[1]!.body.safety_identifier).toBe(who);

    // Byte by byte, with the marks that say where it is from.
    expect(file(r.media.mediaId).equals(sent[0]!)).toBe(true);
    expect(charges[0]).toEqual({ network: 'openai', what: 'image', count: 1, workspaceId: t.a, model: 'gpt-image-2.6-flare', tokens: { text: 61, image: 0, output: 1449 } });
    expect(charges).toHaveLength(2);
    expect(t.ctx.db.all("SELECT workspace_id, user_id, detail FROM audit_log WHERE action = 'media.create_image' ORDER BY id")[0]).toEqual({ workspace_id: t.a, user_id: t.owner.id, detail: JSON.stringify({ mediaId: r.media.mediaId, model: 'gpt-image-2.6-flare' }) });
    // It can be used like any other file, and the list says what it is.
    const own = await t.image();
    const { media } = await call('media_list');
    expect(media.map((m: any) => [m.mediaId === own.id, m.madeWithAi])).toEqual(expect.arrayContaining([[true, undefined], [false, true], [false, true]]));
  });

  it('shows the picture to the AI', async () => {
    const { t } = await start();
    const content = await t.content(t.owner.id, 'media_create_image', { prompt: 'A court', shape: 'landscape' });
    expect(content.map((c) => c.type)).toEqual(['text', 'image']);
    const small = await sharp(Buffer.from(content[1]!.data!, 'base64')).metadata();
    expect([small.width, small.height]).toEqual([768, 432]);
  });

  it('has a size for every shape that the networks and the library take as it is', async () => {
    const { make, asked } = await start();
    const sizes = [];
    for (const shape of ['square', 'portrait', 'story', 'landscape']) {
      const { media } = ok(await make({ shape }));
      expect(asked.at(-1)!.body.size).toBe(`${media.width}x${media.height}`);
      expect(media.convertedFrom).toBeNull();
      // What OpenAI allows.
      expect([media.width % 16, media.height % 16]).toEqual([0, 0]);
      expect(media.width * media.height).toBeGreaterThanOrEqual(655_360);
      sizes.push(media.width / media.height);
    }
    expect(sizes).toEqual([1, 0.8, 9 / 16, 16 / 9]);
    expect((await make({ shape: 'round' }).catch((e) => ({ error: String(e) }))).error).toBeTruthy();
    expect(asked).toHaveLength(4);
  });

  it('names a file after what is on it', async () => {
    const { t, make } = await start();
    const name = async (prompt: string) => t.ctx.media.get(t.a, ok(await make({ prompt })).media.mediaId)!.filename;
    expect(await name('Röstung: 3 Säcke Kaffee, “Café” am Morgen und mehr')).toBe('ai-rostung-3-sacke-kaffee-cafe-am.jpg');
    expect(await name('../../etc/passwd')).toBe('ai-etc-passwd.jpg');
    expect(await name('テニスコート')).toBe('ai-picture.jpg');
  });

  it('goes by pictures from the library, without what a camera wrote into them', async () => {
    const { t, make, asked } = await start();
    const bytes = await sharp({ create: { width: 1200, height: 3000, channels: 3, background: '#336699' } }).withExif({ IFD0: { Copyright: 'secret-place' } }).jpeg().toBuffer();
    const own = await t.ctx.media.receive({ workspaceId: t.a, userId: t.owner.id, filename: 'racket.jpg', mayAdd: () => true }, (async function* () { yield bytes; })());
    const other = await t.image();
    t.ctx.db.run('UPDATE media SET used_at = 5 WHERE id = ?', own.id);
    ok(await make({ prompt: 'The same racket on grass', referenceMediaIds: [own.id, other.id, own.id] }));
    // Somebody still works with this one, so the days start again after which a server may delete it.
    const usedAt = (id: string) => t.ctx.db.get<{ used_at: number | null }>('SELECT used_at FROM media WHERE id = ?', id)!.used_at;
    expect([usedAt(own.id)! > Date.now() - 60_000, usedAt(other.id)]).toEqual([true, null]);
    expect(asked[0]!.path).toBe('POST /v1/images/edits');
    const { images } = asked[0]!.body;
    // Each one once, and in the order that was given.
    expect(images).toHaveLength(2);
    const [first, second] = images.map((i: any) => Buffer.from(/^data:image\/jpeg;base64,(.+)$/.exec(i.image_url)![1]!, 'base64'));
    const size = async (b: Buffer) => sharp(b).metadata().then((m) => [m.width, m.height, m.exif]);
    expect(await size(first)).toEqual([614, 1536, undefined]);
    expect(await size(second)).toEqual([1080, 1080, undefined]);
  });

  it('refuses references that are not pictures of this workspace', async () => {
    const { t, make, asked } = await start();
    const { rec: video } = await t.video();
    const [foreign, failed] = [await t.image(), await t.image()];
    t.ctx.db.run('UPDATE media SET workspace_id = ? WHERE id = ?', t.b, foreign.id);
    t.ctx.db.run("UPDATE media SET status = 'failed' WHERE id = ?", failed.id);
    for (const id of [video.id, foreign.id, failed.id, 'med_nothing']) {
      expect(await make({ referenceMediaIds: [id] })).toMatchObject({ error: 'media_not_found', message: expect.stringContaining(id) });
    }
    expect(asked).toHaveLength(0);
    expect(t.ctx.db.all('SELECT id FROM media WHERE ai_model IS NOT NULL')).toEqual([]);
  });

  it('answers in time, and the picture comes later', async () => {
    const { open, release } = gate();
    const { t, call, make, asked, charges } = await start({ env: { PUBLISH_WAIT_SECONDS: '0' }, answer: async () => void (await open) });
    const r = ok(await make());
    expect(r).toMatchObject({ status: 'creating', message: expect.stringContaining('media_get') });
    const look = async () => (await call('media_get', { mediaId: r.mediaId })).media;
    expect(await look()).toMatchObject({ status: 'creating', byteSize: null, madeWithAi: true });
    expect((await look()).url).toBeUndefined();
    // Nothing can be done with it yet.
    expect(await call('media_complete', { mediaId: r.mediaId })).toMatchObject({ error: 'creating' });
    expect(await call('media_delete', { mediaIds: [r.mediaId], confirm: true })).toMatchObject({ deleted: [], kept: [r.mediaId] });
    expect((await call('media_list')).count).toBe(0);
    expect(await call('channel_submit_plan', { provider: 'meta_ig', steps: [{ op: 'ig_publish_image', args: { igAccountId: IG_A, mediaId: r.mediaId } }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC' })).toMatchObject({ error: 'media_not_ready' });
    expect(charges).toHaveLength(0);
    release();
    await until(() => t.ctx.media.get(t.a, r.mediaId)!.status === 'ready');
    expect(await look()).toMatchObject({ status: 'ready', width: 1088 });
    expect(asked).toHaveLength(1);
    expect(charges).toHaveLength(1);
  });
});

describe('when OpenAI says no', () => {
  const cases: Array<[string, () => Response, { error: string; message: RegExp }, boolean]> = [
    ['its safety rules', () => no(400, { code: 'moderation_blocked', type: 'image_generation_user_error', moderation_details: { moderation_stage: 'input', categories: ['violence', 'harassment'] } }), { error: 'image_refused', message: /safety rules.*\(violence, harassment\)/ }, false],
    ['its safety rules, without a reason', () => no(400, { code: 'moderation_blocked' }), { error: 'image_refused', message: /this picture\. Describe/ }, false],
    ['a wrong request', () => no(400, { message: 'Too many words.' }), { error: 'image_refused', message: /did not accept this: Too many words\./ }, false],
    ['a wrong key', () => no(401, { code: 'invalid_api_key', message: `Incorrect API key provided: ${KEY}.` }), { error: 'images_unavailable', message: /whoever runs the server/ }, true],
    ['a country or an unverified organization', () => no(403, { message: 'Your organization must be verified.' }), { error: 'images_unavailable', message: /whoever runs the server/ }, true],
    ['an unknown model', () => no(404, { code: 'model_not_found' }), { error: 'images_unavailable', message: /whoever runs the server/ }, true],
    ['no money left', () => no(429, { type: 'insufficient_quota', code: 'insufficient_quota' }), { error: 'images_unavailable', message: /whoever runs the server/ }, true],
    ['no money left, in other words', () => no(429, { type: 'insufficient_quota' }), { error: 'images_unavailable', message: /whoever runs the server/ }, true],
    ['a spending limit', () => no(429, { type: 'requests', code: 'project_spend_limit_exceeded' }), { error: 'images_unavailable', message: /whoever runs the server/ }, true],
    ['too many requests for a longer time', () => no(429, { code: 'rate_limit_exceeded' }, { 'retry-after': '60' }), { error: 'images_busy', message: /few minutes/ }, false],
    ['an answer without a picture', () => json({ data: [] }), { error: 'image_failed', message: /without a picture/ }, true],
    ['something that is no picture', () => json({ data: [{ b64_json: Buffer.from('hello').toString('base64') }] }), { error: 'unrecognized_file', message: /not a JPEG/ }, false],
  ];
  it.each(cases)('says so: %s', async (_what, answer, expected, isLogged) => {
    const { t, call, make, asked, charges, problems } = await start({ answer });
    expect(await make()).toMatchObject({ ok: false, error: expected.error, message: expect.stringMatching(expected.message) });
    // Asking again would not help, or not soon enough.
    expect(asked).toHaveLength(1);
    expect(charges).toHaveLength(expected.error === 'unrecognized_file' ? 1 : 0);
    // Whoever runs the server hears about what only they can solve, and never sees the key.
    expect(problems).toHaveLength(isLogged ? 1 : 0);
    expect(JSON.stringify(problems)).not.toContain(KEY);
    const { id, error } = t.ctx.db.get<{ id: string; error: string }>('SELECT id, error FROM media')!;
    expect(error).toMatch(expected.message);
    expect(await call('media_get', { mediaId: id })).toMatchObject({ media: { status: 'failed', error } });
    expect(fs.existsSync(path.join(t.dataDir, 'media', id))).toBe(false);
    // The next one is not held up.
    expect((await call('media_list')).count).toBe(0);
  });

  it('tries again when the problem passes', async () => {
    const { make, asked, charges } = await start({
      answer: (_a, n) => (n === 1 ? no(429, { code: 'rate_limit_exceeded' }, { 'retry-after': '0.01' }) : n === 2 ? no(503, { code: 'server_is_overloaded' }, { 'retry-after': '0.01' }) : undefined),
    });
    ok(await make());
    expect(asked).toHaveLength(3);
    expect(charges).toHaveLength(1);
  });

  it('gives up after three times', async () => {
    const { make, asked } = await start({ answer: () => no(500, {}, { 'retry-after': '0.01' }) });
    expect(await make()).toMatchObject({ error: 'images_busy' });
    expect(asked).toHaveLength(3);
  });

  it('does not repeat a request that may have been paid for', async () => {
    const { make, asked, charges } = await start({
      answer: () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(await make()).toMatchObject({ error: 'images_busy', message: expect.stringContaining('did not answer in time') });
    expect(asked).toHaveLength(1);
    expect(charges).toHaveLength(0);
  });
});

describe('limits', () => {
  it('makes three at a time for a workspace', async () => {
    const { open, release } = gate();
    const { t, make, asked, call } = await start({ env: { PUBLISH_WAIT_SECONDS: '0' }, answer: async () => void (await open) });
    const all = await Promise.all([make(), make(), make(), make()]);
    expect(all.map((r) => r.error ?? r.status).sort()).toEqual(['creating', 'creating', 'creating', 'too_many_images']);
    // Another workspace has its own three.
    const everywhere = await t.tools(t.owner.id, true);
    expect(await everywhere('media_create_image', { workspaceId: t.b, prompt: 'A court', shape: 'square' })).toMatchObject({ status: 'creating' });
    release();
    await until(() => t.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM media WHERE status = 'ready'")!.n === 4);
    expect(ok(await make()).status).toBe('creating');
    expect(asked).toHaveLength(5);
    expect((await call('media_list')).count).toBeGreaterThanOrEqual(3);
  });

  it('lets an extension count, with those that are not done yet', async () => {
    const { open, release } = gate();
    const seen: NewImage[] = [];
    let used = 0;
    const { t, make, asked } = await start({
      env: { PUBLISH_WAIT_SECONDS: '0' },
      answer: async () => void (await open),
      extension: {
        onCharge: (c) => void (used += c.count),
        beforeImage: (image) => {
          seen.push(image);
          if (used + image.running >= 2) throw new PlanError('image_limit', 'Two pictures a month.', { used });
        },
      },
    });
    const all = await Promise.all([make(), make(), make()]);
    expect(all.map((r) => r.error ?? r.status).sort()).toEqual(['creating', 'creating', 'image_limit']);
    expect(seen).toEqual([0, 1, 2].map((running) => ({ workspaceId: t.a, userId: t.owner.id, running })));
    release();
    await until(() => used === 2);
    expect(await make()).toMatchObject({ error: 'image_limit', message: 'Two pictures a month.' });
    expect(seen.at(-1)!.running).toBe(0);
    expect(asked).toHaveLength(2);
    // Nothing is left of what was refused.
    expect(t.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM media')!.n).toBe(2);
  });

  it('counts a picture that failed as not used', async () => {
    const running: number[] = [];
    const { make } = await start({ answer: () => no(400, {}), extension: { beforeImage: (i) => void running.push(i.running) } });
    await make();
    await make();
    expect(running).toEqual([0, 0]);
  });

  it('asks whether there is room for the file', async () => {
    const { make, asked, t } = await start({
      extension: {
        beforeUpload: ({ bytes }) => {
          if (bytes > 1_000_000) throw new PlanError('storage_full', 'No room.');
        },
      },
    });
    expect(await make()).toMatchObject({ error: 'storage_full' });
    expect(asked).toHaveLength(0);
    expect(t.ctx.db.get('SELECT 1 FROM media')).toBeUndefined();
  });

  it('is for members too, but only of this workspace', async () => {
    const { t, asked } = await start();
    const member = await t.tools(t.member.id);
    ok(await member('media_create_image', { prompt: 'A court', shape: 'square' }));
    expect(await member('media_create_image', { workspaceId: t.b, prompt: 'A court', shape: 'square' })).toMatchObject({ error: 'workspace_forbidden' });
    expect(asked).toHaveLength(1);
  });
});

describe('when the server stops', () => {
  it('gives up what is not finished, and takes nothing new', async () => {
    const { t, call, make, asked, charges, problems } = await start({
      env: { PUBLISH_WAIT_SECONDS: '0' },
      answer: () => new Promise(() => {}),
    });
    const { mediaId } = ok(await make());
    await until(() => asked.length === 1);
    await t.tern.scheduler.stop();
    expect((await call('media_get', { mediaId })).media).toMatchObject({ status: 'failed', error: INTERRUPTED });
    expect(fs.existsSync(path.join(t.dataDir, 'media', mediaId))).toBe(false);
    expect(await make()).toMatchObject({ error: 'interrupted' });
    expect([asked.length, charges.length, problems.length]).toEqual([1, 0, 0]);
  });

  it('does not wait for its next try', async () => {
    const { t, call, make, asked } = await start({ env: { PUBLISH_WAIT_SECONDS: '0' }, answer: () => no(503, {}, { 'retry-after': '29' }) });
    const { mediaId } = ok(await make());
    await until(() => asked.length === 1);
    await sleep(50);
    await t.tern.scheduler.stop();
    expect((await call('media_get', { mediaId })).media).toMatchObject({ status: 'failed', error: INTERRUPTED });
  });

  it('cleans up after a crash, but not what has just been started', async () => {
    const { open, release } = gate();
    const { t, call, make } = await start({ env: { PUBLISH_WAIT_SECONDS: '0' }, answer: async () => void (await open) });
    const [left, fresh] = [ok(await make()).mediaId, ok(await make()).mediaId];
    const upload = t.ctx.media.createUpload({ workspaceId: t.a, userId: t.owner.id, filename: 'a.jpg', mimeType: 'image/jpeg', byteSize: 5, purposes: [] }).mediaId;
    t.ctx.db.run('UPDATE media SET created_at = created_at - 60000 WHERE id IN (?, ?)', left, upload);
    t.tern.scheduler.start();
    const state = async (mediaId: string) => (await call('media_get', { mediaId })).media.status;
    expect([await state(left), await state(fresh), await state(upload)]).toEqual(['failed', 'creating', 'uploading']);
    release();
    await until(() => t.ctx.media.get(t.a, fresh)!.status === 'ready');
  });
});

it('leaves nothing behind in a workspace that is deleted meanwhile', async () => {
  const { open, release } = gate();
  const { t, asked, charges, problems } = await start({ answer: async () => void (await open) });
  const { mediaId, done } = t.ctx.images!.start({ workspaceId: t.a, userId: t.owner.id, prompt: 'A court', shape: 'square', references: [] });
  await until(() => asked.length === 1);
  await deleteWorkspace(t.ctx, t.a, t.owner.id, lossFingerprint(whatGoes(t.ctx.db, t.a)));
  release();
  expect(await done).toMatchObject({ code: 'not_found' });
  expect(t.ctx.db.get('SELECT 1 FROM media WHERE id = ?', mediaId)).toBeUndefined();
  expect(fs.existsSync(path.join(t.dataDir, 'media', mediaId))).toBe(false);
  expect([charges.length, problems.length]).toEqual([0, 0]);
});

describe('the AI label', () => {
  /** A picture made by Tern, an ordinary one, and a video. */
  async function files() {
    const s = await start();
    const made = ok(await s.make()).media.mediaId as string;
    const own = (await s.t.image()).id;
    const video = (await s.t.video()).rec.id;
    const submit = async (provider: string, op: string, args: Record<string, unknown>) => {
      const r = await s.call('channel_submit_plan', { provider, steps: [{ op, args }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true });
      return { ...ok(r), step: s.t.tern.plans.get(r.planId)!.steps[0]!.args as Record<string, unknown> };
    };
    const connect = (network: OtherNetwork, id: string) =>
      saveConnection(s.t.ctx.db, s.t.ctx.keys, {
        workspaceId: s.t.a, userId: s.t.owner.id, network,
        tokens: { accessToken: 'x', expiresAt: null, refreshToken: null, refreshExpiresAt: null, scopes: [] },
        found: { account: { id: `login-${network}`, name: 'z' }, channels: [{ id, name: network, token: 'PAGE' }] },
      });
    return { ...s, made, own, video, submit, connect };
  }

  it('is on every kind of Instagram post with such a picture', async () => {
    const { t, call, made, own, video } = await files();
    const posted = async (tool: string, args: Record<string, unknown>) => {
      t.meta.state.calls.length = 0;
      ok(await call(tool, { igAccountId: IG_A, ...args, confirm: true }));
      return t.meta.state.calls.filter((c) => c.path === `${IG_A}/media` && c.method === 'POST').map((c) => [c.params['media_type'] ?? 'IMAGE', c.params['is_carousel_item'], c.params['is_ai_generated']]);
    };
    expect(await posted('meta_ig_publish_image', { mediaId: made })).toEqual([['IMAGE', undefined, 'true']]);
    expect(await posted('meta_ig_publish_image', { mediaId: own })).toEqual([['IMAGE', undefined, undefined]]);
    // Instagram refuses the label on the slides.
    expect(await posted('meta_ig_publish_carousel', { mediaIds: [own, made] })).toEqual([['IMAGE', 'true', undefined], ['IMAGE', 'true', undefined], ['CAROUSEL', undefined, 'true']]);
    expect(await posted('meta_ig_publish_story', { mediaIds: [made, own] })).toEqual([['STORIES', undefined, 'true'], ['STORIES', undefined, undefined]]);
    // For anything else, somebody has to say so. And whoever decides against it is right.
    expect(await posted('meta_ig_publish_reel', { mediaId: video })).toEqual([['REELS', undefined, undefined]]);
    expect(await posted('meta_ig_publish_reel', { mediaId: video, madeWithAi: true })).toEqual([['REELS', undefined, 'true']]);
    expect(await posted('meta_ig_publish_image', { mediaId: made, madeWithAi: false })).toEqual([['IMAGE', undefined, undefined]]);
  });

  it('is on Threads, TikTok and X, and elsewhere there is a hint', async () => {
    const { made, own, submit, connect } = await files();
    connect('threads', '26300000000000001');
    connect('tiktok', '-000Coach_1');
    connect('x', '900');
    connect('meta_pages', '700');
    connect('linkedin_profile', 'pErSon');
    for (const [provider, op] of [['threads', 'threads_create_post'], ['tiktok', 'tiktok_create_post'], ['x', 'x_create_post']] as const) {
      const labeled = await submit(provider, op, { mediaIds: [own, made] });
      expect(labeled.step['madeWithAi']).toBe(true);
      expect(labeled.warning).toBeUndefined();
      expect((await submit(provider, op, { mediaIds: [own] })).step).not.toHaveProperty('madeWithAi');
      expect((await submit(provider, op, { mediaIds: [made], madeWithAi: false })).step['madeWithAi']).toBe(false);
    }
    const page = await submit('meta_pages', 'page_create_post', { mediaIds: [made], message: 'x' });
    expect(page.step).not.toHaveProperty('madeWithAi');
    expect(page.warning).toMatch(/made with AI, and Tern can't put a label on it on Facebook/);
    expect((await submit('linkedin_profile', 'linkedin_profile_create_post', { mediaIds: [made], text: 'x' })).warning).toContain('on LinkedIn');
    expect((await submit('tiktok', 'tiktok_send_draft', { mediaIds: [made] })).warning).toContain('on TikTok');
    expect((await submit('meta_pages', 'page_create_post', { mediaIds: [own], message: 'x' })).warning).toBeUndefined();
  });

  it('can be taken off by the owner, who sees which pictures it is about', async () => {
    const { t, made, own, video, submit, connect } = await files();
    const cookie = await t.login();
    const { planId } = await submit('meta_ig', 'ig_publish_carousel', { igAccountId: IG_A, mediaIds: [own, made], caption: 'Two' });
    const review = async (id: string, lang = 'en') => (await fetch(`${t.base}/app/plans/${id}`, { headers: { cookie, 'accept-language': lang } })).text();
    expect(await review(planId)).toContain('Made with AI: picture 2');
    expect(await review(planId)).toMatch(/<dt>Labeled as made with AI<\/dt><dd>Yes<\/dd>/);
    expect(await review(planId, 'de')).toContain('Mit KI erstellt: Bild 2');
    expect(await review(planId, 'pl')).toContain('Utworzono z użyciem AI: obraz 2');

    const save = async (id: string, value: string) => {
      const { html, _csrf, version } = await t.open(`/app/plans/${id}/edit`, cookie);
      const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)![1]!;
      expect(html).toMatch(new RegExp(`<select id="s0.madeWithAi" name="s0.madeWithAi">.*value="${value === 'true' ? 'false' : 'true'}" selected`));
      expect((await t.post(`/app/plans/${id}/edit`, { _csrf, version, day: field('day'), time: field('time'), 's0.madeWithAi': value }, cookie)).status).toBe(303);
      return (t.tern.plans.get(id)!.steps[0]!.args as Record<string, unknown>)['madeWithAi'];
    };
    // Tern doesn't put it back.
    expect(await save(planId, 'false')).toBe(false);
    expect(await review(planId)).toMatch(/<dt>Labeled as made with AI<\/dt><dd>No<\/dd>/);
    expect(await save(planId, 'true')).toBe(true);

    // On a network without a label, the owner still sees it, also on the cover of a video.
    connect('meta_pages', '700');
    const page = await submit('meta_pages', 'page_create_post', { mediaIds: [made], message: 'x' });
    expect(await review(page.planId)).toContain('This picture was made with AI.');
    const reel = await submit('meta_ig', 'ig_publish_reel', { igAccountId: IG_A, mediaId: video, coverMediaId: made });
    expect(reel.step).not.toHaveProperty('madeWithAi');
    expect(await review(reel.planId)).toContain('This picture was made with AI.');
    const plain = await submit('meta_ig', 'ig_publish_image', { igAccountId: IG_A, mediaId: own });
    expect(await review(plain.planId)).not.toContain('made with AI');
  });

  it('stands under each frame of a sequence of stories', async () => {
    const { t, made, own, call } = await files();
    const cookie = await t.login();
    const steps = [own, made].map((mediaId) => ({ op: 'ig_publish_story', args: { igAccountId: IG_A, mediaId } }));
    const { planId } = ok(await call('channel_submit_plan', { provider: 'meta_ig', steps, publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC' }));
    const { html } = await t.open(`/app/plans/${planId}`, cookie);
    const [first, second] = [...html.matchAll(/<li><strong>\d<\/strong>(.*?)<\/li>/gs)].map((m) => m[1]!);
    expect(first).not.toContain('AI');
    expect(second).toContain('This picture was made with AI.');
    expect(second).toContain('Labeled as made with AI: Yes');
    // Only that frame has something to decide.
    const edit = (await t.open(`/app/plans/${planId}/edit`, cookie)).html;
    expect(edit).not.toContain('name="s0.');
    expect(edit).toContain('name="s1.madeWithAi"');
  });

  it('is shown with the files, and is in the download of the data', async () => {
    const { t, made } = await files();
    const cookie = await t.login();
    const page = async (lang: string) => (await fetch(`${t.base}/app/w/${t.a}/files`, { headers: { cookie, 'accept-language': lang } })).text();
    for (const [lang, text] of [['en', ', made with AI</span>'], ['de', ', mit KI erstellt</span>'], ['pl', ', utworzono z użyciem AI</span>']] as const) {
      expect((await page(lang)).split(text)).toHaveLength(2);
    }
    const { prepareExport } = await import('../src/account/export.js');
    const parts: Buffer[] = [];
    for await (const part of prepareExport(t.ctx, t.owner.id).stream()) parts.push(part);
    const text = Buffer.concat(parts).toString('latin1');
    const media = [...text.matchAll(/"id": "(med_[\w-]+)",[^{}]*?"madeWithAi": (true|false)/g)].map((m) => [m[1] === made, m[2]]);
    expect(media.sort()).toEqual([[false, 'false'], [false, 'false'], [true, 'true']]);
  });
});

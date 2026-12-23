/** Uploading files on the website: the form as it arrives in pieces, and what Tern does with it. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { storageOf } from '../src/media/library.js';
import { MEDIA_LIMITS, sniffMime } from '../src/media/store.js';
import { PlanError } from '../src/plans/common.js';
import { removeMembership } from '../src/repo.js';
import { MultipartError, boundaryOf, multipart } from '../src/web/multipart.js';
import { HOUR, sleep, startTern } from './support.js';

type Tern = Awaited<ReturnType<typeof startTern>>;

async function* inPieces(bytes: Buffer, size: number): AsyncGenerator<Buffer, void> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

describe('a form with files', () => {
  const tricky = Buffer.from('\r\n--xx\r\n--xyy\r\n--x', 'latin1');
  const form = Buffer.concat([
    Buffer.from('--xyz\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\ntoken\r\n'),
    Buffer.from('--xyz\r\ncontent-disposition: form-data; name="files"; filename="a%22; name=%22b.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'),
    tricky,
    Buffer.from('\r\n--xyz\r\nContent-Disposition: form-data; name="files"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--xyz--\r\n'),
  ]);

  it('is read the same in pieces of any size', async () => {
    for (const size of [1, 2, 3, 7, 50, form.length]) {
      const parts = [];
      for await (const p of multipart(inPieces(form, size), 'xyz')) {
        const data = [];
        for await (const piece of p.data) data.push(piece);
        parts.push([p.name, p.filename, Buffer.concat(data).toString('latin1')]);
      }
      expect([size, parts]).toEqual([size, [['_csrf', undefined, 'token'], ['files', 'a"; name="b.jpg', tricky.toString('latin1')], ['files', '', '']]]);
    }
  });

  it('goes on with the next field when one is not read to its end', async () => {
    for (const take of [0, 1]) {
      const names = [];
      for await (const p of multipart(inPieces(form, 3), 'xyz')) {
        names.push(p.filename);
        if (take) for await (const _ of p.data) break;
      }
      expect(names).toEqual([undefined, 'a"; name="b.jpg', '']);
    }
  });

  it('gives nothing of a field any more once the next one is there', async () => {
    const parts = multipart(inPieces(form, 3), 'xyz');
    await parts.next();
    const second = (await parts.next()).value!;
    const third = (await parts.next()).value!;
    expect(third.filename).toBe('');
    expect((await second.data.next()).done).toBe(true);
    expect((await parts.next()).done).toBe(true);
  });

  it('is refused if it is cut off or no form', async () => {
    const read = async (bytes: Buffer) => {
      for await (const p of multipart(inPieces(bytes, 5), 'xyz')) for await (const _ of p.data);
    };
    for (const n of [0, 4, 30, 90, form.length - 6]) await expect(read(form.subarray(0, n))).rejects.toThrow(MultipartError);
    await expect((async () => { for await (const _ of multipart(inPieces(form.subarray(0, 90), 5), 'xyz')); })()).rejects.toThrow(MultipartError);
    await expect(read(Buffer.from('--xyzz\r\n\r\n\r\n--xyz--'))).rejects.toThrow('no line break');
    await expect(read(Buffer.concat([Buffer.from('--xyz\r\n'), Buffer.alloc(40_000, 97)]))).rejects.toThrow('without an end');
  });

  it('says in its header what separates the fields', () => {
    expect(boundaryOf('multipart/form-data; boundary=----WebKitFormBoundaryAb1')).toBe('----WebKitFormBoundaryAb1');
    expect(boundaryOf('Multipart/Form-Data; charset=utf-8; boundary="a b"')).toBe('a b');
    for (const other of [undefined, 'application/x-www-form-urlencoded', 'multipart/form-data', `multipart/form-data; boundary=${'a'.repeat(71)}`, 'multipart/mixed; boundary=a']) expect(boundaryOf(other)).toBeUndefined();
  });
});

it('does not take photos in other formats and audio for videos', () => {
  const file = (brand: string) => sniffMime(Buffer.from(`\0\0\0\x18ftyp${brand}\0\0\0\0`, 'latin1'));
  expect(['isom', 'mp42', 'avc1', 'M4V ', 'qt  '].map(file)).toEqual(['video/mp4', 'video/mp4', 'video/mp4', 'video/mp4', 'video/quicktime']);
  expect(['heic', 'heix', 'hevc', 'mif1', 'msf1', 'avif', 'avis', 'M4A '].map(file)).toEqual(Array(8).fill(null));
});

const png = () => sharp({ create: { width: 900, height: 900, channels: 3, background: '#a06030' } }).png().toBuffer();
const mp4 = (size: number) => {
  const bytes = Buffer.alloc(size, Buffer.from(Array.from({ length: 251 }, (_, i) => i)));
  Buffer.from('0000001c667479706d703432', 'hex').copy(bytes, 0);
  return bytes;
};
const incoming = (t: Tern) => fs.readdirSync(path.join(t.dataDir, 'media'), { recursive: true }).map(String).filter((f) => f.startsWith('.incoming/'));
const library = (t: Tern, ws = t.a) => t.ctx.media.list(ws, undefined, 100).map((m) => m.filename).sort();

const send = async (t: Tern, cookie: string, files: Array<[name: string, bytes: Buffer]>, o: { ws?: string; csrf?: string; last?: boolean; headers?: Record<string, string> } = {}) => {
  const url = `/app/w/${o.ws ?? t.a}/files`;
  const body = new FormData();
  const csrf = o.csrf ?? (await t.open(`/app/w/${t.a}/files`, cookie))._csrf;
  if (!o.last) body.append('_csrf', csrf);
  for (const [name, bytes] of files) body.append('files', new Blob([new Uint8Array(bytes)]), name);
  if (o.last) body.append('_csrf', csrf);
  return fetch(`${t.base}${url}`, { method: 'POST', redirect: 'manual', headers: { cookie, ...o.headers }, body, signal: AbortSignal.timeout(4000) });
};

/** A form as it looks on its way. `fields` stand after the proof that it comes from Tern's own page. */
const raw = (t: Tern, cookie: string, csrf: string, fields: string) =>
  fetch(`${t.base}/app/w/${t.a}/files`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'multipart/form-data; boundary=xyz' },
    body: `${csrf && `--xyz\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrf}\r\n`}${fields}`,
    signal: AbortSignal.timeout(4000),
  });

/** A form whose end never comes. The answer is 0 if there is none within two seconds. */
const slowly = (t: Tern, cookie: string, csrf: string, length = 5_000_000, start = mp4(50_000)) => {
  const req = http.request(`${t.base}/app/w/${t.a}/files`, { method: 'POST', headers: { cookie, 'content-type': 'multipart/form-data; boundary=xyz', 'content-length': length } });
  const status = new Promise<number>((resolve) => {
    req.on('response', (r) => (r.resume(), resolve(r.statusCode!)));
    req.on('error', () => resolve(0));
    setTimeout(() => resolve(0), 2000).unref();
  });
  req.write(`--xyz\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrf}\r\n--xyz\r\nContent-Disposition: form-data; name="files"; filename="a.mp4"\r\n\r\n`);
  req.write(start);
  return { req, status };
};
const until = async (what: () => boolean) => {
  for (let i = 0; i < 200 && !what(); i++) await sleep(10);
  expect(what()).toBe(true);
};

const listener = () => {
  const heard: unknown[] = [];
  const hear = (message: string, detail?: unknown) => void heard.push([message, detail]);
  return { heard, debug() {}, info() {}, warn: hear, error: hear };
};

const { imageMaxBytes } = MEDIA_LIMITS;
afterEach(() => void (MEDIA_LIMITS.imageMaxBytes = imageMaxBytes));

describe('the upload on the website', () => {
  it('adds pictures and videos to the library, also for members', async () => {
    const t = await startTern();
    const cookie = await t.login('member@example.test');
    const page = (await t.open(`/app/w/${t.a}/files`, cookie)).html;
    expect(page).toContain('JPEG, PNG or WebP up to 30 MB each, and MP4 or MOV. Up to 50 files and 1 GB at a time.');
    const film = mp4(3_000_000);
    const r = await send(t, cookie, [['Röstung Łódź.png', await png()], ['../Film.MOV', film]]);
    expect([r.status, r.headers.get('location')]).toEqual([303, `/app/w/${t.a}/files?msg=files_added`]);
    expect(library(t)).toEqual(['Film.MOV', 'Rostung-Lodz.png']);
    const [video] = t.ctx.media.list(t.a, 'video', 1);
    expect(fs.readFileSync(t.ctx.media.filePath(video!)).equals(film)).toBe(true);
    const [picture] = t.ctx.media.list(t.a, 'image', 1);
    expect(picture).toMatchObject({ mimeType: 'image/jpeg', convertedFrom: 'image/png', width: 900, createdBy: t.member.id, purposes: ['publish'] });
    expect(incoming(t)).toEqual([]);
    expect((await t.open(`/app/w/${t.a}/files?msg=files_added`, cookie)).html).toContain('The files are here.');
  });

  it('is linked before there are any files', async () => {
    const t = await startTern();
    expect((await t.open(`/app/w/${t.a}`, await t.login())).html).toContain(`href="/app/w/${t.a}/files">Upload files</a>`);
  });

  it('says which files are missing and why', async () => {
    const t = await startTern();
    const cookie = await t.login();
    MEDIA_LIMITS.imageMaxBytes = 60_000;
    const big = await sharp({ create: { width: 700, height: 700, channels: 3, background: '#fff', noise: { type: 'gaussian', mean: 120, sigma: 60 } } }).jpeg({ quality: 95 }).toBuffer();
    expect(big.length).toBeGreaterThan(60_000);
    const heic = Buffer.concat([Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1'), Buffer.alloc(100_000)]);
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500)]);
    const r = await send(t, cookie, [['<b>1</b>.heic', heic], ['short.txt', Buffer.from('hi')], ['big.jpg', big], ['broken.jpg', broken], ['good.mp4', mp4(70_000)]]);
    const html = await r.text();
    expect(r.status).toBe(422);
    expect(html).toContain('One file was added, but not these:');
    const type = 'Tern takes JPEG, PNG, WebP, MP4 and MOV. Save it in one of these formats first.';
    expect([...html.matchAll(/<li><strong>([^]*?)<\/strong>: ([^<]*)<\/li>/g)].map((m) => [m[1], m[2]])).toEqual([
      ['&lt;b&gt;1&lt;/b&gt;.heic', type],
      ['short.txt', type],
      ['big.jpg', 'It is too large.'],
      ['broken.jpg', 'It cannot be opened. It may be damaged.'],
    ]);
    expect(library(t)).toEqual(['good.mp4']);
    expect(incoming(t)).toEqual([]);
  });

  it('takes 50 files at a time', async () => {
    const t = await startTern();
    const r = await send(t, await t.login(), Array.from({ length: 52 }, (_, i) => [`${i}.mp4`, mp4(300)] as [string, Buffer]));
    const html = await r.text();
    expect(html).toContain('50 files were added, but not these:');
    expect(html.match(/<\/strong>: These are too many files at once\./g)).toHaveLength(2);
    expect(library(t)).toHaveLength(50);
  });

  it('asks for a file if there is none', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const { _csrf } = await t.open(`/app/w/${t.a}/files`, cookie);
    // What a browser sends for an empty field.
    const empty = '--xyz\r\nContent-Disposition: form-data; name="files"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--xyz--\r\n';
    for (const r of [await send(t, cookie, []), await raw(t, cookie, _csrf, empty)]) {
      expect([r.status, (await r.text()).includes('Choose at least one file.')]).toEqual([422, true]);
    }
  });

  it('only takes forms from its own page, and only from people in the workspace', async () => {
    const t = await startTern();
    const owner = await t.login();
    const member = await t.login('member@example.test');
    const file: Array<[string, Buffer]> = [['a.mp4', mp4(500)]];
    expect((await send(t, owner, file, { csrf: 'wrong' })).status).toBe(403);
    expect((await send(t, owner, file, { csrf: '' })).status).toBe(403);
    expect((await send(t, owner, [], { csrf: 'wrong' })).status).toBe(403);
    // The proof has to come first: nothing is stored before it.
    expect((await send(t, owner, file, { last: true })).status).toBe(403);
    expect((await send(t, owner, file, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    const { _csrf } = await t.open(`/app/w/${t.a}/files`, owner);
    expect((await t.post(`/app/w/${t.a}/files`, { _csrf }, owner)).status).toBe(403);
    expect((await raw(t, owner, '', '--xyz--\r\n')).status).toBe(403);
    expect((await send(t, member, file, { ws: t.b })).status).toBe(404);
    expect((await send(t, '', file, { csrf: 'x' })).headers.get('location')).toContain('/login');
    expect([library(t), library(t, t.b), incoming(t)]).toEqual([[], [], []]);
  });

  it('says at once if it is too much', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const { _csrf } = await t.open(`/app/w/${t.a}/files`, cookie);
    const { req, status } = slowly(t, cookie, _csrf, 1024 ** 3 + 1);
    expect(await status).toBe(413);
    req.destroy();
    expect(library(t)).toEqual([]);
  });

  it('forgets what was cut off, and lets one person send three forms at a time', async () => {
    const log = listener();
    const t = await startTern({ log });
    const cookie = await t.login();
    const { _csrf } = await t.open(`/app/w/${t.a}/files`, cookie);
    const running = [1, 2, 3].map(() => slowly(t, cookie, _csrf));
    await until(() => incoming(t).length === 3);
    const fourth = await send(t, cookie, [['a.mp4', mp4(500)]]);
    expect([fourth.status, (await fourth.text()).includes('Several uploads are still running.')]).toEqual([429, true]);
    expect((await send(t, await t.login('member@example.test'), [['b.mp4', mp4(500)]], { csrf: (await t.open(`/app/w/${t.a}/files`, await t.login('member@example.test')))._csrf })).status).not.toBe(429);

    for (const { req } of running) req.destroy();
    await until(() => incoming(t).length === 0);
    expect((await send(t, cookie, [['c.mp4', mp4(500)]])).status).toBe(303);
    expect(library(t)).toContain('c.mp4');
    expect(library(t)).not.toContain('a.mp4');
    expect(log.heard).toEqual([]);
    expect(storageOf(t.ctx.db, t.a).bytes).toBeLessThan(2000);
  });

  it('says so if the form ends too early', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const { _csrf } = await t.open(`/app/w/${t.a}/files`, cookie);
    const r = await raw(t, cookie, _csrf, '--xyz\r\nContent-Disposition: form-data; name="files"; filename="a.mp4"\r\n\r\nabc');
    expect([r.status, (await r.text()).includes('The upload was cut off. Try again.')]).toEqual([400, true]);
    expect(incoming(t)).toEqual([]);
  });

  it('does not write to the disk what it will not take', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const { req } = slowly(t, cookie, (await t.open(`/app/w/${t.a}/files`, cookie))._csrf, 5_000_000, Buffer.alloc(200_000, 97));
    await until(() => incoming(t).length === 1);
    await sleep(100);
    expect(fs.statSync(path.join(t.dataDir, 'media', incoming(t)[0]!)).size).toBe(0);
    req.destroy();
    await until(() => incoming(t).length === 0);
  });

  it('stores nothing for somebody who has left the workspace in the meantime', async () => {
    let calls = 0;
    const log = listener();
    const t: Tern = await startTern({ log, extensions: [{ name: 'x', beforeUpload: ({ userId, workspaceId, bytes }, ctx) => void (userId === t.member.id && bytes > 1 && ++calls === 1 && removeMembership(ctx.db, workspaceId, userId)) }] });
    const r = await send(t, await t.login('member@example.test'), [['a.mp4', mp4(500)]]);
    expect([r.status, calls, library(t), log.heard]).toEqual([404, 1, [], []]);
    expect(incoming(t)).toEqual([]);
  });

  it('removes what a stopped server has left', async () => {
    const t = await startTern();
    const dir = path.join(t.dataDir, 'media', '.incoming');
    fs.mkdirSync(dir);
    for (const [name, hours] of [['old', 25], ['new', 1]] as const) {
      fs.writeFileSync(path.join(dir, name), 'x');
      fs.utimesSync(path.join(dir, name), new Date(), new Date(Date.now() - hours * HOUR));
    }
    await t.ctx.media.cleanupStale();
    expect(incoming(t)).toEqual(['.incoming/new']);
  });
});

describe('an extension that has a say in new files', () => {
  it('refuses them no matter how they come', async () => {
    const asked: Array<[string, number]> = [];
    let most = 1000;
    const t: Tern = await startTern({
      download: async () => png(),
      extensions: [
        {
          name: 'x',
          beforeUpload: ({ workspaceId, bytes }) => {
            asked.push([workspaceId, bytes]);
            if (bytes > most) throw new PlanError('full', 'No room.');
          },
          problem: (text, lang) => (text === 'No room.' && lang === 'de' ? 'Kein Platz.' : undefined),
        },
      ],
    });
    const cookie = `${await t.login()}; tern_lang=de`;
    const { _csrf } = await t.open(`/app/w/${t.a}/files`, cookie);
    // Before anything is sent.
    const { req, status } = slowly(t, cookie, _csrf);
    expect(await status).toBe(422);
    req.destroy();
    expect(asked).toContainEqual([t.a, 5_000_000]);

    // And again for each file, once its size is known.
    most = 10_000;
    const ok = await send(t, cookie, [['a.mp4', mp4(6000)]]);
    expect([ok.status, asked.at(-1)]).toEqual([303, [t.a, 6000]]);
    most = 1000;
    const tools = await t.tools(t.owner.id);
    expect(await tools('media_create_upload', { filename: 'a.mp4', mimeType: 'video/mp4', byteSize: 1001 })).toMatchObject({ error: 'full', message: 'No room.' });
    most = 200;
    const plan = { provider: 'meta_ig', publishAt: new Date(Date.now() + HOUR).toISOString(), timeZone: 'UTC', steps: [{ op: 'ig_publish_image', args: { igAccountId: '101', imageUrl: 'https://example.com/a.png' } }] };
    expect(await tools('channel_submit_plan', plan)).toMatchObject({ error: 'full' });
    expect(library(t)).toEqual(['a.mp4']);

    // The page doesn't offer what would be refused anyway.
    most = 0;
    const { html } = await t.open(`/app/w/${t.a}/files`, cookie);
    expect(html).toContain('<h2>Dateien hochladen</h2><div class="card">Kein Platz.</div>');
    expect(html).not.toContain('type="file"');
  });

  it('is asked again when the file is here', async () => {
    let calls = 0;
    const t = await startTern({ extensions: [{ name: 'x', beforeUpload: ({ bytes }) => { if (bytes > 1 && ++calls > 1) throw new PlanError('full', 'No room.'); } }] });
    const r = await send(t, await t.login(), [['a.mp4', mp4(500)]]);
    const html = await r.text();
    expect([r.status, html.includes('Nothing was added.'), html.includes('<strong>a.mp4</strong>: No room.'), library(t)]).toEqual([422, true, true, []]);
    expect(incoming(t)).toEqual([]);
  });
});

describe('Claude', () => {
  it('knows where people upload files, and sees the pictures', async () => {
    const log = listener();
    const t = await startTern({ log });
    const photo = await t.image();
    const { rec: film } = await t.video();
    const tools = await t.tools(t.owner.id);
    expect(await tools('media_list')).toMatchObject({ count: 2, uploadPage: `${t.base}/app/w/${t.a}/files` });
    const preview = await sharp(await t.ctx.media.preview(photo)).metadata();
    expect([preview.format, preview.width, preview.height]).toEqual(['jpeg', 768, 768]);
    const content = await t.content(t.owner.id, 'media_get', { mediaId: photo.id });
    expect(content.map((c) => c.type)).toEqual(['text', 'image']);
    expect(content[1]!.mimeType).toBe('image/jpeg');
    expect(Buffer.from(content[1]!.data!, 'base64').equals(await t.ctx.media.preview(photo))).toBe(true);
    expect((await t.content(t.owner.id, 'media_get', { mediaId: film.id })).map((c) => c.type)).toEqual(['text']);
    expect(log.heard).toEqual([]);
    // Without the file, the details are still there.
    fs.rmSync(t.ctx.media.filePath(photo));
    expect((await t.content(t.owner.id, 'media_get', { mediaId: photo.id })).map((c) => c.type)).toEqual(['text']);
    expect(await tools('media_get', { mediaId: photo.id })).toMatchObject({ ok: true, media: { mediaId: photo.id } });
  });
});

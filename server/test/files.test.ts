/** The media library on the website, and deleting files there and through an AI app. */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deleteFiles, storageOf } from '../src/media/library.js';
import { translation } from '../src/web/i18n/index.js';
import { HOUR, startTern } from './support.js';

type Tern = Awaited<ReturnType<typeof startTern>>;
const onDisk = (t: Tern, id: string) => fs.existsSync(path.join(t.dataDir, 'media', id));
const submit = (t: Tern, path: string, fields: Array<[string, string]>, cookie: string) =>
  fetch(`${t.base}${path}`, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });

describe('the page with the files', () => {
  it('lists them with their size, and is linked once there are any', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const home = `/app/w/${t.a}`;
    expect((await t.open(home, cookie)).html).not.toContain(`${home}/files`);
    expect((await t.open(`${home}/files`, cookie)).html).toContain('No files yet');
    const photo = await t.image();
    const { rec } = await t.video(3_400_000);
    t.ctx.db.run("UPDATE media SET filename = '<b>court</b>.jpg', created_at = created_at + 1000 WHERE id = ?", photo.id);
    await t.plan(photo.id, { approve: false });

    expect((await t.open(home, cookie)).html).toContain(`<p>Pictures and videos: 2, 3 MB</p><a class="btn secondary slim" href="${home}/files">Manage files</a>`);
    const names = (html: string) => [...html.matchAll(/class="name" href="[^"]+">([^<]+)</g)].map((m) => m[1]);
    const { html } = await t.open(`${home}/files`, cookie);
    expect(names(html)).toEqual(['&lt;b&gt;court&lt;/b&gt;.jpg', 'a.mp4']);
    expect(html).toMatch(new RegExp(`value="${photo.id}"[^>]* disabled>`));
    expect(html).toMatch(new RegExp(`value="${rec.id}"[^>]*sea\\)">`));
    expect(html.match(/Needed for a post that has not gone out yet/g)).toHaveLength(1);
    expect(names((await t.open(`${home}/files?sort=size`, cookie)).html)).toEqual(['a.mp4', '&lt;b&gt;court&lt;/b&gt;.jpg']);
    const link = /class="name" href="([^"]+)">a\.mp4/.exec(html)![1]!;
    expect((await fetch(link)).headers.get('content-type')).toBe('video/mp4');

    // Members see them, but can't delete any. Others see nothing.
    const member = await t.login('member@example.test');
    const seen = (await t.open(`${home}/files`, member)).html;
    expect(names(seen)).toHaveLength(2);
    expect(seen).not.toContain('type="checkbox"');
    expect((await fetch(`${t.base}/app/w/${t.b}/files`, { headers: { cookie: member } })).status).toBe(404);
    expect((await fetch(`${t.base}${home}/files`, { redirect: 'manual' })).headers.get('location')).toContain('/login');
  });

  it('has as many pages as it needs', async () => {
    const t = await startTern();
    const cookie = await t.login();
    for (let i = 0; i < 53; i++) {
      t.ctx.db.run(
        `INSERT INTO media (id, workspace_id, filename, declared_mime, mime_type, kind, declared_size, byte_size, status, part_size, part_count, created_at)
         VALUES (?, ?, ?, 'image/jpeg', 'image/jpeg', 'image', 1, ?, 'ready', 1, 1, ?)`,
        `med_${i}`, t.a, `${i}.jpg`, 1000 + i, i,
      );
    }
    const page = async (q: string) => (await t.open(`/app/w/${t.a}/files${q}`, cookie)).html;
    const first = await page('?sort=size');
    expect([first.match(/type="checkbox"/g)!.length, first.includes('Page 1 of 2'), first.includes(`files?sort=size&amp;page=2">Next`)]).toEqual([50, true, true]);
    for (const q of ['?page=2', '?page=99']) {
      const second = await page(q);
      expect([second.match(/type="checkbox"/g)!.length, second.includes('>0.jpg<'), second.includes(`files">Back`)]).toEqual([3, true, true]);
    }
    expect(await page('?page=nonsense')).toContain('Page 1 of 2');
  });

  it('deletes what the owner picked after asking, but nothing that a post needs', async () => {
    const t = await startTern();
    const cookie = await t.login();
    const [free, needed, extra] = [await t.image(), await t.image(), await t.image()];
    const planned = await t.plan(needed.id);
    const past = await t.plan(free.id);
    t.ctx.db.run("UPDATE plans SET status = 'published' WHERE id = ?", past);
    const files = `/app/w/${t.a}/files`;
    const ask = await t.open(`${files}/delete?file=${free.id}&file=${needed.id}`, cookie);
    expect([...ask.html.matchAll(/name="file" value="([^"]+)"/g)].map((m) => m[1])).toEqual([free.id]);
    expect(ask.html).toContain('These stay, because a post still needs them');
    expect(onDisk(t, free.id)).toBe(true);

    const send = (ids: string[], as = cookie, csrf = ask._csrf) => submit(t, `${files}/delete`, [...ids.map((id) => ['file', id] as [string, string]), ['_csrf', csrf]], as);
    expect((await send([free.id], cookie, 'wrong')).status).toBe(403);
    const member = await t.login('member@example.test');
    const memberCsrf = (await t.open(`/app/w/${t.a}`, member))._csrf;
    expect([(await send([free.id], member, memberCsrf)).status, (await fetch(`${t.base}${files}/delete?file=${free.id}`, { headers: { cookie: member } })).status]).toEqual([403, 403]);
    expect(onDisk(t, free.id)).toBe(true);

    expect((await send([free.id])).headers.get('location')).toBe(`${files}?msg=files_deleted`);
    expect([onDisk(t, free.id), t.ctx.media.get(t.a, free.id)]).toEqual([false, undefined]);
    expect((await t.open(`${files}?msg=files_deleted`, cookie)).html).toContain('The files are deleted.');
    // The post with it stays in the list and on its page.
    expect((await t.open(`/app/plans/${past}`, cookie)).html).toContain(`missing media ${free.id}`);

    // Somebody planned a post with one of them after the page was opened.
    expect((await send([needed.id, extra.id])).headers.get('location')).toBe(`${files}?msg=files_kept`);
    expect([onDisk(t, needed.id), onDisk(t, extra.id), t.status(planned)]).toEqual([true, false, 'approved']);
    expect(t.ctx.db.all("SELECT detail FROM audit_log WHERE action = 'media.delete' ORDER BY id").map((r) => JSON.parse(String(r['detail'])))).toEqual([{ mediaIds: [free.id] }, { mediaIds: [extra.id] }]);

    expect((await t.open(`${files}/delete`, cookie)).html).toContain('select at least one file');
    expect((await t.open(`${files}/delete?file=${needed.id}`, cookie)).html).toContain('The files that you selected stay');
    expect((await send([])).headers.get('location')).toBe(files);
  });

  it('leaves files of other workspaces alone', async () => {
    const t = await startTern();
    const photo = await t.image();
    const cookie = await t.login();
    const { _csrf, html } = await t.open(`/app/w/${t.b}/files/delete?file=${photo.id}`, cookie);
    expect(html).toContain('select at least one file');
    expect((await submit(t, `/app/w/${t.b}/files/delete`, [['file', photo.id], ['_csrf', _csrf]], cookie)).headers.get('location')).toBe(`/app/w/${t.b}/files`);
    expect(await deleteFiles(t.ctx, t.b, [photo.id], t.owner.id)).toEqual([]);
    expect(t.ctx.media.get(t.a, photo.id)).toBeDefined();
  });
});

describe('media_delete', () => {
  it('takes an owner and a yes, and says what stays', async () => {
    const t = await startTern();
    const owner = await t.tools(t.owner.id);
    const member = await t.tools(t.member.id);
    const [free, needed] = [await t.image(), await t.image()];
    await t.plan(needed.id, { approve: false });
    const all = { mediaIds: [free.id, needed.id, 'med_gone'] };
    expect((await owner('media_delete', all)).error).toBe('confirmation_required');
    expect((await member('media_delete', { ...all, confirm: true })).error).toBe('owner_required');
    expect((await owner('media_delete', { workspaceId: t.b, ...all, confirm: true })).error).toBe('workspace_not_allowed');
    expect(onDisk(t, free.id)).toBe(true);
    expect(await owner('media_delete', { ...all, confirm: true })).toMatchObject({ ok: true, deleted: [free.id], kept: [needed.id], notFound: ['med_gone'] });
    expect([onDisk(t, free.id), onDisk(t, needed.id)]).toEqual([false, true]);
    expect((await owner('media_delete', { mediaIds: ['med_gone'], confirm: true })).error).toBe('not_found');
  });

  it('leaves an upload alone that is under way', async () => {
    const t = await startTern();
    const up = t.ctx.media.createUpload({ workspaceId: t.a, userId: t.owner.id, filename: 'b.jpg', mimeType: 'image/jpeg', byteSize: 500, purposes: [] });
    expect(storageOf(t.ctx.db, t.a)).toEqual({ files: 0, bytes: 500 });
    // A picture that Tern converted counts with the size that it has now.
    const photo = await t.image();
    t.ctx.db.run('UPDATE media SET declared_size = 9999 WHERE id = ?', photo.id);
    expect(storageOf(t.ctx.db, t.a)).toEqual({ files: 1, bytes: 500 + photo.byteSize! });
    await deleteFiles(t.ctx, t.a, [photo.id], t.owner.id);
    expect(await (await t.tools(t.owner.id))('media_delete', { mediaIds: [up.mediaId], confirm: true })).toMatchObject({ deleted: [], kept: [up.mediaId] });
    // An upload that was given up is no longer counted.
    t.ctx.db.run('UPDATE media SET created_at = ?', Date.now() - 25 * HOUR);
    await t.ctx.media.cleanupStale();
    expect(storageOf(t.ctx.db, t.a)).toEqual({ files: 0, bytes: 0 });
    expect(storageOf(t.ctx.db, t.b)).toEqual({ files: 0, bytes: 0 });
  });
});

describe('the size of files', () => {
  it('is written the way each language does it', () => {
    expect([0, 10, 1500, 999_000, 2_340_000, 1_440_000_000].map(translation('en').size)).toEqual(['0 kB', '1 kB', '2 kB', '999 kB', '2 MB', '1.4 GB']);
    expect(translation('de').size(1_440_000_000)).toMatch(/^1,4\sGB$/);
    expect(translation('pl').size(21_000_000_000)).toMatch(/^21\sGB$/);
  });
});

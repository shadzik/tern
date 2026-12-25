/** Deleting the files of published posts after some days: what goes, what stays, who is told, and what must not happen meanwhile. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { prepareExport } from '../src/account/export.js';
import { copyMedia } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { Db } from '../src/db.js';
import { deleteOldFiles, endsOfFiles, fileRule, keepFiles, storageOf } from '../src/media/library.js';
import { createWorkspace } from '../src/repo.js';
import { connected, good } from './services.js';
import { DAY, HOUR, IG_A, slowQueries, startTern, tmpDir } from './support.js';

type Tern = Awaited<ReturnType<typeof start>>;

async function start(o: Parameters<typeof startTern>[0] & { days?: string } = {}) {
  const { days = '30', ...rest } = o;
  const t = await startTern({ ...rest, env: { KEEP_PUBLISHED_FILES_DAYS: days, ...rest.env } });
  fileRule(t.ctx);
  return { ...t, ...helpers(t.ctx, t.dataDir), cookie: await t.login() };
}

function helpers(ctx: AppContext, dataDir: string) {
  const { db } = ctx;
  /** So much time goes by for files and posts, but not for the clock. */
  const wait = (ms: number) => {
    db.run('UPDATE media SET used_at = used_at - ?, created_at = created_at - ?', ms, ms);
    db.run('UPDATE plans SET updated_at = updated_at - ?, finished_at = finished_at - ?', ms, ms);
    db.run('UPDATE file_rule SET since = since - ?', ms);
  };
  const there = (id: string) => {
    const disk = fs.existsSync(path.join(dataDir, 'media', id));
    const known = db.get('SELECT 1 FROM media WHERE id = ?', id) !== undefined;
    expect(disk).toBe(known);
    return known;
  };
  const usedAt = (id: string) => db.get<{ used_at: number | null }>('SELECT used_at FROM media WHERE id = ?', id)?.used_at;
  /** Puts a file into the library without uploading it. */
  const file = (id: string, workspaceId: string, usedAgo: number | null) => {
    db.run(
      `INSERT INTO media (id, workspace_id, filename, declared_mime, mime_type, kind, declared_size, byte_size, status, part_size, part_count, created_at, used_at)
       VALUES (?, ?, 'a.jpg', 'image/jpeg', 'image/jpeg', 'image', 1, 1, 'ready', 1, 1, 1, ?)`,
      id, workspaceId, usedAgo === null ? null : Date.now() - usedAgo,
    );
    fs.mkdirSync(path.join(dataDir, 'media', id), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'media', id, 'file.jpg'), 'x');
  };
  return { db, wait, there, usedAt, file };
}

/** Publishes a photo that is in the library, the way the scheduler does it. */
async function publish(t: Tern, mediaId: string): Promise<string> {
  const id = await t.plan(mediaId);
  await t.tern.executor.run(id);
  expect(t.status(id)).toBe('published');
  return id;
}

const page = async (t: Tern, lang = 'en', cookie = t.cookie) => (await t.open(`/app/w/${t.a}/files`, `${cookie}; tern_lang=${lang}`)).html;

describe('the setting', () => {
  const env = { PUBLIC_BASE_URL: 'https://t.example', ENCRYPTION_KEY: Buffer.alloc(32).toString('base64') };
  const days = (value?: string) => loadConfig({ ...env, KEEP_PUBLISHED_FILES_DAYS: value }).keepPublishedFilesDays;

  it('is off unless there is a number of at least three days', () => {
    expect([days(), days(''), days('  '), days('3'), days('30')]).toEqual([null, null, null, 3, 30]);
    for (const wrong of ['0', '2', '-5', '4.5', 'yes', '4000']) expect(() => days(wrong)).toThrow('KEEP_PUBLISHED_FILES_DAYS');
  });

  it('deletes nothing by itself when it is off, however old a file is', async () => {
    const t = await start({ days: '' });
    const photo = await t.image();
    await publish(t, photo.id);
    t.wait(2000 * DAY);
    await t.tern.scheduler.tick();
    expect(t.there(photo.id)).toBe(true);
    const html = await page(t);
    expect(html).not.toMatch(/Stays until|Tern deletes|Keep selected/);
    expect(t.db.all('SELECT * FROM file_rule')).toEqual([]);
    const list = await (await t.tools(t.owner.id))('media_list');
    expect([list.note, list.media[0].staysUntil]).toEqual([undefined, undefined]);
  });
});

describe('files of published posts', () => {
  it('go when their days are over, with a note in the log and room for new ones', async () => {
    const t = await start();
    const photo = await t.image();
    expect(t.usedAt(photo.id)).toBeNull();
    const post = await publish(t, photo.id);
    expect(t.usedAt(photo.id)).toBe(t.tern.plans.get(post)!.finishedAt);

    t.wait(30 * DAY - HOUR);
    expect(await deleteOldFiles(t.ctx)).toBe(0);
    expect(t.there(photo.id)).toBe(true);
    t.wait(HOUR);
    await t.tern.scheduler.tick();
    expect(t.there(photo.id)).toBe(false);
    expect(storageOf(t.db, t.a)).toEqual({ files: 0, bytes: 0 });
    expect(t.db.all("SELECT workspace_id, user_id, detail FROM audit_log WHERE action LIKE 'media.%'")).toEqual([{ workspace_id: t.a, user_id: null, detail: JSON.stringify({ mediaIds: [photo.id] }) }]);

    // The post stays, and says calmly that its file is gone.
    const { html } = await t.open(`/app/plans/${post}`, t.cookie);
    expect(html).toContain('The file of this post is no longer stored here.');
    expect(html).toContain('https://www.instagram.com/p/x/');
    expect(html).not.toMatch(/missing media|pill bad|class="media/);
    expect((await t.open(`/app/w/${t.a}`, t.cookie)).html).toContain(`/app/plans/${post}`);
    expect((await (await t.tools(t.owner.id))('tern_schedule_list', { status: 'all' })).ok).toBe(true);
  });

  it('stay while anything may still need them', async () => {
    const t = await start();
    const names = ['never', 'waiting', 'approved', 'failed', 'canceled', 'rejected', 'kept', 'alone', 'other'] as const;
    const f = Object.fromEntries(await Promise.all(names.map(async (n) => [n, (await t.image()).id]))) as Record<(typeof names)[number], string>;
    for (const n of names) if (n !== 'never') await publish(t, f[n]);
    await t.plan(f.waiting, { approve: false });
    await t.plan(f.approved);
    t.wait(20 * DAY);
    const failed = await t.plan(f.failed);
    t.meta.state.override = (c) => (c.path.endsWith('/media') && c.method === 'POST' ? new Response(JSON.stringify({ error: { message: 'no', code: 100 } }), { status: 400 }) : undefined);
    await t.tern.executor.run(failed);
    expect(t.status(failed)).toBe('failed');
    const canceled = await t.plan(f.canceled);
    t.tern.plans.cancel(canceled, t.owner.id, t.tern.plans.get(canceled)!.updatedAt);
    const rejected = await t.plan(f.rejected, { approve: false });
    t.tern.plans.decide(rejected, t.owner.id, 'reject', t.tern.plans.get(rejected)!.updatedAt);
    t.db.run('UPDATE media SET keep = 1 WHERE id = ?', f.kept);
    // A post of another workspace with the same name in it says nothing about this one.
    t.db.run("UPDATE plans SET workspace_id = ?, status = 'approved' WHERE instr(steps, ?) > 0", t.b, f.other);

    t.wait(15 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(2);
    expect(names.filter((n) => t.there(f[n]))).toEqual(['never', 'waiting', 'approved', 'failed', 'canceled', 'rejected', 'kept']);

    // Nobody tried those again.
    t.wait(15 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(3);
    expect(names.filter((n) => t.there(f[n]))).toEqual(['never', 'waiting', 'approved', 'kept']);
  });

  it('stay as long as a file is used again and again, also in ads', async () => {
    const video = { status: { video_status: 'ready' } };
    const s = await connected(['meta_ads'], {}, {
      env: { KEEP_PUBLISHED_FILES_DAYS: '30' },
      meta: ({ method, path: p }) => {
        const answer = p === 'act_555/adimages' ? { images: { bytes: { hash: 'H' } } } : p === 'act_555/advideos' ? { id: '888' } : p === '888' ? video : p === '888/thumbnails' ? { data: [{ uri: 'https://cdn.example/1.jpg' }] } : method === 'POST' && p.startsWith('act_555/') ? { id: '901' } : undefined;
        return answer && new Response(JSON.stringify(answer));
      },
    });
    const t = { ...s.t, ...helpers(s.t.ctx, s.t.dataDir) };
    const [photo, unused, { rec: film }] = [await t.image(), await t.image(), await t.video()];
    const long = Date.now() - 25 * DAY;
    t.db.run('UPDATE media SET used_at = ? WHERE id <> ?', long, unused.id);
    const params = { name: 'P', object_story_spec: { page_id: '1', link_data: { link: 'https://x.example' } } };
    good(await s.call('meta_create_creative', { params, mediaId: photo.id }));
    good(await s.call('meta_create_creative', { params, mediaId: unused.id }));
    good(await s.call('meta_create_video_creative', { params: { name: 'V', object_story_spec: { page_id: '1', video_data: { message: 'Hi' } } }, mediaId: film.id }));
    for (const id of [photo.id, film.id]) expect(t.usedAt(id)).toBeGreaterThan(Date.now() - HOUR);
    // No post has gone out with this one, so it stays anyway.
    expect(t.usedAt(unused.id)).toBeNull();
  });

  it('start their days again with each post', async () => {
    const t = await start();
    const photo = await t.image();
    await publish(t, photo.id);
    t.wait(29 * DAY);
    await publish(t, photo.id);
    t.wait(29 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(0);
    t.wait(DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(1);
  });

  it('include the cover of a video and all pictures of a post, and no more', async () => {
    const t = await start();
    const { rec: film } = await t.video();
    const [cover, one, two, extra] = [await t.image(), await t.image(), await t.image(), await t.image()];
    const steps = [
      { op: 'ig_publish_reel', args: { igAccountId: IG_A, mediaId: film.id, coverMediaId: cover.id, caption: 'Serve' } },
      { op: 'ig_publish_carousel', args: { igAccountId: IG_A, mediaIds: [one.id, two.id] } },
    ];
    const { plan } = await t.tern.plans.submit({ workspaceId: t.a, userId: t.owner.id, clientId: null, provider: 'meta_ig', steps, publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true });
    t.tern.plans.decide(plan.id, t.owner.id, 'approve', plan.updatedAt);
    await t.tern.executor.run(plan.id);
    expect(t.status(plan.id)).toBe('published');
    expect([film, cover, one, two].map((f) => typeof t.usedAt(f.id))).toEqual(['number', 'number', 'number', 'number']);
    expect(t.usedAt(extra.id)).toBeNull();

    // One picture is left: it is shown, and the note says that there were more.
    t.db.run('UPDATE media SET keep = 1 WHERE id = ?', two.id);
    t.wait(31 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(3);
    const { html } = await t.open(`/app/plans/${plan.id}`, t.cookie);
    expect(html).toContain('The files of this post are no longer stored here.');
    expect(html).toContain('Some files of this post are no longer stored here.');
    expect([html.match(/<img src="[^"]*\/m\//g)?.length, html.includes('<video'), html.includes('Serve')]).toEqual([1, false, true]);

    // Without a picture, the list still shows that a reel is a video.
    const reel = await t.tern.plans.submit({ workspaceId: t.a, userId: t.owner.id, clientId: null, provider: 'meta_ig', steps: [{ op: 'ig_publish_reel', args: { igAccountId: IG_A, mediaId: (await t.video()).rec.id } }], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true });
    const symbol = '<path d="M8 5v14l11-7z"/>';
    const signs = async () => (await t.open(`/app/w/${t.a}`, t.cookie)).html.split(symbol).length - 1;
    expect(await signs()).toBe(1);
    t.db.run('DELETE FROM media WHERE id = ?', (reel.plan.steps[0]!.args as { mediaId: string }).mediaId);
    expect(await signs()).toBe(1);
  });

  it('are missed openly while a post still needs them', async () => {
    const t = await start();
    const photo = await t.image();
    const waiting = await t.plan(photo.id, { approve: false });
    t.db.run('DELETE FROM media WHERE id = ?', photo.id);
    expect((await t.open(`/app/plans/${waiting}`, t.cookie)).html).toContain(`missing media ${photo.id}`);
  });
});

describe('a sequence of stories without its files', () => {
  it('says so once, and keeps the frames with their results', async () => {
    const t = await start();
    const files = [await t.image(1080, 1920), await t.image(1080, 1920)];
    const steps = files.map((f) => ({ op: 'ig_publish_story', args: { igAccountId: IG_A, mediaId: f.id } }));
    const { plan } = await t.tern.plans.submit({ workspaceId: t.a, userId: t.owner.id, clientId: null, provider: 'meta_ig', steps, publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true });
    t.tern.plans.decide(plan.id, t.owner.id, 'approve', plan.updatedAt);
    await t.tern.executor.run(plan.id);
    expect((await t.open(`/app/plans/${plan.id}`, t.cookie)).html).toContain('People see exactly this');
    t.wait(31 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(2);
    const { html } = await t.open(`/app/plans/${plan.id}`, t.cookie);
    expect(html.match(/no longer stored here/g)).toHaveLength(1);
    expect(html).not.toContain('People see exactly this');
    expect(html.match(/<li><strong>\d<\/strong>/g)).toHaveLength(2);
  });
});

describe('the days', () => {
  it('begin when the rule does, so that nobody is surprised', async () => {
    const dataDir = tmpDir();
    const off = await start({ dataDir, days: '' });
    const photo = await off.image();
    await publish(off, photo.id);
    off.wait(400 * DAY);
    const { ctx } = off;
    const set = (days: number | null) => {
      ctx.cfg.keepPublishedFilesDays = days;
      return fileRule(ctx);
    };
    const left = () => Math.round((endsOfFiles(ctx, off.a, [photo.id]).get(photo.id)! - Date.now()) / DAY);

    set(30);
    expect([await deleteOldFiles(ctx), left()]).toEqual([0, 30]);
    off.wait(10 * DAY);
    expect(left()).toBe(20);
    // More days: counted from the same moment.
    set(60);
    expect(left()).toBe(50);
    // Fewer: people get all of the new days.
    set(5);
    expect(left()).toBe(5);
    off.wait(3 * DAY);
    expect(left()).toBe(2);
    // Off and on again.
    expect(set(null)).toBeUndefined();
    expect(endsOfFiles(ctx, off.a, [photo.id]).size).toBe(0);
    set(5);
    expect(left()).toBe(5);
    off.wait(5 * DAY);
    expect(await deleteOldFiles(ctx)).toBe(1);
  });

  it('are shown so that no file is gone before them, wherever somebody lives', async () => {
    const t = await start();
    const photo = await t.image();
    t.db.run('UPDATE file_rule SET since = 0');
    t.db.run('UPDATE media SET used_at = ? WHERE id = ?', Date.parse('2099-01-01T01:00:00Z') - 30 * DAY, photo.id);
    // In New York, this is still the evening of December 31.
    expect(await page(t)).toContain('Stays until Dec 31, 2098');
    t.db.run('UPDATE media SET used_at = ? WHERE id = ?', Date.parse('2099-01-01T12:00:00Z') - 30 * DAY, photo.id);
    expect(await page(t)).toContain('Stays until Jan 1, 2099');
    expect(await page(t, 'de')).toContain('Bleibt bis zum 01.01.2099');
    expect(await page(t, 'pl')).toContain('Pozostanie do 1 sty 2099');
  });

  it('count from the last post for files from before the update', () => {
    const file = path.join(tmpDir(), 'tern.db');
    new Db(file).close();
    const old = new DatabaseSync(file);
    old.exec(`DROP INDEX media_used; ALTER TABLE media DROP COLUMN used_at; ALTER TABLE media DROP COLUMN keep; DROP TABLE file_rule; PRAGMA user_version = 14;
      INSERT INTO workspaces (id, name, created_at) VALUES ('ws_1', 'One', 1), ('ws_2', 'Two', 1);`);
    for (const id of ['med_twice', 'med_failed', 'med_new', 'med_elsewhere']) {
      old.prepare("INSERT INTO media (id, workspace_id, filename, declared_mime, kind, declared_size, status, part_size, part_count, created_at) VALUES (?, 'ws_1', 'a', 'image/jpeg', 'image', 1, 'ready', 1, 1, 1)").run(id);
    }
    const post = old.prepare("INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, created_at, updated_at, finished_at) VALUES (?, ?, 'x', ?, '', 1, 'UTC', ?, 'plan', 1, 999, ?)");
    for (const [i, [ws, media, status, at]] of ([['ws_1', 'med_twice', 'published', 500], ['ws_1', 'med_twice', 'published', 300], ['ws_1', 'med_failed', 'failed', 400], ['ws_2', 'med_elsewhere', 'published', 400]] as const).entries()) {
      post.run(`plan_${i}`, ws, JSON.stringify([{ id: '1', op: 'x_create_post', args: { mediaIds: [media] } }]), status, at);
    }
    old.close();
    const db = new Db(file);
    expect(db.all('SELECT id, used_at, keep FROM media ORDER BY id')).toEqual([
      { id: 'med_elsewhere', used_at: null, keep: 0 },
      { id: 'med_failed', used_at: null, keep: 0 },
      { id: 'med_new', used_at: null, keep: 0 },
      { id: 'med_twice', used_at: 500, keep: 0 },
    ]);
    db.close();
  });
});

describe('keeping files', () => {
  const press = (t: Tern, to: string, ids: string[], o: { cookie?: string; csrf?: string; ws?: string } = {}) =>
    fetch(`${t.base}/app/w/${o.ws ?? t.a}/files/${to}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: o.cookie ?? t.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams([...ids.map((id): [string, string] => ['file', id]), ...(o.csrf === undefined ? [] : [['_csrf', o.csrf] as [string, string]])]),
    });
  const tokenOf = (html: string) => /formaction="[^"]+\/files\/keep" name="_csrf" value="([^"]+)"/.exec(html)?.[1];

  it('is up to owners, on the page with the files', async () => {
    const t = await start();
    const [photo, second, waiting] = [await t.image(), await t.image(), await t.image()];
    for (const f of [photo, second, waiting]) await publish(t, f.id);
    await t.plan(waiting.id);
    const html = await page(t);
    expect(html).toContain('Tern deletes a picture or video 30 days after the last post with it went out.');
    expect(html).toContain('choose “Keep selected files”');
    expect(html.match(/Stays until \w+ \d+, \d+/g)).toHaveLength(2);
    expect(html).not.toContain('Stop keeping');
    const csrf = tokenOf(html)!;
    // The form with the ticks is sent as an address, so the token must not be one of its fields.
    expect(/<form method="get"[^]*?<\/form>/.exec(html)![0]).not.toMatch(/<input[^>]*_csrf/);

    const member = await t.login('member@example.test');
    const seen = await page(t, 'en', member);
    expect(seen.match(/Stays until/g)).toHaveLength(2);
    expect(seen).not.toMatch(/Keep selected|formaction/);
    const memberCsrf = (await t.open(`/app/w/${t.a}`, member))._csrf;
    expect((await press(t, 'keep', [photo.id], { cookie: member, csrf: memberCsrf })).status).toBe(403);
    expect((await press(t, 'keep', [photo.id])).status).toBe(403);
    expect((await press(t, 'keep', [photo.id], { csrf, ws: t.b })).headers.get('location')).toBe(`/app/w/${t.b}/files`);
    expect((await fetch(`${t.base}/app/w/${t.a}/files/keep?file=${photo.id}`, { headers: { cookie: t.cookie } })).status).toBe(404);
    expect(t.db.get('SELECT COUNT(*) AS n FROM media WHERE keep = 1')).toEqual({ n: 0 });

    const r = await press(t, 'keep', [photo.id], { csrf });
    expect(r.headers.get('location')).toBe(`/app/w/${t.a}/files?msg=files_stay`);
    expect((await t.open(`/app/w/${t.a}/files?msg=files_stay`, t.cookie)).html).toContain('The files stay here until an owner deletes them.');
    const after = await page(t);
    expect([after.match(/Stays until an owner deletes it/g)?.length, after.match(/Stays until \w+ \d+, \d+/g)?.length, after.includes('Stop keeping selected files')]).toEqual([1, 1, true]);
    t.wait(100 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(1);
    expect([t.there(photo.id), t.there(second.id)]).toEqual([true, false]);

    // It doesn't go at once when nobody wants to keep it any longer.
    expect((await press(t, 'unkeep', [photo.id], { csrf })).headers.get('location')).toBe(`/app/w/${t.a}/files?msg=files_unkept`);
    expect(await deleteOldFiles(t.ctx)).toBe(0);
    t.wait(30 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(1);
    expect(t.db.all("SELECT user_id, detail FROM audit_log WHERE action = 'media.keep' ORDER BY id")).toEqual([true, false].map((keep) => ({ user_id: t.owner.id, detail: JSON.stringify({ mediaIds: [photo.id], keep }) })));
    expect((await press(t, 'keep', [], { csrf })).headers.get('location')).toBe(`/app/w/${t.a}/files`);
    expect(keepFiles(t.db, t.b, [waiting.id], true, t.owner.id)).toEqual([]);
  });

  it('works for a file before its first post, too', async () => {
    const t = await start();
    const photo = await t.image();
    const csrf = tokenOf(await page(t))!;
    expect(await page(t)).not.toContain('Stays until');
    await press(t, 'keep', [photo.id], { csrf });
    expect(await page(t)).toContain('Stays until an owner deletes it');
    await publish(t, photo.id);
    t.wait(100 * DAY);
    expect(await deleteOldFiles(t.ctx)).toBe(0);
    // Never having been in a post, it has no days after that either.
    const other = await t.image();
    await press(t, 'keep', [other.id], { csrf });
    await press(t, 'unkeep', [other.id], { csrf });
    expect(t.usedAt(other.id)).toBeNull();
  });

  it('is what AI apps hear about', async () => {
    const t = await start();
    const [photo, kept, fresh] = [await t.image(), await t.image(), await t.image()];
    for (const f of [photo, kept]) await publish(t, f.id);
    t.db.run('UPDATE media SET keep = 1 WHERE id = ?', kept.id);
    const call = await t.tools(t.owner.id);
    const { note, media } = await call('media_list');
    expect(note).toContain('30 days after the last post');
    const of = (id: string) => media.find((m: any) => m.mediaId === id);
    const until = new Date(t.usedAt(photo.id)! + 30 * DAY).toISOString();
    expect([of(photo.id).staysUntil, of(kept.id).staysUntil, of(kept.id).keep, of(fresh.id).staysUntil, 'keep' in of(fresh.id)]).toEqual([until, undefined, true, undefined, false]);
    expect((await call('media_get', { mediaId: photo.id })).media.staysUntil).toBe(until);
  });

  it('speaks German and Polish', async () => {
    const t = await start();
    await publish(t, (await t.image()).id);
    const de = await page(t, 'de');
    for (const text of ['Tern löscht ein Bild oder Video 30 Tage, nachdem der letzte Beitrag damit erschienen ist.', 'Ausgewählte Dateien behalten']) expect(de).toContain(text);
    const pl = await page(t, 'pl');
    for (const text of ['Tern usuwa zdjęcie lub film 30 dni po publikacji ostatniego posta z tym plikiem.', 'Zachowaj zaznaczone pliki']) expect(pl).toContain(text);
  });
});

describe('the clean-up', () => {
  it('gets through many files, passes those that stay, and lets others go first', async () => {
    const t = await start();
    t.db.run('UPDATE file_rule SET since = 0');
    const c = createWorkspace(t.db, 'Brand C', t.owner.id).id;
    const waiting: string[] = [];
    t.db.transaction(() => {
      // The oldest ones are still needed. They must not stand in the way of the others.
      for (let i = 0; i < 120; i++) {
        const id = `med_needed_${String(i).padStart(3, '0')}`;
        t.file(id, t.a, 300 * DAY);
        waiting.push(id);
      }
      // All of them were used at the same moment.
      for (let i = 0; i < 250; i++) t.file(`med_old_${String(i).padStart(3, '0')}`, [t.a, t.b, c][i % 3]!, 200 * DAY);
      t.db.run('UPDATE media SET used_at = (SELECT MAX(used_at) FROM media m WHERE m.id LIKE ? ) WHERE id LIKE ?', 'med_old%', 'med_old%');
      t.db.run(
        `INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, created_at, updated_at) VALUES ('plan_big', ?, 'x', ?, '', ?, 'UTC', 'approved', 'plan', 1, 1)`,
        t.a, JSON.stringify([{ id: '1', op: 'x_create_post', args: { mediaIds: waiting } }]), Date.now() + DAY,
      );
    });
    let turns = 0;
    let isOver = false;
    const count = () => void (isOver || (turns++, setImmediate(count)));
    setImmediate(count);
    const slow = slowQueries(t.db);
    expect(await deleteOldFiles(t.ctx)).toBe(250);
    isOver = true;
    expect(slow()).toEqual([]);
    expect(turns).toBeGreaterThanOrEqual(3);
    expect(t.db.get('SELECT COUNT(*) AS n FROM media')).toEqual({ n: 120 });
    expect(fs.readdirSync(path.join(t.dataDir, 'media')).filter((n) => n.startsWith('med_')).sort()).toEqual(waiting);
    // One line for each workspace and turn, not one for each file.
    expect(t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'media.expire'")!.n).toBeLessThanOrEqual(12);
  });

  it('stops when the server does', async () => {
    const t = await start();
    t.db.run('UPDATE file_rule SET since = 0');
    for (let i = 0; i < 230; i++) t.file(`med_old_${i}`, t.a, 200 * DAY);
    let asked = 0;
    expect(await deleteOldFiles(t.ctx, () => ++asked > 1)).toBe(100);
    expect(await deleteOldFiles(t.ctx)).toBe(130);
  });

  it('removes a file later if the disk did not let go of it', async () => {
    const t = await start();
    const photo = await t.image();
    await publish(t, photo.id);
    t.wait(31 * DAY);
    const rm = vi.spyOn(fsp, 'rm').mockRejectedValueOnce(new Error('busy'));
    expect(await deleteOldFiles(t.ctx)).toBe(1);
    rm.mockRestore();
    expect(fs.existsSync(path.join(t.dataDir, 'media', photo.id))).toBe(true);
    await t.ctx.media.removeDeleted();
    expect(t.there(photo.id)).toBe(false);
  });

  it('waits until somebody has downloaded everything', async () => {
    const t = await start();
    const [mine, theirs] = [await t.image(), 'med_theirs'];
    await publish(t, mine.id);
    t.wait(31 * DAY);
    const c = createWorkspace(t.db, 'Of the member', t.member.id).id;
    t.file(theirs, c, 100 * DAY);
    const stream = prepareExport(t.ctx, t.owner.id).stream();
    await stream.next();
    expect(await deleteOldFiles(t.ctx)).toBe(1);
    expect([t.there(mine.id), t.there(theirs)]).toEqual([true, false]);
    // A second download at the same time.
    const second = prepareExport(t.ctx, t.owner.id).stream();
    await second.next();
    await stream.return(undefined);
    expect(await deleteOldFiles(t.ctx)).toBe(0);
    let bytes = 0;
    for await (const chunk of second) bytes += chunk.length;
    expect(bytes).toBeGreaterThan(mine.byteSize!);
    expect(await deleteOldFiles(t.ctx)).toBe(1);
  });
});

describe('while something else is going on', () => {
  it('a post is not planned with a file that vanished while its other pictures were copied', async () => {
    let meanwhile = async () => {};
    const png = await (await import('sharp')).default({ create: { width: 1080, height: 1080, channels: 3, background: '#336699' } }).png().toBuffer();
    const t = await start({ download: async () => (await meanwhile(), png) });
    const photo = await t.image();
    meanwhile = async () => void t.db.run('DELETE FROM media WHERE id = ?', photo.id);
    const steps = [
      { op: 'ig_publish_image', args: { igAccountId: IG_A, mediaId: photo.id } },
      { op: 'ig_publish_image', args: { igAccountId: IG_A, imageUrl: 'https://example.com/a.png' } },
    ];
    const plan = { workspaceId: t.a, userId: t.owner.id, clientId: null, provider: 'meta_ig', steps, publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true };
    await expect(t.tern.plans.submit(plan)).rejects.toMatchObject({ code: 'media_not_found' });
    expect(t.db.get('SELECT COUNT(*) AS n FROM plans')).toEqual({ n: 0 });
    // Nor is the copy left behind.
    expect(t.db.get("SELECT COUNT(*) AS n FROM media WHERE status = 'ready'")).toEqual({ n: 0 });
  });

  it('a backup goes on when a file is deleted at that moment', async () => {
    const dir = tmpDir();
    const [from, to] = [path.join(dir, 'a.jpg'), path.join(dir, 'copy', 'a.jpg')];
    fs.writeFileSync(from, 'x');
    const real = fsp.copyFile;
    const copy = vi.spyOn(fsp, 'copyFile').mockImplementationOnce(async (...args) => {
      fs.rmSync(from);
      return real(...args);
    });
    expect(await copyMedia(from, to)).toBe(false);
    copy.mockRestore();
    // A folder that isn't there is a real problem.
    fs.writeFileSync(from, 'x');
    const broken = vi.spyOn(fsp, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    await expect(copyMedia(from, to)).rejects.toThrow('gone');
    broken.mockRestore();
  });

  it('a workspace learns nothing about the files of another one', async () => {
    const t = await start();
    const photo = await t.image();
    await publish(t, photo.id);
    expect([endsOfFiles(t.ctx, t.a, [photo.id]).size, endsOfFiles(t.ctx, t.b, [photo.id]).size]).toEqual([1, 0]);
  });
});

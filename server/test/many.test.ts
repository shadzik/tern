/** What has to work when many people use one Tern: they come from the same addresses, and their posts are due at the same time. */
import { describe, expect, it } from 'vitest';
import { randomToken, sha256Hex } from '../src/crypto.js';
import { deleteAccount } from '../src/account/delete.js';
import type { Db } from '../src/db.js';
import { MEDIA_IN_USE } from '../src/media/library.js';
import { planZone } from '../src/repo.js';
import { eraseWorkspace } from '../src/workspaces.js';
import { cleanups, DAY, json, sleep, startTern } from './support.js';

const CLIENT = { client_id: 'cid', client_name: 'App', redirect_uris: ['https://x.example/cb'], token_endpoint_auth_method: 'none' };
const MINUTE = 60_000;

async function start() {
  const t = await startTern();
  const { db } = t.ctx;
  db.run('INSERT INTO oauth_clients (client_id, data, created_at, used_at) VALUES (?, ?, 1, 1)', 'cid', JSON.stringify(CLIENT));
  /** A connection as it is after somebody allowed the app. */
  const connection = (family: string): string => {
    const key = randomToken(32);
    db.run(
      `INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, scopes, resource, family_id, created_at, expires_at)
       VALUES (?, 'refresh', 'cid', ?, ?, '["tern"]', ?, ?, ?, ?)`,
      sha256Hex(key), t.owner.id, t.a, t.ctx.cfg.mcpUrl, family, Date.now(), Date.now() + 30 * DAY,
    );
    return key;
  };
  const renew = async (key: string): Promise<{ status: number; body: any }> => {
    const r = await t.post('/token', { grant_type: 'refresh_token', client_id: 'cid', refresh_token: key });
    return { status: r.status, body: await r.json() };
  };
  const register = async (extra: Record<string, unknown> = {}): Promise<{ status: number; body: any }> => {
    const r = await fetch(`${t.base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'App', redirect_uris: ['https://x.example/cb'], token_endpoint_auth_method: 'none', ...extra }),
    });
    return { status: r.status, body: await r.json() };
  };
  return { ...t, db, connection, renew, register };
}

describe('AI apps of many people that call from the same address', () => {
  it('renews all of their connections, and ends them', async () => {
    const t = await start();
    const keys = Array.from({ length: 120 }, (_, i) => t.connection(`fam_${i}`));
    const renewed = await Promise.all(keys.map(t.renew));
    expect(renewed.filter((r) => r.status !== 200)).toEqual([]);
    const ended = await Promise.all(renewed.map((r) => t.post('/revoke', { client_id: 'cid', token: r.body.refresh_token })));
    expect(ended.filter((r) => r.status !== 200)).toEqual([]);
    expect(t.db.get('SELECT COUNT(*) AS n FROM oauth_tokens WHERE revoked_at IS NULL')).toEqual({ n: 0 });
  });

  it('stops one that renews in a loop, without ending it or anybody else', async () => {
    const t = await start();
    let key = t.connection('fam_loop');
    for (let i = 0; i < 49; i++) {
      const r = await t.renew(key);
      expect(r.status).toBe(200);
      key = r.body.refresh_token;
    }
    expect(await t.renew(key)).toEqual({ status: 400, body: { error: 'too_many_requests', error_description: expect.stringContaining('Try again in 15 minutes') } });
    expect((await t.renew(t.connection('fam_other'))).status).toBe(200);
    t.db.run("UPDATE oauth_tokens SET created_at = created_at - ? WHERE family_id = 'fam_loop'", 16 * MINUTE);
    expect((await t.renew(key)).status).toBe(200);
  });

  it('still ends a connection whose old key comes back, however often it was renewed', async () => {
    const t = await start();
    const first = t.connection('fam');
    let key = first;
    for (let i = 0; i < 49; i++) key = (await t.renew(key)).body.refresh_token;
    expect((await t.renew(first)).body.error).toBe('invalid_grant');
    t.db.run('UPDATE oauth_tokens SET created_at = created_at - ?', 16 * MINUTE);
    expect((await t.renew(key)).body.error).toBe('invalid_grant');
  });

  it('lets 500 apps register in an hour, and no endless texts', async () => {
    const t = await start();
    expect(await t.register({ client_name: 'x'.repeat(8000) })).toEqual({ status: 400, body: { error: 'invalid_client_metadata', error_description: expect.stringContaining('too long') } });
    const found: number[] = [];
    for (let i = 0; i < 25; i++) found.push(...(await Promise.all(Array.from({ length: 20 }, () => t.register()))).map((r) => r.status));
    expect([found.filter((s) => s === 201).length, found.filter((s) => s === 429).length]).toEqual([499, 1]);
  });

  it('removes registrations that nobody has allowed in 30 days', async () => {
    const t = await start();
    const ids: Record<string, string> = {};
    for (const name of ['new', 'old', 'opened', 'allowed']) ids[name] = (await t.register()).body.client_id;
    const open = async (id: string) => {
      const q = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: 'https://x.example/cb', code_challenge: 'c', code_challenge_method: 'S256', scope: 'tern', resource: t.ctx.cfg.mcpUrl });
      return (await fetch(`${t.base}/authorize?${q}`, { redirect: 'manual' })).headers.get('location')!;
    };
    const cookie = await t.login();
    const page = await t.open(await open(ids['allowed']!), cookie);
    expect((await t.post('/oauth/consent', { _csrf: page._csrf, req: page.req, workspace: t.a, action: 'approve' }, cookie)).status).toBe(303);
    await open(ids['opened']!);
    t.db.run('UPDATE oauth_clients SET created_at = ? WHERE client_id <> ?', Date.now() - 31 * DAY, ids['new']);
    await t.tern.scheduler.tick();
    const left = t.db.all<{ client_id: string }>('SELECT client_id FROM oauth_clients').map((r) => r.client_id);
    expect(left.sort()).toEqual(['cid', ids['new'], ids['opened'], ids['allowed']].sort());
  });
});

describe('posts that are due at the same time', () => {
  /** `workspaces[i]` posts, each for an account of its own. Instagram answers nobody before `go()`. */
  async function due(workspaces: number[], env: Record<string, string> = {}) {
    const t = await startTern({ env });
    const { db } = t.ctx;
    const media = (await t.image()).id;
    const now = Date.now();
    let n = 0;
    workspaces.forEach((posts, w) => {
      db.run('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, 1)', `ws_${w}`, `W${w}`);
      db.run("INSERT INTO meta_connections (id, workspace_id, fb_user_id, user_token_enc, status, created_at, updated_at) VALUES (?, ?, 'fb', ?, 'connected', ?, 1)", `c_${w}`, `ws_${w}`, t.ctx.keys.encrypt('token'), now);
      for (let i = 0; i < posts; i++, n++) {
        const file = `med_${n}`;
        db.run("INSERT INTO ig_accounts (workspace_id, ig_user_id, connection_id, page_id, username, updated_at) VALUES (?, ?, ?, 'p', ?, 1)", `ws_${w}`, `${5000 + n}`, `c_${w}`, `u${n}`);
        db.run(`INSERT INTO media SELECT ${COLUMNS(db)} FROM media WHERE id = ?`, file, `ws_${w}`, media);
        db.run(
          `INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, created_by, approved_by, approved_at, created_at, updated_at)
           VALUES (?, ?, 'meta_ig', ?, 's', ?, 'UTC', 'approved', 'plan', ?, ?, ?, ?, 1)`,
          `plan_${n}`, `ws_${w}`, JSON.stringify([{ id: 'step_1', op: 'ig_publish_image', args: { igAccountId: `${5000 + n}`, mediaId: file, caption: 'x' } }]), now - 1000 + n, t.owner.id, t.owner.id, now, now,
        );
      }
    });
    let go = () => {};
    const gate = new Promise<void>((r) => (go = r));
    // Tern waits for posts that are under way when it stops, also after a test that failed.
    cleanups.push(() => go());
    let most = 0;
    const running = () => db.all<{ id: string }>("SELECT id FROM plans WHERE status = 'publishing' ORDER BY publish_at").map((p) => Number(p.id.slice(5)));
    t.meta.state.override = async (c) => {
      most = Math.max(most, running().length);
      await gate;
      // Instagram's own list of what was posted, which every account has for itself.
      return c.path.endsWith('/content_publishing_limit') ? json({ data: [] }) : undefined;
    };
    const tick = t.tern.scheduler.tick();
    await sleep(50);
    const count = (status: string) => db.get<{ n: number }>('SELECT COUNT(*) AS n FROM plans WHERE status = ?', status)!.n;
    return { running, count, most: () => most, finish: async () => (go(), await tick) };
  }
  const COLUMNS = (db: { all: (sql: string) => Array<Record<string, unknown>> }) =>
    db.all("SELECT name FROM pragma_table_info('media')").map(({ name }) => (name === 'id' || name === 'workspace_id' ? '?' : name)).join(', ');

  it('go out 25 side by side, and the rest as soon as there is a place', async () => {
    const d = await due(Array(40).fill(1));
    expect(d.running()).toEqual(Array.from({ length: 25 }, (_, i) => i));
    await d.finish();
    expect([d.count('published'), d.most()]).toEqual([40, 25]);
  });

  it('go out as many side by side as MAX_PARALLEL_POSTS says', async () => {
    const d = await due(Array(8).fill(1), { MAX_PARALLEL_POSTS: '3' });
    expect(d.running()).toEqual([0, 1, 2]);
    await d.finish();
    expect([d.count('published'), d.most()]).toEqual([8, 3]);
  });

  it("don't wait for a workspace that has many", async () => {
    const d = await due([12, 1, 1], { MAX_PARALLEL_POSTS: '10' });
    // Five of the first workspace, and the only ones of the other two.
    expect(d.running()).toEqual([0, 1, 2, 3, 4, 12, 13]);
    await d.finish();
    expect(d.count('published')).toBe(14);
  });
});

describe('a database with much in it', () => {
  const BIG = ['plans', 'audit_log', 'oauth_tokens', 'media', 'memberships', 'web_sessions'];

  function seenBy(db: Db, work: () => void): string[] {
    const seen: string[] = [];
    const prepare = db.raw.prepare;
    db.raw.prepare = (sql) => (seen.push(sql), prepare.call(db.raw, sql));
    work();
    db.raw.prepare = prepare;
    return seen;
  }

  /** Notes every statement from now on, and returns those that go through all rows of a big table, or nearly all. */
  function watch(db: Db) {
    const seen = new Set<string>();
    const prepare = db.raw.prepare.bind(db.raw);
    db.raw.prepare = (sql) => (seen.add(sql), prepare(sql));
    return () =>
      [...seen].flatMap((sql) => {
        const steps = /^\s*(SELECT|UPDATE|DELETE|WITH)/i.test(sql) ? (prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail) : [];
        const names = new Map([...sql.matchAll(/\b(?:FROM|JOIN|UPDATE)\s+(\w+)(?:\s+AS)?\s+(\w+)/gi)].map((m) => [m[2]!, m[1]!]));
        const slow = steps.filter((s) => {
          const [, how, table, key] = /^(SCAN|SEARCH) (\w+)(?:.* \((\w+)[^)]*\)$)?/.exec(s) ?? [];
          if (table === undefined || !BIG.includes(names.get(table) ?? table)) return false;
          // Most posts are published or scheduled, so that alone narrows nothing. An index with a WHERE holds few rows.
          const mostPosts = /^(status|action)$/.test(key ?? '') && !/AND \w+[=<>]/.test(s) && /'(plan\.)?(published|approved)'/.test(sql);
          return mostPosts || (how === 'SCAN' && !/ USING (COVERING )?INDEX (plans_youtube|plans_tiktok_later|audit_youtube|audit_ip|media_unfinished)$/.test(s));
        });
        return slow.length > 0 ? [`${sql.replace(/\s+/g, ' ')} -> ${slow.join(', ')}`] : [];
      });
  }

  it('is not read as a whole by the scheduler, by pages and by apps', async () => {
    const t = await startTern({ env: { SMTP_HOST: 'mail.example.test', MAIL_FROM: 'tern@example.test' }, mail: { send: async () => {} } as never });
    const cookie = await t.login();
    const slow = watch(t.ctx.db);
    await t.tern.scheduler.tick();
    for (const p of ['/app', `/app/w/${t.a}`, `/app/w/${t.a}/calendar`, `/app/w/${t.a}/files`, '/account']) expect((await t.open(p, cookie)).html).toContain('</html>');
    const call = await t.tools(t.owner.id);
    for (const tool of ['tern_list_workspaces', 'tern_list_connections', 'tern_schedule_list', 'media_list']) expect((await call(tool)).ok).toBe(true);
    expect(slow()).toEqual([]);
  });

  it('has an index for what is looked up for every workspace, for every file and for a whole server', async () => {
    const { db } = (await startTern()).ctx;
    const steps = (sql: string) => db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail.replace(' EXISTS', ''));
    const [zone] = seenBy(db, () => planZone(db, 'ws'));
    expect(steps(zone!)).toEqual(['SEARCH plans USING INDEX plans_zone (workspace_id=? AND source=?)']);
    expect(steps(`SELECT id FROM media m WHERE workspace_id = ? AND ${MEDIA_IN_USE}`).filter((s) => s.includes(' p '))).toEqual(['SEARCH p USING INDEX plans_state (workspace_id=? AND status=?)']);
    // The numbers per day, which a version for customers shows.
    expect(steps("SELECT COUNT(*) FROM plans WHERE status = 'published' AND finished_at > ?")).toEqual(['SEARCH plans USING COVERING INDEX plans_finished (status=? AND finished_at>?)']);
  });

  it('is not read as a whole when a person, a workspace or a post is deleted', async () => {
    const t = await startTern();
    const { db } = t.ctx;
    const missing = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").flatMap(({ name }) => {
      if (![...BIG, 'plan_changes'].includes(name)) return [];
      const first = new Set(db.all<{ name: string }>(`PRAGMA index_list(${name})`).flatMap((i) => db.all<{ name: string }>(`PRAGMA index_info(${i.name})`).slice(0, 1).map((c) => c.name)));
      return db.all<{ from: string }>(`PRAGMA foreign_key_list(${name})`).filter((k) => !first.has(k.from)).map((k) => `${name}.${k.from}`);
    });
    // There are few sign-ins and few changes to posts, so these take no time to find.
    expect(missing).toEqual(['web_sessions.passkey_id', 'plan_changes.decided_by', 'plan_changes.created_by']);
    const slow = watch(db);
    eraseWorkspace(db, t.b);
    await deleteAccount(t.ctx, t.member.id, new Map());
    expect(slow()).toEqual([]);
  });
});

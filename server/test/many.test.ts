/** What has to work when many people use one Tern: they come from the same addresses, and their posts are due at the same time. */
import { describe, expect, it } from 'vitest';
import { randomToken, sha256Hex } from '../src/crypto.js';
import { DAY, startTern } from './support.js';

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

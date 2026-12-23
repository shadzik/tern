/** What has to happen when a YouTube login goes: the permission is withdrawn at Google, and what came from YouTube is deleted. */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { getNetworkConnection, saveConnection } from '../src/networks/store.js';
import type { LoginId } from '../src/networks/types.js';
import { forgetYouTube, withdrawGoogle } from '../src/networks/withdraw.js';
import { leaveWorkspace, removePerson } from '../src/people.js';
import { createUser, setMembership } from '../src/repo.js';
import { DAY, HOUR, PASSWORD, json, startTern, type NetHandler } from './support.js';

const MEMBER = 'member@example.test';

/** Google's part, as its guide describes it: withdrawing one token ends all that this Google account has allowed the app. */
function fakeGoogle() {
  const live = new Map<string, string>();
  let n = 0;
  const google = {
    /** Somebody agrees on Google's page. */
    allow(account: string): string {
      live.set(`rt-${++n}`, account);
      return `rt-${n}`;
    },
    works: (token: string) => live.has(token),
    asked: [] as Array<{ method: string; url: string; type: string | null; token: string }>,
    /** Answers in Google's place. */
    override: undefined as (() => Response | Promise<Response>) | undefined,
  };
  const net: NetHandler = async (url, init) => {
    const form = new URLSearchParams(String(init.body));
    if (url.host + url.pathname === 'oauth2.googleapis.com/revoke') {
      const token = form.get('token') ?? '';
      google.asked.push({ method: init.method!, url: url.toString(), type: new Headers(init.headers).get('content-type'), token });
      if (google.override) return google.override();
      const account = live.get(token);
      if (!account) return json({ error: 'invalid_token', error_description: 'Token expired or revoked' }, 400);
      for (const [t, a] of live) if (a === account) live.delete(t);
      return json({});
    }
    if (url.host + url.pathname === 'oauth2.googleapis.com/token') {
      return live.has(form.get('refresh_token') ?? '') ? json({ access_token: 'fresh', expires_in: 3599, scope: 'x' }) : json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
    }
    throw new Error(`unexpected call: ${url}`);
  };
  return { google, net };
}

async function open() {
  const { google, net } = fakeGoogle();
  const lines: string[] = [];
  const log = { debug() {}, info() {}, warn: (m: string) => void lines.push(`warn ${m}`), error: (m: string) => void lines.push(`error ${m}`) };
  const t = await startTern({ net, log, env: { GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret' } });
  const { db } = t.ctx;
  const connect = (workspaceId: string, userId: string, network: LoginId, id: string, account = userId) => {
    const token = google.allow(account);
    const conn = saveConnection(db, t.ctx.keys, {
      workspaceId, userId, network,
      tokens: { accessToken: 'at', expiresAt: Date.now() + HOUR, refreshToken: token, refreshExpiresAt: null, scopes: [] },
      found: { account: { id, name: `Name of ${id}` }, channels: [{ id, name: `Name of ${id}`, followers: 7 }] },
    });
    return { id: conn, token };
  };
  const statusOf = (id: string) => getNetworkConnection(db, id)?.status;
  const get = (p: string, cookie: string, lang = 'en') => fetch(`${t.base}${p}`, { headers: { cookie, 'accept-language': lang }, redirect: 'manual' });
  const ask = (ws: string, id: string) => `/app/w/${ws}/connections/${id}/disconnect`;
  const disconnect = async (cookie: string, ws: string, id: string, more: Record<string, string> = { asked: '1' }) => {
    const { _csrf } = await t.open('/account', cookie);
    const r = await t.post(`/app/w/${ws}/connections/${id}/delete`, { _csrf, ...more }, cookie);
    return [r.status, r.headers.get('location')];
  };
  const waiting = () => db.all<{ id: string }>('SELECT id FROM revocations').map((r) => r.id);
  /** What the scheduler does once an hour. */
  const hourly = async () => {
    (t.tern.scheduler as unknown as { lastCleanup: number }).lastCleanup = 0;
    await t.tern.scheduler.tick();
  };
  return { ...t, db, google, lines, connect, statusOf, get, ask, disconnect, waiting, hourly };
}

describe('disconnecting YouTube', () => {
  it('asks first, and names the other Google logins that may stop', async () => {
    const t = await open();
    const other = await createUser(t.db, 'other@example.test', PASSWORD);
    const c = await t.db.get<{ id: string }>('SELECT id FROM workspaces WHERE id = ?', t.b)!;
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    t.connect(t.a, t.member.id, 'ga4', 'same-workspace');
    t.connect(c.id, t.owner.id, 'gsc', 'same-person');
    t.connect(c.id, t.owner.id, 'x', 'not-google');
    t.connect(c.id, other.id, 'gtm', 'somebody-else');
    t.db.run("UPDATE connections SET status = 'needs_reconnect' WHERE id = ?", t.connect(c.id, t.owner.id, 'sheets', 'ended-already').id);
    // The same channel, in a workspace that the owner of the first one doesn't know about.
    t.db.run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_secret', 'Secret', 1)");
    setMembership(t.db, 'ws_secret', other.id, 'owner');
    t.connect('ws_secret', other.id, 'youtube', 'UCone');

    const cookie = await t.login();
    expect(await t.disconnect(cookie, t.a, yt.id, {})).toEqual([303, t.ask(t.a, yt.id)]);
    expect([t.statusOf(yt.id), t.google.asked]).toEqual(['connected', []]);
    for (const [lang, words] of [['en', ['Disconnect YouTube', 'withdraws the permission at Google', 'stay on YouTube']], ['de', ['YouTube trennen', 'widerruft die Berechtigung bei Google', 'bleiben auf YouTube']], ['pl', ['Odłącz YouTube', 'cofa uprawnienia w Google', 'zostają na YouTube']]] as const) {
      const html = await (await t.get(t.ask(t.a, yt.id), cookie, lang)).text();
      for (const w of [...words, 'Name of UCone']) expect(html, `${lang}: ${w}`).toContain(w);
      expect([...html.matchAll(/<li>[^<]*: ([^<]*)<\/li>/g)].map((m) => m[1])).toEqual(['Name of same-workspace (Brand A)', 'Name of same-person (Brand B)']);
      expect(html).not.toContain('undefined');
      // Nothing is scheduled.
      expect(html).not.toMatch(/Scheduled videos|Geplante Videos|Zaplanowane filmy/);
    }
  });

  it('withdraws the permission at Google and shows at once which other logins it ended', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone', 'olga@google');
    const same = t.connect(t.b, t.owner.id, 'ga4', 'one', 'olga@google');
    const different = t.connect(t.b, t.owner.id, 'gsc', 'two', 'work@google');
    const cookie = await t.login();
    expect(await t.disconnect(cookie, t.a, yt.id)).toEqual([303, `/app/w/${t.a}?msg=disconnected_youtube`]);
    // The token goes in the body: addresses end up in logs.
    expect(t.google.asked).toEqual([{ method: 'POST', url: 'https://oauth2.googleapis.com/revoke', type: 'application/x-www-form-urlencoded', token: yt.token }]);
    expect([t.statusOf(yt.id), t.statusOf(same.id), t.statusOf(different.id)]).toEqual([undefined, 'needs_reconnect', 'connected']);
    expect([t.waiting(), t.google.works(yt.token), t.google.works(different.token)]).toEqual([[], false, true]);
    expect(t.db.all("SELECT user_id, detail FROM audit_log WHERE action = 'network.disconnect'")).toEqual([{ user_id: t.owner.id, detail: JSON.stringify({ connectionId: yt.id, network: 'youtube' }) }]);
    expect((await t.open(`/app/w/${t.a}?msg=disconnected_youtube`, cookie)).html).toContain('the permission at Google is withdrawn');
    // The other half of a double click.
    expect(await t.disconnect(cookie, t.a, yt.id)).toEqual([303, `/app/w/${t.a}?msg=disconnected`]);
    expect(t.google.asked).toHaveLength(1);
  });

  it('is only for owners of the workspace, and not while a post is on its way', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    const [cookie, member] = [await t.login(), await t.login(MEMBER)];
    expect((await t.get(t.ask(t.a, yt.id), member)).status).toBe(403);
    expect(await t.disconnect(member, t.a, yt.id)).toEqual([403, null]);
    // Through another workspace of the same owner.
    expect((await t.get(t.ask(t.b, yt.id), cookie)).headers.get('location')).toBe(`/app/w/${t.b}`);
    await t.disconnect(cookie, t.b, yt.id);
    expect((await t.post(`/app/w/${t.a}/connections/${yt.id}/delete`, { asked: '1', _csrf: 'wrong' }, cookie)).status).toBe(403);
    const plan = await t.plan((await t.image()).id);
    t.db.run("UPDATE plans SET status = 'publishing' WHERE id = ?", plan);
    expect(await t.disconnect(cookie, t.a, yt.id)).toEqual([409, null]);
    expect([t.statusOf(yt.id), t.google.asked, t.waiting()]).toEqual(['connected', [], []]);
  });

  it('leaves the logins of other networks and services as simple as before', async () => {
    const t = await open();
    const cookie = await t.login();
    for (const network of ['x', 'ga4', 'gbp', 'linkedin_pages'] as const) {
      const c = t.connect(t.a, t.owner.id, network, 'one');
      expect((await t.get(t.ask(t.a, c.id), cookie)).headers.get('location')).toBe(`/app/w/${t.a}`);
      expect(await t.disconnect(cookie, t.a, c.id, {})).toEqual([303, `/app/w/${t.a}?msg=disconnected`]);
      expect([network, t.statusOf(c.id)]).toEqual([network, undefined]);
    }
    expect([t.google.asked, t.waiting()]).toEqual([[], []]);
  });
});

describe('when Google does not answer', () => {
  it('keeps the key, encrypted, and tries again every hour', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone', 'olga@google');
    const same = t.connect(t.b, t.owner.id, 'ga4', 'one', 'olga@google');
    t.google.override = () => json({ error: 'internal_failure' }, 500);
    const cookie = await t.login();
    expect(await t.disconnect(cookie, t.a, yt.id)).toEqual([303, `/app/w/${t.a}?msg=disconnected_waiting`]);
    expect((await t.open(`/app/w/${t.a}?msg=disconnected_waiting`, cookie)).html).toContain('Tern keeps trying');
    expect([t.statusOf(yt.id), t.statusOf(same.id), t.waiting()]).toEqual([undefined, 'connected', [yt.id]]);
    expect(JSON.stringify(t.db.all('SELECT * FROM revocations'))).not.toContain(yt.token);
    // An answer that isn't about the token is no reason to stop either.
    t.google.override = () => json({ error: 'invalid_request' }, 400);
    await t.hourly();
    expect([t.waiting(), t.lines]).toEqual([[yt.id], ['warn permission at Google not withdrawn yet', 'warn permission at Google not withdrawn yet']]);
    t.google.override = undefined;
    await t.hourly();
    expect([t.waiting(), t.google.works(yt.token), t.statusOf(same.id)]).toEqual([[], false, 'needs_reconnect']);
  });

  it('gives up before the 7 days are over that YouTube allows for deleting everything', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    t.google.override = () => Promise.reject(new Error('offline'));
    await t.disconnect(await t.login(), t.a, yt.id);
    const age = (days: number) => t.db.run('UPDATE revocations SET created_at = ?', Date.now() - days * DAY);
    age(5.9);
    await withdrawGoogle(t.ctx);
    expect(t.waiting()).toEqual([yt.id]);
    age(6.1);
    await withdrawGoogle(t.ctx);
    expect([t.waiting(), t.lines.at(-1)]).toEqual([[], 'error permission at Google not withdrawn, giving up']);
  });

  it('does not keep people waiting', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    t.google.override = () => json({ error: 'internal_failure' }, 500);
    await t.disconnect(await t.login(), t.a, yt.id);
    let answer = (_: Response) => {};
    t.google.override = () => new Promise((resolve) => (answer = resolve));
    const started = Date.now();
    await withdrawGoogle(t.ctx, 30);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(t.waiting()).toEqual([yt.id]);
    // The answer still counts when it comes.
    answer(json({}));
    await expect.poll(t.waiting).toEqual([]);
  });

  it('is done if the permission was already taken back in the Google account', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    t.google.override = () => json({ error: 'invalid_token', error_description: 'Token expired or revoked' }, 400);
    expect(await t.disconnect(await t.login(), t.a, yt.id)).toEqual([303, `/app/w/${t.a}?msg=disconnected_youtube`]);
    expect([t.waiting(), t.lines]).toEqual([[], []]);
  });

  it('does not end a login that the same person has made in the meantime', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    t.google.override = () => json({}, 503);
    await t.disconnect(await t.login(), t.a, yt.id);
    // Somebody else's login, or another channel, says nothing about what this person wants.
    t.connect(t.b, t.member.id, 'youtube', 'UCone');
    t.connect(t.b, t.owner.id, 'youtube', 'UCtwo');
    expect(t.waiting()).toEqual([yt.id]);
    const again = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    expect(t.waiting()).toEqual([]);
    t.google.override = undefined;
    await t.hourly();
    expect([t.statusOf(again.id), t.google.works(again.token)]).toEqual(['connected', true]);
  });
});

describe('what came from YouTube', () => {
  const step = (channelId: string) => ({ id: 's', op: 'youtube_upload_video', args: { channelId, mediaId: 'med_1', title: 'My title', madeForKids: false } });
  async function filled() {
    const t = await open();
    // Three Google accounts, so that the end of one login doesn't end another.
    const one = t.connect(t.a, t.owner.id, 'youtube', 'UCone', 'one@google');
    t.connect(t.a, t.owner.id, 'youtube', 'UCtwo', 'two@google');
    t.connect(t.b, t.owner.id, 'youtube', 'UCone', 'three@google');
    const plan = (id: string, status: string, channel: string, o: { ws?: string; error?: string; provider?: string } = {}) => {
      const result = ['approved', 'pending_approval'].includes(status)
        ? null
        : [{ stepId: 's', op: 'youtube_upload_video', accountId: channel, status, timestamp: '2026-12-01', ...(o.error ? { error: o.error } : { postId: `vid-${id}`, permalink: `https://www.youtube.com/watch?v=vid-${id}`, note: 'My note' }) }];
      t.db.run(
        `INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, result, error, created_at, updated_at) VALUES (?, ?, 'youtube', ?, 'My summary', ?, 'UTC', ?, 'plan', ?, ?, 1, 1)`,
        id, o.ws ?? t.a, JSON.stringify([step(channel)]), Date.now() + DAY, status, result && JSON.stringify(result), o.error ?? null,
      );
      if (result) t.db.audit(o.ws ?? t.a, t.owner.id, status === 'failed' ? 'plan.failed' : 'plan.published', { planId: id, results: result });
    };
    plan('plan_out', 'published', 'UCone');
    plan('plan_bad', 'failed', 'UCone', { error: 'YouTube: UCone is not connected to this workspace.' });
    plan('plan_next', 'approved', 'UCone');
    plan('plan_two', 'published', 'UCtwo');
    plan('plan_elsewhere', 'published', 'UCone', { ws: t.b });
    t.db.audit(t.a, t.owner.id, 'youtube.reply', { account: 'UCone', commentId: 'Ugx1', replyId: 'Ugx1.r' });
    t.db.audit(t.a, t.owner.id, 'youtube.hide_comment', { account: 'UCtwo', commentId: 'Ugx2', hidden: true });
    t.db.audit(t.a, t.owner.id, 'x.reply', { account: 'UCone', postId: '1', replyId: '2' });
    const row = (id: string) => t.db.get<{ steps: string; result: string; error: string | null; status: string; summary: string }>('SELECT steps, result, error, status, summary FROM plans WHERE id = ?', id)!;
    const log = (ws: string) => t.db.all<{ action: string; detail: string }>('SELECT action, detail FROM audit_log WHERE workspace_id = ? ORDER BY id', ws).map((r) => [r.action, JSON.parse(r.detail)]);
    return { ...t, one, row, log };
  }

  it('is deleted with the login, and nothing else', async () => {
    const t = await filled();
    const [two, elsewhere, logB] = [t.row('plan_two'), t.row('plan_elsewhere'), t.log(t.b)];
    const cookie = await t.login();
    expect((await t.open(t.ask(t.a, t.one.id), cookie)).html).toContain('Scheduled videos for this channel: 1.');
    await t.disconnect(cookie, t.a, t.one.id);
    const { channelId: _, ...args } = step('UCone').args;
    expect(t.row('plan_out')).toEqual({ steps: JSON.stringify([{ ...step(''), args }]), result: JSON.stringify([{ stepId: 's', op: 'youtube_upload_video', status: 'published', timestamp: '2026-12-01', note: 'My note' }]), error: null, status: 'published', summary: 'My summary' });
    expect([t.row('plan_bad').error, JSON.parse(t.row('plan_bad').result)[0].error]).toEqual(Array(2).fill('YouTube is not connected to this workspace.'));
    expect([t.row('plan_two'), t.row('plan_elsewhere'), t.log(t.b)]).toEqual([two, elsewhere, logB]);
    expect(t.log(t.a)).toEqual([
      ['network.connect', { network: 'youtube' }],
      ['network.connect', { network: 'youtube', account: 'UCtwo', channels: ['UCtwo'] }],
      ['plan.published', { planId: 'plan_out', results: [{ stepId: 's', op: 'youtube_upload_video', status: 'published', timestamp: '2026-12-01', note: 'My note' }] }],
      ['plan.failed', { planId: 'plan_bad', results: [{ stepId: 's', op: 'youtube_upload_video', status: 'failed', timestamp: '2026-12-01', error: 'YouTube is not connected to this workspace.' }] }],
      ['plan.published', { planId: 'plan_two', results: JSON.parse(two.result) }],
      ['youtube.reply', {}],
      ['youtube.hide_comment', { account: 'UCtwo', commentId: 'Ugx2', hidden: true }],
      ['x.reply', { account: 'UCone', postId: '1', replyId: '2' }],
      ['network.disconnect', { connectionId: t.one.id, network: 'youtube' }],
    ]);
    // The pages and the tools cope with posts that have no channel any more.
    for (const p of [`/app/w/${t.a}`, '/app/plans/plan_out', '/app/plans/plan_bad']) {
      const { html } = await t.open(p, cookie);
      expect(html).toContain('My summary');
      expect([p, /undefined|null|UCone|vid-plan_out/.exec(html.replaceAll(/<li>(?:(?!<\/li>)[^])*plans\/plan_next[^]*?<\/li>/g, ''))?.[0]]).toEqual([p, undefined]);
    }
    const call = await t.tools(t.owner.id);
    const seen = await call('tern_publish_status', { jobId: 'plan_out' });
    expect([seen.status, seen.permalink, JSON.stringify(seen).includes('UCone')]).toEqual(['published', null, false]);
    const past = (await call('tern_schedule_list', { status: 'past' })).plans.map((p: any) => [p.planId ?? p.id, JSON.stringify(p).includes('UCone')]);
    expect(past.sort()).toEqual([['plan_bad', false], ['plan_out', false], ['plan_two', false]]);
  });

  it('stays with a scheduled post until that is over', async () => {
    const t = await filled();
    await t.disconnect(await t.login(), t.a, t.one.id);
    expect(t.row('plan_next').steps).toContain('UCone');
    await t.hourly();
    expect([t.row('plan_next').status, t.row('plan_next').steps.includes('UCone')]).toEqual(['approved', true]);
    // Connected again in time, it still goes to the right channel.
    const again = t.connect(t.a, t.owner.id, 'youtube', 'UCone');
    t.db.run("UPDATE plans SET status = 'canceled' WHERE id = 'plan_next'");
    forgetYouTube(t.db);
    expect(t.row('plan_next').steps).toContain('UCone');
    await t.disconnect(await t.login(), t.a, again.id);
    expect(t.row('plan_next').steps).not.toContain('UCone');
  });
});

describe('a YouTube login that goes in another way', () => {
  const words = 'withdraws the permission at Google';

  it('is withdrawn when somebody leaves a workspace, but not when an owner removes them', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.member.id, 'youtube', 'UCone');
    const others = t.connect(t.a, t.owner.id, 'youtube', 'UCtwo');
    removePerson(t.db, t.a, t.member.id, t.owner.id);
    await withdrawGoogle(t.ctx);
    expect([t.statusOf(yt.id), t.google.asked]).toEqual(['connected', []]);
    setMembership(t.db, t.a, t.member.id, 'member');
    const cookie = await t.login(MEMBER);
    const { html, _csrf } = await t.open(`/app/w/${t.a}/people/${t.member.id}`, cookie);
    expect(html).toContain(words);
    expect(html).toContain('Name of UCtwo (Brand A)');
    expect((await t.open(`/app/w/${t.a}/people/${t.member.id}`, await t.login())).html).not.toContain(words);
    await t.post(`/app/w/${t.a}/people/${t.member.id}/remove`, { _csrf }, cookie);
    expect([t.google.asked.map((a) => a.token), t.statusOf(yt.id), t.statusOf(others.id), t.waiting()]).toEqual([[yt.token], undefined, 'connected', []]);
  });

  it('is withdrawn when a workspace is deleted', async () => {
    const t = await open();
    const [mine, theirs] = [t.connect(t.a, t.owner.id, 'youtube', 'UCone'), t.connect(t.a, t.member.id, 'youtube', 'UCtwo')];
    const elsewhere = t.connect(t.b, t.owner.id, 'ga4', 'one');
    const cookie = await t.login();
    const { html, _csrf } = await t.open(`/app/w/${t.a}/delete`, cookie);
    expect(html).toContain(words);
    expect(html).toContain('Name of one (Brand B)');
    // Those in the workspace itself go anyway.
    expect(html).not.toContain('Name of UCtwo (');
    expect((await t.open(`/app/w/${t.b}/delete`, cookie)).html).not.toContain(words);
    const r = await t.post(`/app/w/${t.a}/delete`, { _csrf, password: PASSWORD, seen: /name="seen" value="([^"]+)"/.exec(html)![1]! }, cookie);
    expect(r.headers.get('location')).toBe('/app?all=1&msg=workspace_deleted');
    expect(t.google.asked.map((a) => a.token).sort()).toEqual([mine.token, theirs.token].sort());
    expect([t.waiting(), t.statusOf(elsewhere.id)]).toEqual([[], 'needs_reconnect']);
  });

  it('is withdrawn when an account is deleted, even if Google only answers later', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.member.id, 'youtube', 'UCone', 'mia@google');
    const same = t.connect(t.a, t.owner.id, 'gsc', 'one', 'mia@google');
    t.google.override = () => json({}, 503);
    const cookie = await t.login(MEMBER);
    const { html, _csrf } = await t.open('/account/delete', cookie);
    expect(html).toContain(words);
    expect((await t.open('/account/delete', await t.login())).html).not.toContain(words);
    await t.post('/account/delete', { _csrf, password: PASSWORD, seen: /name="seen" value="([^"]+)"/.exec(html)![1]! }, cookie);
    expect(t.db.get('SELECT 1 FROM users WHERE id = ?', t.member.id)).toBeUndefined();
    expect(t.db.all('SELECT id, user_id, workspace_id FROM revocations')).toEqual([{ id: yt.id, user_id: null, workspace_id: t.a }]);
    t.google.override = undefined;
    await t.hourly();
    expect([t.waiting(), t.google.works(yt.token), t.statusOf(same.id)]).toEqual([[], false, 'needs_reconnect']);
  });

  it('waits for the server when the command line could not reach Google', async () => {
    const t = await open();
    t.connect(t.a, t.member.id, 'youtube', 'UCone');
    const env = { PATH: process.env['PATH'], DATA_DIR: t.dataDir, PUBLIC_BASE_URL: t.base, ENCRYPTION_KEY: t.ctx.cfg.encryptionKey.toString('base64'), HTTPS_PROXY: 'http://127.0.0.1:9' };
    // Nothing of this may leave the computer: Node's fetch is replaced before the command starts.
    const offline = `data:text/javascript,${encodeURIComponent("globalThis.fetch = () => Promise.reject(new Error('offline'));")}`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', offline, '--import', import.meta.resolve('tsx'), path.resolve('src/cli.ts'), 'user:delete', '--email', MEMBER, '--yes'], { cwd: t.dataDir, env });
    expect(stdout).toContain(`Deleted the account ${MEMBER}.`);
    expect(t.waiting()).toHaveLength(1);
    await t.hourly();
    expect([t.waiting(), t.google.asked.length]).toEqual([[], 1]);
  });

  it('is never forgotten if the change is undone', async () => {
    const t = await open();
    const yt = t.connect(t.a, t.member.id, 'youtube', 'UCone');
    expect(() => t.db.transaction(() => {
      leaveWorkspace(t.db, t.a, t.member.id);
      throw new Error('undone');
    })).toThrow('undone');
    expect([t.statusOf(yt.id), t.waiting()]).toEqual(['connected', []]);
  });
});

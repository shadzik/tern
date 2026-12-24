/** The month view on the website. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/repo.js';
import { PASSWORD, startTern } from './support.js';

afterEach(() => {
  vi.useRealTimers();
});

type Tern = Awaited<ReturnType<typeof startTern>>;

/** What the calendar shows: each day in it with its posts. */
function daysOf(html: string): Record<string, string[]> {
  const list = /<ol class="days">([^]*)<\/ol>/.exec(html)![1]!;
  const out: Record<string, string[]> = {};
  for (const part of list.split(/<li(?: class="[^"]*")?><time /).slice(1)) {
    const day = /datetime="([^"]+)"/.exec(part)![1]!;
    out[day] = [...part.matchAll(/<a class="entry[^]*?<\/a>/g)].map(([entry]) => entry.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  }
  return out;
}

async function put(t: Tern, publishAt: string, timeZone: string, summary: string, set: { status?: string; source?: string; provider?: string } = {}) {
  const id = await t.plan((await t.image()).id);
  t.ctx.db.run(
    'UPDATE plans SET publish_at = ?, time_zone = ?, summary = ?, status = ?, source = ? WHERE id = ?',
    Date.parse(publishAt), timeZone, summary, set.status ?? 'approved', set.source ?? 'plan', id,
  );
  return id;
}

/** The server's clock, without stopping its timers. */
const setClock = (iso: string) => vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(iso) });

describe('the calendar', () => {
  it('shows every post of the month on its own day', async () => {
    const t = await startTern();
    // Late in the evening in New York it is the next day in Berlin and in UTC.
    await put(t, '2027-04-01T03:00:00Z', 'America/New_York', 'Late show', { status: 'pending_approval' });
    const id = await put(t, '2027-03-09T08:30:00Z', 'Europe/Berlin', 'Spring menu');
    await put(t, '2027-03-09T07:00:00Z', 'Europe/Berlin', 'Coffee first', { status: 'published' });
    await put(t, '2027-03-11T09:00:00Z', 'Europe/Berlin', 'Broken', { status: 'failed' });
    for (const status of ['rejected', 'canceled', 'superseded']) await put(t, '2027-03-12T09:00:00Z', 'Europe/Berlin', `Gone ${status}`, { status });
    // The team plans in the zone of its newest plan. Posts straight from the chat have none, so they get that one.
    const last = await put(t, '2027-03-31T10:00:00Z', 'Europe/Berlin', 'Newest plan');
    t.ctx.db.run('UPDATE plans SET created_at = created_at + 1000 WHERE id = ?', last);
    t.ctx.db.run("UPDATE plans SET created_at = created_at - 1000 WHERE summary = 'Late show'");
    await put(t, '2027-03-14T23:30:00Z', 'UTC', 'From the chat', { status: 'published', source: 'direct' });

    const { html } = await t.open(`/app/w/${t.a}/calendar?month=2027-03`, await t.login());
    const days = daysOf(html);
    // March 2027 starts on a Monday. An American week starts on Sunday, so there is a day of February first.
    expect(Object.keys(days)).toHaveLength(35);
    expect(Object.keys(days)[0]).toBe('2027-02-28');
    expect(Object.keys(days).at(-1)).toBe('2027-04-03');
    expect(Object.fromEntries(Object.entries(days).filter(([, posts]) => posts.length > 0))).toEqual({
      '2027-03-09': ['8:00 AM Instagram Coffee first published', '9:30 AM Instagram Spring menu scheduled'],
      '2027-03-11': ['10:00 AM Instagram Broken failed'],
      '2027-03-15': ['12:30 AM Instagram From the chat published'],
      '2027-03-31': ['12:00 PM Instagram Newest plan scheduled', '11:00 PM Instagram (America/ New York) Late show pending approval'],
    });
    expect(html).toContain('<h1>March 2027</h1>');
    expect(html).toContain('Times are in the time zone Europe/Berlin.');
    expect(html).toContain(`href="/app/plans/${id}"`);
    expect(html).toContain(`href="/app/w/${t.a}/calendar?month=2027-02" rel="nofollow">← February</a>`);
    expect(html).toContain(`href="/app/w/${t.a}/calendar?month=2027-04" rel="nofollow">April →</a>`);
    // The page of a post leads back to its month.
    expect((await t.open(`/app/plans/${id}`, await t.login())).html).toContain(`href="/app/w/${t.a}/calendar?month=2027-03">Calendar</a>`);
  });

  it('also shows the posts on the days around the month', async () => {
    const t = await startTern();
    await put(t, '2027-02-27T10:30:00Z', 'Pacific/Kiritimati', 'First day, far east');
    await put(t, '2027-04-04T11:30:00Z', 'Etc/GMT+12', 'Last day, far west');
    const { html } = await t.open(`/app/w/${t.a}/calendar?month=2027-03`, await t.login());
    const days = daysOf(html);
    expect(days['2027-02-28']).toHaveLength(1);
    expect(days['2027-04-03']).toHaveLength(1);
    // They are not in March, though.
    expect(html).toContain('No posts in this month.');
  });

  it('opens with the current month, and marks today in the time zone of the team', async () => {
    const t = await startTern();
    await put(t, '2027-05-20T10:00:00Z', 'Europe/Berlin', 'A post');
    setClock('2027-04-30T22:30:00Z');
    const cookie = await t.login();
    for (const query of ['', '?month=2027-13', '?month=x', '?month=2027-05&month=2027-06']) {
      const { html } = await t.open(`/app/w/${t.a}/calendar${query}`, cookie);
      expect([query, /<h1>([^<]*)/.exec(html)![1]]).toEqual([query, 'May 2027']);
      expect(/<time datetime="([^"]+)" aria-current="date">/.exec(html)![1]).toBe('2027-05-01');
      expect(html).not.toContain('This month');
    }
    const december = (await t.open(`/app/w/${t.a}/calendar?month=2027-12`, cookie)).html;
    expect(december).toContain(`href="/app/w/${t.a}/calendar">This month</a>`);
    expect(december).toContain(`?month=2028-01" rel="nofollow">January →`);
    expect(december).not.toContain('aria-current="date"');
  });

  it('starts the week the way the language does', async () => {
    const t = await startTern();
    const cookie = await t.login();
    for (const [lang, title, first, weekday] of [['en', 'August 2027', '2027-08-01', 'Sun'], ['de', 'August 2027', '2027-07-26', 'Mo'], ['pl', 'Sierpień 2027', '2027-07-26', 'Pon.']] as const) {
      const r = await fetch(`${t.base}/app/w/${t.a}/calendar?month=2027-08`, { headers: { Cookie: `${cookie}; tern_lang=${lang}` } });
      const html = await r.text();
      expect([lang, /<h1>([^<]*)/.exec(html)![1], Object.keys(daysOf(html))[0], /<div class="weekdays"[^>]*><span>([^<]*)/.exec(html)![1]]).toEqual([lang, title, first, weekday]);
    }
  });

  it('is there for members, and for nobody else', async () => {
    const t = await startTern();
    await put(t, '2027-03-09T08:30:00Z', 'Europe/Berlin', '<b>Secret</b> plan');
    const url = `/app/w/${t.a}/calendar?month=2027-03`;
    const member = await t.login('member@example.test');
    expect((await t.open(url, member)).html).toContain('&lt;b&gt;Secret&lt;/b&gt; plan');
    expect((await t.open(`/app/w/${t.a}`, member)).html).toContain(`href="/app/w/${t.a}/calendar">Calendar</a>`);
    const stranger = await createUser(t.ctx.db, 'stranger@example.test', PASSWORD);
    const refused = await fetch(`${t.base}${url}`, { headers: { Cookie: await t.login(stranger.email) } });
    expect([refused.status, (await refused.text()).includes('Secret')]).toEqual([404, false]);
    const signedOut = await fetch(`${t.base}${url}`, { redirect: 'manual' });
    expect([signedOut.status, signedOut.headers.get('location')?.startsWith('/login?next=')]).toEqual([303, true]);
    const list = await (await t.tools(t.member.id))('tern_schedule_list', {});
    expect(list.calendarUrl).toMatch(new RegExp(`/app/w/${t.a}/calendar$`));
  });
});

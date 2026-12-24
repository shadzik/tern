/** Editing and canceling posts on the website. */
import { describe, expect, it, vi } from 'vitest';
import { editFields, withEdits } from '../src/plans/edit.js';
import type { Step } from '../src/plans/service.js';
import { DAY, HOUR, IG_A, startTern } from './support.js';

type Tern = Awaited<ReturnType<typeof startTern>>;

/** The fields of a form as a browser would send them. */
function fieldsOf(html: string): Record<string, string> {
  const un = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const form = /<form method="post" action="\/app\/plans\/[^"]+\/edit">[^]*?<\/form>/.exec(html)![0];
  const out: Record<string, string> = {};
  for (const [tag] of form.matchAll(/<input [^>]*>/g)) out[/ name="([^"]+)"/.exec(tag)![1]!] = un(/ value="([^"]*)"/.exec(tag)?.[1] ?? '');
  for (const [, name, text] of form.matchAll(/<textarea [^>]*?name="([^"]+)"[^>]*>\n([^]*?)<\/textarea>/g)) out[name!] = un(text!).replace(/\n/g, '\r\n');
  for (const [, name, options] of form.matchAll(/<select [^>]*?name="([^"]+)"[^>]*>([^]*?)<\/select>/g)) out[name!] = /value="([^"]*)" selected/.exec(options!)?.[1] ?? /value="([^"]*)"/.exec(options!)![1]!;
  return out;
}

const caption = (t: Tern, id: string) => (t.tern.plans.get(id)!.steps[0]!.args as { caption?: string }).caption;

async function editor(t: Tern, id: string, email?: string) {
  const cookie = await t.login(email);
  const url = `/app/plans/${id}/edit`;
  const page = await t.open(url, cookie);
  return {
    cookie,
    html: page.html,
    fields: () => fieldsOf(page.html),
    save: async (change: Record<string, string> = {}) => {
      const r = await t.post(url, { ...fieldsOf(page.html), ...change }, cookie);
      return { status: r.status, to: r.headers.get('location'), html: await r.text() };
    },
  };
}

describe('editing a post on the website', () => {
  it('lets an owner correct a post that waits, and approve it with the same click', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false, caption: 'Helo\n\nworld <3' });
    const before = t.tern.plans.get(id)!;
    const review = (await t.open(`/app/plans/${id}`, await t.login())).html;
    expect(review).toContain(`href="/app/plans/${id}/edit">Edit</a>`);
    const e = await editor(t, id);
    expect(e.fields()['s0.caption']).toBe('Helo\r\n\r\nworld <3');
    // The first button is what the Enter key does.
    expect(/<form method="post" action="\/app\/plans[^]*?(<button[^>]*>)/.exec(e.html)![1]).not.toContain('approve');

    const saved = await e.save({ 's0.caption': 'Hello\r\n\r\nworld <3\r\n' });
    expect([saved.status, saved.to]).toEqual([303, `/app/plans/${id}?msg=saved`]);
    const after = t.tern.plans.get(id)!;
    // Networks count characters, so a line break stays one.
    expect(caption(t, id)).toBe('Hello\n\nworld <3');
    expect([after.status, after.publishAt, after.updatedAt > before.updatedAt]).toEqual(['pending_approval', before.publishAt, true]);

    const again = await editor(t, id);
    const approved = await again.save({ 's0.caption': 'Hello!', then: 'approve' });
    expect(approved.to).toBe(`/app/plans/${id}?msg=approved`);
    const done = t.tern.plans.get(id)!;
    expect([done.status, done.approvedBy, caption(t, id)]).toEqual(['approved', t.owner.id, 'Hello!']);
    expect(t.ctx.db.all("SELECT action FROM audit_log WHERE action LIKE 'plan.%' ORDER BY id").map((r) => r['action'])).toEqual(['plan.submit', 'plan.edit', 'plan.edit', 'plan.approve']);
  });

  it('leaves everything as it is when nothing was changed', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false, caption: '\n  Two spaces, a blank line above and below.\n\n' });
    const before = t.tern.plans.get(id)!;
    expect((await (await editor(t, id)).save()).status).toBe(303);
    expect(t.tern.plans.get(id)).toEqual(before);
  });

  it('never approves a version that the owner has not seen', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false });
    const slow = await editor(t, id);
    const review = await t.open(`/app/plans/${id}`, slow.cookie);
    expect((await (await editor(t, id, 'member@example.test')).save({ 's0.caption': 'From the member' })).status).toBe(303);
    // The page with the old version can neither approve the new one nor overwrite it.
    const approve = await t.post(`/app/plans/${id}/approve`, { _csrf: review._csrf, version: review.version }, slow.cookie);
    expect(approve.status).toBe(409);
    const late = await slow.save({ 's0.caption': 'From the owner', then: 'approve' });
    expect([late.status, late.html.includes('This post was changed after you opened the page')]).toEqual([409, true]);
    expect([t.status(id), caption(t, id)]).toEqual(['pending_approval', 'From the member']);
  });

  it('lets only owners change a scheduled post, and what they save is approved by them', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { caption: 'Old' });
    t.ctx.db.run('UPDATE plans SET approved_by = NULL, approved_at = 1 WHERE id = ?', id);
    const member = await editor(t, id, 'member@example.test');
    expect(member.html).toContain('Only a workspace owner can change a post that is already approved.');
    expect((await t.open(`/app/plans/${id}`, member.cookie)).html).not.toContain('/edit"');
    const csrf = (await t.open('/account', member.cookie))._csrf;
    const forced = await t.post(`/app/plans/${id}/edit`, { _csrf: csrf, version: String(t.tern.plans.get(id)!.updatedAt), 's0.caption': 'Sneaky' }, member.cookie);
    expect([forced.status, caption(t, id)]).toEqual([403, 'Old']);

    const owner = await editor(t, id);
    expect(owner.html).toContain('goes out at that time without another approval');
    expect(owner.html).not.toContain('value="approve"');
    expect((await owner.save({ 's0.caption': 'New' })).status).toBe(303);
    const plan = t.tern.plans.get(id)!;
    expect([plan.status, plan.approvedBy, plan.approvedAt! > 1, caption(t, id)]).toEqual(['approved', t.owner.id, true, 'New']);
    await t.tern.executor.run(id);
    expect(t.meta.state.calls.find((c) => c.path.endsWith('/media'))!.params['caption']).toBe('New');
  });

  it('does not let a member approve by adding the button themselves', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false });
    const member = await editor(t, id, 'member@example.test');
    expect(member.html).not.toContain('Save and approve');
    expect((await member.save({ then: 'approve' })).status).toBe(403);
    expect(t.status(id)).toBe('pending_approval');
  });

  it('refuses to edit what is out, and what belongs to others', async () => {
    const t = await startTern();
    const rec = await t.image();
    const id = await t.plan(rec.id);
    const e = await editor(t, id);
    await t.tern.executor.run(id);
    const late = await e.save({ 's0.caption': 'Too late' });
    expect([late.status, late.html.includes('“published”'), caption(t, id)]).toEqual([409, true, 'x']);
    expect((await t.open(`/app/plans/${id}/edit`, e.cookie)).html).toContain('“published”');
    const other = await t.plan(rec.id, { approve: false });
    t.ctx.db.run('DELETE FROM memberships WHERE user_id = ?', t.member.id);
    expect((await editor(t, other, 'member@example.test')).html).toContain('Not found');
  });

  it('moves a post, forgets that it was late, and drops an older request to move it', async () => {
    const t = await startTern();
    const rec = await t.image();
    const id = await t.plan(rec.id, { approve: false });
    t.ctx.db.run("UPDATE plans SET publish_at = ?, time_zone = 'Europe/Berlin', error = 'Tern could not start it' WHERE id = ?", Date.now() - 3 * HOUR, id);
    const e = await editor(t, id);
    expect(e.html).toContain('Time zone: Europe/Berlin');
    const past = await e.save({ day: '2020-01-01' });
    expect([past.status, past.html.includes('This time has passed.'), /id="day"[^>]*value="2020-01-01"/.test(past.html)]).toEqual([422, true, true]);
    expect((await e.save({ day: '2099-01-01' })).html).toContain('Choose a day within the next year.');
    expect((await e.save({ day: 'tomorrow' })).html).toContain('Enter a complete date and time.');
    const day = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
    expect((await e.save({ day, time: '18:30' })).status).toBe(303);
    const plan = t.tern.plans.get(id)!;
    expect([new Date(plan.publishAt).toLocaleString('sv-SE', { timeZone: 'Europe/Berlin' }), plan.error, plan.status]).toEqual([`${day} 18:30:00`, null, 'pending_approval']);

    const scheduled = await t.plan(rec.id);
    const call = await t.tools(t.owner.id);
    const { changeId } = await call('tern_schedule_move', { planId: scheduled, publishAt: `${day}T09:00`, timeZone: 'UTC' });
    expect((await (await editor(t, scheduled)).save({ 's0.caption': 'Only the text' })).status).toBe(303);
    expect(t.tern.plans.getChange(changeId).status).toBe('pending');
    expect((await (await editor(t, scheduled)).save({ day, time: '12:00' })).status).toBe(303);
    expect(t.tern.plans.getChange(changeId).status).toBe('obsolete');
  });

  it('keeps the exact time when only the text changes', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false, dueInMs: -HOUR });
    const { publishAt } = t.tern.plans.get(id)!;
    expect((await (await editor(t, id)).save({ 's0.caption': 'Late but better', then: 'approve' })).status).toBe(303);
    expect([t.tern.plans.get(id)!.publishAt, t.status(id)]).toEqual([publishAt, 'approved']);
  });

  it('notices a change even within the same millisecond, and leaves a request to cancel open', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id);
    const { changeId } = await (await t.tools(t.owner.id))('tern_schedule_cancel', { planId: id });
    const first = t.tern.plans.get(id)!;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(first.updatedAt);
    try {
      const args = [{ ...first.steps[0]!.args, caption: 'Second' }];
      const second = t.tern.plans.edit(id, t.owner.id, { args, publishAt: new Date(first.publishAt + DAY).toISOString().slice(0, 16), seenUpdatedAt: first.updatedAt });
      expect(second.updatedAt).toBeGreaterThan(first.updatedAt);
      expect(() => t.tern.plans.edit(id, t.owner.id, { args, seenUpdatedAt: first.updatedAt })).toThrow('changed after you opened the page');
    } finally {
      clock.mockRestore();
    }
    expect(t.tern.plans.getChange(changeId).status).toBe('pending');
  });

  it('says what is wrong next to the field and keeps what was typed', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false, caption: 'Fine' });
    const e = await editor(t, id);
    const many = Array.from({ length: 31 }, (_, i) => `#tag${i}`).join(' ');
    for (const [text, answer] of [
      ['ä'.repeat(2201), 'This is too long: 2,201 characters, and 2,200 are allowed.'],
      [many, 'Instagram allows 30 hashtags, and these are 31.'],
      [Array.from({ length: 21 }, (_, i) => `@user${i}`).join(' '), 'Instagram allows 20 mentions with @, and these are 21.'],
    ] as const) {
      const r = await e.save({ 's0.caption': text });
      expect([r.status, r.html.includes(answer), r.html.includes('id="s0.caption" name="s0.caption" aria-invalid="true" aria-describedby="s0.caption-problem s0.caption-help"')]).toEqual([422, true, true]);
      expect(fieldsOf(r.html)['s0.caption']).toBe(text);
      expect(r.html).toContain('Nothing is saved yet. Check the marked fields. <a href="#s0.caption">Caption</a></p>');
    }
    // An emoji is one character for Instagram.
    expect((await e.save({ 's0.caption': '🌷'.repeat(2200) })).status).toBe(303);
    const other = await t.login('member@example.test');
    expect((await t.post(`/app/plans/${id}/edit`, { 's0.caption': 'x' }, other)).status).toBe(403);
    expect(caption(t, id)).toBe('🌷'.repeat(2200));
  });

  it('says so when the account is gone', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false });
    // A story has no texts, so there is no field that a problem could point at.
    const frame = { op: 'ig_publish_story', args: { igAccountId: IG_A, mediaId: (await t.image(1080, 1920)).id } };
    const { plan: story } = await t.tern.plans.submit({ workspaceId: t.a, userId: t.owner.id, clientId: null, provider: 'meta_ig', steps: [frame], publishAt: new Date(Date.now() + DAY).toISOString(), timeZone: 'UTC', additional: true });
    const e = await editor(t, id);
    const s = await editor(t, story.id);
    t.ctx.db.run('DELETE FROM ig_accounts WHERE ig_user_id = ?', IG_A);
    const r = await e.save({ 's0.caption': 'New' });
    expect([r.status, r.html.includes(`Instagram account ${IG_A} is not connected to this workspace.`)]).toEqual([422, true]);
    expect((await s.save()).status).toBe(422);
  });

  it('takes no form from another site', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id, { approve: false });
    const e = await editor(t, id);
    expect((await e.save({ _csrf: 'x', 's0.caption': 'New' })).status).toBe(403);
    expect(caption(t, id)).toBe('x');
  });
});

describe('canceling a scheduled post on the website', () => {
  it('asks first, works only for owners and only once', async () => {
    const t = await startTern();
    const id = await t.plan((await t.image()).id);
    const cookie = await t.login();
    expect((await t.open(`/app/plans/${id}`, cookie)).html).toContain(`href="/app/plans/${id}/cancel">Cancel this post</a>`);
    const ask = await t.open(`/app/plans/${id}/cancel`, cookie);
    expect(ask.html).toContain('Cancel this scheduled post?');
    expect(t.status(id)).toBe('approved');
    const member = await t.login('member@example.test');
    const { _csrf } = await t.open('/account', member);
    expect((await t.post(`/app/plans/${id}/cancel`, { _csrf, version: ask.version }, member)).status).toBe(403);
    expect((await t.post(`/app/plans/${id}/cancel`, { _csrf: ask._csrf, version: '1' }, cookie)).status).toBe(409);
    expect((await t.post(`/app/plans/${id}/cancel`, { version: ask.version }, cookie)).status).toBe(403);
    expect(t.status(id)).toBe('approved');
    const { changeId } = await (await t.tools(t.owner.id))('tern_schedule_move', { planId: id, publishAt: new Date(Date.now() + DAY).toISOString() });
    const r = await t.post(`/app/plans/${id}/cancel`, { _csrf: ask._csrf, version: ask.version }, cookie);
    expect(r.headers.get('location')).toBe(`/app/plans/${id}?msg=post_canceled`);
    expect([t.status(id), t.tern.plans.getChange(changeId).status]).toEqual(['canceled', 'obsolete']);
    const twice = await t.post(`/app/plans/${id}/cancel`, { _csrf: ask._csrf, version: ask.version }, cookie);
    expect([twice.status, (await twice.text()).includes('“canceled”')]).toEqual([409, true]);
  });
});

describe('what can be edited', () => {
  const at = async (step: Step, change: Record<string, string>) => {
    const t = await startTern();
    const fields = editFields(t.ctx, t.a, step);
    const { args, problems } = withEdits(step, fields, (path) => change[path]);
    return { paths: fields.map((f) => f.path), args: args as any, problems: Object.fromEntries(problems) };
  };

  it('covers YouTube, with its choices', async () => {
    const step: Step = { id: 's', op: 'youtube_upload_video', args: { channelId: 'c', mediaId: 'med_1', title: 'Old', madeForKids: false, tags: ['a', 'b c'] } };
    const { args, problems } = await at(step, { title: ' New ', tags: 'a, b c,, d ', madeForKids: 'true', privacyStatus: 'unlisted', notifySubscribers: 'true', containsSyntheticMedia: 'false', mediaId: 'med_2' });
    expect([args, problems]).toEqual([{ channelId: 'c', mediaId: 'med_1', title: 'New', madeForKids: true, tags: ['a', 'b c', 'd'], privacyStatus: 'unlisted' }, {}]);
    const bad = await at(step, { title: '', privacyStatus: 'secret', tags: 'x'.repeat(101) });
    expect(bad.problems).toEqual({ title: { why: 'missing' }, privacyStatus: { why: 'missing' }, tags: { why: 'tooLong', count: 101, max: 100 } });
  });

  it('takes the whole link card of a LinkedIn post away with its link', async () => {
    const step: Step = { id: 's', op: 'linkedin_create_post', args: { organizationId: '1', text: 'Hi', link: 'https://example.com', linkTitle: 'T', linkDescription: 'D' } };
    expect(await at(step, { link: '' })).toMatchObject({ args: { organizationId: '1', text: 'Hi' }, problems: {} });
    expect((await at(step, { link: '' })).args).not.toHaveProperty('linkTitle');
    expect((await at(step, { link: 'example' })).problems).toEqual({ link: { why: 'badUrl' } });
    expect((await at(step, { text: ' ' })).problems).toEqual({ text: { why: 'missing' } });
  });

  it('keeps the descriptions of pictures at their pictures', async () => {
    const step: Step = { id: 's', op: 'page_create_post', args: { pageId: '1', mediaIds: ['med_1', 'med_2', 'med_3'], altTexts: ['one'] } };
    const { paths, args } = await at(step, { 'altTexts.2': 'three' });
    expect([paths, args.altTexts]).toEqual([['message', 'altTexts.0', 'altTexts.1', 'altTexts.2'], ['one', '', 'three']]);
    expect((await at(step, { 'altTexts.0': '' })).args).not.toHaveProperty('altTexts');
  });

  it('knows how X counts, and what a Google post has', async () => {
    const x: Step = { id: 's', op: 'x_create_post', args: { xAccountId: '1', text: 'a' } };
    expect((await at(x, { text: `https://example.com/${'x'.repeat(400)}` })).problems).toEqual({});
    expect((await at(x, { text: 'x'.repeat(281) })).problems).toEqual({ text: { why: 'tooLong', count: 281, max: 280 } });
    const google: Step = { id: 's', op: 'gbp_create_local_post', args: { locationId: 'l', text: 'Hi', button: { type: 'ORDER', url: 'https://example.com' }, event: { title: 'E', start: '2027-01-01T10:00', end: '2027-01-01T12:00' } } };
    expect((await at(google, { 'button.type': 'CALL', 'button.url': 'nonsense', 'event.end': '2027-01-01T13:00' })).args).toEqual({ locationId: 'l', text: 'Hi', button: { type: 'CALL' }, event: { title: 'E', start: '2027-01-01T10:00', end: '2027-01-01T13:00' } });
    expect((await at(google, { 'event.start': '1 January' })).problems).toEqual({ 'event.start': { why: 'badTime' } });
    expect((await at({ id: 's', op: 'gbp_create_local_post', args: { locationId: 'l', text: 'Hi' } }, {})).paths).toEqual(['text']);
  });
});


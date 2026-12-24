import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { shownStatus, type Plan, type PlanService } from '../plans/service.js';
import { getWorkspace, type Role } from '../repo.js';
import { formatInZone } from '../time.js';
import { html, raw } from './html.js';
import { tr } from './i18n/index.js';
import { page } from './page.js';
import { postTypes, statusKind, statusName, toAccount } from './posts.js';
import { requireLogin } from './session.js';

const DAY = 86_400_000;

export const calendarPath = (wsId: string, month?: string) => `/app/w/${wsId}/calendar${month ? `?month=${month}` : ''}`;

/** The month of a post, for the link back to the calendar. */
export const monthOf = (p: Plan) => formatInZone(p.publishAt, p.timeZone).slice(0, 7);

/**
 * All posts of a month at a glance. Days are plain dates here, counted in UTC. Every post stands on its day in the time
 * zone that it was planned in.
 */
export function calendarPages(r: Router, ctx: AppContext, plans: PlanService, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  r.get('/app/w/:ws/calendar', requireLogin, (req, res) => {
    const wsId = String(req.params['ws']);
    if (!membership(req, res, wsId)) return;
    const { t, lang, date } = tr(res);
    const c = t.calendar;
    // Posts published straight from the chat have no time zone of their own. They get the one that this team plans in.
    const zone = ctx.db.get<{ time_zone: string }>("SELECT time_zone FROM plans WHERE workspace_id = ? AND source = 'plan' ORDER BY created_at DESC LIMIT 1", wsId)?.time_zone ?? 'UTC';
    const today = formatInZone(Date.now(), zone).slice(0, 10);
    const asked = req.query['month'];
    const month = typeof asked === 'string' && /^20\d\d-(0[1-9]|1[0-2])$/.test(asked) ? asked : today.slice(0, 7);
    const [year, no] = month.split('-').map(Number) as [number, number];
    const first = Date.UTC(year, no - 1, 1);
    const next = Date.UTC(year, no, 1);
    const weekStart = lang === 'en' ? 0 : 1;
    const start = first - ((new Date(first).getUTCDay() - weekStart + 7) % 7) * DAY;
    const days = Array.from({ length: Math.ceil((next - start) / (7 * DAY)) * 7 }, (_, i) => start + i * DAY);

    const byDay = new Map<string, Array<{ p: Plan; local: string; zone: string }>>();
    // A day more on both sides, because no zone is further away from UTC than that.
    for (const p of plans.list(wsId, { status: 'calendar', from: start - DAY, to: days.at(-1)! + 2 * DAY, limit: -1 })) {
      const own = p.source === 'direct' ? zone : p.timeZone;
      const local = formatInZone(p.publishAt, own);
      byDay.set(local.slice(0, 10), [...(byDay.get(local.slice(0, 10)) ?? []), { p, local, zone: own }]);
    }
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const inMonth = (ms: number) => ms >= first && ms < next;
    const monthLink = (ms: number, text: (name: string) => string) => html`<a class="btn secondary slim" href="${calendarPath(wsId, iso(ms).slice(0, 7))}" rel="nofollow">${text(date(ms, { month: 'long' }))}</a>`;
    const isEmpty = !days.some((d) => inMonth(d) && byDay.has(iso(d)));

    page(
      res,
      c.title,
      html`<p class="crumb"><a href="/app/w/${wsId}">${t.post.backTo(getWorkspace(ctx.db, wsId)!.name)}</a></p>
      <div class="month"><h1>${date(first, { month: 'long', year: 'numeric' })}</h1>
        <nav class="row" aria-label="${c.months}">${month === today.slice(0, 7) ? '' : html`<a class="btn secondary slim" href="${calendarPath(wsId)}">${c.today}</a>`}${monthLink(first - DAY, (name) => `← ${name}`)}${monthLink(next, (name) => `${name} →`)}</nav></div>
      ${isEmpty ? html`<div class="card muted">${c.none}</div>` : ''}
      <div class="weekdays" aria-hidden="true">${days.slice(0, 7).map((d) => html`<span>${date(d, { weekday: 'short' })}</span>`)}</div>
      <ol class="days">${days.map((d) => {
        const posts = (byDay.get(iso(d)) ?? []).sort((a, b) => (a.local < b.local ? -1 : 1));
        const kind = [inMonth(d) ? '' : 'out', posts.length > 0 ? 'has' : ''].filter(Boolean).join(' ');
        return html`<li${kind ? html` class="${kind}"` : ''}><time datetime="${iso(d)}"${iso(d) === today ? raw(' aria-current="date"') : ''}><span class="long">${date(d, { weekday: 'long', day: 'numeric', month: 'long' })}</span><span class="short" aria-hidden="true">${new Date(d).getUTCDate()}</span></time>
          ${posts.length === 0 ? '' : html`<ul>${posts.map(({ p, zone: own }) => {
            const types = postTypes(t, p);
            return html`<li><a class="entry ${statusKind(shownStatus(p))}" href="/app/plans/${p.id}" title="${types} ${toAccount(ctx, t, wsId, p.steps[0]!)}"><span class="at"><strong>${date(p.publishAt, { timeStyle: 'short' }, own)}</strong> ${t.network[p.provider]}${own === zone ? '' : html` (${own.split('/').map((part, i) => html`${i ? raw('/<wbr>') : ''}${part.replace(/_/g, ' ')}`)})`}</span>
              <span class="name">${p.summary || types}</span><span class="state">${statusName(t, shownStatus(p))}</span></a></li>`;
          })}</ul>`}</li>`;
      })}</ol>
      <p class="small muted">${c.zone(zone)} ${c.how}</p>`,
    );
  });
}

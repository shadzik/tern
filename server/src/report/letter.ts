import type { AppContext } from '../context.js';
import type { Letter } from '../mail.js';
import { getWorkspace } from '../repo.js';
import { translation, type Lang, type Translation } from '../web/i18n/index.js';
import { sourcesOf, type AccountReport, type MeasuredRow, type Week } from './numbers.js';

const DAY = 86_400_000;
/** Below that, a percentage says more than the numbers do: from 2 to 5 is +150%. */
const FEW = 20;

/** Where a person switches the weekly report off without signing in. It can do nothing else, so it works for as long as the account exists. */
export const stopUrl = (ctx: AppContext, userId: string): string =>
  `${ctx.cfg.publicBaseUrl}/emails/report/off?user=${encodeURIComponent(userId)}&key=${ctx.keys.sign(ctx.keys.emailChoiceKey, `report ${userId}`)}`;

export const isStopKey = (ctx: AppContext, userId: string, key: string): boolean => ctx.keys.verify(ctx.keys.emailChoiceKey, `report ${userId}`, key);

/** Posts of the next seven days. */
function planned(ctx: AppContext, workspaceId: string): { all: number; waiting: number } {
  const now = Date.now();
  const { n, waiting } = ctx.db.get<{ n: number; waiting: number | null }>(
    "SELECT COUNT(*) AS n, SUM(status = 'pending_approval') AS waiting FROM plans WHERE workspace_id = ? AND status IN ('pending_approval', 'approved') AND publish_at BETWEEN ? AND ?",
    workspaceId,
    now,
    now + 7 * DAY,
  )!;
  return { all: n, waiting: waiting ?? 0 };
}

/** Whether there is anything to tell. Nobody needs an email every week about an account where nothing happens. */
export const hasNews = (ctx: AppContext, workspaceId: string, accounts: AccountReport[]): boolean =>
  accounts.some((a) => a.rows.some((r) => r.now > 0 || (r.before ?? 0) > 0)) || planned(ctx, workspaceId).all > 0;

export function reportLetter(ctx: AppContext, o: { userId: string; workspaceId: string; lang: Lang; week: Week; accounts: AccountReport[] }): Letter {
  const tl = translation(o.lang);
  const t = tl.t.report;
  // What was disconnected since the numbers were read is no longer shown.
  const there = new Set(sourcesOf(ctx, o.workspaceId).map((s) => `${s.network} ${s.id}`));
  const next = planned(ctx, o.workspaceId);
  return {
    lang: o.lang,
    subject: t.subject(getWorkspace(ctx.db, o.workspaceId)!.name),
    paragraphs: [t.text(tl.days(o.week.from, o.week.to))],
    items: o.accounts.filter((a) => there.has(`${a.network} ${a.id}`)).map((a) => item(tl, a, o.week)),
    closing: [next.all === 0 ? t.nothingPlanned : [t.planned(next.all), next.waiting > 0 ? t.waiting(next.waiting, next.all) : ''].filter(Boolean).join(' '), t.ask],
    button: { label: t.button, href: `${ctx.cfg.publicBaseUrl}/app/w/${o.workspaceId}/calendar` },
    after: [t.why],
    stop: { label: t.stop.button, href: stopUrl(ctx, o.userId) },
  };
}

function item(tl: Translation, a: AccountReport, asked: Week): NonNullable<Letter['items']>[number] {
  const { t, number } = tl;
  const r = t.report;
  const title = `${t.network[a.network]}: ${a.name}`;
  if (a.problem) return { title, text: r[a.problem] };
  const people = a.network === 'youtube' ? t.workspace.subscribers : t.workspace.followers;
  const lines = [
    a.followers ? people(a.followers, number(a.followers)) : '',
    a.rating ? r.rating(number(Math.round(a.rating.stars * 10) / 10), a.rating.count, number(a.rating.count)) : '',
    a.week && a.week.to !== asked.to ? r.late(tl.days(a.week.from, a.week.to)) : '',
  ];
  return {
    title,
    text: lines.filter(Boolean).join(' · '),
    rows: a.rows.map((row) => ({ label: r.measure[row.name], value: number(row.now), note: change(tl, row) })),
    ...(a.best ? { link: { before: r.best(number(a.best.views)), label: shorten(a.best.title ?? '') || r.untitled, href: a.best.href } } : {}),
  };
}

function change(tl: Translation, { now, before }: MeasuredRow): string {
  if (before === null) return '';
  return before < FEW ? tl.t.report.before(tl.number(before)) : tl.change(now, before);
}

function shorten(text: string): string {
  const line = [...text.replace(/\s+/g, ' ').trim()];
  // Not in the middle of an emoji, and not in the middle of a word if there are any.
  return line.length > 80 ? `${line.slice(0, 77).join('').replace(/\s+\S*$/, '')} ...` : line.join('');
}

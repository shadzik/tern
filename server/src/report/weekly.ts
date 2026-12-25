import type { AppContext } from '../context.js';
import { PlanError } from '../plans/common.js';
import { getRole, getUserById, planZone } from '../repo.js';
import { formatInZone, parseDateTimeInZone, plusDays } from '../time.js';
import type { Lang } from '../web/i18n/index.js';
import { hasNews, reportLetter } from './letter.js';
import { readWeek, sourcesOf, type AccountReport, type Week } from './numbers.js';

/**
 * The weekly report: what the accounts of a workspace did from Monday to Sunday. It goes out on Wednesday morning, because Instagram
 * can need up to 48 hours for its numbers. A report that comes earlier would show a drop every time.
 */

const HOUR = 3600_000;
const WEEKDAY = 3;
const AT = '07:00';
/** After an outage. Later than that, the week before is no longer news. */
const LATE_MS = 48 * HOUR;
/** For so long, Tern asks again every hour if a network doesn't answer. */
const PATIENT_MS = 3 * HOUR;
const AT_ONCE = 4;
/** After so many workspaces, whatever else is waiting goes first. */
const BREAK_AFTER = 200;

/** The last full week whose numbers are ready, and when they were. */
export function lastWeek(now: number, zone: string): Week & { due: number } {
  const today = formatInZone(now, zone).slice(0, 10);
  let day = plusDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() - WEEKDAY + 7) % 7));
  if (parseDateTimeInZone(`${day}T${AT}`, zone) > now) day = plusDays(day, -7);
  return { from: plusDays(day, -9), to: plusDays(day, -3), due: parseDateTimeInZone(`${day}T${AT}`, zone) };
}

/** The numbers of a workspace that are kept until every email about them is out. */
export function storedReport(ctx: AppContext, workspaceId: string, from: string): { week: Week; accounts: AccountReport[] } | undefined {
  const r = ctx.db.get<{ data: string }>('SELECT data FROM reports WHERE workspace_id = ? AND week = ?', workspaceId, from);
  return r && { week: { from, to: plusDays(from, 6) }, accounts: JSON.parse(r.data) as AccountReport[] };
}

export class Reports {
  private running: Promise<void> | undefined;
  private readonly asked = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly ctx: AppContext) {}

  /** Reads what is due and hands it over to the emails. The scheduler calls this every hour. */
  run(): Promise<void> {
    if (!this.ctx.mail || this.stopped) return Promise.resolve();
    this.running ??= this.readDue().finally(() => (this.running = undefined));
    return this.running;
  }

  /**
   * Waits for the account that is being read, because a login may just be renewed and must not get lost. A report that is not
   * finished is made after the next start.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([this.running, ...this.asked]);
  }

  private async readDue(): Promise<void> {
    const { db } = this.ctx;
    db.run("DELETE FROM reports WHERE NOT EXISTS (SELECT 1 FROM notices n WHERE n.workspace_id = reports.workspace_id AND n.kind = 'report' AND n.subject_id = reports.week)");
    const now = Date.now();
    const weeks = new Map<string, Week & { due: number }>();
    const weekIn = (zone: string) => weeks.get(zone) ?? weeks.set(zone, lastWeek(now, zone)).get(zone)!;
    const due: Array<{ id: string; week: Week & { due: number } }> = [];
    const wanted = db.all<{ id: string; reported_week: string | null }>('SELECT id, reported_week FROM workspaces w WHERE EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = w.id AND u.mail_report = 1)');
    for (const [i, { id, reported_week }] of wanted.entries()) {
      // With thousands of workspaces this takes a while, and pages and apps must not wait for it.
      if (i % BREAK_AFTER === BREAK_AFTER - 1) await new Promise((resolve) => setImmediate(resolve));
      const week = weekIn(planZone(db, id));
      if (reported_week !== week.from && now < week.due + LATE_MS) due.push({ id, week });
    }
    const worker = async () => {
      for (let w = due.shift(); w && !this.stopped; w = due.shift()) {
        await this.read(w.id, w.week).catch((err: unknown) => {
          if (!this.stopped) this.ctx.log.error('weekly report not made', { workspaceId: w!.id, err: String(err) });
        });
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
  }

  private async read(workspaceId: string, { due, ...week }: Week & { due: number }): Promise<void> {
    const { db, notices } = this.ctx;
    // Whoever has just connected the first account gets their first report next week.
    const sources = sourcesOf(this.ctx, workspaceId);
    if (!sources.some((s) => s.since < due) || this.isRefused(workspaceId)) return;
    const { accounts, passing } = await readWeek(this.ctx, sources, week, { stopping: () => this.stopped });
    if (this.stopped || (passing && Date.now() < due + PATIENT_MS)) return;
    db.transaction(() => {
      const { changes } = db.run('UPDATE workspaces SET reported_week = ? WHERE id = ?', week.from, workspaceId);
      if (changes === 0 || !hasNews(this.ctx, workspaceId, accounts)) return;
      db.run('INSERT OR REPLACE INTO reports (workspace_id, week, data) VALUES (?, ?, ?)', workspaceId, week.from, JSON.stringify(accounts));
      notices.addReport(workspaceId, week.from);
    });
  }

  /** Sends the report about the last full week to one person, no matter what they have chosen. It isn't waited for: networks and mail servers can take minutes. */
  sendNow(workspaceId: string, userId: string, lang: Lang): void {
    const { db, log, mail } = this.ctx;
    const { due: _, ...week } = lastWeek(Date.now(), planZone(db, workspaceId));
    const reading = readWeek(this.ctx, sourcesOf(this.ctx, workspaceId), week, { stopping: () => this.stopped });
    const work = reading
      .then(({ accounts }) => {
        if (this.stopped) return;
        const user = getUserById(db, userId);
        // Whoever has left the workspace meanwhile doesn't get its numbers.
        if (user && getRole(db, workspaceId, userId)) return mail!.send(user.email, reportLetter(this.ctx, { userId, workspaceId, lang, week, accounts }));
      })
      .catch((err: unknown) => {
        if (!this.stopped) log.error('weekly report not sent', { workspaceId, userId, err: String(err) });
      });
    const read = reading.then(() => undefined, () => undefined).finally(() => this.asked.delete(read));
    this.asked.add(read);
    void work;
  }

  private isRefused(workspaceId: string): boolean {
    try {
      this.ctx.extensions.beforeReport(workspaceId);
      return false;
    } catch (err) {
      if (err instanceof PlanError) return true;
      throw err;
    }
  }
}

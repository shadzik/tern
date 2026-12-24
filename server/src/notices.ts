import type { AppContext } from './context.js';
import type { AuditEvent } from './db.js';
import type { Letter } from './mail.js';
import { getNetworkConnection, listChannels, loginEndsAt } from './networks/store.js';
import type { ProviderId } from './networks/types.js';
import { YOUTUBE_KEEP_DAYS } from './networks/youtube-upkeep.js';
import { reportLetter } from './report/letter.js';
import { storedReport } from './report/weekly.js';
import { getConnection, getRole, getUserById, getWorkspace, listMembers } from './repo.js';
import { isLang, translation, type Lang, type Translation } from './web/i18n/index.js';

/**
 * Emails about what happens while nobody is looking: a post waits for approval, one was not published, a login stopped or is
 * about to. What belongs together goes into one email, because an AI app can plan a whole month within a minute. The weekly report
 * takes the same way.
 */

type Kind = 'approval' | 'change' | 'failed' | 'rejected' | 'broken' | 'ending' | 'report';
/** One email is about one topic. */
type Topic = 'approve' | 'failed' | 'rejected' | 'logins' | 'report';
const TOPIC: Record<Kind, Topic> = { approval: 'approve', change: 'approve', failed: 'failed', rejected: 'rejected', broken: 'logins', ending: 'logins', report: 'report' };
const CHOICE: Record<Topic, keyof EmailChoice> = { approve: 'posts', failed: 'posts', rejected: 'posts', logins: 'logins', report: 'report' };
/** Only owners can do something about these. */
const FOR_OWNERS: readonly Kind[] = ['approval', 'change', 'broken', 'ending'];

const MINUTE = 60_000;
const DAY = 86_400_000;
/** Sent once it has been quiet for so long ... */
const QUIET_MS = 2 * MINUTE;
/** ... or once the first of them has waited for so long. */
const LONGEST_MS = 10 * MINUTE;
/** At most one email per person, workspace and topic in this time. */
const PAUSE_MS = 30 * MINUTE;
const GIVE_UP_MS = DAY;
const REMIND_MS = 7 * DAY;
const AT_ONCE = 5;
const MAX_ITEMS = 10;

/** Which emails a person wants. */
export interface EmailChoice {
  posts: boolean;
  logins: boolean;
  report: boolean;
}

export function emailChoice(ctx: AppContext, userId: string): EmailChoice {
  const r = ctx.db.get<{ mail_posts: number; mail_logins: number; mail_report: number }>('SELECT mail_posts, mail_logins, mail_report FROM users WHERE id = ?', userId);
  return { posts: r?.mail_posts === 1, logins: r?.mail_logins === 1, report: r?.mail_report === 1 };
}

export function chooseEmails(ctx: AppContext, userId: string, choice: EmailChoice): void {
  ctx.db.run('UPDATE users SET mail_posts = ?, mail_logins = ?, mail_report = ? WHERE id = ?', choice.posts, choice.logins, choice.report, userId);
}

/** The language that a person last used on the website. */
export function languageOf(ctx: AppContext, userId: string): Lang | undefined {
  const lang = ctx.db.get<{ lang: string | null }>('SELECT lang FROM users WHERE id = ?', userId)?.lang;
  return isLang(lang) ? lang : undefined;
}

interface Group {
  user_id: string;
  workspace_id: string;
  topic: Topic;
  first: number;
  last: number;
}

interface Item {
  title: string;
  text: string;
  href: string;
  network?: ProviderId;
  kind: Kind;
}

export class Notices {
  private running: Promise<void> | undefined;
  private stopped = false;
  /** When a group may be sent next: after an email, or after a refusal. */
  private readonly next = new Map<string, { at: number; failures: number }>();

  constructor(private readonly ctx: AppContext) {}

  /** Notes who has to hear about an event. It must never disturb what just happened. */
  record(event: AuditEvent): void {
    if (!this.ctx.mail || !event.workspaceId) return;
    try {
      this.note(event.workspaceId, event);
    } catch (err) {
      this.ctx.log.error('could not note an email', { action: event.action, err: String(err) });
    }
  }

  private note(workspaceId: string, { action, detail, userId }: AuditEvent): void {
    const id = (key: string) => String(detail[key]);
    switch (action) {
      case 'plan.submit':
        if (!detail['autoApproved']) this.add('approval', workspaceId, id('planId'));
        return;
      case 'plan.missed':
        return this.add('approval', workspaceId, id('planId'));
      case 'plan.change_requested':
        return this.add('change', workspaceId, id('changeId'));
      case 'plan.failed':
      case 'plan.reject': {
        const plan = this.ctx.db.get<{ created_by: string | null; source: string; created_at: number; finished_at: number | null }>(
          'SELECT created_by, source, created_at, finished_at FROM plans WHERE id = ?',
          id('planId'),
        );
        if (!plan) return;
        if (action === 'plan.reject') {
          if (plan.created_by && plan.created_by !== userId) this.add('rejected', workspaceId, id('planId'), [plan.created_by]);
          return;
        }
        // Whoever publishes from a chat gets the answer there, unless it took too long for that.
        if (plan.source === 'direct' && (plan.finished_at ?? 0) - plan.created_at < this.ctx.cfg.publishWaitSeconds * 1000) return;
        return this.add('failed', workspaceId, id('planId'), plan.created_by ? [plan.created_by] : []);
      }
      case 'connection.broken':
        return this.add('broken', workspaceId, id('connectionId'));
    }
  }

  /** The numbers are stored by then. Everybody in the workspace may see them. */
  addReport(workspaceId: string, week: string): void {
    this.tell(listMembers(this.ctx.db, workspaceId).map((m) => m.id).filter((id) => emailChoice(this.ctx, id).report), 'report', workspaceId, week);
  }

  /** For all owners of the workspace, and for `others`. A rejection is only for the person whose post it was. */
  private add(kind: Kind, workspaceId: string, subjectId: string, others: string[] = []): void {
    const owners = kind === 'rejected' ? [] : listMembers(this.ctx.db, workspaceId).filter((m) => m.role === 'owner').map((m) => m.id);
    this.tell([...owners, ...others], kind, workspaceId, subjectId);
  }

  private tell(people: string[], kind: Kind, workspaceId: string, subjectId: string): void {
    for (const userId of new Set(people)) {
      this.ctx.db.run(
        `INSERT INTO notices (user_id, workspace_id, topic, kind, subject_id, created_at)
         SELECT id, ?, ?, ?, ?, ? FROM users WHERE id = ? ON CONFLICT DO NOTHING`,
        workspaceId,
        TOPIC[kind],
        kind,
        subjectId,
        Date.now(),
        userId,
      );
    }
  }

  /** Some logins end after a fixed time and can't be renewed. Each one is announced once, a week before. */
  remindOfEnds(): void {
    if (!this.ctx.mail) return;
    const { db } = this.ctx;
    const now = Date.now();
    const soon = db.all<{ id: string; workspace_id: string; ends: number }>(
      `SELECT id, workspace_id, ends FROM (
         SELECT id, workspace_id, reminded_for, CASE WHEN refresh_enc IS NULL THEN token_expires_at ELSE refresh_expires_at END AS ends
         FROM connections WHERE status = 'connected')
       WHERE ends > ? AND ends < ? AND reminded_for IS NOT ends`,
      now,
      now + REMIND_MS,
    );
    db.transaction(() => {
      for (const c of soon) {
        this.add('ending', c.workspace_id, c.id);
        db.run('UPDATE connections SET reminded_for = ? WHERE id = ?', c.ends, c.id);
      }
    });
  }

  /** Sends what is due. Resolves when all of it was sent or refused, which can take minutes. */
  send(): Promise<void> {
    if (!this.ctx.mail || this.stopped) return Promise.resolve();
    this.running ??= this.sendDue()
      .catch((err: unknown) => this.ctx.log.error('sending emails failed', { err: String(err) }))
      .finally(() => (this.running = undefined));
    return this.running;
  }

  /** What is not sent by then goes out after the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (!this.running) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise((r) => (timer = setTimeout(r, 5000)))]).finally(() => clearTimeout(timer));
  }

  private async sendDue(): Promise<void> {
    const now = Date.now();
    for (const [key, { at }] of this.next) if (at < now - GIVE_UP_MS) this.next.delete(key);
    const due = this.ctx.db
      .all<Group & Record<string, any>>('SELECT user_id, workspace_id, topic, MIN(created_at) AS first, MAX(created_at) AS last FROM notices GROUP BY user_id, workspace_id, topic ORDER BY first')
      .filter((g) => (g.last <= now - QUIET_MS || g.first <= now - LONGEST_MS) && (this.next.get(keyOf(g))?.at ?? 0) <= now);
    const worker = async () => {
      for (let g = due.shift(); g && !this.stopped; g = due.shift()) await this.sendGroup(g);
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
  }

  private async sendGroup(g: Group): Promise<void> {
    const { db, log, mail } = this.ctx;
    const rows = db.all<{ id: number; kind: Kind; subject_id: string }>(
      'SELECT id, kind, subject_id FROM notices WHERE user_id = ? AND workspace_id = ? AND topic = ? ORDER BY id',
      g.user_id,
      g.workspace_id,
      g.topic,
    );
    const done = () => db.transaction(() => rows.forEach((r) => db.run('DELETE FROM notices WHERE id = ?', r.id)));
    const user = getUserById(db, g.user_id);
    const failures = this.next.get(keyOf(g))?.failures ?? 0;
    try {
      const letter = user && this.letter(g, rows);
      if (!letter) return done();
      await mail!.send(user.email, letter);
      if (this.stopped) return;
      done();
      this.next.set(keyOf(g), { at: Date.now() + PAUSE_MS, failures: 0 });
    } catch (err) {
      if (this.stopped) return;
      const last = g.first < Date.now() - GIVE_UP_MS;
      log.error(last ? 'email about a workspace not sent, giving up' : 'email about a workspace not sent, trying again later', { userId: g.user_id, topic: g.topic, err: String(err) });
      if (last) done();
      this.next.set(keyOf(g), { at: Date.now() + Math.min(5 * MINUTE * 2 ** failures, 120 * MINUTE), failures: failures + 1 });
    }
  }

  /** What still matters by now, for somebody who may know it and wants to. */
  private letter(g: Group, rows: Array<{ kind: Kind; subject_id: string }>): Letter | undefined {
    const { ctx } = this;
    const role = getRole(ctx.db, g.workspace_id, g.user_id);
    if (!role || !emailChoice(ctx, g.user_id)[CHOICE[g.topic]] || !ctx.extensions.mayEmail(g.user_id)) return undefined;
    const lang = languageOf(ctx, g.user_id) ?? 'en';
    if (g.topic === 'report') {
      const found = storedReport(ctx, g.workspace_id, rows.at(-1)!.subject_id);
      const letter = found && reportLetter(ctx, { userId: g.user_id, workspaceId: g.workspace_id, lang, ...found });
      // Every account may have been disconnected meanwhile.
      return letter?.items!.length ? letter : undefined;
    }
    const tl = translation(lang);
    const items = rows.filter((r) => role === 'owner' || !FOR_OWNERS.includes(r.kind)).flatMap((r) => (r.kind === 'report' ? [] : (this.item(tl, g.workspace_id, r.kind, r.subject_id) ?? [])));
    if (items.length === 0) return undefined;
    const t = tl.t.notices;
    const workspace = getWorkspace(ctx.db, g.workspace_id)!.name;
    const base = ctx.cfg.publicBaseUrl;
    const [first] = items;
    const n = items.length;
    const subject =
      g.topic !== 'logins' ? t[g.topic].subject(n) : n > 1 ? t.logins.subject(n) : first!.kind === 'broken' ? t.logins.broken(tl.t.network[first!.network!]) : t.logins.ending(tl.t.network[first!.network!]);
    return {
      lang,
      subject,
      paragraphs: [t[g.topic].text(workspace)],
      items: [...items.slice(0, MAX_ITEMS).map(({ title, text }) => ({ title, text })), ...(n > MAX_ITEMS ? [{ title: t.more(tl.number(n - MAX_ITEMS)), text: '' }] : [])],
      button: { label: t[g.topic].button, href: `${base}${n === 1 ? first!.href : `/app/w/${g.workspace_id}`}` },
      after: [t.why(`${base}/account`)],
    };
  }

  /** Undefined if it is settled by now. */
  private item(tl: Translation, workspaceId: string, kind: Exclude<Kind, 'report'>, id: string): Item | undefined {
    const { db } = this.ctx;
    const t = tl.t.notices;
    if (kind === 'broken' || kind === 'ending') {
      const own = getNetworkConnection(db, id);
      const c = own ? { network: own.network as ProviderId, name: own.name || own.externalId, status: own.status, why: own.statusDetail } : meta(getConnection(db, id));
      if (!c || (c.status === 'needs_reconnect') !== (kind === 'broken')) return undefined;
      const endsAt = own && loginEndsAt(own);
      if (kind === 'ending' && (!endsAt || endsAt < Date.now())) return undefined;
      const lines = kind === 'ending' ? [t.ends(tl.day(endsAt!))] : [c.why ? capital(tl.problem(c.why).replace(/\.$/, '')) + '.' : ''];
      if (kind === 'broken' && own?.network === 'youtube') {
        const checked = listChannels(db, workspaceId, 'youtube').find((ch) => ch.connectionId === id)?.checkedAt ?? own.updatedAt;
        lines.push(tl.t.workspace.youtubeForgets(tl.day(checked + YOUTUBE_KEEP_DAYS * DAY)));
      }
      return { kind, network: c.network, title: `${tl.t.network[c.network]}: ${c.name}`, text: lines.filter(Boolean).join(' '), href: `/app/w/${workspaceId}` };
    }
    const change = kind === 'change' ? db.get<{ plan_id: string; kind: string; new_publish_at: number | null; new_time_zone: string | null }>("SELECT * FROM plan_changes WHERE id = ? AND status = 'pending'", id) : undefined;
    const plan = db.get<{ id: string; provider: ProviderId; summary: string; publish_at: number; time_zone: string; status: string; error: string | null }>(
      'SELECT * FROM plans WHERE id = ? AND workspace_id = ?',
      kind === 'change' ? (change?.plan_id ?? '') : id,
      workspaceId,
    );
    if (!plan || plan.status !== { approval: 'pending_approval', change: 'approved', failed: 'failed', rejected: 'rejected' }[kind]) return undefined;
    const lines = [`${tl.t.network[plan.provider]}, ${tl.when(plan.publish_at, plan.time_zone)}.`];
    if (change) lines.push(change.kind === 'cancel' ? t.toCancel : t.toMove(tl.when(change.new_publish_at!, change.new_time_zone ?? plan.time_zone)));
    if ((kind === 'approval' || kind === 'failed') && plan.error) lines.push(this.ctx.extensions.problem(plan.error, tl));
    return { kind, title: shorten(plan.summary) || tl.t.scheduledPost, text: lines.join(' '), href: kind === 'change' ? `/app/changes/${id}` : `/app/plans/${plan.id}` };
  }
}

const keyOf = (g: Group): string => `${g.user_id} ${g.workspace_id} ${g.topic}`;
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const meta = (c: ReturnType<typeof getConnection>) => c && { network: 'meta_ig' as ProviderId, name: c.fbUserName || c.fbUserId, status: c.status, why: c.statusDetail };

function shorten(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 120 ? `${line.slice(0, 117).trimEnd()} ...` : line;
}

import express, { type Request, type Response, type Router } from 'express';
import type { AppContext } from '../context.js';
import { getChannel } from '../networks/store.js';
import { creatorInfo, tooLong, type Creator } from '../networks/tiktok.js';
import { editFields, problemOf, shownValue, withEdits, type EditField, type EditProblem } from '../plans/edit.js';
import { errorMessage } from '../plans/executor.js';
import { PlanError, isIgStep, type Plan, type PlanService, type Step } from '../plans/service.js';
import type { Role } from '../repo.js';
import { formatInZone } from '../time.js';
import { html, raw, type Raw } from './html.js';
import { tr, type Texts } from './i18n/index.js';
import { csrfField, errorPage, page } from './page.js';
import { contentOf, mediaPreview, statusName, statusPill, stepType, tiktokConsent, toAccount, versionField } from './posts.js';
import { currentSession, requireCsrf, requireLogin } from './session.js';

/** A Facebook post can have 63,206 characters, and a form sends some of them as up to twelve. */
const longForm = express.urlencoded({ extended: false, limit: '2mb' });

/** Fields that belong to the post as a whole. */
type TimeProblem = 'past' | 'far' | 'badTime';

interface Attempt {
  sent: Record<string, unknown>;
  problems: Array<Map<string, EditProblem>>;
  time?: TimeProblem;
  /** A problem that no field is to blame for. */
  other?: string;
}

const nameOf = (step: number, path: string) => `s${step}.${path}`;
/** Next to a box there is a hidden field, which says "false" for an empty one. So the last value counts. */
const asText = (v: unknown): string | undefined => {
  const last: unknown = Array.isArray(v) ? v.at(-1) : v;
  return typeof last === 'string' ? last : undefined;
};

/** What TikTok says about the account of a step, right now. */
type TikTokAnswer = { creator: Creator; long?: { seconds: number; max: number } } | { problem: string };

/** Who may edit this post now: owners, and members as long as nobody has approved it. */
export const mayEdit = (plan: Plan, role: Role): boolean => plan.status === 'pending_approval' || (plan.status === 'approved' && role === 'owner');

/** Changing and canceling a post. `load` answers visitors who may not see it. */
export function editPages(r: Router, ctx: AppContext, plans: PlanService, load: (req: Request, res: Response) => { plan: Plan; role: Role } | undefined): void {
  const csrf = requireCsrf(ctx);

  const label = (t: Texts, step: Step, f: EditField): string => {
    if (f.label === 'altText') return t.edit.altText(f.picture!, contentOf(step).mediaIds.length, f.video === true);
    if (f.label === 'caption' || f.label === 'text') return t.post[f.label];
    if (f.label === 'buttonUrl' || f.label === 'eventStart' || f.label === 'eventEnd') return t.edit[f.label];
    return t.post.detail[f.label];
  };

  const problemText = (t: Texts, p: EditProblem, number: (n: number) => string): string => {
    const texts = t.edit.problem;
    return 'count' in p ? texts[p.why](number(p.count), number(p.max)) : texts[p.why];
  };

  const askTikTok = (plan: Plan): Promise<Array<TikTokAnswer | undefined>> =>
    Promise.all(
      plan.steps.map(async (st) => {
        if (st.op !== 'tiktok_create_post') return undefined;
        const account = getChannel(ctx.db, plan.workspaceId, 'tiktok', st.args.tiktokAccountId!);
        if (!account) return { problem: 'This TikTok account is no longer connected.' };
        try {
          const creator = await creatorInfo(ctx, account);
          return { creator, long: tooLong(ctx, plan.workspaceId, st.args.mediaIds, creator) };
        } catch (err) {
          return { problem: errorMessage(err, 'tiktok') };
        }
      }),
    );
  const fieldsOf = (plan: Plan, answers: Array<TikTokAnswer | undefined>): EditField[][] =>
    plan.steps.map((st, i) => {
      const answer = answers[i];
      return editFields(ctx, plan.workspaceId, st, answer && 'creator' in answer ? answer.creator : undefined);
    });

  /** What somebody has to know about the TikTok account before choosing. */
  const aboutTikTok = (res: Response, plan: Plan, st: Step, answer: TikTokAnswer | undefined): Raw | string => {
    const { t, number } = tr(res);
    if (st.op === 'tiktok_send_draft') return html`<p>${t.post.tiktok.draft}</p>${ctx.media.get(plan.workspaceId, st.args.mediaIds[0]!)?.kind === 'video' ? html`<p>${t.post.tiktok.draftText}</p>` : ''}`;
    if (!answer) return '';
    const { tiktok } = t.edit;
    if ('problem' in answer) return html`<p class="flash error">${tiktok.noAnswer(ctx.extensions.problem(answer.problem, tr(res)))}</p>`;
    const { creator, long } = answer;
    return html`<p>${tiktok.account(creator.nickname)}</p>
      ${ctx.cfg.tiktok.audited ? '' : html`<p>${tiktok.notChecked}</p>`}
      ${creator.visibility.length === 0 ? html`<p class="flash error">${tiktok.nothing}</p>` : ''}
      ${long ? html`<p class="flash error">${tiktok.tooLong(number(long.seconds), number(long.max))}</p>` : ''}`;
  };

  const input = (res: Response, step: Step, index: number, f: EditField, attempt: Attempt | undefined): Raw => {
    const { t, number } = tr(res);
    const name = nameOf(index, f.path);
    const value = asText(attempt?.sent[name]) ?? shownValue(step, f);
    const problem = attempt?.problems[index]?.get(f.path);
    const help = f.kind === 'tags' ? t.edit.tagsHelp : f.kind === 'long' && f.max ? t.edit.upTo(number(f.max)) : undefined;
    const about = [problem ? `${name}-problem` : '', help ? `${name}-help` : ''].filter(Boolean).join(' ');
    const attributes = html`id="${name}" name="${name}"${problem ? raw(' aria-invalid="true"') : ''}${about ? html` aria-describedby="${about}"` : ''}`;
    const words = t.post[f.label as 'button' | 'privacy' | 'replyControl' | 'visibility' | 'advertises'] as Record<string, string>;
    const options = f.kind === 'yesNo' ? [['true', t.post.yes], ['false', t.post.no]] : [...(f.standard === '' ? [['', t.edit.choose]] : []), ...(f.choices ?? []).map((c) => [c, words[c]])];
    if (f.kind === 'check') {
      return html`<label class="check"><input type="hidden" name="${name}" value="false"><input ${attributes} type="checkbox" value="true"${value === 'true' && !f.off ? raw(' checked') : ''}${f.off ? raw(' disabled') : ''}><span>${label(t, step, f)}${f.off ? html` <span class="muted">(${t.edit.tiktok.off})</span>` : ''}</span></label>`;
    }
    return html`<label for="${name}">${label(t, step, f)}</label>
      ${problem ? html`<p class="wrong" id="${name}-problem">${problemText(t, problem, number)}</p>` : ''}
      ${f.kind === 'long' || f.kind === 'short'
        ? // The browser swallows a line break right after the tag, so one is there for it.
          html`<textarea ${attributes} rows="${f.kind === 'long' ? 9 : 2}">\n${value}</textarea>`
        : f.kind === 'yesNo' || f.kind === 'choice'
          ? html`<select ${attributes}>${options.map(([v, text]) => html`<option value="${v}"${v === value ? raw(' selected') : ''}>${text}</option>`)}</select>`
          : html`<input ${attributes} type="${f.kind === 'time' ? 'datetime-local' : f.kind === 'url' ? 'url' : 'text'}" value="${value}" autocomplete="off"${f.required ? raw(' required') : ''}>`}
      ${help ? html`<p class="small muted help" id="${name}-help">${help}</p>` : ''}`;
  };

  const editPage = (res: Response, plan: Plan, role: Role, answers: Array<TikTokAnswer | undefined>, attempt?: Attempt) => {
    const s = currentSession(res)!;
    const { t, when } = tr(res);
    const { edit } = t;
    const [day, time] = formatInZone(plan.publishAt, plan.timeZone).slice(0, 16).split('T') as [string, string];
    const overdue = plan.status === 'pending_approval' && plan.publishAt < Date.now();
    const back = `/app/plans/${plan.id}`;
    const steps = fieldsOf(plan, answers);
    // A marked field can be far down, above all on a phone, so the message at the top leads there.
    const marked = [
      ...(attempt?.time ? [html`<a href="#day">${edit.day}</a>`] : []),
      ...steps.flatMap((fields, i) => fields.filter((f) => attempt?.problems[i]?.has(f.path)).map((f) => html`<a href="#${nameOf(i, f.path)}">${label(t, plan.steps[i]!, f)}</a>`)),
    ];
    page(
      res,
      edit.title,
      html`<p class="crumb"><a href="${back}">${edit.back}</a></p>
      <h1>${edit.title}</h1>
      ${attempt ? html`<p class="flash error" role="alert">${attempt.other ?? edit.problem.intro}${marked.map((link, i) => html`${i === 0 ? ' ' : ', '}${link}`)}</p>` : ''}
      <form method="post" action="${back}/edit">${csrfField(s)}${versionField(plan)}
        <div class="card"><div class="row"><strong>${plan.summary || t.scheduledPost}</strong><span class="spacer"></span>${statusPill(t, plan.status)}</div>
          ${overdue ? html`<p class="flash error">${t.post.overdue(when(plan.publishAt, plan.timeZone))}</p>` : ''}
          ${attempt?.time ? html`<p class="wrong" id="time-problem">${edit.problem[attempt.time]}</p>` : ''}
          <div class="when"><div><label for="day">${edit.day}</label><input id="day" type="date" name="day" value="${asText(attempt?.sent['day']) ?? day}" required${attempt?.time ? raw(' aria-invalid="true" aria-describedby="time-problem"') : ''}></div>
            <div><label for="time">${edit.time}</label><input id="time" type="time" name="time" value="${asText(attempt?.sent['time']) ?? time}" required${attempt?.time ? raw(' aria-invalid="true" aria-describedby="time-problem"') : ''}></div></div>
          <p class="small muted help">${edit.zone(plan.timeZone)}</p></div>
        ${plan.steps.map((st, i) => {
          const { mediaIds: ids, coverId } = contentOf(st);
          const shown = [...ids, ...(coverId ? [coverId] : [])];
          return html`<div class="card review ${shown.length > 0 ? '' : 'plain'}">${shown.length > 0 ? mediaPreview(ctx, t, plan.workspaceId, shown) : ''}
            <div class="fields"><h2>${stepType(t, st)} <span class="muted">${toAccount(ctx, t, plan.workspaceId, st)}</span></h2>${aboutTikTok(res, plan, st, answers[i])}
            ${steps[i]!.map((f) => input(res, st, i, f, attempt))}</div></div>`;
        })}
        <p class="muted small">${edit.fixed}</p>
        ${plan.status === 'approved' ? html`<p>${edit.approved}</p>` : ''}
        ${plan.steps.some((st) => st.op === 'tiktok_create_post') ? tiktokConsent(t, undefined, true) : ''}
        <div class="actions">${plan.status === 'pending_approval' && role === 'owner'
          ? // The first button is also what the Enter key does in a field, and that must not approve anything.
            html`<button class="secondary" type="submit">${edit.save}</button><button type="submit" name="then" value="approve">${edit.saveApprove}</button>`
          : html`<button type="submit">${edit.save}</button>`}<a href="${back}">${t.account.cancel}</a></div>
      </form>`,
      attempt ? 422 : 200,
    );
  };

  /** Why nothing was changed, on a page of its own: the post is not what it was, or this person may not do that. */
  const refuse = (res: Response, plan: Plan, err: PlanError) => {
    const { t } = tr(res);
    const text =
      err.code === 'forbidden'
        ? t.error.ownersEdit
        : err.code === 'not_changeable'
          ? t.error.postMovedOn(statusName(t, plans.get(plan.id)?.status ?? plan.status))
          : t.error.postChanged;
    errorPage(res, err.code === 'forbidden' ? 403 : 409, t.error.notSaved, text, { href: `/app/plans/${plan.id}`, label: t.error.openAgain });
  };
  const REFUSALS = ['forbidden', 'not_changeable', 'plan_changed', 'not_found'];
  const notNow = (plan: Plan, role: Role) =>
    new PlanError(plan.status === 'approved' && role !== 'owner' ? 'forbidden' : 'not_changeable', 'This post can not be edited.');

  r.get('/app/plans/:id/edit', requireLogin, async (req, res) => {
    const loaded = load(req, res);
    if (!loaded) return;
    const { plan, role } = loaded;
    if (!mayEdit(plan, role)) return refuse(res, plan, notNow(plan, role));
    editPage(res, plan, role, await askTikTok(plan));
  });

  r.post('/app/plans/:id/edit', longForm, requireLogin, csrf, async (req, res) => {
    const s = currentSession(res)!;
    const loaded = load(req, res);
    if (!loaded) return;
    const { plan, role } = loaded;
    if (!mayEdit(plan, role)) return refuse(res, plan, notNow(plan, role));
    const sent = (req.body ?? {}) as Record<string, unknown>;
    // The form was made for another version of this post, so its fields may not even fit any more.
    if (Number(sent['version']) !== plan.updatedAt) return refuse(res, plan, new PlanError('plan_changed', ''));
    const answers = await askTikTok(plan);
    const fields = fieldsOf(plan, answers);
    const edited = plan.steps.map((st, i) => withEdits(st, fields[i]!, (path) => asText(sent[nameOf(i, path)])));
    const problems = edited.map((e) => e.problems);
    const day = asText(sent['day']);
    const time = asText(sent['time']);
    if (problems.some((p) => p.size > 0)) return editPage(res, plan, role, answers, { sent, problems });
    const approve = sent['then'] === 'approve' && plan.status === 'pending_approval';
    const long = answers.flatMap((a) => (a && 'long' in a && a.long ? [a.long] : []))[0];
    if (long && (approve || plan.status === 'approved')) {
      const { t, number } = tr(res);
      return editPage(res, plan, role, answers, { sent, problems, other: t.edit.tiktok.tooLong(number(long.seconds), number(long.max)) });
    }
    try {
      plans.edit(plan.id, s.user.id, {
        args: edited.map((e) => e.args),
        publishAt: day !== undefined && time !== undefined ? `${day}T${time.slice(0, 5)}` : undefined,
        approve,
        seenUpdatedAt: plan.updatedAt,
      });
      res.redirect(303, `/app/plans/${plan.id}?msg=${approve ? 'approved' : 'saved'}`);
    } catch (err) {
      if (!(err instanceof PlanError)) throw err;
      if (REFUSALS.includes(err.code)) return refuse(res, plan, err);
      const wrongTime = ({ publish_at_in_past: 'past', publish_at_too_far: 'far', invalid_publish_at: 'badTime' } as const)[err.code];
      if (wrongTime) return editPage(res, plan, role, answers, { sent, problems, time: wrongTime });
      const step = (err.detail as { step?: number }).step ?? 0;
      const found = problemOf(fields[step]!, edited[step]!.args, err);
      if (found) problems[step]!.set(...found);
      editPage(res, plan, role, answers, { sent, problems, other: found ? undefined : ctx.extensions.problem(err.message, tr(res)) });
    }
  });

  // ---------- Canceling ----------
  r.get('/app/plans/:id/cancel', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const loaded = load(req, res);
    if (!loaded) return;
    const { plan, role } = loaded;
    const { t, when } = tr(res);
    if (role !== 'owner' || plan.status !== 'approved') return refuse(res, plan, notNow(plan, role));
    page(
      res,
      t.edit.cancel,
      html`<div class="card"><h1 style="margin-top:0">${t.change.cancel}</h1>
        <p><strong>${plan.summary || plan.steps.map((st) => (isIgStep(st) ? t.postType[st.op] : stepType(t, st))).join(', ')}</strong></p>
        <p>${when(plan.publishAt, plan.timeZone)}</p><p>${t.edit.cancelText}</p>
        <div class="row" style="margin-top:22px"><form method="post" action="/app/plans/${plan.id}/cancel">${csrfField(s)}${versionField(plan)}<button class="danger" type="submit">${t.edit.cancel}</button></form>
          <a href="/app/plans/${plan.id}">${t.change.keep}</a></div></div>`,
      200,
      undefined,
      'center',
    );
  });

  r.post('/app/plans/:id/cancel', longForm, requireLogin, csrf, (req, res) => {
    const loaded = load(req, res);
    if (!loaded) return;
    try {
      plans.cancel(loaded.plan.id, currentSession(res)!.user.id, Number(req.body?.version));
      res.redirect(303, `/app/plans/${loaded.plan.id}?msg=post_canceled`);
    } catch (err) {
      if (err instanceof PlanError) return refuse(res, loaded.plan, err);
      throw err;
    }
  });
}

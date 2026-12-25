import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { needsChoice } from '../networks/ops.js';
import { PlanError, accountOf, isIgStep, shownStatus, type Plan, type PlanService, type Step } from '../plans/service.js';
import { getWorkspace, type Role } from '../repo.js';
import { calendarPath, monthOf } from './calendar.js';
import { editPages, mayEdit } from './edit.js';
import { html } from './html.js';
import { tr } from './i18n/index.js';
import { csrfField, errorPage, flashFrom, form, page } from './page.js';
import { aiNote, contentOf, detailValue, isStory, loginEndOf, mediaPreview, postTypes, statusName, statusPill, stepType, storedMedia, tiktokConsent, toAccount, versionField } from './posts.js';
import { currentSession, requireCsrf, requireLogin } from './session.js';

/** The pages of a single post. `membership` answers visitors who are not in its workspace. */
export function postPages(r: Router, ctx: AppContext, plans: PlanService, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  const csrf = requireCsrf(ctx);

  // ---------- Plan approval ----------
  const loadPlanFor = (req: Request, res: Response): { plan: Plan; role: Role } | undefined => {
    const plan = plans.get(String(req.params['id']));
    if (!plan) {
      errorPage(res, 404, tr(res).t.error.notFound, tr(res).t.error.noSuchPost);
      return undefined;
    }
    const role = membership(req, res, plan.workspaceId);
    return role ? { plan, role } : undefined;
  };

  editPages(r, ctx, plans, loadPlanFor);

  r.get('/app/plans/:id', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const loaded = loadPlanFor(req, res);
    if (!loaded) return;
    const { plan, role } = loaded;
    const { t, when, number } = tr(res);
    const problem = (text: string) => ctx.extensions.problem(text, tr(res));
    const publishAt = when(plan.publishAt, plan.timeZone);
    const overdue = plan.publishAt < Date.now();
    const open = plan.status === 'pending_approval' || plan.status === 'approved' || plan.status === 'publishing';
    const endsAt = open && plan.provider !== 'meta_ig' ? loginEndOf(ctx, plan) : null;
    const isSequence = plan.steps.length > 1 && plan.steps.every((st) => isStory(st) && accountOf(st) === accountOf(plan.steps[0]!));
    const outcome = (st: Step) => {
      const result = plan.results.find((x) => x.stepId === st.id);
      return result
        ? html`<p>${statusPill(t, result.status === 'published' && st.op === 'tiktok_send_draft' ? 'draft_sent' : result.status)} ${result.permalink ? html`<a href="${result.permalink}" rel="noreferrer">${result.permalink}</a>` : ''} ${result.error ? problem(result.error) : ''}</p>${!isIgStep(st) && result.note ? result.note.split('\n').map((n) => html`<p class="small">${problem(n)}</p>`) : ''}`
        : '';
    };
    // On TikTok, the owner has to choose some things without any suggestion, and the edit page is the place for that.
    const undecided = plan.steps.some(needsChoice);
    const isTextless = (st: Step) => st.op === 'tiktok_send_draft' && ctx.media.get(plan.workspaceId, st.args.mediaIds[0]!)?.kind === 'video';
    /** The files to show. While a post still needs them, that includes missing ones, so that somebody notices. */
    const filesOf = (ids: string[]) => (open ? ids : storedMedia(ctx, plan.workspaceId, ids));
    const goneNote = (ids: string[]) => {
      const gone = ids.length - filesOf(ids).length;
      return gone > 0 ? html`<p class="small muted">${t.post.goneMedia(gone, ids.length)}</p>` : '';
    };
    const frames = plan.steps.flatMap((st) => contentOf(st).mediaIds);
    const editLink = html`<a class="btn secondary" href="/app/plans/${plan.id}/edit">${t.edit.open}</a>`;
    const label = !open ? t.post.plannedFor : plan.status === 'pending_approval' && overdue ? t.post.wasDue : t.post.publishes;
    page(
      res,
      t.post.title,
      html`<p class="crumb"><a href="/app/w/${plan.workspaceId}">${t.post.backTo(getWorkspace(ctx.db, plan.workspaceId)!.name)}</a> <a href="${calendarPath(plan.workspaceId, monthOf(plan))}">${t.calendar.title}</a></p>
      <h1>${plan.summary || t.post.title}</h1>
      <div class="card"><div class="row"><span>${label} <strong>${publishAt}</strong></span>
        <span class="spacer"></span>${statusPill(t, shownStatus(plan))}</div>
        ${plan.status === 'pending_approval' && overdue
          ? html`<p class="flash error">${t.post.overdue(publishAt)}</p>`
          : ''}
        ${endsAt && endsAt < plan.publishAt ? html`<p class="flash error">${t.post.loginEnds(t.network[plan.provider], when(endsAt, plan.timeZone))}</p>` : ''}
        ${plan.error ? html`<p class="flash error">${problem(plan.error)}</p>` : ''}</div>
      ${isSequence
        ? html`<div class="card sequence"><h2>${postTypes(t, plan)} <span class="muted">${toAccount(ctx, t, plan.workspaceId, plan.steps[0]!)}</span></h2>${filesOf(frames).length > 0 ? html`<p>${t.post.storyText}</p>` : ''}${goneNote(frames)}
          <ol class="frames">${plan.steps.map((st, i) => html`<li><strong>${i + 1}</strong>${mediaPreview(ctx, t, plan.workspaceId, filesOf(contentOf(st).mediaIds), 'frame')}${aiNote(ctx, t, plan.workspaceId, contentOf(st).mediaIds)}${contentOf(st).details.map(([name, value]) => html`<p class="small muted">${t.post.detail[name]}: ${detailValue(t, name, value)}</p>`)}${outcome(st)}</li>`)}</ol></div>`
        : plan.steps.map((st, i) => {
            const { text, mediaIds, coverId, details } = contentOf(st);
            const ids = filesOf(mediaIds);
            const cover = coverId ? filesOf([coverId]) : [];
            const urls = st.op === 'ig_publish_carousel' ? (st.args.imageUrls ?? []) : st.op === 'ig_publish_image' && st.args.imageUrl ? [st.args.imageUrl] : [];
            return html`<div class="card review ${ids.length > 0 ? '' : 'plain'}">
              ${ids.length > 0 ? mediaPreview(ctx, t, plan.workspaceId, ids) : ''}
              <div><h2>${plan.steps.length > 1 ? `${i + 1}/${plan.steps.length} ` : ''}${stepType(t, st)} <span class="muted">${toAccount(ctx, t, plan.workspaceId, st)}</span></h2>
              ${goneNote(coverId ? [...mediaIds, coverId] : mediaIds)}
              ${aiNote(ctx, t, plan.workspaceId, mediaIds)}
              ${urls.length > 0 ? html`<p class="small">${t.post.externalImages}</p><ul>${urls.map((u) => html`<li class="mono">${u}</li>`)}</ul>` : ''}
              ${st.op === 'ig_publish_reel' && st.args.thumbOffsetMs !== undefined ? html`<p class="small muted">${t.post.coverFrame(number(st.args.thumbOffsetMs))}</p>` : ''}
              ${st.op === 'tiktok_send_draft' && open ? html`<p>${t.post.tiktok.draft}</p>` : ''}
              ${isStory(st)
                ? ids.length > 0 ? html`<p>${t.post.storyText}</p>` : ''
                : isTextless(st)
                  ? html`<p>${t.post.tiktok.draftText}</p>`
                : html`<p class="small muted">${isIgStep(st) ? t.post.caption : t.post.text}</p><div class="caption">${text || html`<span class="muted">${isIgStep(st) ? t.post.noCaption : t.post.noText}</span>`}</div>`}
              ${details.length > 0 ? html`<dl class="times details">${details.map(([name, value]) => html`<dt>${t.post.detail[name]}</dt><dd>${detailValue(t, name, value)}</dd>`)}</dl>` : ''}
              ${cover.length > 0 ? html`<p class="small muted">${t.post.cover}</p>${mediaPreview(ctx, t, plan.workspaceId, cover, 'cover')}${aiNote(ctx, t, plan.workspaceId, cover)}` : ''}
              ${outcome(st)}
            </div></div>`;
          })}
      ${plan.status === 'pending_approval'
        ? role === 'owner'
          ? html`${undecided ? html`<p>${t.post.tiktok.chooseFirst}</p>` : plan.steps.map((st) => (st.op === 'tiktok_create_post' ? tiktokConsent(t, st.args.advertises) : ''))}
            <div class="actions">${undecided
              ? html`<a class="btn" href="/app/plans/${plan.id}/edit">${t.post.tiktok.choose}</a>`
              : html`<form method="post" action="/app/plans/${plan.id}/approve">${csrfField(s)}${versionField(plan)}<button type="submit">${t.post.approve}</button></form>`}
              <form method="post" action="/app/plans/${plan.id}/reject">${csrfField(s)}${versionField(plan)}<button class="secondary" type="submit">${t.post.reject}</button></form>${undecided ? '' : editLink}</div>`
          : html`<p class="muted">${t.post.ownerNeeded}</p><p>${editLink}</p>`
        : mayEdit(plan, role)
          ? html`<div class="actions">${editLink}<a class="btn secondary" href="/app/plans/${plan.id}/cancel">${t.edit.cancel}</a></div>`
          : ''}`,
      200,
      flashFrom(req, res),
    );
  });

  const decide = (decision: 'approve' | 'reject') => (req: Request, res: Response) => {
    const s = currentSession(res)!;
    const loaded = loadPlanFor(req, res);
    if (!loaded) return;
    try {
      plans.decide(loaded.plan.id, s.user.id, decision, Number(req.body?.version));
      res.redirect(303, `/app/plans/${loaded.plan.id}?msg=${decision === 'approve' ? 'approved' : 'rejected'}`);
    } catch (err) {
      if (err instanceof PlanError) {
        const { t } = tr(res);
        const text =
          err.code === 'forbidden'
            ? t.error.ownersDecide
            : err.code === 'not_pending'
              ? t.error.notWaiting(statusName(t, plans.get(loaded.plan.id)!.status))
              : err.code === 'plan_changed'
                ? t.error.postChanged
                : err.code === 'choice_missing'
                  ? t.post.tiktok.chooseFirst
                  : err.message;
        return errorPage(res, 409, t.error.notSaved, text, { href: `/app/plans/${loaded.plan.id}`, label: t.error.openAgain });
      }
      throw err;
    }
  };
  r.post('/app/plans/:id/approve', form, requireLogin, csrf, decide('approve'));
  r.post('/app/plans/:id/reject', form, requireLogin, csrf, decide('reject'));

  // ---------- Schedule change confirmation ----------
  r.get('/app/changes/:id', requireLogin, (req, res) => {
    const s = currentSession(res)!;
    const { t, when } = tr(res);
    const change = plans.getChange(String(req.params['id']));
    if (!change) return errorPage(res, 404, t.error.notFound, t.error.noSuchChange);
    const plan = plans.get(change.plan_id)!;
    const role = membership(req, res, plan.workspaceId);
    if (!role) return;
    const tooLate = change.status === 'pending' && change.kind === 'move' && change.new_publish_at <= Date.now();
    page(
      res,
      t.change.title,
      html`<div class="card"><h1 style="margin-top:0">${change.kind === 'cancel' ? t.change.cancel : t.change.move}</h1>
        <p class="row"><a href="/app/plans/${plan.id}">${plan.summary || t.scheduledPost}</a> ${statusPill(t, plan.status)}</p>
        <dl class="times"><dt>${change.kind === 'move' && change.status === 'pending' ? t.change.now : t.change.time}</dt><dd>${when(plan.publishAt, plan.timeZone)}</dd>
        ${change.kind === 'move' ? html`<dt>${t.change.newTime}</dt><dd>${when(change.new_publish_at, change.new_time_zone)}</dd>` : ''}
        <dt>${t.change.request}</dt><dd>${statusPill(t, change.status)}</dd></dl>
        ${tooLate ? html`<p class="flash error">${t.change.tooLate}</p>` : ''}
      ${change.status === 'pending' && role === 'owner'
        ? html`<div class="row" style="margin-top:22px">${tooLate ? '' : html`<form method="post" action="/app/changes/${change.id}/confirm">${csrfField(s)}<button type="submit">${t.change.confirm}</button></form>`}
            <form method="post" action="/app/changes/${change.id}/reject">${csrfField(s)}<button class="secondary" type="submit">${t.change.keep}</button></form></div>`
        : ''}</div>`,
      200,
      flashFrom(req, res),
      'center',
    );
  });

  const decideChange = (decision: 'confirm' | 'reject') => (req: Request, res: Response) => {
    const s = currentSession(res)!;
    const { t, when } = tr(res);
    const change = plans.getChange(String(req.params['id']));
    if (!change) return errorPage(res, 404, t.error.notFound, t.error.noSuchChange);
    const plan = plans.get(change.plan_id)!;
    if (!membership(req, res, plan.workspaceId)) return;
    try {
      plans.decideChange(change.id, s.user.id, decision);
      res.redirect(303, `/app/changes/${change.id}?msg=${decision === 'confirm' ? 'change_confirmed' : 'change_rejected'}`);
    } catch (err) {
      if (err instanceof PlanError) {
        const now = plans.get(plan.id)!;
        const text =
          err.code === 'forbidden'
            ? t.error.ownersConfirm
            : err.code === 'not_pending'
              ? t.error.changeClosed(statusName(t, plans.getChange(change.id)!.status))
              : err.code === 'publish_at_in_past'
                ? t.error.timePassed(when(now.publishAt, now.timeZone))
                : err.code === 'not_changeable'
                  ? t.error.postMovedOn(statusName(t, now.status))
                  : err.message;
        return errorPage(res, 409, t.error.notApplied, text);
      }
      throw err;
    }
  };
  r.post('/app/changes/:id/confirm', form, requireLogin, csrf, decideChange('confirm'));
  r.post('/app/changes/:id/reject', form, requireLogin, csrf, decideChange('reject'));
}

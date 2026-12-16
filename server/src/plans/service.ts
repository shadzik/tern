import { z } from 'zod';
import type { AppContext } from '../context.js';
import { newId } from '../crypto.js';
import { MEDIA_LIMITS, type MediaRecord } from '../media/store.js';
import { captionProblems } from '../meta/publish.js';
import { getIgAccount, getRole, getWorkspace, listIgAccounts, type IgAccount } from '../repo.js';
import { formatInZone, isValidTimeZone, parseDateTimeInZone } from '../time.js';

export class PlanError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PlanError';
  }
}

export const SUPPORTED_PROVIDERS = ['meta_ig'] as const;
export const SUPPORTED_OPS = ['ig_publish_image', 'ig_publish_carousel', 'ig_publish_reel'] as const;
export type Op = (typeof SUPPORTED_OPS)[number];

const httpsUrl = z
  .string()
  .url()
  .refine((u) => u.startsWith('https://'), 'must be an https:// URL');
const caption = z.string().max(20_000).optional();
const accountId = z.string().regex(/^\d+$/, 'igAccountId must be the numeric Instagram account id').optional();
const mediaId = z.string().regex(/^med_[A-Za-z0-9_-]+$/, 'not a media library id (they start with med_)');

export const OpArgs = {
  ig_publish_image: z
    .object({
      igAccountId: accountId,
      mediaId: mediaId.optional(),
      imageUrl: httpsUrl.optional(),
      caption,
      altText: z.string().max(1000).optional(),
    })
    .strict()
    .refine((a) => (a.mediaId ? 1 : 0) + (a.imageUrl ? 1 : 0) === 1, 'give exactly one of mediaId or imageUrl'),
  ig_publish_carousel: z
    .object({
      igAccountId: accountId,
      mediaIds: z.array(mediaId).min(2).max(20).optional(),
      imageUrls: z.array(httpsUrl).min(2).max(20).optional(),
      caption,
    })
    .strict()
    .refine((a) => (a.mediaIds ? 1 : 0) + (a.imageUrls ? 1 : 0) === 1, 'give exactly one of mediaIds or imageUrls'),
  ig_publish_reel: z
    .object({
      igAccountId: accountId,
      mediaId,
      caption,
      coverMediaId: mediaId.optional(),
      thumbOffsetMs: z.number().int().min(0).optional(),
      shareToFeed: z.boolean().optional(),
    })
    .strict()
    .refine((a) => !(a.coverMediaId && a.thumbOffsetMs !== undefined), 'give coverMediaId or thumbOffsetMs, not both'),
} as const;

export type StepArgs = {
  ig_publish_image: z.infer<(typeof OpArgs)['ig_publish_image']>;
  ig_publish_carousel: z.infer<(typeof OpArgs)['ig_publish_carousel']>;
  ig_publish_reel: z.infer<(typeof OpArgs)['ig_publish_reel']>;
};

/** A validated step. `igAccountId` is always resolved before a plan is stored. */
export type Step =
  | { id: string; op: 'ig_publish_image'; args: StepArgs['ig_publish_image'] & { igAccountId: string } }
  | { id: string; op: 'ig_publish_carousel'; args: StepArgs['ig_publish_carousel'] & { igAccountId: string } }
  | { id: string; op: 'ig_publish_reel'; args: StepArgs['ig_publish_reel'] & { igAccountId: string } };

export type PlanStatus =
  | 'pending_approval'
  | 'approved'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'rejected'
  | 'canceled'
  | 'superseded';

export interface StepResult {
  stepId: string;
  op: Op;
  igAccountId: string;
  status: 'published' | 'failed' | 'skipped';
  mediaId?: string | null;
  permalink?: string | null;
  timestamp?: string | null;
  containerId?: string;
  error?: string;
  note?: string;
}

export interface Plan {
  id: string;
  workspaceId: string;
  provider: string;
  steps: Step[];
  summary: string;
  publishAt: number;
  timeZone: string;
  status: PlanStatus;
  source: 'plan' | 'direct';
  createdBy: string | null;
  clientId: string | null;
  approvedBy: string | null;
  approvedAt: number | null;
  results: StepResult[];
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function toPlan(r: any): Plan {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    provider: r.provider,
    steps: JSON.parse(r.steps),
    summary: r.summary,
    publishAt: r.publish_at,
    timeZone: r.time_zone,
    status: r.status,
    source: r.source,
    createdBy: r.created_by,
    clientId: r.client_id,
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    results: r.result ? JSON.parse(r.result) : [],
    error: r.error,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function resolveAccount(ctx: AppContext, workspaceId: string, igAccountId: string | undefined): IgAccount {
  const accounts = listIgAccounts(ctx.db, workspaceId);
  if (accounts.length === 0) {
    throw new PlanError('not_connected', 'No Instagram account is connected to this workspace yet.', {
      connectWith: 'tern_connect_link',
    });
  }
  if (igAccountId) {
    const a = getIgAccount(ctx.db, workspaceId, igAccountId);
    if (!a) {
      throw new PlanError('account_not_found', `Instagram account ${igAccountId} is not connected to this workspace.`, {
        accounts: accounts.map((x) => ({ igAccountId: x.igUserId, username: x.username })),
      });
    }
    return a;
  }
  if (accounts.length > 1) {
    throw new PlanError('account_required', 'This workspace has several Instagram accounts: pass igAccountId.', {
      accounts: accounts.map((x) => ({ igAccountId: x.igUserId, username: x.username, pageName: x.pageName })),
    });
  }
  return accounts[0]!;
}

function requireReadyMedia(ctx: AppContext, workspaceId: string, id: string, kind: 'image' | 'video' | 'any', role: string): MediaRecord {
  const rec = ctx.media.get(workspaceId, id);
  if (!rec) throw new PlanError('media_not_found', `${role}: media ${id} is not in this workspace's library.`);
  if (rec.status !== 'ready') {
    throw new PlanError('media_not_ready', `${role}: media ${id} is ${rec.status}; finish the upload with media_complete first.`);
  }
  if (kind !== 'any' && rec.kind !== kind) {
    throw new PlanError('wrong_media_kind', `${role}: media ${id} is ${rec.kind === 'image' ? 'an image' : 'a video'}; a${kind === 'image' ? 'n image' : ' video'} is required.`);
  }
  return rec;
}

function checkFeedImage(rec: MediaRecord, role: string): void {
  if (rec.width && rec.width < MEDIA_LIMITS.instagramMinWidth) {
    throw new PlanError('image_too_small', `${role}: image is ${rec.width}px wide; Instagram needs at least ${MEDIA_LIMITS.instagramMinWidth}px.`);
  }
  if (rec.width && rec.height) {
    const ratio = rec.width / rec.height;
    if (ratio < 0.8 - 1e-3 || ratio > 1.91 + 1e-3) {
      throw new PlanError(
        'bad_aspect_ratio',
        `${role}: aspect ratio ${rec.width}x${rec.height} (${ratio.toFixed(3)}) is outside Instagram's feed range 4:5 to 1.91:1.`,
      );
    }
  }
}

/** Validates one step against the workspace (account, media, caption) and resolves its account. */
export function validateStep(ctx: AppContext, workspaceId: string, raw: { id?: string; op: string; args: unknown }, index: number): Step {
  const stepId = raw.id && raw.id.trim() ? raw.id.trim().slice(0, 64) : `step-${index + 1}`;
  if (!(SUPPORTED_OPS as readonly string[]).includes(raw.op)) {
    throw new PlanError('unsupported_op', `Step ${stepId}: op "${raw.op}" is not supported. Supported: ${SUPPORTED_OPS.join(', ')}.`);
  }
  const op = raw.op as Op;
  const parsed = OpArgs[op].safeParse(raw.args ?? {});
  if (!parsed.success) {
    throw new PlanError(
      'invalid_args',
      `Step ${stepId} (${op}): ${parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ')}`,
    );
  }
  const args = parsed.data;
  const account = resolveAccount(ctx, workspaceId, args.igAccountId);
  const problems = captionProblems(args.caption);
  if (problems.length > 0) throw new PlanError('invalid_caption', `Step ${stepId}: ${problems.join(' ')}`);

  if (op === 'ig_publish_image') {
    const a = args as StepArgs['ig_publish_image'];
    if (a.mediaId) checkFeedImage(requireReadyMedia(ctx, workspaceId, a.mediaId, 'image', `Step ${stepId}`), `Step ${stepId}`);
    return { id: stepId, op, args: { ...a, igAccountId: account.igUserId } };
  }
  if (op === 'ig_publish_carousel') {
    const a = args as StepArgs['ig_publish_carousel'];
    if (a.mediaIds) {
      if (new Set(a.mediaIds).size !== a.mediaIds.length) {
        throw new PlanError('duplicate_media', `Step ${stepId}: the same mediaId appears twice in the carousel.`);
      }
      a.mediaIds.forEach((id, i) => {
        const rec = requireReadyMedia(ctx, workspaceId, id, 'any', `Step ${stepId}, slide ${i + 1}`);
        if (rec.kind === 'image' && i === 0) checkFeedImage(rec, `Step ${stepId}, slide 1`);
        if (rec.kind === 'image' && rec.width && rec.width < MEDIA_LIMITS.instagramMinWidth) {
          checkFeedImage(rec, `Step ${stepId}, slide ${i + 1}`);
        }
      });
    }
    return { id: stepId, op, args: { ...a, igAccountId: account.igUserId } };
  }
  const a = args as StepArgs['ig_publish_reel'];
  requireReadyMedia(ctx, workspaceId, a.mediaId, 'video', `Step ${stepId}`);
  if (a.coverMediaId) requireReadyMedia(ctx, workspaceId, a.coverMediaId, 'image', `Step ${stepId} cover`);
  return { id: stepId, op, args: { ...a, igAccountId: account.igUserId } };
}

export function approveUrl(ctx: AppContext, planId: string): string {
  return `${ctx.cfg.publicBaseUrl}/app/plans/${planId}`;
}

export class PlanService {
  constructor(private readonly ctx: AppContext) {}

  get(planId: string, workspaceId?: string): Plan | undefined {
    const r = workspaceId
      ? this.ctx.db.get('SELECT * FROM plans WHERE id = ? AND workspace_id = ?', planId, workspaceId)
      : this.ctx.db.get('SELECT * FROM plans WHERE id = ?', planId);
    return r ? toPlan(r) : undefined;
  }

  submit(input: {
    workspaceId: string;
    userId: string;
    clientId: string | null;
    provider: string;
    steps: Array<{ id?: string; op: string; args: unknown }>;
    summary?: string;
    publishAt: string;
    timeZone: string;
    additional: boolean;
  }): { plan: Plan; replacedPlanId: string | null } {
    if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(input.provider)) {
      throw new PlanError(
        'provider_not_supported',
        `Provider "${input.provider}" is not available on this server. Only "meta_ig" (Instagram) can be scheduled.`,
      );
    }
    if (!isValidTimeZone(input.timeZone)) throw new PlanError('invalid_time_zone', `Unknown IANA time zone: ${input.timeZone}`);
    let publishAt: number;
    try {
      publishAt = parseDateTimeInZone(input.publishAt, input.timeZone);
    } catch (err) {
      throw new PlanError('invalid_publish_at', (err as Error).message);
    }
    const now = Date.now();
    if (publishAt < now + 60_000) throw new PlanError('publish_at_in_past', 'publishAt must be at least one minute in the future.');
    if (publishAt > now + 366 * 86_400_000) throw new PlanError('publish_at_too_far', 'publishAt must be within a year.');
    if (input.steps.length === 0) throw new PlanError('no_steps', 'A plan needs at least one step.');
    if (input.steps.length > 10) throw new PlanError('too_many_steps', 'A plan can have at most 10 steps.');
    const steps = input.steps.map((s, i) => validateStep(this.ctx, input.workspaceId, s, i));
    const ids = new Set(steps.map((s) => s.id));
    if (ids.size !== steps.length) throw new PlanError('duplicate_step_id', 'Step ids must be unique within a plan.');

    const ws = getWorkspace(this.ctx.db, input.workspaceId)!;
    const id = newId('plan');
    let replacedPlanId: string | null = null;
    this.ctx.db.transaction(() => {
      if (!input.additional) {
        // Without `additional: true`, a new plan replaces this user's plan still waiting for approval.
        const prev = this.ctx.db.get<{ id: string }>(
          `SELECT id FROM plans WHERE workspace_id = ? AND created_by = ? AND status = 'pending_approval' AND source = 'plan'
           ORDER BY created_at DESC LIMIT 1`,
          input.workspaceId,
          input.userId,
        );
        if (prev) {
          this.ctx.db.run(
            "UPDATE plans SET status = 'superseded', decided_note = ?, updated_at = ? WHERE id = ?",
            `Replaced by ${id}`,
            now,
            prev.id,
          );
          replacedPlanId = prev.id;
        }
      }
      const status: PlanStatus = ws.autoApprove ? 'approved' : 'pending_approval';
      this.ctx.db.run(
        `INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, created_by, client_id,
           approved_by, approved_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'plan', ?, ?, ?, ?, ?, ?)`,
        id,
        input.workspaceId,
        input.provider,
        JSON.stringify(steps),
        (input.summary ?? '').slice(0, 500),
        publishAt,
        input.timeZone,
        status,
        input.userId,
        input.clientId,
        ws.autoApprove ? input.userId : null,
        ws.autoApprove ? now : null,
        now,
        now,
      );
      this.ctx.db.audit(input.workspaceId, input.userId, 'plan.submit', { planId: id, autoApproved: ws.autoApprove, replacedPlanId });
    });
    return { plan: this.get(id)!, replacedPlanId };
  }

  /** A pre-approved plan for an immediate publish (the tool call carried `confirm: true`). */
  createDirect(input: { workspaceId: string; userId: string; clientId: string | null; step: Step; summary: string }): Plan {
    const id = newId('plan');
    const now = Date.now();
    this.ctx.db.run(
      `INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, created_by, client_id,
         approved_by, approved_at, created_at, updated_at)
       VALUES (?, ?, 'meta_ig', ?, ?, ?, 'UTC', 'approved', 'direct', ?, ?, ?, ?, ?, ?)`,
      id,
      input.workspaceId,
      JSON.stringify([input.step]),
      input.summary.slice(0, 500),
      now,
      input.userId,
      input.clientId,
      input.userId,
      now,
      now,
      now,
    );
    this.ctx.db.audit(input.workspaceId, input.userId, 'publish.direct', { planId: id, op: input.step.op });
    return this.get(id)!;
  }

  decide(planId: string, userId: string, decision: 'approve' | 'reject'): Plan {
    const plan = this.get(planId);
    if (!plan) throw new PlanError('not_found', 'Plan not found.');
    if (getRole(this.ctx.db, plan.workspaceId, userId) !== 'owner') {
      throw new PlanError('forbidden', 'Only a workspace owner can approve or reject posts.');
    }
    if (plan.status !== 'pending_approval') throw new PlanError('not_pending', `This plan is already ${plan.status}.`);
    const now = Date.now();
    const changed = this.ctx.db.run(
      `UPDATE plans SET status = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ? AND status = 'pending_approval'`,
      decision === 'approve' ? 'approved' : 'rejected',
      userId,
      now,
      now,
      planId,
    );
    if (changed.changes !== 1) throw new PlanError('not_pending', 'This plan changed while you were looking at it. Reload.');
    this.ctx.db.audit(plan.workspaceId, userId, `plan.${decision}`, { planId });
    return this.get(planId)!;
  }

  list(workspaceId: string, o: { status: 'upcoming' | 'past' | 'all'; from?: number; to?: number; limit: number }): Plan[] {
    const statuses =
      o.status === 'upcoming'
        ? ['pending_approval', 'approved', 'publishing']
        : o.status === 'past'
          ? ['published', 'failed', 'rejected', 'canceled', 'superseded']
          : null;
    const where: string[] = ['workspace_id = ?'];
    const params: Array<string | number> = [workspaceId];
    if (statuses) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    if (o.from !== undefined) {
      where.push('publish_at >= ?');
      params.push(o.from);
    }
    if (o.to !== undefined) {
      where.push('publish_at < ?');
      params.push(o.to);
    }
    const order = o.status === 'past' ? 'DESC' : 'ASC';
    return this.ctx.db
      .all(`SELECT * FROM plans WHERE ${where.join(' AND ')} ORDER BY publish_at ${order} LIMIT ?`, ...params, o.limit)
      .map(toPlan);
  }

  /** Cancel or move. A plan awaiting approval changes at once; a scheduled one needs an owner to confirm in the web app. */
  requestChange(input: {
    workspaceId: string;
    userId: string;
    planId: string;
    kind: 'cancel' | 'move';
    publishAt?: string;
    timeZone?: string;
  }): { applied: boolean; plan: Plan; confirmUrl?: string; changeId?: string } {
    const plan = this.get(input.planId, input.workspaceId);
    if (!plan) throw new PlanError('not_found', `No plan ${input.planId} in this workspace.`);
    let newAt: number | undefined;
    let newTz: string | undefined;
    if (input.kind === 'move') {
      newTz = input.timeZone ?? plan.timeZone;
      if (!isValidTimeZone(newTz)) throw new PlanError('invalid_time_zone', `Unknown IANA time zone: ${newTz}`);
      if (!input.publishAt) throw new PlanError('invalid_publish_at', 'publishAt is required to move a plan.');
      try {
        newAt = parseDateTimeInZone(input.publishAt, newTz);
      } catch (err) {
        throw new PlanError('invalid_publish_at', (err as Error).message);
      }
      if (newAt < Date.now() + 60_000) throw new PlanError('publish_at_in_past', 'publishAt must be at least one minute in the future.');
    }
    const now = Date.now();
    if (plan.status === 'pending_approval') {
      if (input.kind === 'cancel') {
        this.ctx.db.run("UPDATE plans SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'pending_approval'", now, plan.id);
      } else {
        this.ctx.db.run(
          "UPDATE plans SET publish_at = ?, time_zone = ?, updated_at = ? WHERE id = ? AND status = 'pending_approval'",
          newAt!,
          newTz!,
          now,
          plan.id,
        );
      }
      this.ctx.db.audit(plan.workspaceId, input.userId, `plan.${input.kind}`, { planId: plan.id });
      return { applied: true, plan: this.get(plan.id)! };
    }
    if (plan.status !== 'approved') {
      throw new PlanError('not_changeable', `This plan is ${plan.status}; it can no longer be ${input.kind === 'cancel' ? 'canceled' : 'moved'}.`);
    }
    const changeId = newId('chg');
    this.ctx.db.transaction(() => {
      this.ctx.db.run("UPDATE plan_changes SET status = 'obsolete' WHERE plan_id = ? AND status = 'pending'", plan.id);
      this.ctx.db.run(
        `INSERT INTO plan_changes (id, plan_id, kind, new_publish_at, new_time_zone, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
        changeId,
        plan.id,
        input.kind,
        newAt ?? null,
        newTz ?? null,
        input.userId,
        now,
      );
    });
    return { applied: false, plan, changeId, confirmUrl: `${this.ctx.cfg.publicBaseUrl}/app/changes/${changeId}` };
  }

  getChange(changeId: string): any {
    return this.ctx.db.get('SELECT * FROM plan_changes WHERE id = ?', changeId);
  }

  decideChange(changeId: string, userId: string, decision: 'confirm' | 'reject'): Plan {
    const change = this.getChange(changeId);
    if (!change) throw new PlanError('not_found', 'Change request not found.');
    const plan = this.get(change.plan_id)!;
    if (getRole(this.ctx.db, plan.workspaceId, userId) !== 'owner') {
      throw new PlanError('forbidden', 'Only a workspace owner can confirm schedule changes.');
    }
    if (change.status !== 'pending') throw new PlanError('not_pending', `This change is already ${change.status}.`);
    const now = Date.now();
    return this.ctx.db.transaction(() => {
      if (decision === 'reject') {
        this.ctx.db.run("UPDATE plan_changes SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ?", userId, now, changeId);
        return this.get(plan.id)!;
      }
      const res =
        change.kind === 'cancel'
          ? this.ctx.db.run("UPDATE plans SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'approved'", now, plan.id)
          : this.ctx.db.run(
              "UPDATE plans SET publish_at = ?, time_zone = ?, updated_at = ? WHERE id = ? AND status = 'approved'",
              change.new_publish_at,
              change.new_time_zone,
              now,
              plan.id,
            );
      if (res.changes !== 1) {
        this.ctx.db.run("UPDATE plan_changes SET status = 'obsolete', decided_by = ?, decided_at = ? WHERE id = ?", userId, now, changeId);
        throw new PlanError('not_changeable', `The post is already ${this.get(plan.id)!.status}; the change was not applied.`);
      }
      this.ctx.db.run("UPDATE plan_changes SET status = 'confirmed', decided_by = ?, decided_at = ? WHERE id = ?", userId, now, changeId);
      this.ctx.db.audit(plan.workspaceId, userId, `plan.${change.kind}`, { planId: plan.id, changeId });
      return this.get(plan.id)!;
    });
  }
}

export function planView(ctx: AppContext, p: Plan): Record<string, unknown> {
  const status = p.status === 'approved' ? 'scheduled' : p.status;
  const v: Record<string, unknown> = {
    planId: p.id,
    provider: p.provider,
    channel: 'instagram',
    status,
    scheduled: p.status === 'approved',
    source: p.source,
    summary: p.summary,
    publishAt: formatInZone(p.publishAt, p.timeZone),
    timeZone: p.timeZone,
    steps: p.steps.map((s) => ({ id: s.id, op: s.op, igAccountId: s.args.igAccountId, caption: s.args.caption ?? null })),
  };
  if (p.status === 'pending_approval') v['approveUrl'] = approveUrl(ctx, p.id);
  if (p.results.length > 0) v['results'] = p.results;
  if (p.error) v['error'] = p.error;
  return v;
}

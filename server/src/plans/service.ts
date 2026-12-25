import { z } from 'zod';
import { ConnectionError, type AppContext } from '../context.js';
import { newId } from '../crypto.js';
import { MEDIA_LIMITS, type MediaRecord } from '../media/store.js';
import { captionProblems } from '../meta/publish.js';
import { isConfigured } from '../networks/index.js';
import { OPS, OWNER_CHOICES, describeStep, isNetworkOp, needsChoice, opsOf, stepAccount, validateNetworkStep, type NetworkStep } from '../networks/ops.js';
import { ACCOUNT_ARGS, LABELS, NETWORKS, SOURCES, type NetworkId } from '../networks/types.js';
import { getIgAccount, getRole, getWorkspace, listIgAccounts, type IgAccount } from '../repo.js';
import { formatInZone, humanInZone, isValidTimeZone, parseDateTimeInZone } from '../time.js';
import { PlanError, checkStoryLength, requireReadyMedia, withAiLabel } from './common.js';

export { PlanError } from './common.js';

const IG_OPS = ['ig_publish_image', 'ig_publish_carousel', 'ig_publish_reel', 'ig_publish_story'] as const;
export type IgOp = (typeof IG_OPS)[number];
export type Op = Step['op'];

/** The kinds of post a plan for this network can hold. */
export const supportedOps = (provider: NetworkId): readonly string[] => (provider === 'meta_ig' ? IG_OPS : opsOf(provider));

const httpsUrl = z
  .string()
  .url()
  .refine((u) => u.startsWith('https://'), 'must be an https:// URL');
const caption = z.string().max(20_000).optional();
const accountId = z.string().regex(/^\d+$/, 'igAccountId must be the numeric Instagram account id').optional();
const mediaId = z.string().regex(/^med_[A-Za-z0-9_-]+$/, 'not a media library id (they start with med_)');

const madeWithAi = z.boolean().optional();

export const OpArgs = {
  ig_publish_image: z
    .object({
      igAccountId: accountId,
      mediaId: mediaId.optional(),
      imageUrl: httpsUrl.optional(),
      caption,
      altText: z.string().max(1000).optional(),
      madeWithAi,
    })
    .strict()
    .refine((a) => (a.mediaId ? 1 : 0) + (a.imageUrl ? 1 : 0) === 1, 'give exactly one of mediaId or imageUrl'),
  ig_publish_carousel: z
    .object({
      igAccountId: accountId,
      mediaIds: z.array(mediaId).min(2).max(20).optional(),
      imageUrls: z.array(httpsUrl).min(2).max(20).optional(),
      caption,
      madeWithAi,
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
      madeWithAi,
    })
    .strict()
    .refine((a) => !(a.coverMediaId && a.thumbOffsetMs !== undefined), 'give coverMediaId or thumbOffsetMs, not both'),
  ig_publish_story: z.object({ igAccountId: accountId, mediaId, madeWithAi }).strict(),
} as const;

export type StepArgs = {
  ig_publish_image: z.infer<(typeof OpArgs)['ig_publish_image']>;
  ig_publish_carousel: z.infer<(typeof OpArgs)['ig_publish_carousel']>;
  ig_publish_reel: z.infer<(typeof OpArgs)['ig_publish_reel']>;
  ig_publish_story: z.infer<(typeof OpArgs)['ig_publish_story']>;
};

/** A validated Instagram step. `igAccountId` is always resolved before a plan is stored. */
export type IgStep =
  | { id: string; op: 'ig_publish_image'; args: StepArgs['ig_publish_image'] & { igAccountId: string } }
  | { id: string; op: 'ig_publish_carousel'; args: StepArgs['ig_publish_carousel'] & { igAccountId: string } }
  | { id: string; op: 'ig_publish_reel'; args: StepArgs['ig_publish_reel'] & { igAccountId: string } }
  | { id: string; op: 'ig_publish_story'; args: StepArgs['ig_publish_story'] & { igAccountId: string } };

export type Step = IgStep | NetworkStep;
export const isIgStep = (step: Step): step is IgStep => !isNetworkOp(step.op);
export const networkOf = (step: Step): NetworkId => (isIgStep(step) ? 'meta_ig' : OPS[step.op].network);
/** The id of the account, Page or channel that a step posts to. */
export const accountOf = (step: Step): string => (isIgStep(step) ? step.args.igAccountId : stepAccount(step));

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
  /** Instagram's results name the account and the post like this ... */
  igAccountId?: string;
  mediaId?: string | null;
  /** ... and those of all other networks like this. */
  accountId?: string;
  postId?: string | null;
  status: 'published' | 'failed' | 'skipped';
  permalink?: string | null;
  timestamp?: string | null;
  containerId?: string;
  error?: string;
  note?: string;
  /** The numbers of a story, read shortly before Instagram stops telling them. */
  insights?: Record<string, unknown>;
  insightsAt?: string;
  insightsNote?: string;
  /** TikTok's number of a post that it hasn't finished with. Gone as soon as Tern knows what became of it. */
  publishId?: string;
}

export interface Plan {
  id: string;
  workspaceId: string;
  provider: NetworkId;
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

/** What Instagram takes. The library also holds bigger videos, for the networks that allow them. */
function checkIgVideo(rec: MediaRecord, role: string, max = MEDIA_LIMITS.instagramVideoMaxBytes): void {
  if (rec.kind === 'video' && (rec.byteSize ?? 0) > max) {
    const mb = (n: number) => Math.round(n / 1024 / 1024);
    const what = max === MEDIA_LIMITS.instagramStoryMaxBytes ? 'Instagram takes stories' : 'Instagram takes';
    throw new PlanError('file_too_big', `${role}: the video is ${mb(rec.byteSize!)} MB; ${what} up to ${mb(max)} MB.`);
  }
}

/** Validates one step against the workspace (account, media, text) and resolves its account. */
export function validateStep(
  ctx: AppContext,
  workspaceId: string,
  provider: NetworkId,
  raw: { id?: string; op: string; args: unknown },
  index: number,
): Step {
  const stepId = raw.id && raw.id.trim() ? raw.id.trim().slice(0, 64) : `step-${index + 1}`;
  if (!supportedOps(provider).includes(raw.op)) {
    throw new PlanError(
      'unsupported_op',
      `Step ${stepId}: op "${raw.op}" is not supported for provider "${provider}" (${LABELS[provider]}). Supported: ${supportedOps(provider).join(', ')}. A plan posts to one provider; submit one plan per network.`,
    );
  }
  if (isNetworkOp(raw.op)) return validateNetworkStep(ctx, workspaceId, stepId, raw.op, raw.args);
  const op = raw.op as IgOp;
  const parsed = OpArgs[op].safeParse(raw.args ?? {});
  if (!parsed.success) {
    throw new PlanError(
      'invalid_args',
      `Step ${stepId} (${op}): ${parsed.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ')}`,
    );
  }
  const args = parsed.data;
  const account = resolveAccount(ctx, workspaceId, args.igAccountId);
  if (op === 'ig_publish_story') {
    const a = args as StepArgs['ig_publish_story'];
    const rec = requireReadyMedia(ctx, workspaceId, a.mediaId, 'any', `Step ${stepId}`);
    checkIgVideo(rec, `Step ${stepId}`, MEDIA_LIMITS.instagramStoryMaxBytes);
    checkStoryLength(ctx, rec, 'Instagram', `Step ${stepId}`);
    return { id: stepId, op, args: { ...withAiLabel(ctx, workspaceId, a), igAccountId: account.igUserId } };
  }
  const problems = captionProblems((args as { caption?: string }).caption);
  if (problems.length > 0) throw new PlanError('invalid_caption', `Step ${stepId}: ${problems.join(' ')}`);

  if (op === 'ig_publish_image') {
    const a = args as StepArgs['ig_publish_image'];
    if (a.mediaId) checkFeedImage(requireReadyMedia(ctx, workspaceId, a.mediaId, 'image', `Step ${stepId}`), `Step ${stepId}`);
    return { id: stepId, op, args: { ...withAiLabel(ctx, workspaceId, a), igAccountId: account.igUserId } };
  }
  if (op === 'ig_publish_carousel') {
    const a = args as StepArgs['ig_publish_carousel'];
    if (a.mediaIds) {
      if (new Set(a.mediaIds).size !== a.mediaIds.length) {
        throw new PlanError('duplicate_media', `Step ${stepId}: the same mediaId appears twice in the carousel.`);
      }
      a.mediaIds.forEach((id, i) => {
        const rec = requireReadyMedia(ctx, workspaceId, id, 'any', `Step ${stepId}, slide ${i + 1}`);
        checkIgVideo(rec, `Step ${stepId}, slide ${i + 1}`);
        if (rec.kind === 'image' && i === 0) checkFeedImage(rec, `Step ${stepId}, slide 1`);
        if (rec.kind === 'image' && rec.width && rec.width < MEDIA_LIMITS.instagramMinWidth) {
          checkFeedImage(rec, `Step ${stepId}, slide ${i + 1}`);
        }
      });
    }
    return { id: stepId, op, args: { ...withAiLabel(ctx, workspaceId, a), igAccountId: account.igUserId } };
  }
  const a = args as StepArgs['ig_publish_reel'];
  checkIgVideo(requireReadyMedia(ctx, workspaceId, a.mediaId, 'video', `Step ${stepId}`), `Step ${stepId}`);
  if (a.coverMediaId) requireReadyMedia(ctx, workspaceId, a.coverMediaId, 'image', `Step ${stepId} cover`);
  return { id: stepId, op, args: { ...withAiLabel(ctx, workspaceId, a), igAccountId: account.igUserId } };
}

const CHOICE_MISSING = 'Choose first who can see this post on TikTok.';

/** Something that a person still has to finish in the app of the network, so nothing is public yet. */
export const isDraft = (p: Pick<Plan, 'steps'>): boolean => p.steps.every((s) => s.op === 'tiktok_send_draft');

/** The status that people see. */
export const shownStatus = (p: Pick<Plan, 'steps' | 'status'>): PlanStatus | 'draft_sent' => (p.status === 'published' && isDraft(p) ? 'draft_sent' : p.status);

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

  async submit(input: {
    workspaceId: string;
    userId: string;
    clientId: string | null;
    provider: string;
    steps: Array<{ id?: string; op: string; args: unknown }>;
    summary?: string;
    publishAt: string;
    timeZone: string;
    additional: boolean;
  }): Promise<{ plan: Plan; replacedPlanId: string | null }> {
    const provider = NETWORKS.find((n) => n === input.provider);
    if (!provider) {
      throw new PlanError('provider_not_supported', `Provider "${input.provider}" is not supported. Tern can schedule: ${NETWORKS.join(', ')}.`);
    }
    if (provider !== 'meta_ig' && !isConfigured(this.ctx.cfg, provider)) {
      throw new PlanError('provider_not_supported', `${LABELS[provider]} is not set up on this server: its admin has to add the app keys first.`);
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
    const checked = input.steps.map((s, i) => validateStep(this.ctx, input.workspaceId, provider, s, i));
    // On TikTok, who sees a post has to be the owner's own choice, made on the approval page.
    const chosen = checked.flatMap((s) => (s.op === 'tiktok_create_post' ? OWNER_CHOICES.filter((c) => s.args[c] !== undefined) : []));
    if (chosen.length > 0) throw new PlanError('owner_chooses', `Leave out ${chosen.join(', ')}: TikTok wants the owner to choose this at approveUrl, without a suggestion.`);
    const ids = new Set(checked.map((s) => s.id));
    if (ids.size !== checked.length) throw new PlanError('duplicate_step_id', 'Step ids must be unique within a plan.');
    const steps = await this.importExternalImages(input.workspaceId, input.userId, checked);

    const ws = getWorkspace(this.ctx.db, input.workspaceId)!;
    const autoApprove = ws.autoApprove && !steps.some(needsChoice);
    const id = newId('plan');
    let replacedPlanId: string | null = null;
    this.ctx.db.transaction(() => {
      if (!input.additional) {
        // Without `additional: true`, a new plan replaces this user's plan still waiting for approval. A post that missed its
        // time (it has an error) was approved before, so it is not a draft to replace.
        const prev = this.ctx.db.get<{ id: string }>(
          `SELECT id FROM plans WHERE workspace_id = ? AND created_by = ? AND status = 'pending_approval' AND source = 'plan' AND error IS NULL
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
      const status: PlanStatus = autoApprove ? 'approved' : 'pending_approval';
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
        autoApprove ? input.userId : null,
        autoApprove ? now : null,
        now,
        now,
      );
      this.ctx.db.audit(input.workspaceId, input.userId, 'plan.submit', { planId: id, autoApproved: autoApprove, replacedPlanId });
    });
    return { plan: this.get(id)!, replacedPlanId };
  }

  /**
   * Copies images given by URL into the media library. The address could serve another picture by the time the post goes
   * out, and an owner must be able to see, and rely on, exactly what they approve.
   */
  private async importExternalImages(workspaceId: string, userId: string, steps: Step[]): Promise<Step[]> {
    const imported: string[] = [];
    const copy = async (url: string): Promise<string> => {
      const rec = await this.ctx.media.importImage(workspaceId, userId, url);
      imported.push(rec.id);
      return rec.id;
    };
    try {
      const out: Step[] = [];
      for (const [i, step] of steps.entries()) {
        if (step.op === 'ig_publish_image' && step.args.imageUrl) {
          const { imageUrl, ...rest } = step.args;
          out.push(validateStep(this.ctx, workspaceId, 'meta_ig', { ...step, args: { ...rest, mediaId: await copy(imageUrl) } }, i));
        } else if (step.op === 'ig_publish_carousel' && step.args.imageUrls) {
          const { imageUrls, ...rest } = step.args;
          const mediaIds: string[] = [];
          // A few at a time: each image is held in memory while it is copied.
          for (let n = 0; n < imageUrls.length; n += 4) {
            const copies = await Promise.allSettled(imageUrls.slice(n, n + 4).map(copy));
            for (const c of copies) {
              if (c.status === 'rejected') throw c.reason;
              mediaIds.push(c.value);
            }
          }
          out.push(validateStep(this.ctx, workspaceId, 'meta_ig', { ...step, args: { ...rest, mediaIds } }, i));
        } else {
          out.push(step);
        }
      }
      // Copying took time. Somebody may have deleted a file of the other steps meanwhile, or disconnected the account.
      return imported.length > 0 ? out.map((step, i) => validateStep(this.ctx, workspaceId, 'meta_ig', step, i)) : out;
    } catch (err) {
      // No plan uses these copies: leave nothing behind in the library.
      for (const id of imported) await this.ctx.media.discard(id);
      throw err;
    }
  }

  /** A pre-approved plan for an immediate publish (the tool call carried `confirm: true`). */
  createDirect(input: { workspaceId: string; userId: string; clientId: string | null; steps: Step[]; summary: string }): Plan {
    const id = newId('plan');
    const now = Date.now();
    this.ctx.db.run(
      `INSERT INTO plans (id, workspace_id, provider, steps, summary, publish_at, time_zone, status, source, created_by, client_id,
         approved_by, approved_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'UTC', 'approved', 'direct', ?, ?, ?, ?, ?, ?)`,
      id,
      input.workspaceId,
      networkOf(input.steps[0]!),
      JSON.stringify(input.steps),
      input.summary.slice(0, 500),
      now,
      input.userId,
      input.clientId,
      input.userId,
      now,
      now,
      now,
    );
    this.ctx.db.audit(input.workspaceId, input.userId, 'publish.direct', { planId: id, op: input.steps[0]!.op });
    return this.get(id)!;
  }

  /** `seenUpdatedAt` is the plan's `updatedAt` on the page the owner decided from: they must have seen the current version. */
  decide(planId: string, userId: string, decision: 'approve' | 'reject', seenUpdatedAt: number): Plan {
    const plan = this.get(planId);
    if (!plan) throw new PlanError('not_found', 'Plan not found.');
    if (getRole(this.ctx.db, plan.workspaceId, userId) !== 'owner') {
      throw new PlanError('forbidden', 'Only a workspace owner can approve or reject posts.');
    }
    if (plan.status !== 'pending_approval') throw new PlanError('not_pending', `This plan is already ${plan.status}.`);
    const changedMessage = 'This post was changed after you opened the page, so nothing was saved. Check it again and decide then.';
    if (plan.updatedAt !== seenUpdatedAt) throw new PlanError('plan_changed', changedMessage);
    if (decision === 'approve' && plan.steps.some(needsChoice)) throw new PlanError('choice_missing', CHOICE_MISSING);
    const now = Date.now();
    const changed = this.ctx.db.run(
      `UPDATE plans SET status = ?, approved_by = ?, approved_at = ?, error = NULL, updated_at = ?
       WHERE id = ? AND status = 'pending_approval' AND updated_at = ?`,
      decision === 'approve' ? 'approved' : 'rejected',
      userId,
      now,
      now,
      planId,
      seenUpdatedAt,
    );
    if (changed.changes !== 1) throw new PlanError('plan_changed', changedMessage);
    this.ctx.db.audit(plan.workspaceId, userId, `plan.${decision}`, { planId });
    return this.get(planId)!;
  }

  /**
   * Changes a post on the website. Somebody who edits a post that waits leaves it waiting, unless an owner approves it with
   * the same click. A scheduled post can only be changed by an owner: what they save is approved by them. `args` holds the
   * new args of each step, in order; `publishAt` is local time in the zone of the plan, or undefined to leave the time alone.
   */
  edit(planId: string, userId: string, change: { args: Array<Record<string, unknown>>; publishAt?: string; approve?: boolean; seenUpdatedAt: number }): Plan {
    const plan = this.get(planId);
    const role = plan && getRole(this.ctx.db, plan.workspaceId, userId);
    if (!plan || !role) throw new PlanError('not_found', 'Plan not found.');
    if (plan.status !== 'pending_approval' && plan.status !== 'approved') throw new PlanError('not_changeable', `This plan is ${plan.status}; it can no longer be edited.`);
    if (role !== 'owner' && (plan.status === 'approved' || change.approve)) throw new PlanError('forbidden', 'Only a workspace owner can edit a scheduled post or approve one.');
    const changedMessage = 'This post was changed after you opened the page, so nothing was saved.';
    if (plan.updatedAt !== change.seenUpdatedAt) throw new PlanError('plan_changed', changedMessage);
    const now = Date.now();
    let { publishAt } = plan;
    // The form only knows minutes, so an unchanged time must not move the post by a few seconds.
    const moved = change.publishAt !== undefined && change.publishAt !== formatInZone(plan.publishAt, plan.timeZone).slice(0, 16);
    if (moved) {
      try {
        publishAt = parseDateTimeInZone(change.publishAt!, plan.timeZone);
      } catch (err) {
        throw new PlanError('invalid_publish_at', (err as Error).message);
      }
      if (publishAt < now + 60_000) throw new PlanError('publish_at_in_past', 'publishAt must be at least one minute in the future.');
      if (publishAt > now + 366 * 86_400_000) throw new PlanError('publish_at_too_far', 'publishAt must be within a year.');
    }
    const steps = plan.steps.map((s, i) => {
      try {
        return validateStep(this.ctx, plan.workspaceId, plan.provider, { id: s.id, op: s.op, args: change.args[i] ?? s.args }, i);
      } catch (err) {
        // Somebody may have disconnected the account since the post was planned.
        const known = err instanceof ConnectionError ? new PlanError('account_not_found', `This ${LABELS[err.network]} account is no longer connected.`) : err;
        if (known instanceof PlanError) known.detail['step'] = i;
        throw known;
      }
    });
    const rewritten = JSON.stringify(steps) !== JSON.stringify(plan.steps);
    if (!moved && !rewritten && !change.approve) return plan;
    const approved = plan.status === 'approved' || change.approve === true;
    const open = steps.findIndex(needsChoice);
    if (approved && open >= 0) throw new PlanError('choice_missing', CHOICE_MISSING, { step: open, why: 'visibility' });
    this.ctx.db.transaction(() => {
      const res = this.ctx.db.run(
        // updated_at must grow even within one millisecond: approvals use it to notice this change.
        `UPDATE plans SET steps = ?, publish_at = ?, error = ?, status = ?, approved_by = ?, approved_at = ?, updated_at = MAX(?, updated_at + 1)
         WHERE id = ? AND status = ? AND updated_at = ?`,
        JSON.stringify(steps),
        publishAt,
        moved || approved ? null : plan.error,
        approved ? 'approved' : 'pending_approval',
        approved ? userId : null,
        approved ? now : null,
        now,
        planId,
        plan.status,
        change.seenUpdatedAt,
      );
      if (res.changes !== 1) throw new PlanError('plan_changed', changedMessage);
      // Whoever asked for another time did not know about this one.
      if (moved) this.ctx.db.run("UPDATE plan_changes SET status = 'obsolete' WHERE plan_id = ? AND kind = 'move' AND status = 'pending'", planId);
      if (moved || rewritten) this.ctx.db.audit(plan.workspaceId, userId, 'plan.edit', { planId, text: rewritten, time: moved });
      if (change.approve && plan.status !== 'approved') this.ctx.db.audit(plan.workspaceId, userId, 'plan.approve', { planId });
    });
    return this.get(planId)!;
  }

  /** An owner calls off a scheduled post on the website. */
  cancel(planId: string, userId: string, seenUpdatedAt: number): Plan {
    const plan = this.get(planId);
    if (!plan) throw new PlanError('not_found', 'Plan not found.');
    if (getRole(this.ctx.db, plan.workspaceId, userId) !== 'owner') throw new PlanError('forbidden', 'Only a workspace owner can cancel a scheduled post.');
    this.ctx.db.transaction(() => {
      const res = this.ctx.db.run(
        "UPDATE plans SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'approved' AND updated_at = ?",
        Date.now(),
        planId,
        seenUpdatedAt,
      );
      if (res.changes !== 1) {
        const { status } = this.get(planId)!;
        if (status !== 'approved') throw new PlanError('not_changeable', `This plan is ${status}; it can no longer be canceled.`);
        throw new PlanError('plan_changed', 'This post was changed after you opened the page, so nothing was saved.');
      }
      this.ctx.db.run("UPDATE plan_changes SET status = 'obsolete' WHERE plan_id = ? AND status = 'pending'", planId);
      this.ctx.db.audit(plan.workspaceId, userId, 'plan.cancel', { planId });
    });
    return this.get(planId)!;
  }

  list(workspaceId: string, o: { status: 'upcoming' | 'past' | 'all' | 'calendar'; from?: number; to?: number; limit: number }): Plan[] {
    const statuses =
      o.status === 'upcoming'
        ? ['pending_approval', 'approved', 'publishing']
        : o.status === 'past'
          ? ['published', 'failed', 'rejected', 'canceled', 'superseded']
          : o.status === 'calendar'
            ? ['pending_approval', 'approved', 'publishing', 'published', 'failed']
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
    // Upcoming posts start with the next one. Everything else starts with the newest, so a limit cuts off old posts.
    const order = o.status === 'upcoming' ? 'ASC' : 'DESC';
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
          // updated_at must grow even within one millisecond: approvals use it to notice this change.
          `UPDATE plans SET publish_at = ?, time_zone = ?, error = NULL, updated_at = MAX(?, updated_at + 1)
           WHERE id = ? AND status = 'pending_approval'`,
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
      this.ctx.db.audit(plan.workspaceId, input.userId, 'plan.change_requested', { planId: plan.id, changeId, kind: input.kind });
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
    // Marking the request obsolete must commit even though the call fails, so that error is returned from the transaction
    // and thrown after it.
    const outcome = this.ctx.db.transaction((): { plan: Plan } | { error: PlanError } => {
      const obsolete = (error: PlanError) => {
        this.ctx.db.run("UPDATE plan_changes SET status = 'obsolete', decided_by = ?, decided_at = ? WHERE id = ?", userId, now, changeId);
        return { error };
      };
      if (decision === 'reject') {
        this.ctx.db.run("UPDATE plan_changes SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ?", userId, now, changeId);
        return { plan: this.get(plan.id)! };
      }
      if (plan.status === 'approved' && change.kind === 'move' && change.new_publish_at <= now) {
        return obsolete(
          new PlanError(
            'publish_at_in_past',
            `The proposed time has already passed, so the post was not moved. It is still scheduled for ${humanInZone(plan.publishAt, plan.timeZone)}. Ask for a new time.`,
          ),
        );
      }
      const res =
        change.kind === 'cancel'
          ? this.ctx.db.run("UPDATE plans SET status = 'canceled', updated_at = ? WHERE id = ? AND status = 'approved'", now, plan.id)
          : this.ctx.db.run(
              "UPDATE plans SET publish_at = ?, time_zone = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ? AND status = 'approved'",
              change.new_publish_at,
              change.new_time_zone,
              now,
              plan.id,
            );
      if (res.changes !== 1) {
        return obsolete(new PlanError('not_changeable', `The post is already ${this.get(plan.id)!.status}; the change was not applied.`));
      }
      this.ctx.db.run("UPDATE plan_changes SET status = 'confirmed', decided_by = ?, decided_at = ? WHERE id = ?", userId, now, changeId);
      this.ctx.db.audit(plan.workspaceId, userId, `plan.${change.kind}`, { planId: plan.id, changeId });
      return { plan: this.get(plan.id)! };
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.plan;
  }
}

/** The words of a post, for telling posts apart in a list. */
function stepText(step: NetworkStep): { title?: string; text: string | null } {
  const { text, details } = describeStep(step);
  const title = details.find(([name]) => name === 'title')?.[1];
  return { ...(title ? { title: String(title) } : {}), text: text ?? null };
}

export function planView(ctx: AppContext, p: Plan): Record<string, unknown> {
  const status = p.status === 'approved' ? 'scheduled' : shownStatus(p);
  const v: Record<string, unknown> = {
    planId: p.id,
    provider: p.provider,
    channel: SOURCES[p.provider],
    status,
    scheduled: p.status === 'approved',
    source: p.source,
    summary: p.summary,
    publishAt: formatInZone(p.publishAt, p.timeZone),
    timeZone: p.timeZone,
    steps: p.steps.map((s) =>
      isIgStep(s)
        ? { id: s.id, op: s.op, igAccountId: s.args.igAccountId, ...(s.op === 'ig_publish_story' ? { mediaId: s.args.mediaId } : { caption: s.args.caption ?? null }) }
        : { id: s.id, op: s.op, [ACCOUNT_ARGS[OPS[s.op].network]]: stepAccount(s), ...stepText(s) },
    ),
  };
  if (p.status === 'pending_approval') v['approveUrl'] = approveUrl(ctx, p.id);
  if (p.results.length > 0) v['results'] = p.results;
  if (p.error) v['error'] = p.error;
  return v;
}

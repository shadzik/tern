import { ConnectionError, noteMetaError, tokenForAccount, type AppContext } from '../context.js';
import type { Db } from '../db.js';
import { MediaError } from '../media/store.js';
import { MetaApiError } from '../meta/graph.js';
import { INTERRUPTED } from '../media/images.js';
import { deleteOldFiles, filesPublished } from '../media/library.js';
import {
  PublishError,
  createCarouselContainer,
  createImageContainer,
  createReelContainer,
  createStoryContainer,
  createVideoCarouselItem,
  getPublishingLimit,
  publishContainer,
  waitForContainer,
  type FindAgain,
} from '../meta/publish.js';
import { ApiError } from '../networks/http.js';
import { publishStep } from '../networks/index.js';
import { keepLogins } from '../networks/session.js';
import { LABELS, type NetworkId } from '../networks/types.js';
import { forgetYouTube, withdrawGoogle } from '../networks/withdraw.js';
import { keepYouTube } from '../networks/youtube-upkeep.js';
import { KEEP_UNUSED_CLIENTS_DAYS } from '../oauth/provider.js';
import { getIgAccount } from '../repo.js';
import { PlanError, accountOf, isIgStep, networkOf, validateStep, type IgStep, type Plan, type PlanService, type Step, type StepResult } from './service.js';
import { keepStoryNumbers } from './story-numbers.js';
import { followTikTok } from './tiktok-later.js';

/** How long the activity log remembers the network address that somebody signed in from. */
export const KEEP_IP_DAYS = 90;

export function errorMessage(err: unknown, network: NetworkId): string {
  if (err instanceof ApiError) {
    return `${LABELS[err.network]} error${err.code ? ` ${err.code}` : ''}: ${err.message.replace(/\.$/, '')}.${err.hint ? ` ${err.hint}` : ''}`;
  }
  if (err instanceof MetaApiError) {
    const hint = err.isAuthError
      ? ' The Meta connection must be reconnected.'
      : err.isPermissionError
        ? ` The connection is missing a permission (${network === 'meta_ig' ? 'instagram_content_publish' : 'pages_manage_posts'}).`
        : err.isRateLimit
          ? ' Meta rate limit reached; try later.'
          : '';
    return `Meta API error${err.code !== undefined ? ` ${err.code}` : ''}: ${err.userMessage ?? err.message}.${hint}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Instagram's results name the account differently from those of all other networks. */
const resultFor = (step: Step): Pick<StepResult, 'stepId' | 'op' | 'igAccountId' | 'accountId'> => ({
  stepId: step.id,
  op: step.op,
  ...(isIgStep(step) ? { igAccountId: step.args.igAccountId } : { accountId: accountOf(step) }),
});

export class PlanExecutor {
  private readonly running = new Map<string, Promise<Plan>>();

  constructor(
    private readonly ctx: AppContext,
    private readonly plans: PlanService,
  ) {}

  /** Claims an approved plan (atomically) and runs it. Returns the in-flight run if one exists. */
  run(planId: string): Promise<Plan> | undefined {
    const existing = this.running.get(planId);
    if (existing) return existing;
    const claimed = this.ctx.db.run(
      "UPDATE plans SET status = 'publishing', started_at = ?, updated_at = ? WHERE id = ? AND status = 'approved'",
      Date.now(),
      Date.now(),
      planId,
    );
    if (claimed.changes !== 1) return undefined;
    const p = this.execute(planId).finally(() => this.running.delete(planId));
    this.running.set(planId, p);
    return p;
  }

  inFlight(): number {
    return this.running.size;
  }

  async waitAll(): Promise<void> {
    // A chat request still being answered can start another run meanwhile, so look again until none is left.
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }

  private save(planId: string, results: StepResult[]): void {
    this.ctx.db.run('UPDATE plans SET result = ?, updated_at = ? WHERE id = ?', JSON.stringify(results), Date.now(), planId);
  }

  private async execute(planId: string): Promise<Plan> {
    const plan = this.plans.get(planId)!;
    const results: StepResult[] = [];
    let failure: string | null = null;
    for (const raw of plan.steps) {
      if (failure) {
        results.push({ ...resultFor(raw), status: 'skipped', note: 'An earlier step failed.' });
        continue;
      }
      try {
        if (results.length === 0) await this.ctx.extensions.beforePublish(plan);
        // Re-validate at publish time: media or accounts may have changed since approval.
        const step = validateStep(this.ctx, plan.workspaceId, plan.provider, raw, 0);
        step.id = raw.id;
        const r = isIgStep(step) ? await this.publishInstagram(plan, step, results) : await this.publishOther(plan, step);
        results.push(r);
      } catch (err) {
        failure = errorMessage(err, plan.provider);
        const r: StepResult = { ...resultFor(raw), status: 'failed', error: failure };
        if (err instanceof PublishError && typeof err.detail['containerId'] === 'string') r.containerId = err.detail['containerId'];
        // The network has the post, although nobody can see it.
        if (err instanceof PublishError && typeof err.detail['postId'] === 'string') r.postId = err.detail['postId'];
        results.push(r);
        this.ctx.log.warn('plan step failed', { planId, stepId: raw.id, error: failure });
      }
      this.save(planId, results);
    }
    const now = Date.now();
    const { db } = this.ctx;
    db.transaction(() => {
      db.run(
        'UPDATE plans SET status = ?, result = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?',
        failure ? 'failed' : 'published',
        JSON.stringify(results),
        failure,
        now,
        now,
        planId,
      );
      if (!failure) filesPublished(db, planId, plan.workspaceId, now);
      db.audit(plan.workspaceId, plan.approvedBy, failure ? 'plan.failed' : 'plan.published', { planId, results });
    });
    return this.plans.get(planId)!;
  }

  private async publishOther(plan: Plan, step: Exclude<Step, IgStep>): Promise<StepResult> {
    const { postId, permalink, note, publishId } = await publishStep(this.ctx, plan.workspaceId, step);
    return { ...resultFor(step), status: 'published', postId, permalink, timestamp: new Date().toISOString(), ...(note ? { note } : {}), ...(publishId ? { publishId } : {}) };
  }

  private async publishInstagram(plan: Plan, step: IgStep, before: StepResult[]): Promise<StepResult> {
    const account = getIgAccount(this.ctx.db, plan.workspaceId, step.args.igAccountId);
    if (!account) throw new PlanError('account_not_found', `Instagram account ${step.args.igAccountId} is no longer connected.`);
    const token = tokenForAccount(this.ctx, account);
    const graph = this.ctx.graph;
    const ig = account.igUserId;
    const wait = { pollMs: this.ctx.cfg.containerPollMs, timeoutMs: this.ctx.cfg.containerTimeoutSeconds * 1000, isStory: step.op === 'ig_publish_story' };
    const mediaUrl = (id: string) => {
      const rec = this.ctx.media.get(plan.workspaceId, id);
      if (!rec || rec.status !== 'ready') throw new MediaError('media_not_ready', `Media ${id} is not ready.`);
      return { rec, url: this.ctx.media.publishUrl(rec) };
    };

    try {
      const limit = await getPublishingLimit(graph, token, ig);
      if (limit && limit.quotaTotal !== null && limit.quotaUsage >= limit.quotaTotal) {
        throw new PublishError(
          'publishing_limit_reached',
          `This account has used its Instagram publishing limit (${limit.quotaUsage}/${limit.quotaTotal} in the last 24 hours).`,
        );
      }

      let containerId: string;
      const caption = step.op === 'ig_publish_story' ? undefined : step.args.caption;
      const findAgain: FindAgain = step.op === 'ig_publish_story' ? { storyBesides: before.flatMap((r) => r.mediaId ?? []) } : { caption };
      if (step.op === 'ig_publish_story') {
        const { rec, url } = mediaUrl(step.args.mediaId);
        containerId = await createStoryContainer(graph, token, ig, { url, kind: rec.kind, madeWithAi: step.args.madeWithAi });
      } else if (step.op === 'ig_publish_image') {
        const imageUrl = step.args.mediaId ? mediaUrl(step.args.mediaId).url : step.args.imageUrl!;
        containerId = await createImageContainer(graph, token, ig, { imageUrl, caption, altText: step.args.altText, madeWithAi: step.args.madeWithAi });
      } else if (step.op === 'ig_publish_carousel') {
        const children: string[] = [];
        if (step.args.mediaIds) {
          for (const id of step.args.mediaIds) {
            const { rec, url } = mediaUrl(id);
            children.push(
              rec.kind === 'video'
                ? await createVideoCarouselItem(graph, token, ig, url)
                : await createImageContainer(graph, token, ig, { imageUrl: url, isCarouselItem: true }),
            );
          }
        } else {
          for (const url of step.args.imageUrls!) {
            children.push(await createImageContainer(graph, token, ig, { imageUrl: url, isCarouselItem: true }));
          }
        }
        for (const child of children) await waitForContainer(graph, token, child, wait);
        containerId = await createCarouselContainer(graph, token, ig, { children, caption, madeWithAi: step.args.madeWithAi });
      } else {
        const video = mediaUrl(step.args.mediaId);
        const coverUrl = step.args.coverMediaId ? mediaUrl(step.args.coverMediaId).url : undefined;
        containerId = await createReelContainer(graph, token, ig, {
          videoUrl: video.url,
          caption,
          coverUrl,
          thumbOffsetMs: step.args.thumbOffsetMs,
          shareToFeed: step.args.shareToFeed ?? true,
          madeWithAi: step.args.madeWithAi,
        });
      }

      try {
        await waitForContainer(graph, token, containerId, wait);
      } catch (err) {
        if (err instanceof PublishError) err.detail['containerId'] ??= containerId;
        throw err;
      }
      const published = await publishContainer(graph, token, ig, containerId, findAgain);
      const result: StepResult = {
        ...resultFor(step),
        status: 'published',
        mediaId: published.mediaId,
        permalink: published.permalink,
        timestamp: published.timestamp,
        containerId,
      };
      if (published.note) result.note = published.note;
      return result;
    } catch (err) {
      noteMetaError(this.ctx, account, err);
      if (err instanceof ConnectionError) throw new PlanError(err.code, err.message);
      throw err;
    }
  }
}

/** How many of the places for scheduled posts one workspace can have, so that a busy one doesn't hold up all others. */
const PLACES_PER_WORKSPACE = 5;
/** A post that could not start within this time goes back to an owner instead of going out late. */
export const MAX_LATE_MS = 3600_000;
const MISSED_MESSAGE =
  'This post was not published: Tern could not start it within an hour of its publish time, for example because the server was off. ' +
  'Approve it to publish it right away, or move it to a new time and approve it then.';

export function failInterrupted(db: Db): number {
  return db.transaction(() => {
    const plans = db.all<{ id: string; workspace_id: string }>(
      `UPDATE plans SET status = 'failed', error = 'The server stopped while this was publishing. Check the profile before posting it again.',
         finished_at = ?, updated_at = ? WHERE status = 'publishing' RETURNING id, workspace_id`,
      Date.now(),
      Date.now(),
    );
    for (const p of plans) db.audit(p.workspace_id, null, 'plan.failed', { planId: p.id, interrupted: true });
    return plans.length;
  });
}

export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  private lastCleanup = 0;
  /** Plans this scheduler is running, with the accounts they post to. */
  private readonly active = new Map<string, { workspaceId: string; accounts: string[] }>();
  private readonly ticks = new Set<Promise<void>>();
  private readonly runningSince = Date.now();

  constructor(
    private readonly ctx: AppContext,
    private readonly executor: PlanExecutor,
  ) {}

  /** A crash mid-publish leaves plans in 'publishing'; they are failed, never retried, to avoid double posts. */
  recoverInterrupted(): number {
    return failInterrupted(this.ctx.db);
  }

  start(): void {
    this.stopping = false;
    const n = this.recoverInterrupted();
    if (n > 0) this.ctx.log.warn('marked interrupted plans as failed', { count: n });
    this.ctx.media.giveUpImages(INTERRUPTED).catch((err) => this.ctx.log.error('files of unfinished pictures not removed', { err: String(err) }));
    this.timer = setInterval(() => void this.tick(), this.ctx.cfg.schedulerIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  /** Starts nothing new and waits for the posts already being published. Pictures that are being made are given up. */
  async stop(): Promise<void> {
    this.stopping = true;
    const images = this.ctx.images?.stop();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.executor.waitAll();
    // Its networks can take long to answer, and a tick may be waiting for them.
    const reports = this.ctx.reports.stop();
    await Promise.allSettled([...this.ticks]);
    await Promise.all([images, reports, this.ctx.notices.stop(), this.ctx.backups.stop()]);
  }

  /** Publishes what is due. Resolves when everything it started is finished; ticks may overlap. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    const work = this.work().catch((err) => this.ctx.log.error('scheduler tick failed', { err: String(err) }));
    this.ticks.add(work);
    await work;
    this.ticks.delete(work);
  }

  private async work(): Promise<void> {
    // Nobody could do anything about a post that is late because it has to wait, so that is only looked at afterwards.
    const held = this.ctx.extensions.holdPosts();
    if (!held) this.returnMissed();
    const runs = held ? [] : this.startDue();
    if (Date.now() - this.lastCleanup > 3600_000) {
      this.lastCleanup = Date.now();
      await this.cleanup();
    }
    // Not waited for: a mail server can take minutes.
    void this.ctx.notices.send();
    this.ctx.backups.takeIfDue();
    await Promise.all(runs);
  }

  /** Lateness counts from the approval when that came after the publish time: the owner then chose "publish right away". */
  private returnMissed(): void {
    const now = Date.now();
    const missed = this.ctx.db.all<{ id: string; workspace_id: string }>(
      `UPDATE plans SET status = 'pending_approval', approved_by = NULL, approved_at = NULL, error = ?, updated_at = ?
       WHERE status = 'approved' AND publish_at < ? AND COALESCE(approved_at, 0) < ? RETURNING id, workspace_id`,
      MISSED_MESSAGE,
      now,
      now - MAX_LATE_MS,
      now - MAX_LATE_MS,
    );
    for (const p of missed) {
      this.ctx.db.audit(p.workspace_id, null, 'plan.missed', { planId: p.id });
      this.ctx.log.warn('post missed its time and needs approval again', { planId: p.id });
    }
  }

  /**
   * Starts due plans side by side, so one waiting for a network to process a video doesn't hold up the others. Posts for the same
   * account go out one after another, in order.
   */
  private startDue(): Array<Promise<void>> {
    if (this.stopping) return [];
    const due = this.ctx.db.all<{ id: string; workspace_id: string; steps: string }>(
      "SELECT id, workspace_id, steps FROM plans WHERE status = 'approved' AND publish_at <= ? ORDER BY publish_at, created_at",
      Date.now(),
    );
    const active = () => [...this.active.values()];
    const taken = new Set(active().flatMap((a) => a.accounts));
    const runs: Array<Promise<void>> = [];
    for (const { id, workspace_id: workspaceId, steps } of due) {
      if (this.active.size >= this.ctx.cfg.maxParallelPosts) break;
      const accounts = (JSON.parse(steps) as Step[]).map((s) => `${networkOf(s)}:${accountOf(s)}`);
      const free = accounts.every((a) => !taken.has(a)) && active().filter((a) => a.workspaceId === workspaceId).length < PLACES_PER_WORKSPACE;
      // Reserved even when this plan has to wait, so that a later one for the same account can't overtake it.
      for (const a of accounts) taken.add(a);
      if (!free) continue;
      const run = this.executor.run(id);
      if (!run) continue;
      this.active.set(id, { workspaceId, accounts });
      runs.push(this.finish(id, run));
    }
    return runs;
  }

  private async finish(planId: string, run: Promise<Plan>): Promise<void> {
    await run.catch((err) => this.ctx.log.error('plan run crashed', { planId, err: String(err) }));
    this.active.delete(planId);
    // Its place and its account are free now: start whatever was waiting for them.
    if (!this.ctx.extensions.holdPosts()) await Promise.all(this.startDue());
  }

  private async cleanup(): Promise<void> {
    const now = Date.now();
    const db = this.ctx.db;
    db.run('DELETE FROM web_sessions WHERE expires_at < ?', now);
    db.run('DELETE FROM oauth_pending WHERE expires_at < ?', now);
    db.run('DELETE FROM oauth_codes WHERE expires_at < ?', now - 86_400_000);
    db.run('DELETE FROM oauth_tokens WHERE expires_at < ?', now - 86_400_000);
    db.run(
      'DELETE FROM oauth_clients WHERE used_at IS NULL AND created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_pending p WHERE p.client_id = oauth_clients.client_id)',
      now - KEEP_UNUSED_CLIENTS_DAYS * 86_400_000,
    );
    db.run('DELETE FROM connect_states WHERE expires_at < ?', now);
    db.run('DELETE FROM invitations WHERE expires_at < ?', now);
    // The activity log stays, but where somebody signed in from only matters while it can still explain a break-in.
    db.run("UPDATE audit_log SET detail = json_remove(detail, '$.ip') WHERE created_at < ? AND json_extract(detail, '$.ip') IS NOT NULL", now - KEEP_IP_DAYS * 86_400_000);
    forgetYouTube(db);
    this.ctx.notices.remindOfEnds();
    await this.ctx.media.cleanupStale();
    await this.ctx.media.removeDeleted();
    await deleteOldFiles(this.ctx, () => this.stopping);
    await keepStoryNumbers(this.ctx, { stopping: () => this.stopping });
    await followTikTok(this.ctx, { stopping: () => this.stopping });
    await keepLogins(this.ctx, { stopping: () => this.stopping });
    await withdrawGoogle(this.ctx);
    await keepYouTube(this.ctx, { runningSince: this.runningSince, stopping: () => this.stopping });
    await this.ctx.reports.run();
  }
}

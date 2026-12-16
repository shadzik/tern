import { ConnectionError, noteMetaError, tokenForAccount, type AppContext } from '../context.js';
import { MediaError } from '../media/store.js';
import { MetaApiError } from '../meta/graph.js';
import {
  PublishError,
  createCarouselContainer,
  createImageContainer,
  createReelContainer,
  createVideoCarouselItem,
  getPublishingLimit,
  publishContainer,
  waitForContainer,
} from '../meta/publish.js';
import { getIgAccount } from '../repo.js';
import { PlanError, type Plan, type PlanService, type Step, type StepResult, validateStep } from './service.js';

function errorMessage(err: unknown): string {
  if (err instanceof MetaApiError) {
    const hint = err.isAuthError
      ? ' The Meta connection must be reconnected.'
      : err.isPermissionError
        ? ' The connection is missing a permission (instagram_content_publish).'
        : err.isRateLimit
          ? ' Meta rate limit reached; try later.'
          : '';
    return `Meta API error${err.code !== undefined ? ` ${err.code}` : ''}: ${err.userMessage ?? err.message}.${hint}`;
  }
  return err instanceof Error ? err.message : String(err);
}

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
    await Promise.allSettled([...this.running.values()]);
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
        results.push({ stepId: raw.id, op: raw.op, igAccountId: raw.args.igAccountId, status: 'skipped', note: 'An earlier step failed.' });
        continue;
      }
      try {
        // Re-validate at publish time: media or accounts may have changed since approval.
        const step = validateStep(this.ctx, plan.workspaceId, raw, 0);
        step.id = raw.id;
        const r = await this.publishStep(plan, step);
        results.push(r);
      } catch (err) {
        failure = errorMessage(err);
        const r: StepResult = { stepId: raw.id, op: raw.op, igAccountId: raw.args.igAccountId, status: 'failed', error: failure };
        if (err instanceof PublishError && typeof err.detail['containerId'] === 'string') r.containerId = err.detail['containerId'];
        results.push(r);
        this.ctx.log.warn('plan step failed', { planId, stepId: raw.id, error: failure });
      }
      this.save(planId, results);
    }
    const now = Date.now();
    this.ctx.db.run(
      'UPDATE plans SET status = ?, result = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?',
      failure ? 'failed' : 'published',
      JSON.stringify(results),
      failure,
      now,
      now,
      planId,
    );
    this.ctx.db.audit(plan.workspaceId, plan.approvedBy, failure ? 'plan.failed' : 'plan.published', { planId, results });
    return this.plans.get(planId)!;
  }

  private async publishStep(plan: Plan, step: Step): Promise<StepResult> {
    const account = getIgAccount(this.ctx.db, plan.workspaceId, step.args.igAccountId);
    if (!account) throw new PlanError('account_not_found', `Instagram account ${step.args.igAccountId} is no longer connected.`);
    const token = tokenForAccount(this.ctx, account);
    const graph = this.ctx.graph;
    const ig = account.igUserId;
    const wait = { pollMs: this.ctx.cfg.containerPollMs, timeoutMs: this.ctx.cfg.containerTimeoutSeconds * 1000 };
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
      let caption: string | undefined;
      if (step.op === 'ig_publish_image') {
        caption = step.args.caption;
        const imageUrl = step.args.mediaId ? mediaUrl(step.args.mediaId).url : step.args.imageUrl!;
        containerId = await createImageContainer(graph, token, ig, { imageUrl, caption, altText: step.args.altText });
      } else if (step.op === 'ig_publish_carousel') {
        caption = step.args.caption;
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
        containerId = await createCarouselContainer(graph, token, ig, { children, caption });
      } else {
        caption = step.args.caption;
        const video = mediaUrl(step.args.mediaId);
        const coverUrl = step.args.coverMediaId ? mediaUrl(step.args.coverMediaId).url : undefined;
        containerId = await createReelContainer(graph, token, ig, {
          videoUrl: video.url,
          caption,
          coverUrl,
          thumbOffsetMs: step.args.thumbOffsetMs,
          shareToFeed: step.args.shareToFeed ?? true,
        });
      }

      try {
        await waitForContainer(graph, token, containerId, wait);
      } catch (err) {
        if (err instanceof PublishError) err.detail['containerId'] ??= containerId;
        throw err;
      }
      const published = await publishContainer(graph, token, ig, containerId, caption);
      const result: StepResult = {
        stepId: step.id,
        op: step.op,
        igAccountId: ig,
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

export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private lastCleanup = 0;

  constructor(
    private readonly ctx: AppContext,
    private readonly executor: PlanExecutor,
  ) {}

  /** A crash mid-publish leaves plans in 'publishing'; they are failed, never retried, to avoid double posts. */
  recoverInterrupted(): number {
    return this.ctx.db.run(
      `UPDATE plans SET status = 'failed', error = 'The server stopped while this was publishing. Check the Instagram profile before posting it again.',
         finished_at = ?, updated_at = ? WHERE status = 'publishing'`,
      Date.now(),
      Date.now(),
    ).changes;
  }

  start(): void {
    const n = this.recoverInterrupted();
    if (n > 0) this.ctx.log.warn('marked interrupted plans as failed', { count: n });
    this.timer = setInterval(() => void this.tick(), this.ctx.cfg.schedulerIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.executor.waitAll();
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = this.ctx.db.all<{ id: string }>(
        "SELECT id FROM plans WHERE status = 'approved' AND publish_at <= ? ORDER BY publish_at LIMIT 20",
        Date.now(),
      );
      for (const { id } of due) {
        const run = this.executor.run(id);
        if (run) await run.catch((err) => this.ctx.log.error('plan run crashed', { planId: id, err: String(err) }));
      }
      if (Date.now() - this.lastCleanup > 3600_000) {
        this.lastCleanup = Date.now();
        await this.cleanup();
      }
    } catch (err) {
      this.ctx.log.error('scheduler tick failed', { err: String(err) });
    } finally {
      this.ticking = false;
    }
  }

  private async cleanup(): Promise<void> {
    const now = Date.now();
    const db = this.ctx.db;
    db.run('DELETE FROM web_sessions WHERE expires_at < ?', now);
    db.run('DELETE FROM oauth_pending WHERE expires_at < ?', now);
    db.run('DELETE FROM oauth_codes WHERE expires_at < ?', now - 86_400_000);
    db.run('DELETE FROM oauth_tokens WHERE expires_at < ?', now - 86_400_000);
    db.run('DELETE FROM meta_oauth_states WHERE expires_at < ?', now);
    await this.ctx.media.cleanupStale();
  }
}

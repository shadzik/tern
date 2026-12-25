import type { AppContext } from '../context.js';
import { PublishError } from '../meta/publish.js';
import { ApiError } from '../networks/http.js';
import { getChannel } from '../networks/store.js';
import { laterOutcome } from '../networks/tiktok.js';
import { isIgStep, type Step, type StepResult } from './service.js';

/** TikTok checks a public post in minutes, now and then in hours. After this, Tern no longer asks. */
const GIVE_UP_MS = 2 * 86_400_000;

/**
 * TikTok goes on with a post after it has taken it: it processes the video and checks it before anybody can see it. So Tern
 * looks later whether the post is really out, and adds its address, or tells why there is none.
 */
export async function followTikTok(ctx: AppContext, o: { stopping: () => boolean }): Promise<void> {
  // The plus keeps SQLite from going through every post that is over: this is about the few that TikTok has not finished.
  const plans = ctx.db.all<{ id: string; workspace_id: string; steps: string; result: string; finished_at: number; approved_by: string | null }>(
    `SELECT id, workspace_id, steps, result, finished_at, approved_by FROM plans WHERE provider = 'tiktok' AND +status IN ('published', 'failed') AND instr(result, '"publishId"') > 0`,
  );
  for (const plan of plans) {
    const steps = JSON.parse(plan.steps) as Step[];
    const over = plan.finished_at < Date.now() - GIVE_UP_MS;
    let failure: string | undefined;
    const results: StepResult[] = [];
    for (const r of JSON.parse(plan.result) as StepResult[]) {
      const { publishId, ...known } = r;
      if (!publishId || o.stopping()) {
        results.push(r);
        continue;
      }
      const account = getChannel(ctx.db, plan.workspace_id, 'tiktok', r.accountId ?? '');
      const step = steps.find((s) => s.id === r.stepId);
      try {
        const now = account && step && !isIgStep(step) ? await laterOutcome(ctx, account, publishId, step) : undefined;
        const { note: _, ...rest } = known;
        const next: StepResult = now ? { ...rest, ...now } : r;
        if (over) delete next.publishId;
        results.push(next);
      } catch (err) {
        if (err instanceof PublishError) {
          failure = err.message;
          const { note: _, ...rest } = known;
          results.push({ ...rest, status: 'failed', error: err.message });
          continue;
        }
        // Without an answer, what Tern knew before is still the best it can say.
        results.push(over || (err instanceof ApiError && err.kind === 'rejected') ? known : r);
        ctx.log.info('TikTok did not say what became of a post', { planId: plan.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const result = JSON.stringify(results);
    if (result === plan.result) continue;
    ctx.db.run('UPDATE plans SET result = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ?', result, Date.now(), plan.id);
    if (!failure) continue;
    ctx.db.run("UPDATE plans SET status = 'failed', error = ? WHERE id = ?", failure, plan.id);
    ctx.db.audit(plan.workspace_id, plan.approved_by, 'plan.failed', { planId: plan.id, results });
    ctx.log.warn('TikTok refused a post after taking it', { planId: plan.id, error: failure });
  }
}

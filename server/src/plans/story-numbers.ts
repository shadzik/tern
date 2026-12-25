import { noteMetaError, tokenForAccount, type AppContext } from '../context.js';
import { STORY_HOURS, mediaInsights } from '../meta/instagram.js';
import { getIgAccount } from '../repo.js';
import type { StepResult } from './service.js';

const HOUR = 3600_000;
/** Read from this age on. This runs every hour, so the last reading is less than an hour from the end. */
const READ_FROM_MS = 20 * HOUR;

/**
 * Instagram tells the numbers of a story only while it is up. So Tern reads those of the stories it published shortly
 * before their end and keeps them with the post.
 */
export async function keepStoryNumbers(ctx: AppContext, o: { stopping: () => boolean }): Promise<void> {
  const now = Date.now();
  const dueNow = (r: StepResult) => {
    const age = now - Date.parse(r.timestamp ?? '');
    return r.op === 'ig_publish_story' && r.status === 'published' && !!r.mediaId && age >= READ_FROM_MS && age < STORY_HOURS * HOUR;
  };
  // A sequence that broke off has frames that are up too. The plus keeps SQLite from going through every post that is over.
  const plans = ctx.db.all<{ id: string; workspace_id: string; result: string }>(
    `SELECT id, workspace_id, result FROM plans WHERE provider = 'meta_ig' AND +status IN ('published', 'failed') AND started_at > ? AND result LIKE '%"ig_publish_story"%'`,
    now - (STORY_HOURS + 2) * HOUR,
  );
  for (const plan of plans) {
    const due = (JSON.parse(plan.result) as StepResult[]).filter(dueNow);
    if (due.length === 0) continue;
    if (o.stopping()) return;
    const account = getIgAccount(ctx.db, plan.workspace_id, due[0]!.igAccountId!);
    if (!account) continue;
    try {
      const { results, errors } = await mediaInsights(ctx.graph, tokenForAccount(ctx, account), due.map((r) => r.mediaId!), undefined, ctx.productTypes);
      const at = new Date().toISOString();
      const kept = (JSON.parse(plan.result) as StepResult[]).map((r): StepResult => {
        const found = results.find((x) => x.mediaId === r.mediaId);
        if (found) return { ...r, insights: found.metrics, insightsAt: at };
        const tooFew = errors.some((x) => x.mediaId === r.mediaId && x.error === 'not_enough_viewers');
        return tooFew && !r.insights ? { ...r, insightsNote: 'Fewer than 5 people saw it, so Instagram tells no numbers.' } : r;
      });
      ctx.db.run('UPDATE plans SET result = ? WHERE id = ?', JSON.stringify(kept), plan.id);
      const failed = errors.filter((x) => x.error !== 'not_enough_viewers');
      if (failed.length > 0) ctx.log.info('story numbers not read', { planId: plan.id, error: failed[0]!.message });
    } catch (err) {
      noteMetaError(ctx, account, err);
      ctx.log.info('story numbers not read', { planId: plan.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

import type { AppContext } from '../context.js';
import type { Db } from '../db.js';
import type { StepResult } from '../plans/service.js';
import { ApiError } from './http.js';
import { connectionOf, loginFailed, Session } from './session.js';
import { getNetworkConnection, listDueChannels, replaceChannel } from './store.js';
import type { Channel } from './types.js';
import { forgetYouTube } from './withdraw.js';
import { ownChannel, videosById } from './youtube.js';

/**
 * What YouTube's rules ask for as long as a login exists (https://developers.google.com/youtube/terms/developer-policies, III.D
 * and III.E.4): make sure again and again that the permission is still there, refresh what is stored from YouTube or delete it
 * after 30 days, and delete all of it within 30 days once the permission has been taken back at Google.
 */

const DAY = 86_400_000;
const CHECK_EVERY_MS = DAY;
/** Two days less than allowed. Counted from the last time YouTube answered, which is never later than the end of the permission. */
export const YOUTUBE_KEEP_DAYS = 28;
/** An hour's share, so that a large server doesn't ask for everything at once. */
const CHANNELS_PER_RUN = 100;
/** A new video can be missing from YouTube's answers for a moment. */
const SETTLED_MS = DAY;
const VIDEO_GONE = 'The video is no longer on YouTube.';

/** Confirms the logins that are due, and forgets those that YouTube has not confirmed for too long. The scheduler calls this every hour. */
export async function keepYouTube(ctx: AppContext, o: { runningSince: number; stopping: () => boolean }): Promise<void> {
  for (const channel of listDueChannels(ctx.db, 'youtube', Date.now() - CHECK_EVERY_MS, CHANNELS_PER_RUN)) {
    if (o.stopping()) return;
    try {
      await refresh(ctx, channel);
    } catch (err) {
      ctx.log.warn('YouTube channel not refreshed', { workspaceId: channel.workspaceId, connectionId: channel.connectionId, err: String(err) });
      // The daily quota is shared by all channels, so the next ones would fail as well.
      if (err instanceof ApiError && err.kind === 'rate_limit') break;
    }
  }
  forgetUnconfirmed(ctx, o.runningSince);
}

/** Reads the channel and looks which of the videos from here still exist. */
async function refresh(ctx: AppContext, channel: Channel): Promise<void> {
  const session = new Session(ctx, channel);
  const fresh = await ownChannel(session, channel.id);
  if (!fresh) throw loginFailed(ctx, connectionOf(ctx, channel), 'the channel no longer exists or belongs to another Google account');
  const plans = publishedVideos(ctx.db, channel);
  const ids = [...new Set(plans.map((p) => p.video))];
  const there = await videosById(session, ids, 'id');
  ctx.db.transaction(() => {
    // Disconnected, or connected again by somebody, while YouTube was answering.
    if (!getNetworkConnection(ctx.db, channel.connectionId)) return;
    replaceChannel(ctx.db, channel, fresh);
    for (const p of plans) if (!there.has(p.video)) forgetVideo(ctx.db, channel.workspaceId, p.id, p.video);
  });
}

const publishedVideos = (db: Db, c: Channel): Array<{ id: string; video: string }> =>
  db.all(
    `SELECT p.id, json_extract(r.value, '$.postId') AS video FROM plans p, json_each(p.result) r
     WHERE p.workspace_id = ? AND p.provider = 'youtube' AND p.status IN ('published', 'failed') AND COALESCE(p.finished_at, p.updated_at) < ?
       AND json_extract(r.value, '$.accountId') = ? AND json_extract(r.value, '$.postId') IS NOT NULL`,
    c.workspaceId,
    Date.now() - SETTLED_MS,
    c.id,
  );

/** The post stays in Tern, without the link that leads nowhere now. */
function forgetVideo(db: Db, workspaceId: string, planId: string, video: string): void {
  const without = (results: StepResult[]) =>
    results.map((r) => {
      if (r.postId !== video) return r;
      const { postId: _post, permalink: _link, note, ...rest } = r;
      return { ...rest, note: note ? `${note}\n${VIDEO_GONE}` : VIDEO_GONE };
    });
  const { result } = db.get<{ result: string }>('SELECT result FROM plans WHERE id = ?', planId)!;
  db.run('UPDATE plans SET result = ? WHERE id = ?', JSON.stringify(without(JSON.parse(result))), planId);
  const entries = db.all<{ id: number; detail: string }>("SELECT id, detail FROM audit_log WHERE workspace_id = ? AND action IN ('plan.published', 'plan.failed') AND json_extract(detail, '$.planId') = ?", workspaceId, planId);
  for (const e of entries) {
    const detail = JSON.parse(e.detail) as { results?: StepResult[] };
    if (detail.results) db.run('UPDATE audit_log SET detail = ? WHERE id = ?', JSON.stringify({ ...detail, results: without(detail.results) }), e.id);
  }
}

function forgetUnconfirmed(ctx: AppContext, runningSince: number): void {
  const { db } = ctx;
  const now = Date.now();
  const limit = now - YOUTUBE_KEEP_DAYS * DAY;
  // A login that Google hasn't refused only goes if a whole day was not enough to reach it: the server may have been off for weeks.
  const gone = db.all<{ id: string; workspace_id: string }>(
    `SELECT k.id, k.workspace_id FROM connections k LEFT JOIN channels c ON c.connection_id = k.id
     WHERE k.network = 'youtube' AND COALESCE(c.checked_at, k.updated_at) < ? AND (k.status = 'needs_reconnect' OR ?)`,
    limit,
    runningSince < now - DAY ? 1 : 0,
  );
  db.transaction(() => {
    for (const k of gone) {
      db.run('DELETE FROM connections WHERE id = ?', k.id);
      db.audit(k.workspace_id, null, 'network.disconnect', { connectionId: k.id, network: 'youtube', expired: true });
    }
    // Nothing in Tern needs these, so they are not worth asking YouTube about.
    db.run("UPDATE audit_log SET detail = json_remove(detail, '$.commentId', '$.replyId') WHERE action >= 'youtube.' AND action < 'youtube/' AND created_at < ? AND COALESCE(json_extract(detail, '$.commentId'), json_extract(detail, '$.replyId')) IS NOT NULL", limit);
    if (gone.length > 0) forgetYouTube(db);
  });
  for (const k of gone) ctx.log.warn('forgot a YouTube login that Google no longer confirms', { workspaceId: k.workspace_id, connectionId: k.id });
}

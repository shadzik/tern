import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { SERVER_NAME, SERVER_VERSION } from '../config.js';
import { noteMetaError, tokenForAccount, type AppContext } from '../context.js';
import { mediaView } from '../media/store.js';
import {
  accountInsights,
  businessDiscovery,
  getProfile,
  listComments,
  listMedia,
  mediaInsights,
  replyToComment,
  setCommentHidden,
} from '../meta/instagram.js';
import type { PlanExecutor } from '../plans/executor.js';
import {
  PlanError,
  type Plan,
  type PlanService,
  planView,
  resolveAccount,
  validateStep,
} from '../plans/service.js';
import {
  getRole,
  getWorkspace,
  listConnections,
  listIgAccounts,
  listMemberships,
  updateIgProfile,
  type IgAccount,
} from '../repo.js';
import { endOfDayInZone, formatInZone, isValidTimeZone, parseDateTimeInZone } from '../time.js';
import { ToolError, connectLink, ok, run, type Caller } from './util.js';

export interface ToolDeps {
  ctx: AppContext;
  plans: PlanService;
  executor: PlanExecutor;
}

export const SERVER_INSTRUCTIONS = `Tern connects your Instagram professional accounts (Instagram Graph API via Facebook Login).
Start every task with tern_list_workspaces (pick the workspace; pass its id as workspaceId) and tern_list_connections, then meta_page_list to choose the Instagram account (igAccountId). If several accounts exist, ask the user which one.
Read tools are safe. Write tools (meta_ig_reply_comment, meta_ig_set_comment_hidden, meta_ig_publish_*) act publicly: show the user the exact content first and pass confirm: true only after an explicit yes in this conversation.
Scheduling: channel_submit_plan creates a post that publishes at publishAt after an owner approves it at approveUrl (unless the workspace auto-approves). Only say "scheduled" when the result has scheduled: true.
Media: media_create_upload -> PUT the bytes -> media_complete returns a mediaId usable by publish tools and plans. Images are converted to JPEG automatically.
Numbers: ig_reels_avg_watch_time is milliseconds; reels_skip_rate is a percent. Account insight endDate is exclusive.`;

const workspaceIdArg = z.string().optional().describe('Workspace id from tern_list_workspaces. Defaults to the workspace chosen at sign-in.');
const igAccountIdArg = z
  .string()
  .regex(/^\d+$/, 'igAccountId is the numeric Instagram account id from meta_page_list')
  .optional()
  .describe('Instagram account id (instagramBusinessAccountId from meta_page_list). Optional when the workspace has exactly one.');
const numericId = (what: string) => z.string().regex(/^\d+$/, `${what} must be a numeric Instagram id`);
const confirmArg = z
  .boolean()
  .optional()
  .describe('Must be true. Pass it only after the user approved this exact action in the conversation.');
const dateArg = (what: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, `${what} must be YYYY-MM-DD`);

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export function registerTools(server: McpServer, deps: ToolDeps, caller: Caller): void {
  const { ctx, plans, executor } = deps;

  /** The workspaces this connection may use: the one picked at sign-in, or all of the user's if they allowed that. */
  const workspaces = () =>
    listMemberships(ctx.db, caller.userId)
      .filter((w) => caller.allWorkspaces || w.id === caller.workspaceId)
      .map((w) => ({ id: w.id, name: w.name, role: w.role }));

  const workspaceFor = (requested: string | undefined): string => {
    const wsId = requested?.trim() || caller.workspaceId;
    if (!getRole(ctx.db, wsId, caller.userId)) {
      throw new ToolError('workspace_forbidden', `You are not a member of workspace ${wsId}.`, { workspaces: workspaces() });
    }
    if (!caller.allWorkspaces && wsId !== caller.workspaceId) {
      throw new ToolError(
        'workspace_not_allowed',
        `This connection was not given access to workspace ${wsId}. To use it, the user has to connect Tern again and pick it, or allow all their workspaces.`,
        { workspaces: workspaces() },
      );
    }
    return wsId;
  };

  /** Publishing directly skips the owner's approval, so it takes an owner, or a workspace that doesn't ask for approval. */
  const requirePublisher = (wsId: string) => {
    if (getRole(ctx.db, wsId, caller.userId) === 'owner' || getWorkspace(ctx.db, wsId)?.autoApprove) return;
    throw new ToolError(
      'owner_required',
      'Only a workspace owner can publish directly in this workspace. Use channel_submit_plan instead: the post goes out after an owner approves it.',
    );
  };

  const accountFor = (wsId: string, igAccountId: string | undefined): IgAccount => {
    try {
      return resolveAccount(ctx, wsId, igAccountId);
    } catch (err) {
      if (err instanceof PlanError && err.code === 'not_connected') {
        throw new ToolError('not_connected', err.message, { connectLink: connectLink(ctx, wsId) });
      }
      throw err;
    }
  };

  /** Runs a Meta call for an account; a dead token flags the connection for reconnect. */
  const withAccount = async <T>(account: IgAccount, fn: (token: string) => Promise<T>): Promise<T> => {
    const token = tokenForAccount(ctx, account);
    try {
      return await fn(token);
    } catch (err) {
      noteMetaError(ctx, account, err);
      throw err;
    }
  };

  const requireConfirm = (confirm: boolean | undefined, what: string) => {
    if (confirm !== true) {
      throw new ToolError(
        'confirmation_required',
        `${what} is public. Show the user the exact content, get an explicit yes, then call again with confirm: true.`,
      );
    }
  };

  const tool = <S extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: S; annotations: Record<string, boolean> },
    fn: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
  ) => {
    server.registerTool(name, config as any, ((args: any) => run(ctx, name, () => fn(args))) as any);
  };

  // ---------------- Workspace & connections ----------------

  tool(
    'tern_health',
    {
      title: 'Health check',
      description:
        'Checks the Tern server and, unless checkMeta is false, that each connected Instagram account still answers. Read-only.',
      inputSchema: { workspaceId: workspaceIdArg, checkMeta: z.boolean().optional().describe('Ping Meta for each account (default true).') },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const ws = getWorkspace(ctx.db, wsId)!;
      const accounts = listIgAccounts(ctx.db, wsId);
      const checks: Array<Record<string, unknown>> = [];
      if (a.checkMeta !== false) {
        for (const acc of accounts.slice(0, 10)) {
          try {
            const p = await withAccount(acc, (t) => getProfile(ctx.graph, t, acc.igUserId));
            checks.push({ igAccountId: acc.igUserId, username: p.username, ok: true });
          } catch (err) {
            checks.push({
              igAccountId: acc.igUserId,
              username: acc.username,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      return ok({
        server: SERVER_NAME,
        version: SERVER_VERSION,
        graphApiVersion: ctx.cfg.meta.graphVersion,
        workspace: { id: ws.id, name: ws.name, autoApprove: ws.autoApprove },
        instagramAccounts: accounts.length,
        metaChecks: checks,
        capabilities: { read: true, replies: true, publish: true, scheduling: true, mediaLibrary: true, stories: false, dms: false },
      });
    },
  );

  tool(
    'tern_list_workspaces',
    {
      title: 'List workspaces',
      description: 'Lists the workspaces this connection may use. Call first; pass the chosen id as workspaceId to every other tool.',
      inputSchema: {},
      annotations: READ,
    },
    async () => ok({ defaultWorkspaceId: caller.workspaceId, workspaces: workspaces() }),
  );

  tool(
    'tern_list_connections',
    {
      title: 'List connections',
      description:
        'Shows which platforms are connected in the workspace and their status. Provider "meta_ig" is Instagram; it is the only provider this server supports. Cheap: call every run.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const conns = listConnections(ctx.db, wsId);
      const accounts = listIgAccounts(ctx.db, wsId);
      const connected = conns.some((c) => c.status === 'connected' && accounts.some((x) => x.connectionId === c.id));
      return ok({
        workspaceId: wsId,
        connections: conns.map((c) => ({
          provider: 'meta_ig',
          status: c.status,
          statusDetail: c.statusDetail,
          connectedAs: c.fbUserName,
          connectedAt: new Date(c.createdAt).toISOString(),
          scopes: c.scopes,
          selectedIds: accounts.filter((x) => x.connectionId === c.id).map((x) => x.igUserId),
          accounts: accounts
            .filter((x) => x.connectionId === c.id)
            .map((x) => ({ igAccountId: x.igUserId, username: x.username, pageId: x.pageId, pageName: x.pageName })),
        })),
        notConnected: connected ? [] : ['meta_ig'],
        supportedSources: ['instagram'],
        unsupportedPlatforms: ['facebook_pages', 'linkedin', 'youtube', 'ga4', 'search_console', 'business_profile', 'meta_ads'],
      });
    },
  );

  tool(
    'tern_connect_link',
    {
      title: 'Get a connect link',
      description:
        'Returns the web link a workspace owner opens to connect (or reconnect) Instagram through Facebook Login. Only source "instagram" is supported.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        source: z.string().optional().describe('Only "instagram" is supported. Omit to list options.'),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      if (a.source && a.source !== 'instagram') {
        throw new ToolError('source_not_supported', `"${a.source}" can't be connected on this server; only Instagram is supported.`, {
          supportedSources: ['instagram'],
        });
      }
      return ok({
        source: 'instagram',
        url: connectLink(ctx, wsId),
        note: 'Open while signed in to Tern as a workspace owner. The Instagram account must be a professional (business or creator) account linked to a Facebook Page.',
      });
    },
  );

  // ---------------- Instagram: read ----------------

  tool(
    'meta_page_list',
    {
      title: 'List Instagram accounts',
      description:
        'Lists the connected Facebook Pages and the Instagram professional account linked to each (instagramBusinessAccountId). Use it to pick igAccountId.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const accounts = listIgAccounts(ctx.db, wsId);
      if (accounts.length === 0) {
        throw new ToolError('not_connected', 'No Instagram account is connected to this workspace.', { connectLink: connectLink(ctx, wsId) });
      }
      return ok({
        pages: accounts.map((x) => ({
          pageId: x.pageId,
          pageName: x.pageName,
          instagramBusinessAccountId: x.igUserId,
          instagramUsername: x.username,
          instagramName: x.name,
          followersCount: x.followersCount,
          mediaCount: x.mediaCount,
          profileUpdatedAt: new Date(x.updatedAt).toISOString(),
        })),
      });
    },
  );

  tool(
    'meta_ig_list_media',
    {
      title: 'List Instagram posts',
      description:
        'Recent posts (newest first): id, caption, mediaType (IMAGE / VIDEO / CAROUSEL_ALBUM), mediaProductType (FEED / REELS), permalink, timestamp, commentsCount, likeCount, durationSec (reel length when Instagram exposes it). No views: use meta_ig_media_insights. Stories are not listed. mediaUrl (downloadable MP4 for your reels; can be null) and thumbnailUrl are long signed links: pass includeMediaUrl: false for compact rows.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        rowLimit: z.number().int().min(1).max(500).optional().describe('Posts to return (default 25, max 500).'),
        since: z.string().optional().describe('Only posts at/after this date (YYYY-MM-DD or ISO 8601).'),
        until: z.string().optional().describe('Only posts before this date (YYYY-MM-DD or ISO 8601).'),
        includeMediaUrl: z.boolean().optional().describe('Include mediaUrl and thumbnailUrl (default true).'),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const acc = accountFor(wsId, a.igAccountId);
      const rows = await withAccount(acc, (t) =>
        listMedia(ctx.graph, t, acc.igUserId, {
          limit: a.rowLimit ?? 25,
          since: a.since,
          until: a.until,
          includeMediaUrl: a.includeMediaUrl !== false,
        }),
      );
      for (const r of rows) ctx.productTypes.set(r.id, r.mediaProductType, r.mediaType);
      return ok({ igAccountId: acc.igUserId, username: acc.username, count: rows.length, media: rows });
    },
  );

  tool(
    'meta_ig_media_insights',
    {
      title: 'Post insights',
      description:
        'Per-post metrics for up to 25 post ids. Metrics a post type does not support are skipped for that post (listed in skippedMetrics) instead of failing the batch; one bad id is reported in errors without failing the others. Defaults: feed posts views, reach, likes, comments, shares, saved, total_interactions, profile_visits, follows; reels views, reach, likes, comments, shares, saved, total_interactions, ig_reels_avg_watch_time (milliseconds), reels_skip_rate (percent). Avoid crossposted_views/facebook_views unless the reel was shared to Facebook.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        mediaIds: z.array(numericId('mediaId')).min(1).max(25),
        metrics: z.array(z.string().regex(/^[a-z_]+$/)).max(15).optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const acc = accountFor(wsId, a.igAccountId);
      const out = await withAccount(acc, (t) => mediaInsights(ctx.graph, t, [...new Set(a.mediaIds)], a.metrics, ctx.productTypes));
      return ok({
        igAccountId: acc.igUserId,
        units: { ig_reels_avg_watch_time: 'milliseconds', ig_reels_video_view_total_time: 'milliseconds', reels_skip_rate: 'percent' },
        ...out,
      });
    },
  );

  tool(
    'meta_ig_account_insights',
    {
      title: 'Account insights',
      description:
        'Account-level insights between startDate and endDate (YYYY-MM-DD; endDate is EXCLUSIVE: for a window ending on day D pass D+1). metricType "time_series" returns daily values (windows over 30 days are split and joined automatically); "total_value" returns one total, with breakdown if given. follower_count = daily NEW follows and exists only for accounts with 100+ followers. Every call also returns profile.followersCount (total followers now). Metrics that Meta rejects are listed in errors; the others still return.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        startDate: dateArg('startDate').optional(),
        endDate: dateArg('endDate').optional(),
        metrics: z.array(z.string().regex(/^[a-z_]+$/)).min(1).max(15).optional().describe('Default ["reach"].'),
        metricType: z.enum(['time_series', 'total_value']).optional().describe('Default "time_series".'),
        period: z.enum(['day', 'lifetime']).optional().describe('Default "day"; demographics use "lifetime".'),
        breakdown: z.string().regex(/^[a-z_,]+$/).optional().describe('e.g. media_product_type, follow_type, age, city, country, gender.'),
        timeframe: z.enum(['this_week', 'this_month']).optional().describe('Demographic metrics only; overrides dates.'),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const acc = accountFor(wsId, a.igAccountId);
      if ((a.startDate && !a.endDate) || (!a.startDate && a.endDate)) {
        throw new ToolError('invalid_argument', 'Pass both startDate and endDate, or neither (Meta then uses the last day).');
      }
      if (a.startDate && a.endDate && a.endDate <= a.startDate) {
        throw new ToolError('invalid_argument', 'endDate must be after startDate (endDate is exclusive).');
      }
      const metrics = a.metrics ?? ['reach'];
      const metricType = a.metricType ?? 'time_series';
      const [data, profile] = await withAccount(acc, (t) =>
        Promise.all([
          accountInsights(ctx.graph, t, acc.igUserId, {
            metrics,
            metricType,
            period: a.period ?? 'day',
            startDate: a.startDate,
            endDate: a.endDate,
            breakdown: a.breakdown,
            timeframe: a.timeframe,
          }),
          getProfile(ctx.graph, t, acc.igUserId),
        ]),
      );
      updateIgProfile(ctx.db, wsId, acc.igUserId, {
        username: profile.username ?? undefined,
        name: profile.name ?? undefined,
        followersCount: profile.followersCount,
        mediaCount: profile.mediaCount,
        profilePictureUrl: profile.profilePictureUrl,
      });
      const res: Record<string, unknown> = {
        igAccountId: acc.igUserId,
        startDate: a.startDate ?? null,
        endDate: a.endDate ?? null,
        endDateExclusive: true,
        metricType,
        profile: { username: profile.username, followersCount: profile.followersCount, mediaCount: profile.mediaCount },
      };
      if (metricType === 'time_series') res['series'] = data.series;
      if (Object.keys(data.totals).length > 0 || metricType === 'total_value') res['totals'] = data.totals;
      if (Object.keys(data.errors).length > 0) res['errors'] = data.errors;
      return ok(res);
    },
  );

  tool(
    'meta_ig_list_comments',
    {
      title: 'List comments',
      description:
        'Comments on one post, newest first, with replies: id, text (can be null: skip those), username, timestamp, likeCount, hidden. repliesTruncated: true marks a comment with more replies than listed. Only call for posts with commentsCount > 0.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        mediaId: numericId('mediaId'),
        rowLimit: z.number().int().min(1).max(500).optional().describe('Top-level comments to return (default 50).'),
        includeReplies: z.boolean().optional().describe('Default true.'),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const acc = accountFor(wsId, a.igAccountId);
      const comments = await withAccount(acc, (t) =>
        listComments(ctx.graph, t, a.mediaId, a.rowLimit ?? 50, a.includeReplies !== false),
      );
      return ok({ igAccountId: acc.igUserId, mediaId: a.mediaId, count: comments.length, comments });
    },
  );

  tool(
    'meta_ig_business_discovery',
    {
      title: 'Look up another account',
      description:
        "Public profile numbers and recent posts (caption, likeCount, commentsCount, viewCount when Meta includes it) of another Instagram business or creator account, by username. Personal accounts and age-restricted accounts return nothing. For comparison only; never copy their wording.",
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        username: z.string().min(1).max(31),
        rowLimit: z.number().int().min(1).max(50).optional().describe('Recent posts to return (default 12).'),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const acc = accountFor(wsId, a.igAccountId);
      const r = await withAccount(acc, (t) => businessDiscovery(ctx.graph, t, acc.igUserId, a.username, a.rowLimit ?? 12));
      return ok({ account: r });
    },
  );

  // ---------------- Instagram: write (confirm required) ----------------

  tool(
    'meta_ig_reply_comment',
    {
      title: 'Reply to a comment',
      description:
        'Posts a PUBLIC reply under a top-level comment on your own post. Show the exact reply to the user first; requires confirm: true. Hidden comments cannot be replied to.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        commentId: numericId('commentId'),
        message: z.string().min(1).max(2200),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const acc = accountFor(wsId, a.igAccountId);
      requireConfirm(a.confirm, 'Replying to a comment');
      const replyId = await withAccount(acc, (t) => replyToComment(ctx.graph, t, a.commentId, a.message));
      ctx.db.audit(wsId, caller.userId, 'ig.reply', { igAccountId: acc.igUserId, commentId: a.commentId, replyId });
      return ok({ replied: true, replyId, commentId: a.commentId });
    },
  );

  tool(
    'meta_ig_set_comment_hidden',
    {
      title: 'Hide or unhide a comment',
      description: 'Hides (or unhides) a comment on your own post. Only with the owner\'s explicit yes; requires confirm: true.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        commentId: numericId('commentId'),
        hidden: z.boolean(),
        confirm: confirmArg,
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const acc = accountFor(wsId, a.igAccountId);
      requireConfirm(a.confirm, a.hidden ? 'Hiding a comment' : 'Unhiding a comment');
      const success = await withAccount(acc, (t) => setCommentHidden(ctx.graph, t, a.commentId, a.hidden));
      ctx.db.audit(wsId, caller.userId, 'ig.hide_comment', { igAccountId: acc.igUserId, commentId: a.commentId, hidden: a.hidden });
      return ok({ commentId: a.commentId, hidden: a.hidden, success });
    },
  );

  const publishResult = (plan: Plan): CallToolResult => {
    const published = plan.results.filter((r) => r.status === 'published');
    const first = published[0];
    const payload = {
      jobId: plan.id,
      status: plan.status,
      published: plan.status === 'published',
      mediaId: first?.mediaId ?? null,
      permalink: first?.permalink ?? null,
      results: plan.results,
      ...(plan.error ? { error: plan.error } : {}),
    };
    if (plan.status === 'failed') {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'publish_failed', message: plan.error, ...payload }) }],
      };
    }
    return ok(payload);
  };

  const publishNow = async (wsId: string, raw: { op: string; args: Record<string, unknown> }, summary: string) => {
    const step = validateStep(ctx, wsId, { id: 'step-1', ...raw }, 0);
    const plan = plans.createDirect({ workspaceId: wsId, userId: caller.userId, clientId: caller.clientId, step, summary });
    const runP = executor.run(plan.id);
    if (!runP) throw new ToolError('internal_error', 'Could not start publishing.');
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ctx.cfg.publishWaitSeconds * 1000);
    });
    const done = await Promise.race([runP, timeout]);
    if (timer) clearTimeout(timer);
    if (done === 'timeout') {
      return ok({
        jobId: plan.id,
        status: 'publishing',
        published: false,
        message: 'Instagram is still processing the media. Call tern_publish_status with this jobId in a minute; do not publish again.',
      });
    }
    return publishResult(done);
  };

  tool(
    'meta_ig_publish_image',
    {
      title: 'Publish an image post now',
      description:
        'Publishes a single-image feed post immediately. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Give a media library mediaId (JPEG, aspect 4:5 to 1.91:1) or a public https imageUrl. Requires confirm: true after the user approved the exact image and caption. Returns permalink.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        mediaId: z.string().optional(),
        imageUrl: z.string().optional(),
        caption: z.string().max(20000).optional(),
        altText: z.string().max(1000).optional(),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      requirePublisher(wsId);
      requireConfirm(a.confirm, 'Publishing a post');
      const args: Record<string, unknown> = { igAccountId: a.igAccountId, mediaId: a.mediaId, imageUrl: a.imageUrl, caption: a.caption, altText: a.altText };
      for (const k of Object.keys(args)) if (args[k] === undefined) delete args[k];
      return publishNow(wsId, { op: 'ig_publish_image', args }, 'Image post (published from chat)');
    },
  );

  tool(
    'meta_ig_publish_carousel',
    {
      title: 'Publish a carousel now',
      description:
        'Publishes a carousel (2-20 items) immediately. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Give mediaIds from the media library (images and videos, in slide order) or public https imageUrls. The first image sets the crop for all slides. Requires confirm: true after the user approved the exact slides and caption.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        mediaIds: z.array(z.string()).min(2).max(20).optional(),
        imageUrls: z.array(z.string()).min(2).max(20).optional(),
        caption: z.string().max(20000).optional(),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      requirePublisher(wsId);
      requireConfirm(a.confirm, 'Publishing a carousel');
      const args: Record<string, unknown> = { igAccountId: a.igAccountId, mediaIds: a.mediaIds, imageUrls: a.imageUrls, caption: a.caption };
      for (const k of Object.keys(args)) if (args[k] === undefined) delete args[k];
      return publishNow(wsId, { op: 'ig_publish_carousel', args }, 'Carousel (published from chat)');
    },
  );

  tool(
    'meta_ig_publish_reel',
    {
      title: 'Publish a reel now',
      description:
        'Publishes a Reel immediately. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Made from a media library video (MP4/MOV, 3 s to 15 min, up to 300 MB). Optional cover: coverMediaId (image, 9:16) or thumbOffsetMs (a frame), not both; the cover can only be set now. shareToFeed defaults to true. Requires confirm: true. Video processing can take minutes: if the result says status "publishing", poll tern_publish_status.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        igAccountId: igAccountIdArg,
        mediaId: z.string(),
        caption: z.string().max(20000).optional(),
        coverMediaId: z.string().optional(),
        thumbOffsetMs: z.number().int().min(0).optional(),
        shareToFeed: z.boolean().optional(),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      requirePublisher(wsId);
      requireConfirm(a.confirm, 'Publishing a reel');
      const args: Record<string, unknown> = {
        igAccountId: a.igAccountId,
        mediaId: a.mediaId,
        caption: a.caption,
        coverMediaId: a.coverMediaId,
        thumbOffsetMs: a.thumbOffsetMs,
        shareToFeed: a.shareToFeed,
      };
      for (const k of Object.keys(args)) if (args[k] === undefined) delete args[k];
      return publishNow(wsId, { op: 'ig_publish_reel', args }, 'Reel (published from chat)');
    },
  );

  tool(
    'tern_publish_status',
    {
      title: 'Publish status',
      description: 'Status of a publish job (jobId from a meta_ig_publish_* call) or a scheduled plan (planId). Returns the permalink once published.',
      inputSchema: { workspaceId: workspaceIdArg, jobId: z.string().regex(/^plan_[A-Za-z0-9_-]+$/) },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const plan = plans.get(a.jobId, wsId);
      if (!plan) throw new ToolError('not_found', `No job ${a.jobId} in this workspace.`);
      return publishResult(plan);
    },
  );

  // ---------------- Media library ----------------

  tool(
    'media_create_upload',
    {
      title: 'Start a media upload',
      description:
        'Reserves a media library slot for your own file and returns where to PUT the bytes. Files up to 32 MB get one uploadUrl; larger files get multipart parts (PUT each exact byte range and keep each ETag). Then call media_complete. Types: image/jpeg, image/png, image/webp (converted to JPEG), video/mp4, video/quicktime. Limits: images 30 MB, videos 300 MB.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        filename: z.string().min(1).max(255),
        mimeType: z.string().min(3).max(100),
        byteSize: z.number().int().positive(),
        purposes: z.array(z.string().max(40)).max(5).optional().describe('e.g. ["publish"] or ["cover"].'),
      },
      annotations: LOCAL_WRITE,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const r = ctx.media.createUpload({
        workspaceId: wsId,
        userId: caller.userId,
        filename: a.filename,
        mimeType: a.mimeType,
        byteSize: a.byteSize,
        purposes: a.purposes ?? ['publish'],
      });
      return ok({ ...r });
    },
  );

  tool(
    'media_complete',
    {
      title: 'Finish a media upload',
      description:
        'Finishes an upload: checks size and file type, converts images to Instagram-ready JPEG (sRGB, max 1440 px wide, under 8 MB), and returns the ready mediaId. For multipart uploads pass parts [{partNumber, etag}].',
      inputSchema: {
        workspaceId: workspaceIdArg,
        mediaId: z.string().regex(/^med_[A-Za-z0-9_-]+$/),
        parts: z
          .array(z.object({ partNumber: z.number().int().min(1), etag: z.string().min(1).max(100) }))
          .max(100)
          .optional(),
      },
      annotations: LOCAL_WRITE,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const { record, warnings } = await ctx.media.complete(wsId, a.mediaId, a.parts);
      return ok({ media: mediaView(ctx.media, record, false), ...(warnings.length ? { warnings } : {}) });
    },
  );

  tool(
    'media_list',
    {
      title: 'List media library',
      description: 'Lists ready files in the workspace media library, newest first: mediaId, filename, kind, size, dimensions, createdAt.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        kind: z.enum(['image', 'video']).optional(),
        limit: z.number().int().min(1).max(200).optional().describe('Default 50.'),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const items = ctx.media.list(wsId, a.kind, a.limit ?? 50);
      return ok({ count: items.length, media: items.map((m) => mediaView(ctx.media, m, false)) });
    },
  );

  tool(
    'media_get',
    {
      title: 'Get a media item',
      description: 'Details of one media library item plus a short-lived (1 hour) signed url to view or download it.',
      inputSchema: { workspaceId: workspaceIdArg, mediaId: z.string().regex(/^med_[A-Za-z0-9_-]+$/) },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const rec = ctx.media.get(wsId, a.mediaId);
      if (!rec) throw new ToolError('not_found', `No media ${a.mediaId} in this workspace.`);
      return ok({ media: mediaView(ctx.media, rec, true) });
    },
  );

  // ---------------- Scheduling ----------------

  tool(
    'channel_submit_plan',
    {
      title: 'Schedule a post',
      description:
        'Schedules Instagram posts for publishAt. provider must be "meta_ig". Each step: {id, op, args} with op ig_publish_image (args: igAccountId, mediaId or imageUrl, caption, altText), ig_publish_carousel (igAccountId, mediaIds or imageUrls 2-20, caption) or ig_publish_reel (igAccountId, mediaId, caption, coverMediaId or thumbOffsetMs, shareToFeed). Images given by URL are copied into the media library now, so the owner approves exactly what goes out. publishAt: ISO 8601 with offset, or local time read in timeZone (IANA). Returns approveUrl: the post publishes only after a workspace owner approves there, unless the workspace auto-approves (then scheduled: true and no approveUrl). Say "scheduled" only when scheduled is true. Pass additional: true for every extra plan; otherwise the new plan REPLACES your previous plan that is still awaiting approval.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        provider: z.string(),
        steps: z
          .array(z.object({ id: z.string().max(64).optional(), op: z.string(), args: z.record(z.string(), z.unknown()) }))
          .min(1)
          .max(10),
        summary: z.string().max(500).optional(),
        publishAt: z.string(),
        timeZone: z.string(),
        additional: z.boolean().optional(),
      },
      annotations: LOCAL_WRITE,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const { plan, replacedPlanId } = await plans.submit({
        workspaceId: wsId,
        userId: caller.userId,
        clientId: caller.clientId,
        provider: a.provider,
        steps: a.steps,
        summary: a.summary,
        publishAt: a.publishAt,
        timeZone: a.timeZone,
        additional: a.additional === true,
      });
      const view = planView(ctx, plan);
      return ok({
        ...view,
        ...(replacedPlanId ? { replacedPlanId } : {}),
        message: plan.status === 'approved'
          ? 'Scheduled (this workspace auto-approves).'
          : 'Waiting for approval: it publishes at publishAt only after an owner approves at approveUrl.',
      });
    },
  );

  tool(
    'tern_schedule_list',
    {
      title: 'List scheduled posts',
      description:
        'Lists plans: status "upcoming" (awaiting approval, scheduled, publishing), "past" (published, failed, rejected, canceled, superseded) or "all". Upcoming starts with the next post; past and all start with the newest. Includes posts published directly from chat. from/to filter by publish time (YYYY-MM-DD or ISO), read in timeZone; a date in "to" includes that whole day. hasMore: true means the limit cut the list: narrow from/to or raise limit. An error on a plan awaiting approval says why it needs approval again.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        status: z.enum(['upcoming', 'past', 'all']).optional().describe('Default "upcoming".'),
        from: z.string().optional(),
        to: z.string().optional(),
        timeZone: z.string().optional().describe('IANA zone for from/to and for displayed times. Default: each plan\'s own zone.'),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const wsId = workspaceFor(a.workspaceId);
      const tz = a.timeZone ?? 'UTC';
      if (!isValidTimeZone(tz)) throw new ToolError('invalid_time_zone', `Unknown IANA time zone: ${tz}`);
      const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
      const from = a.from === undefined ? undefined : parseDateTimeInZone(isDate(a.from) ? `${a.from}T00:00` : a.from, tz);
      const to = a.to === undefined ? undefined : isDate(a.to) ? endOfDayInZone(a.to, tz) : parseDateTimeInZone(a.to, tz);
      const limit = a.limit ?? 50;
      const found = plans.list(wsId, { status: a.status ?? 'upcoming', from, to, limit: limit + 1 });
      const list = found.slice(0, limit);
      return ok({
        count: list.length,
        hasMore: found.length > limit,
        plans: list.map((p) => {
          const v = planView(ctx, p);
          if (a.timeZone) v['publishAtLocal'] = formatInZone(p.publishAt, a.timeZone);
          return v;
        }),
      });
    },
  );

  const change = async (wsId: string, planId: string, kind: 'cancel' | 'move', publishAt?: string, timeZone?: string) => {
    const r = plans.requestChange({ workspaceId: wsId, userId: caller.userId, planId, kind, publishAt, timeZone });
    if (r.applied) {
      return ok({ applied: true, plan: planView(ctx, r.plan), message: kind === 'cancel' ? 'Canceled.' : 'Moved.' });
    }
    return ok({
      applied: false,
      status: 'awaiting_confirmation',
      changeId: r.changeId,
      confirmUrl: r.confirmUrl,
      plan: planView(ctx, r.plan),
      message: `Proposed. The post stays as scheduled until an owner confirms at confirmUrl; do not say it was ${kind === 'cancel' ? 'canceled' : 'moved'} before that.`,
    });
  };

  tool(
    'tern_schedule_cancel',
    {
      title: 'Cancel a scheduled post',
      description:
        'Cancels a plan. A plan still awaiting approval is canceled at once; an approved (scheduled) one returns confirmUrl and stays scheduled until an owner confirms. Needs the user\'s yes first.',
      inputSchema: { workspaceId: workspaceIdArg, planId: z.string().regex(/^plan_[A-Za-z0-9_-]+$/) },
      annotations: LOCAL_WRITE,
    },
    async (a) => change(workspaceFor(a.workspaceId), a.planId, 'cancel'),
  );

  tool(
    'tern_schedule_move',
    {
      title: 'Move a scheduled post',
      description:
        'Moves a plan to a new publishAt (ISO with offset, or local time in timeZone). A plan awaiting approval moves at once; an approved one returns confirmUrl and keeps its old time until an owner confirms. Needs the user\'s yes first.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        planId: z.string().regex(/^plan_[A-Za-z0-9_-]+$/),
        publishAt: z.string(),
        timeZone: z.string().optional(),
      },
      annotations: LOCAL_WRITE,
    },
    async (a) => change(workspaceFor(a.workspaceId), a.planId, 'move', a.publishAt, a.timeZone),
  );

}

export function createMcpServer(deps: ToolDeps, caller: Caller): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: 'Tern (Instagram)',
      icons: [{ src: `${deps.ctx.cfg.publicBaseUrl}/icon.png`, mimeType: 'image/png', sizes: ['512x512'] }],
    },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  registerTools(server, deps, caller);
  return server;
}

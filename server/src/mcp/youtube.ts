import { z } from 'zod';
import { OP_ARGS } from '../networks/ops.js';
import { listChannels } from '../networks/store.js';
import {
  channelProfile,
  recentVideos,
  replyToVideoComment,
  report,
  setVideoCommentHidden,
  topVideos,
  videoComments,
  type ReportQuery,
} from '../networks/youtube.js';
import { READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg, type Kit } from './kit.js';
import { ToolError, ok } from './util.js';

const channelIdArg = z.string().regex(/^UC[A-Za-z0-9_-]+$/).optional().describe('Channel id from youtube_list_channels. Optional when the workspace has exactly one.');
const commentIdArg = z.string().regex(/^[A-Za-z0-9_.-]+$/, 'must be a comment id from youtube_list_comments');
const names = z.array(z.string().regex(/^[A-Za-z]+$/));
const period = { startDate: dateArg('startDate'), endDate: dateArg('endDate').describe('Included. YouTube is about 2-3 days behind.') };

export function registerYouTubeTools({ ctx, tool, workspaceFor, channelFor, requireConfirm, publishNow, audit }: Kit): void {
  const youtubeFor = (a: { workspaceId?: string; channelId?: string }) => channelFor(a.workspaceId, 'youtube', a.channelId);
  const base = { workspaceId: workspaceIdArg, channelId: channelIdArg };

  /** A ready-made report. */
  const reportTool = (name: string, title: string, description: string, query: Omit<ReportQuery, 'startDate' | 'endDate'>) =>
    tool(name, { title, description, inputSchema: { ...base, ...period }, annotations: READ }, async (a) => {
      const channel = youtubeFor(a);
      const rows = await report(ctx, channel, { startDate: checked(a).startDate, endDate: a.endDate, ...query });
      return ok({ channelId: channel.id, startDate: a.startDate, endDate: a.endDate, count: rows.length, rows });
    });
  const checked = <T extends { startDate: string; endDate: string }>(a: T): T => {
    if (a.endDate < a.startDate) throw new ToolError('invalid_argument', 'endDate must not be before startDate (both are included).');
    return a;
  };

  tool(
    'youtube_list_channels',
    {
      title: 'List YouTube channels',
      description: 'Connected YouTube channels with their current subscriberCount (rounded by YouTube; null when hidden), viewCount and videoCount.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const channels = [];
      for (const c of listChannels(ctx.db, workspaceFor(a.workspaceId), 'youtube')) {
        const row = { channelId: c.id, title: c.name, handle: c.handle, url: c.url };
        try {
          channels.push({ ...row, ...(await channelProfile(ctx, c)) });
        } catch (err) {
          channels.push({ ...row, subscriberCount: c.followers, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (channels.length === 0) youtubeFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ channels });
    },
  );

  tool(
    'youtube_list_recent_videos',
    {
      title: 'List recent YouTube videos',
      description:
        "The channel's uploads, newest first: videoId, title, publishedAt, durationSec, privacyStatus, views, likes, comments, url. YouTube doesn't mark Shorts; videos up to 180 seconds may be one.",
      inputSchema: { ...base, rowLimit: rowLimitArg(200, 25) },
      annotations: READ,
    },
    async (a) => {
      const channel = youtubeFor(a);
      const videos = await recentVideos(ctx, channel, a.rowLimit ?? 25);
      return ok({ channelId: channel.id, count: videos.length, videos });
    },
  );

  tool(
    'youtube_top_videos',
    {
      title: 'Top YouTube videos',
      description:
        'Videos with the most views between startDate and endDate (both included): title, durationSec, views, estimatedMinutesWatched, averageViewDuration (seconds), averageViewPercentage, subscribersGained, likes, comments, shares.',
      inputSchema: { ...base, ...period, rowLimit: rowLimitArg(200, 25) },
      annotations: READ,
    },
    async (a) => {
      const channel = youtubeFor(a);
      const videos = await topVideos(ctx, channel, { startDate: checked(a).startDate, endDate: a.endDate, rowLimit: a.rowLimit ?? 25 });
      return ok({ channelId: channel.id, startDate: a.startDate, endDate: a.endDate, count: videos.length, videos });
    },
  );

  tool(
    'youtube_channel_analytics',
    {
      title: 'YouTube Analytics report',
      description:
        'Any YouTube Analytics report for the channel between startDate and endDate (both included). dimensions: e.g. ["day"], ["video"] (needs sort and rowLimit, max 200), ["insightTrafficSourceDetail"] (needs filters insightTrafficSourceType==YT_SEARCH, sort and rowLimit, max 25), ["creatorContentType"]. metrics: views, estimatedMinutesWatched, averageViewDuration (seconds), averageViewPercentage, subscribersGained, subscribersLost, likes, comments, shares. filters: "video==ID" or several joined with ";". sort: "-views". Without dimensions you get one row of totals.',
      inputSchema: {
        ...base,
        ...period,
        metrics: names.min(1).max(15),
        dimensions: names.max(4).optional(),
        filters: z.string().max(2000).optional(),
        sort: z.string().regex(/^-?[A-Za-z]+(,-?[A-Za-z]+)*$/).optional(),
        rowLimit: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const channel = youtubeFor(a);
      const rows = await report(ctx, channel, checked(a));
      return ok({ channelId: channel.id, startDate: a.startDate, endDate: a.endDate, count: rows.length, rows });
    },
  );

  reportTool(
    'youtube_traffic_sources',
    'YouTube traffic sources',
    'Where views came from between startDate and endDate (both included): insightTrafficSourceType (YT_SEARCH, SHORTS, SUBSCRIBER, RELATED_VIDEO, EXT_URL ...), views, estimatedMinutesWatched.',
    { dimensions: ['insightTrafficSourceType'], metrics: ['views', 'estimatedMinutesWatched'], sort: '-views' },
  );
  reportTool(
    'youtube_demographics',
    'YouTube viewers by age and gender',
    'Share of signed-in viewers per ageGroup and gender (viewerPercentage) between startDate and endDate (both included). Empty for channels with few views.',
    { dimensions: ['ageGroup', 'gender'], metrics: ['viewerPercentage'] },
  );
  reportTool(
    'youtube_geo_countries',
    'YouTube viewers by country',
    'views, estimatedMinutesWatched and averageViewDuration (seconds) per country between startDate and endDate (both included).',
    { dimensions: ['country'], metrics: ['views', 'estimatedMinutesWatched', 'averageViewDuration'], sort: '-views' },
  );

  reportTool(
    'youtube_daily_overview',
    'YouTube numbers per day',
    'One row per day between startDate and endDate (both included): views, estimatedMinutesWatched, averageViewDuration (seconds), subscribersGained, subscribersLost, likes, comments, shares.',
    {
      dimensions: ['day'],
      metrics: ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'subscribersGained', 'subscribersLost', 'likes', 'comments', 'shares'],
      sort: 'day',
    },
  );
  reportTool(
    'youtube_devices',
    'YouTube viewers by device',
    'views and estimatedMinutesWatched per deviceType (MOBILE, DESKTOP, TV, TABLET ...) between startDate and endDate (both included).',
    { dimensions: ['deviceType'], metrics: ['views', 'estimatedMinutesWatched'], sort: '-views' },
  );
  reportTool(
    'youtube_playback_locations',
    'Where YouTube videos were played',
    'views and estimatedMinutesWatched per insightPlaybackLocationType (WATCH, SHORTS_FEED, EMBEDDED, CHANNEL ...) between startDate and endDate (both included).',
    { dimensions: ['insightPlaybackLocationType'], metrics: ['views', 'estimatedMinutesWatched'], sort: '-views' },
  );
  reportTool(
    'youtube_subscriber_status',
    'YouTube views by subscribers and others',
    'views, estimatedMinutesWatched, averageViewDuration (seconds) and averageViewPercentage per subscribedStatus (SUBSCRIBED, UNSUBSCRIBED) between startDate and endDate (both included).',
    { dimensions: ['subscribedStatus'], metrics: ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage'] },
  );

  tool(
    'youtube_list_comments',
    {
      title: 'List YouTube comments',
      description:
        'Comments on one video (videoId) or on the whole channel, newest first, each with a few of its replies: id, text, authorName, byChannel, publishedAt, likeCount, canReply. heldForReview: true lists the ones waiting for review instead.',
      inputSchema: {
        ...base,
        videoId: z.string().regex(/^[A-Za-z0-9_-]{6,20}$/).optional(),
        rowLimit: rowLimitArg(500, 50),
        heldForReview: z.boolean().optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const channel = youtubeFor(a);
      const comments = await videoComments(ctx, channel, { videoId: a.videoId, limit: a.rowLimit ?? 50, held: a.heldForReview === true });
      return ok({ channelId: channel.id, count: comments.length, comments });
    },
  );

  tool(
    'youtube_reply_comment',
    {
      title: 'Reply to a YouTube comment',
      description: 'Posts a PUBLIC reply as the channel. Show the exact reply to the user first; requires confirm: true.',
      inputSchema: { ...base, commentId: commentIdArg, text: z.string().min(1).max(10_000), confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => {
      const channel = youtubeFor(a);
      requireConfirm(a.confirm, 'Replying to a comment');
      const replyId = await replyToVideoComment(ctx, channel, a.commentId, a.text);
      audit(channel, 'reply', { commentId: a.commentId, replyId });
      return ok({ replied: true, replyId, commentId: a.commentId });
    },
  );

  tool(
    'youtube_set_comment_hidden',
    {
      title: 'Hide or unhide a YouTube comment',
      description:
        'hidden: true moves a comment on your video to "held for review", so nobody sees it; hidden: false publishes it again. Only with the owner\'s explicit yes; requires confirm: true.',
      inputSchema: { ...base, commentId: commentIdArg, hidden: z.boolean(), confirm: confirmArg },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const channel = youtubeFor(a);
      requireConfirm(a.confirm, a.hidden ? 'Hiding a comment' : 'Unhiding a comment');
      await setVideoCommentHidden(ctx, channel, a.commentId, a.hidden);
      audit(channel, 'hide_comment', { commentId: a.commentId, hidden: a.hidden });
      return ok({ commentId: a.commentId, hidden: a.hidden, success: true });
    },
  );

  tool(
    'youtube_upload_video',
    {
      title: 'Publish a YouTube video now',
      description:
        'Uploads a media library video to YouTube and publishes it immediately (or as unlisted or private). A vertical or square video of up to 3 minutes becomes a Short. madeForKids is required by law: ask the user. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Requires confirm: true after the user approved title, description and settings. If the result says status "publishing", poll tern_publish_status.',
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.youtube_upload_video.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('youtube', 'youtube_upload_video', a, 'a YouTube video'),
  );
}

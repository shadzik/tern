import { z } from 'zod';
import {
  DEFAULT_PAGE_METRICS,
  DEFAULT_POST_METRICS,
  deleteOnPage,
  editPagePost,
  pageComments,
  pageInsights,
  pagePosts,
  pageProfile,
  postInsights,
  replyToPageComment,
  setPageCommentHidden,
} from '../networks/facebook.js';
import { OP_ARGS } from '../networks/ops.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg, type Kit } from './kit.js';
import { ToolError, ok } from './util.js';

const pageIdArg = z.string().regex(/^\d+$/).optional().describe('Facebook Page id from meta_page_list. Optional when the workspace has exactly one.');
const postIdArg = z.string().regex(/^\d+(_\d+)?$/, 'must be a post id from meta_page_posts');
const commentIdArg = z.string().regex(/^\d+(_\d+)*$/, 'must be a comment id from meta_page_list_comments');
const metricsArg = z.array(z.string().regex(/^[a-z_]+$/)).min(1).max(15).optional();

export function registerFacebookTools({ ctx, tool, channelFor, requireOwner, requirePublisher, requireConfirm, publishNow, eachFrame, audit }: Kit): void {
  const pageFor = (a: { workspaceId?: string; pageId?: string }) => channelFor(a.workspaceId, 'meta_pages', a.pageId);

  tool(
    'meta_page_posts',
    {
      title: 'List Facebook Page posts',
      description:
        "The Page's own published posts, newest first: id, message, createdTime, permalink, type, link, reactionsCount, commentsCount, sharesCount. Views and reach: meta_page_post_insights. Facebook returns at most about 600 posts per year.",
      inputSchema: {
        workspaceId: workspaceIdArg,
        pageId: pageIdArg,
        rowLimit: rowLimitArg(100, 25),
        since: z.string().optional().describe('Only posts at/after this date (YYYY-MM-DD or ISO 8601).'),
        until: z.string().optional().describe('Only posts before this date (YYYY-MM-DD or ISO 8601).'),
      },
      annotations: READ,
    },
    async (a) => {
      const page = pageFor(a);
      const posts = await pagePosts(ctx, page, { limit: a.rowLimit ?? 25, since: a.since, until: a.until });
      return ok({ pageId: page.id, pageName: page.name, count: posts.length, posts });
    },
  );

  tool(
    'meta_page_post_insights',
    {
      title: 'Facebook post insights',
      description:
        `Lifetime numbers for up to 25 posts of one Page. Default metrics: ${DEFAULT_POST_METRICS.join(', ')} (post_media_view is what Facebook calls "views"). Videos also have post_video_views and post_video_avg_time_watched (milliseconds). Metrics a post doesn't have are listed in skippedMetrics; a post that fails is listed in errors without failing the others.`,
      inputSchema: { workspaceId: workspaceIdArg, pageId: pageIdArg, postIds: z.array(postIdArg).min(1).max(25), metrics: metricsArg },
      annotations: READ,
    },
    async (a) => {
      const page = pageFor(a);
      return ok({ pageId: page.id, ...(await postInsights(ctx, page, [...new Set(a.postIds)], a.metrics ?? DEFAULT_POST_METRICS)) });
    },
  );

  tool(
    'meta_page_insights',
    {
      title: 'Facebook Page insights',
      description:
        `Daily numbers of a Page between startDate and endDate (YYYY-MM-DD; endDate is EXCLUSIVE). series has one row per day ({date, value}); kpis has the current followers and the sums for the window. Default metrics: ${DEFAULT_PAGE_METRICS.join(', ')}. Others: page_daily_unfollows_unique, page_views_total, page_video_views, page_actions_post_reactions_total. "_unique" metrics count people per day and can't be added up. Facebook needs a Page with 100+ likes for these. Metrics it rejects are listed in errors.`,
      inputSchema: {
        workspaceId: workspaceIdArg,
        pageId: pageIdArg,
        startDate: dateArg('startDate'),
        endDate: dateArg('endDate'),
        metrics: metricsArg,
      },
      annotations: READ,
    },
    async (a) => {
      if (a.endDate <= a.startDate) throw new ToolError('invalid_argument', 'endDate must be after startDate (endDate is exclusive).');
      const page = pageFor(a);
      const [{ series, errors }, profile] = await Promise.all([
        pageInsights(ctx, page, { startDate: a.startDate, endDate: a.endDate, metrics: a.metrics ?? DEFAULT_PAGE_METRICS }),
        pageProfile(ctx, page),
      ]);
      const sum = (metric: string) =>
        series[metric] && !/_unique$/.test(metric) ? series[metric].reduce((n, r) => n + (typeof r.value === 'number' ? r.value : 0), 0) : undefined;
      const kpis: Record<string, unknown> = { followers: profile.followersCount };
      for (const metric of Object.keys(series)) if (sum(metric) !== undefined) kpis[metric] = sum(metric);
      return ok({
        pageId: page.id,
        startDate: a.startDate,
        endDate: a.endDate,
        endDateExclusive: true,
        kpis,
        series,
        ...(Object.keys(errors).length > 0 ? { errors } : {}),
      });
    },
  );

  tool(
    'meta_page_list_comments',
    {
      title: 'List Facebook comments',
      description:
        'Comments on one Page post, newest first, with their replies: id, text, authorName (often null, Facebook hides it), byPage (written by the Page itself), createdTime, likeCount, hidden. repliesTruncated: true marks a comment with more replies than listed.',
      inputSchema: { workspaceId: workspaceIdArg, pageId: pageIdArg, postId: postIdArg, rowLimit: rowLimitArg(500, 50) },
      annotations: READ,
    },
    async (a) => {
      const page = pageFor(a);
      const comments = await pageComments(ctx, page, a.postId, a.rowLimit ?? 50);
      return ok({ pageId: page.id, postId: a.postId, count: comments.length, comments });
    },
  );

  tool(
    'meta_page_reply_comment',
    {
      title: 'Reply to a Facebook comment',
      description: 'Posts a PUBLIC reply as the Page. Show the exact reply to the user first; requires confirm: true.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        pageId: pageIdArg,
        commentId: commentIdArg,
        message: z.string().min(1).max(8000),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const page = pageFor(a);
      requireConfirm(a.confirm, 'Replying to a comment');
      const replyId = await replyToPageComment(ctx, page, a.commentId, a.message);
      audit(page, 'reply', { commentId: a.commentId, replyId });
      return ok({ replied: true, replyId, commentId: a.commentId });
    },
  );

  tool(
    'meta_page_set_comment_hidden',
    {
      title: 'Hide or unhide a Facebook comment',
      description: "Hides (or unhides) a comment on the Page's own post. Only with the owner's explicit yes; requires confirm: true.",
      inputSchema: { workspaceId: workspaceIdArg, pageId: pageIdArg, commentId: commentIdArg, hidden: z.boolean(), confirm: confirmArg },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const page = pageFor(a);
      requireConfirm(a.confirm, a.hidden ? 'Hiding a comment' : 'Unhiding a comment');
      const success = await setPageCommentHidden(ctx, page, a.commentId, a.hidden);
      audit(page, 'hide_comment', { commentId: a.commentId, hidden: a.hidden });
      return ok({ commentId: a.commentId, hidden: a.hidden, success });
    },
  );

  tool(
    'meta_page_delete_comment',
    {
      title: 'Delete a Facebook comment',
      description:
        "Deletes a comment on the Page's own post, or a reply of the Page, FOR GOOD. Hiding (meta_page_set_comment_hidden) can be undone, so offer that first. Requires confirm: true after the user saw the comment.",
      inputSchema: { workspaceId: workspaceIdArg, pageId: pageIdArg, commentId: commentIdArg, confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const page = pageFor(a);
      requireConfirm(a.confirm, 'Deleting a comment', "can't be undone. Show the user the comment");
      const deleted = await deleteOnPage(ctx, page, a.commentId);
      audit(page, 'delete_comment', { commentId: a.commentId });
      return ok({ deleted, commentId: a.commentId });
    },
  );

  tool(
    'meta_page_update_post',
    {
      title: 'Edit a Facebook post',
      description:
        "Replaces the text of a post that is already on the Page. Photos, videos and link cards can't be changed. Owners only, unless the workspace auto-approves. Requires confirm: true after the user approved the exact new text.",
      inputSchema: { workspaceId: workspaceIdArg, pageId: pageIdArg, postId: postIdArg, message: z.string().min(1).max(63_206), confirm: confirmArg },
      annotations: { ...DESTRUCTIVE, idempotentHint: true },
    },
    async (a) => {
      const page = pageFor(a);
      requirePublisher(page.workspaceId);
      requireConfirm(a.confirm, 'Editing a post');
      const updated = await editPagePost(ctx, page, a.postId, a.message);
      audit(page, 'edit_post', { postId: a.postId });
      return ok({ updated, postId: a.postId });
    },
  );

  tool(
    'meta_page_delete_post',
    {
      title: 'Delete a Facebook post',
      description:
        'Deletes a post from the Page FOR GOOD, with its comments and numbers. Owners only. Requires confirm: true after the user saw which post it is (text and permalink).',
      inputSchema: { workspaceId: workspaceIdArg, pageId: pageIdArg, postId: postIdArg, confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const page = pageFor(a);
      requireOwner(page.workspaceId, 'Deleting a post');
      requireConfirm(a.confirm, 'Deleting a post', "can't be undone. Show the user which post it is");
      const deleted = await deleteOnPage(ctx, page, a.postId);
      audit(page, 'delete_post', { postId: a.postId });
      return ok({ deleted, postId: a.postId });
    },
  );

  tool(
    'meta_page_create_post',
    {
      title: 'Publish a Facebook post now',
      description:
        'Publishes a post on a Facebook Page immediately: text, text with a link card, or 1-10 photos from the media library (up to 4 MB each). Owners only, unless the workspace auto-approves (others: channel_submit_plan). Requires confirm: true after the user approved the exact post.',
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.page_create_post.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('meta_pages', 'page_create_post', a, 'a Facebook post'),
  );

  tool(
    'meta_page_publish_video',
    {
      title: 'Publish a Facebook reel or video now',
      description:
        'Publishes a media library video on a Facebook Page immediately, as a reel (default: 9:16, 3-90 s, at least 540x960) or, with format "video", as a normal video. The caption goes into description. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Requires confirm: true. If the result says status "publishing", poll tern_publish_status.',
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.page_publish_video.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('meta_pages', 'page_publish_video', a, a.format === 'video' ? 'a Facebook video' : 'a Facebook reel'),
  );

  tool(
    'meta_page_publish_story',
    {
      title: 'Publish Facebook stories now',
      description:
        'Publishes 1-10 stories on a Facebook Page immediately, one after another in the order of mediaIds. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Each is a photo (up to 4 MB), or a video of 3-60 s with at least 540x960, from the media library; 9:16 fills the screen. No caption, links or stickers: Facebook has none for this. Requires confirm: true after the user approved the exact frames. If the result says status "publishing", poll tern_publish_status. If a frame fails, the ones after it are not published.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        pageId: pageIdArg,
        mediaIds: z.array(z.string()).min(1).max(10).describe('In the order in which people see them.'),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => publishNow('meta_pages', 'page_publish_story', a, a.mediaIds.length > 1 ? `${a.mediaIds.length} Facebook stories` : 'a Facebook story', eachFrame),
  );
}

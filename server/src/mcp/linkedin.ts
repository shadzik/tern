import { z } from 'zod';
import { deleteLinkedInPost, isLinkedInUrn, linkedInComments, linkedInInsights, linkedInPosts, replyToLinkedInComment } from '../networks/linkedin.js';
import { OP_ARGS } from '../networks/ops.js';
import { listChannels } from '../networks/store.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg, type Kit } from './kit.js';
import { ToolError, ok } from './util.js';

const organizationIdArg = z.string().regex(/^\d+$/).optional().describe('Company Page id from linkedin_page_list. Optional when the workspace has exactly one.');
const urnArg = (what: string) => z.string().max(300).refine(isLinkedInUrn, `must be ${what}`);
const POST_RULES =
  'text up to 3,000 characters, plus a link card (link and linkTitle), 1-20 photos, or one MP4 video (3 s to 30 min, 75 KB to 500 MB). Owners only, unless the workspace auto-approves (others: channel_submit_plan). Requires confirm: true after the user approved the exact post.';

export function registerLinkedInPageTools({ ctx, tool, workspaceFor, channelFor, requireOwner, requireConfirm, publishNow, audit }: Kit): void {
  const pageFor = (a: { workspaceId?: string; organizationId?: string }) => channelFor(a.workspaceId, 'linkedin_pages', a.organizationId);
  const base = { workspaceId: workspaceIdArg, organizationId: organizationIdArg };

  tool(
    'linkedin_page_list',
    {
      title: 'List LinkedIn Pages',
      description: 'Connected LinkedIn company Pages: organizationId, name, vanityName, url. Followers and daily numbers: linkedin_page_insights.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const pages = listChannels(ctx.db, workspaceFor(a.workspaceId), 'linkedin_pages');
      if (pages.length === 0) pageFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ pages: pages.map((p) => ({ organizationId: p.id, name: p.name, vanityName: p.handle, url: p.url, role: p.data['role'] })) });
    },
  );

  tool(
    'linkedin_page_posts',
    {
      title: 'List LinkedIn Page posts',
      description: "The Page's posts, newest first: id, text, publishedAt, type, link, permalink. LinkedIn gives no numbers per post here; use linkedin_page_insights for daily totals.",
      inputSchema: { ...base, rowLimit: rowLimitArg(200, 25) },
      annotations: READ,
    },
    async (a) => {
      const page = pageFor(a);
      const posts = await linkedInPosts(ctx, page, a.rowLimit ?? 25);
      return ok({ organizationId: page.id, name: page.name, count: posts.length, posts });
    },
  );

  tool(
    'linkedin_page_insights',
    {
      title: 'LinkedIn Page insights',
      description:
        'One row per day between startDate and endDate (YYYY-MM-DD; endDate is EXCLUSIVE): impressions, uniqueImpressions, clicks, reactions, comments, shares, engagementRate, pageViews, organicFollowersGained, paidFollowersGained (follower gains are 2 days behind). kpis has the current total followers and the sums for the window. LinkedIn keeps 12 months and shows these only to Page administrators.',
      inputSchema: { ...base, startDate: dateArg('startDate'), endDate: dateArg('endDate') },
      annotations: READ,
    },
    async (a) => {
      if (a.endDate <= a.startDate) throw new ToolError('invalid_argument', 'endDate must be after startDate (endDate is exclusive).');
      const page = pageFor(a);
      const { followers, days } = await linkedInInsights(ctx, page, a);
      const kpis: Record<string, number | null> = { followers };
      for (const name of ['impressions', 'clicks', 'reactions', 'comments', 'shares', 'pageViews', 'organicFollowersGained', 'paidFollowersGained']) {
        const values = days.map((d) => (d as Record<string, unknown>)[name]).filter((v): v is number => typeof v === 'number');
        kpis[name] = values.length > 0 ? values.reduce((n, v) => n + v, 0) : null;
      }
      return ok({ organizationId: page.id, startDate: a.startDate, endDate: a.endDate, endDateExclusive: true, kpis, days });
    },
  );

  tool(
    'linkedin_page_list_comments',
    {
      title: 'List LinkedIn comments',
      description:
        'Comments on one Page post with their replies: id, text, actor (LinkedIn gives no names here), byPage, createdTime, likeCount. replies is null when LinkedIn does not say whether there are any: before answering such a comment, call this tool again with its id as postId to see them. Fails with linkedin_api_403 when the connection lacks the comment permission.',
      inputSchema: { ...base, postId: urnArg('a post id from linkedin_page_posts').describe('A post id, or a comment id to list its replies.'), rowLimit: rowLimitArg(100, 50) },
      annotations: READ,
    },
    async (a) => {
      const page = pageFor(a);
      const comments = await linkedInComments(ctx, page, a.postId, a.rowLimit ?? 50);
      return ok({ organizationId: page.id, postId: a.postId, count: comments.length, comments });
    },
  );

  tool(
    'linkedin_page_reply_comment',
    {
      title: 'Reply to a LinkedIn comment',
      description: 'Posts a PUBLIC reply as the company Page. Show the exact reply to the user first; requires confirm: true.',
      inputSchema: {
        ...base,
        commentId: urnArg('a comment id from linkedin_page_list_comments'),
        message: z.string().min(1).max(1250),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const page = pageFor(a);
      requireConfirm(a.confirm, 'Replying to a comment');
      const replyId = await replyToLinkedInComment(ctx, page, a.commentId, a.message);
      audit(page, 'reply', { commentId: a.commentId, replyId });
      return ok({ replied: true, replyId, commentId: a.commentId });
    },
  );

  tool(
    'linkedin_page_delete_post',
    {
      title: 'Delete a LinkedIn Page post',
      description:
        'Deletes a post of the company Page FOR GOOD, with its comments and numbers. Owners only. Requires confirm: true after the user saw which post it is (text and permalink).',
      inputSchema: {
        ...base,
        postId: z.string().max(300).regex(/^urn:li:(share|ugcPost):\d+$/, 'must be a post id from linkedin_page_posts'),
        confirm: confirmArg,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const page = pageFor(a);
      requireOwner(page.workspaceId, 'Deleting a post');
      requireConfirm(a.confirm, 'Deleting a post', "can't be undone. Show the user which post it is");
      await deleteLinkedInPost(ctx, page, a.postId);
      audit(page, 'delete_post', { postId: a.postId });
      return ok({ deleted: true, postId: a.postId });
    },
  );

  tool(
    'linkedin_page_create_post',
    {
      title: 'Publish on a LinkedIn Page now',
      description: `Publishes a post on a LinkedIn company Page immediately: ${POST_RULES}`,
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.linkedin_create_post.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('linkedin_pages', 'linkedin_create_post', a, 'a LinkedIn post'),
  );
}

export function registerLinkedInProfileTools({ tool, publishNow }: Kit): void {
  tool(
    'linkedin_profile_create_post',
    {
      title: 'Publish on a LinkedIn profile now',
      description: `Publishes a public post on a person's own LinkedIn profile immediately: ${POST_RULES} LinkedIn doesn't let apps read personal posts, comments or numbers back.`,
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.linkedin_profile_create_post.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('linkedin_profile', 'linkedin_profile_create_post', a, 'a LinkedIn post'),
  );
}

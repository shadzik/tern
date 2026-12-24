import { z } from 'zod';
import { OP_ARGS } from '../networks/ops.js';
import { listChannels } from '../networks/store.js';
import { THREADS_POST, threadsLength } from '../networks/threads-text.js';
import { deleteThreadsPost, setThreadsReplyHidden, threadsInsights, threadsPostInsights, threadsPosts, threadsProfile, threadsReplies, threadsReply } from '../networks/threads.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg, type Kit } from './kit.js';
import { ToolError, ok } from './util.js';

const threadsAccountIdArg = z.string().regex(/^\d+$/).optional().describe('Threads account id from threads_list_accounts. Optional when the workspace has exactly one.');
const postIdArg = (what = 'a post') => z.string().regex(/^\d+$/, `must be the numeric id of ${what}`);

export function registerThreadsTools({ ctx, tool, workspaceFor, channelFor, requireOwner, requireConfirm, publishNow, audit }: Kit): void {
  const base = { workspaceId: workspaceIdArg, threadsAccountId: threadsAccountIdArg };
  const accountFor = (a: { workspaceId?: string; threadsAccountId?: string }) => channelFor(a.workspaceId, 'threads', a.threadsAccountId);

  tool(
    'threads_list_accounts',
    {
      title: 'List Threads accounts',
      description: 'Connected Threads accounts: threadsAccountId, username, name, biography, verified and the current followersCount.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const accounts = [];
      for (const c of listChannels(ctx.db, workspaceFor(a.workspaceId), 'threads')) {
        const row = { threadsAccountId: c.id, username: c.handle, name: c.name, url: c.url };
        try {
          accounts.push({ ...row, ...(await threadsProfile(ctx, c)) });
        } catch (err) {
          accounts.push({ ...row, followersCount: c.followers, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (accounts.length === 0) accountFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ accounts });
    },
  );

  tool(
    'threads_list_posts',
    {
      title: 'List own Threads posts',
      description:
        "The account's own posts, newest first, without reposts: id, text, mediaType (TEXT_POST, IMAGE, VIDEO, CAROUSEL_ALBUM), createdTime, permalink, hasReplies, isQuote, topicTag, link. For their numbers pass the ids to threads_post_insights.",
      inputSchema: {
        ...base,
        rowLimit: rowLimitArg(200, 25),
        since: z.string().optional().describe('Only posts at/after this date (YYYY-MM-DD or ISO 8601).'),
        until: z.string().optional().describe('Only posts before this date (YYYY-MM-DD or ISO 8601).'),
      },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const posts = await threadsPosts(ctx, account, { limit: a.rowLimit ?? 25, since: a.since, until: a.until });
      return ok({ threadsAccountId: account.id, username: account.handle, count: posts.length, posts });
    },
  );

  tool(
    'threads_post_insights',
    {
      title: 'Numbers of Threads posts',
      description: 'Lifetime numbers of up to 25 own posts: views, likes, replies (with replies to replies), reposts, quotes, shares. A post that Threads refuses is listed in errors; the others still come back.',
      inputSchema: { ...base, postIds: z.array(postIdArg()).min(1).max(25) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      return ok({ threadsAccountId: account.id, ...(await threadsPostInsights(ctx, account, a.postIds)) });
    },
  );

  tool(
    'threads_account_insights',
    {
      title: 'Numbers of a Threads account',
      description:
        "The account's numbers from startDate to endDate (both included): totals (views, likes, replies, reposts, quotes, linkClicks), viewsByDay (endTime is Threads' own label for each day), clicksByLink, and followersCount as of now. Threads has no follower history, so save the count when you need a trend. Nothing exists from before 2024-04-13.",
      inputSchema: { ...base, startDate: dateArg('startDate'), endDate: dateArg('endDate') },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      return ok({ threadsAccountId: account.id, ...(await threadsInsights(ctx, account, a)) });
    },
  );

  tool(
    'threads_list_replies',
    {
      title: 'List replies to a Threads post',
      description:
        "Everything said under one of the account's own posts, newest first: id, text, authorUsername, createdTime, permalink, byMe, repliedTo (the reply it answers; null when it answers the post itself), answered (whether the account has replied to it; null when unknown), hideStatus. complete: false means that rowLimit cut the list off.",
      inputSchema: { ...base, postId: postIdArg(), rowLimit: rowLimitArg(200, 50) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const { replies, complete } = await threadsReplies(ctx, account, a.postId, a.rowLimit ?? 50);
      return ok({ threadsAccountId: account.id, postId: a.postId, count: replies.length, complete, replies });
    },
  );

  tool(
    'threads_reply_post',
    {
      title: 'Reply on Threads',
      description:
        "Posts a PUBLIC reply under one of the account's own posts: pass the id of the post, or of a reply from threads_list_replies. Threads doesn't let Tern answer in other people's conversations. Up to 500 characters. Show the exact reply to the user first; requires confirm: true.",
      inputSchema: { ...base, postId: postIdArg('a post or reply'), text: z.string().min(1).max(1000), confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      const length = threadsLength(a.text);
      if (length > THREADS_POST) throw new ToolError('text_too_long', `The reply counts as ${length} characters on Threads; ${THREADS_POST} are allowed.`);
      requireConfirm(a.confirm, 'Replying on Threads');
      const reply = await threadsReply(ctx, account, a.postId, a.text);
      audit(account, 'reply', { postId: a.postId, replyId: reply.replyId });
      return ok({ replied: true, postId: a.postId, ...reply });
    },
  );

  tool(
    'threads_set_reply_hidden',
    {
      title: 'Hide or unhide a reply on Threads',
      description:
        "Hides (or unhides) somebody's reply under one of the account's own posts, together with the replies to it. Only for replies to the post itself (repliedTo is null). Only with the owner's explicit yes; requires confirm: true.",
      inputSchema: { ...base, replyId: postIdArg('a reply'), hidden: z.boolean(), confirm: confirmArg },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const account = accountFor(a);
      requireConfirm(a.confirm, a.hidden ? 'Hiding a reply' : 'Unhiding a reply');
      const success = await setThreadsReplyHidden(ctx, account, a.replyId, a.hidden);
      audit(account, 'hide_reply', { replyId: a.replyId, hidden: a.hidden });
      return ok({ replyId: a.replyId, hidden: a.hidden, success });
    },
  );

  tool(
    'threads_delete_post',
    {
      title: 'Delete a Threads post',
      description: 'Deletes one of the own posts or replies FOR GOOD, with its numbers. Owners only. Requires confirm: true after the user saw which post it is (text and permalink).',
      inputSchema: { ...base, postId: postIdArg(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const account = accountFor(a);
      requireOwner(account.workspaceId, 'Deleting a post');
      requireConfirm(a.confirm, 'Deleting a post', "can't be undone. Show the user which post it is");
      const deleted = await deleteThreadsPost(ctx, account, a.postId);
      audit(account, 'delete_post', { postId: a.postId });
      return ok({ deleted, postId: a.postId });
    },
  );

  tool(
    'threads_create_post',
    {
      title: 'Publish on Threads now',
      description:
        'Publishes a post on Threads immediately: up to 500 characters (an emoji counts as about 4), with a link card, or with 1-20 photos and videos (up to 5 minutes each). At most 5 different links. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Requires confirm: true after the user approved the exact post.',
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.threads_create_post.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('threads', 'threads_create_post', a, 'a post on Threads'),
  );
}

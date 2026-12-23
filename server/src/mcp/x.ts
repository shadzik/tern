import { z } from 'zod';
import { OP_ARGS } from '../networks/ops.js';
import { listChannels } from '../networks/store.js';
import { X_POST, xLength } from '../networks/x-text.js';
import { setXReplyHidden, xMentions, xPosts, xProfile, xReplies, xReply } from '../networks/x.js';
import { READ, WRITE, confirmArg, rowLimitArg, workspaceIdArg, type Kit } from './kit.js';
import { ToolError, ok } from './util.js';

const xAccountIdArg = z.string().regex(/^\d+$/).optional().describe('X account id from x_list_accounts. Optional when the workspace has exactly one.');
const postIdArg = z.string().regex(/^\d+$/, 'must be the numeric id of a post');

export function registerXTools({ ctx, tool, workspaceFor, channelFor, requireConfirm, publishNow, audit }: Kit): void {
  const accountFor = (a: { workspaceId?: string; xAccountId?: string }) => channelFor(a.workspaceId, 'x', a.xAccountId);

  tool(
    'x_list_accounts',
    {
      title: 'List X accounts',
      description: 'Connected X accounts with their current followersCount, followingCount and postCount. X charges the server owner a small amount for every call to its API, so read only what the task needs.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const accounts = [];
      for (const c of listChannels(ctx.db, workspaceFor(a.workspaceId), 'x')) {
        const row = { xAccountId: c.id, username: c.handle, name: c.name, url: c.url };
        try {
          accounts.push({ ...row, ...(await xProfile(ctx, c)) });
        } catch (err) {
          accounts.push({ ...row, followersCount: c.followers, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (accounts.length === 0) accountFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ accounts });
    },
  );

  tool(
    'x_list_posts',
    {
      title: 'List own X posts',
      description:
        "The account's own posts, newest first, without reposts: id, text, createdTime, permalink, impressions, likes, replies, reposts, quotes, bookmarks. includeClicks: true adds linkClicks and profileClicks, but X then returns only posts of the last 29 days. X charges the server owner per post returned.",
      inputSchema: {
        workspaceId: workspaceIdArg,
        xAccountId: xAccountIdArg,
        rowLimit: rowLimitArg(200, 25),
        since: z.string().optional().describe('Only posts at/after this date (YYYY-MM-DD or ISO 8601).'),
        until: z.string().optional().describe('Only posts before this date (YYYY-MM-DD or ISO 8601).'),
        includeReplies: z.boolean().optional().describe('Include replies to others (default false).'),
        includeClicks: z.boolean().optional(),
      },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const posts = await xPosts(ctx, account, {
        limit: a.rowLimit ?? 25,
        since: a.since,
        until: a.until,
        replies: a.includeReplies === true,
        clicks: a.includeClicks === true,
      });
      return ok({ xAccountId: account.id, username: account.handle, count: posts.length, posts });
    },
  );

  tool(
    'x_list_mentions',
    {
      title: 'List X mentions',
      description:
        'Recent posts that mention the account, newest first: id, text, authorUsername, createdTime, conversationId, likes, permalink. These are the posts X lets an app reply to. X charges the server owner per post returned.',
      inputSchema: { workspaceId: workspaceIdArg, xAccountId: xAccountIdArg, rowLimit: rowLimitArg(100, 25), since: z.string().optional() },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const mentions = await xMentions(ctx, account, { limit: a.rowLimit ?? 25, since: a.since });
      return ok({ xAccountId: account.id, count: mentions.length, mentions });
    },
  );

  tool(
    'x_list_replies',
    {
      title: 'List replies to an X post',
      description: 'Replies under one post. X only finds replies from the last 7 days. X charges the server owner per post returned.',
      inputSchema: { workspaceId: workspaceIdArg, xAccountId: xAccountIdArg, postId: postIdArg, rowLimit: rowLimitArg(100, 25) },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const replies = await xReplies(ctx, account, a.postId, a.rowLimit ?? 25);
      return ok({ xAccountId: account.id, postId: a.postId, count: replies.length, replies });
    },
  );

  tool(
    'x_reply_post',
    {
      title: 'Reply on X',
      description:
        'Posts a PUBLIC reply. X lets apps reply only to posts whose author mentioned or quoted the account; it refuses everything else. Show the exact reply to the user first; requires confirm: true.',
      inputSchema: {
        workspaceId: workspaceIdArg,
        xAccountId: xAccountIdArg,
        postId: postIdArg,
        text: z.string().min(1).max(1000),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      const length = xLength(a.text);
      if (length > X_POST) throw new ToolError('text_too_long', `The reply counts as ${length} characters on X; ${X_POST} are allowed.`);
      requireConfirm(a.confirm, 'Replying on X');
      const reply = await xReply(ctx, account, a.postId, a.text);
      audit(account, 'reply', { postId: a.postId, replyId: reply.replyId });
      return ok({ replied: true, postId: a.postId, ...reply });
    },
  );

  tool(
    'x_set_reply_hidden',
    {
      title: 'Hide or unhide a reply on X',
      description: "Hides (or unhides) somebody's reply in a conversation that the account started. Only with the owner's explicit yes; requires confirm: true.",
      inputSchema: { workspaceId: workspaceIdArg, xAccountId: xAccountIdArg, replyId: postIdArg, hidden: z.boolean(), confirm: confirmArg },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const account = accountFor(a);
      requireConfirm(a.confirm, a.hidden ? 'Hiding a reply' : 'Unhiding a reply');
      const success = await setXReplyHidden(ctx, account, a.replyId, a.hidden);
      audit(account, 'hide_reply', { replyId: a.replyId, hidden: a.hidden });
      return ok({ replyId: a.replyId, hidden: a.hidden, success });
    },
  );

  tool(
    'x_create_post',
    {
      title: 'Publish on X now',
      description:
        'Publishes a post on X immediately: text, photos (1-20, up to 5 MB each) or one video (up to 512 MB). 280 characters, or 25,000 for accounts with X Premium; links count 23, emoji 2. A post with a link costs the server owner more than ten times as much as one without. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Requires confirm: true after the user approved the exact post.',
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.x_create_post.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('x', 'x_create_post', a, 'a post on X'),
  );
}

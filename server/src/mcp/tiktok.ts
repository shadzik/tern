import { z } from 'zod';
import { listChannels } from '../networks/store.js';
import { creatorInfo, tiktokPosts, tiktokPostsById, tiktokProfile } from '../networks/tiktok.js';
import { READ, WRITE, confirmArg, rowLimitArg, workspaceIdArg, type Kit } from './kit.js';
import { ToolError, ok } from './util.js';

const tiktokAccountIdArg = z.string().max(200).optional().describe('TikTok account id from tiktok_list_accounts. Optional when the workspace has exactly one.');

export function registerTikTokTools({ ctx, tool, workspaceFor, channelFor, publishNow }: Kit): void {
  const base = { workspaceId: workspaceIdArg, tiktokAccountId: tiktokAccountIdArg };
  const accountFor = (a: { workspaceId?: string; tiktokAccountId?: string }) => channelFor(a.workspaceId, 'tiktok', a.tiktokAccountId);

  tool(
    'tiktok_list_accounts',
    {
      title: 'List TikTok accounts',
      description: 'Connected TikTok accounts: tiktokAccountId, username, name, biography, verified, and the current followersCount, followingCount, likesCount and postCount. TikTok has no history of these numbers, so save them when you need a trend.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const accounts = [];
      for (const c of listChannels(ctx.db, workspaceFor(a.workspaceId), 'tiktok')) {
        const row = { tiktokAccountId: c.id, username: c.handle, name: c.name, url: c.url };
        try {
          accounts.push({ ...row, ...(await tiktokProfile(ctx, c)) });
        } catch (err) {
          accounts.push({ ...row, followersCount: c.followers, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (accounts.length === 0) accountFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ accounts });
    },
  );

  tool(
    'tiktok_list_posts',
    {
      title: 'List own TikTok posts with their numbers',
      description:
        "The account's own PUBLIC posts, newest first, with their numbers so far: views, likes, comments, shares; also text (TikTok cuts it off after 150 characters), createdTime, permalink, durationSeconds, madeWithAi. Pass postIds for certain posts; notFound then lists those that are private, deleted or not the account's own. TikTok gives apps no watch time, reach, sources or audience, and neither the text of comments nor a way to answer them: for those, the user opens TikTok Studio. complete: false means that rowLimit cut the list off.",
      inputSchema: {
        ...base,
        postIds: z.array(z.string().regex(/^\d+$/, 'must be the numeric id of a post, as text')).min(1).max(20).optional(),
        rowLimit: rowLimitArg(200, 20),
        since: z.string().optional().describe('Only posts at/after this date (YYYY-MM-DD or ISO 8601).'),
        until: z.string().optional().describe('Only posts before this date (YYYY-MM-DD or ISO 8601).'),
      },
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const of = { tiktokAccountId: account.id, username: account.handle };
      if (a.postIds) {
        if (a.since !== undefined || a.until !== undefined) throw new ToolError('invalid_args', 'Pass either postIds or since and until, not both.');
        const { posts, notFound } = await tiktokPostsById(ctx, account, a.postIds);
        return ok({ ...of, count: posts.length, posts, notFound });
      }
      const { posts, complete } = await tiktokPosts(ctx, account, { limit: a.rowLimit ?? 20, since: a.since, until: a.until });
      return ok({ ...of, count: posts.length, complete, posts });
    },
  );

  tool(
    'tiktok_posting_options',
    {
      title: 'What a TikTok account may post now',
      description:
        'What TikTok lets this account do right now: visibility (who a post can be shown to), whether comments, Duet and Stitch are possible, and maxVideoSeconds. Check a video against maxVideoSeconds before you submit it. The choices themselves are for the owner, on the approval page: tell the user what is possible, but do not suggest one. appChecked: false means that TikTok has not checked the app of this server yet, so posts are visible to the account itself only, and it has to be set to private; drafts work without that.',
      inputSchema: base,
      annotations: READ,
    },
    async (a) => {
      const account = accountFor(a);
      const { nickname, visibility, comments, duet, stitch, maxVideoSeconds } = await creatorInfo(ctx, account);
      return ok({ tiktokAccountId: account.id, username: account.handle, nickname, visibility, comments, duet, stitch, maxVideoSeconds, appChecked: ctx.cfg.tiktok.audited });
    },
  );

  tool(
    'tiktok_send_draft',
    {
      title: 'Send a draft to the TikTok app now',
      description:
        "Sends one video or 1-35 photos from the media library to the inbox of the TikTok app at once. A person finishes the draft there and posts it, so it can still get TikTok's own sounds, stickers and effects. Nothing is public until then. TikTok takes no text with a video: give the user the text to paste. For photos, title (up to 90 characters) and text (up to 4,000) go along. At most five drafts can wait at a time. Owners only, unless the workspace auto-approves (others: channel_submit_plan with tiktok_send_draft). Requires confirm: true. To post directly instead, use channel_submit_plan with tiktok_create_post: TikTok wants the owner to choose who sees a post, so there is no tool that posts right away.",
      inputSchema: { ...base, mediaIds: z.array(z.string()).min(1).max(35), title: z.string().max(400).optional(), text: z.string().max(20_000).optional(), confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('tiktok', 'tiktok_send_draft', a, 'a draft for TikTok'),
  );
}

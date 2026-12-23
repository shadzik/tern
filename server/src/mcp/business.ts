import { z } from 'zod';
import {
  businessMetrics,
  deleteLocalPost,
  deleteReviewReply,
  editLocalPost,
  localPosts,
  locationDetails,
  replyToReview,
  reviews,
  searchKeywords,
} from '../networks/business.js';
import { OP_ARGS, checkLocalPost } from '../networks/ops.js';
import { listChannels } from '../networks/store.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg, type Kit } from './kit.js';
import { ToolError, ok } from './util.js';

const locationIdArg = z.string().regex(/^\d+$/).optional().describe('Location id from gbp_list_locations. Optional when the workspace has exactly one.');
const idArg = (what: string) => z.string().regex(/^[A-Za-z0-9_-]+$/, `must be ${what}`);
const { text, mediaId, button, event, offer } = OP_ARGS.gbp_create_local_post.shape;
const postParts = { text: text.optional(), mediaId, button, event, offer };
const monthArg = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM');

/** "YYYY-MM", `back` months before now. */
function monthsAgo(back: number): string {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)).toISOString().slice(0, 7);
}

export function registerBusinessTools({ ctx, tool, workspaceFor, channelFor, requireOwner, requirePublisher, requireConfirm, publishNow, audit }: Kit): void {
  const locationFor = (a: { workspaceId?: string; locationId?: string }) => channelFor(a.workspaceId, 'gbp', a.locationId);
  const base = { workspaceId: workspaceIdArg, locationId: locationIdArg };

  tool(
    'gbp_list_locations',
    {
      title: 'List Google Business Profile locations',
      description: 'Connected Google Business Profile locations: locationId, name, address, mapsUrl, verified. Only verified locations can post and show reviews.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const locations = listChannels(ctx.db, workspaceFor(a.workspaceId), 'gbp');
      if (locations.length === 0) locationFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ locations: locations.map((l) => ({ locationId: l.id, name: l.name, address: l.handle, mapsUrl: l.url, verified: l.data['verified'] })) });
    },
  );

  tool(
    'gbp_location_details',
    {
      title: 'Google Business Profile details',
      description:
        'What the profile says: name, description, categories, phone, website, address, opening hours (regular and special), service area, mapsUrl, reviewUrl (the link customers use to leave a review), verified.',
      inputSchema: base,
      annotations: READ,
    },
    async (a) => {
      const location = locationFor(a);
      return ok({ locationId: location.id, ...(await locationDetails(ctx, location)) });
    },
  );

  tool(
    'gbp_daily_metrics',
    {
      title: 'Google Business Profile numbers',
      description:
        'One row per day between startDate and endDate (both included): impressions on Maps and Search (desktop and mobile), websiteClicks, callClicks, directionRequests. Google is a few days behind.',
      inputSchema: { ...base, startDate: dateArg('startDate'), endDate: dateArg('endDate') },
      annotations: READ,
    },
    async (a) => {
      if (a.endDate < a.startDate) throw new ToolError('invalid_argument', 'endDate must not be before startDate (both are included).');
      const location = locationFor(a);
      const days = await businessMetrics(ctx, location, a);
      const totals: Record<string, number> = {};
      for (const { date: _, ...values } of days) for (const [k, v] of Object.entries(values)) totals[k] = (totals[k] ?? 0) + Number(v);
      return ok({ locationId: location.id, startDate: a.startDate, endDate: a.endDate, totals, days });
    },
  );

  tool(
    'gbp_search_keywords',
    {
      title: 'Searches that showed the profile',
      description:
        'What people typed into Google when they saw the profile, with impressions, for a range of months (both included). Default: the last three complete months. Rare searches have impressions null and fewerThan instead.',
      inputSchema: { ...base, startMonth: monthArg.optional(), endMonth: monthArg.optional(), rowLimit: rowLimitArg(500, 100) },
      annotations: READ,
    },
    async (a) => {
      const endMonth = a.endMonth ?? monthsAgo(1);
      const startMonth = a.startMonth ?? (a.endMonth ? a.endMonth : monthsAgo(3));
      if (endMonth < startMonth) throw new ToolError('invalid_argument', 'endMonth must not be before startMonth (both are included).');
      const location = locationFor(a);
      const keywords = await searchKeywords(ctx, location, { startMonth, endMonth, limit: a.rowLimit ?? 100 });
      return ok({ locationId: location.id, startMonth, endMonth, count: keywords.length, keywords });
    },
  );

  tool(
    'gbp_list_reviews',
    {
      title: 'List Google reviews',
      description: 'Google reviews, newest first: reviewId, stars (1-5), text (null for a rating without words), authorName, createdTime, and the reply if there is one. Plus averageRating and totalReviewCount.',
      inputSchema: { ...base, rowLimit: rowLimitArg(500, 50) },
      annotations: READ,
    },
    async (a) => {
      const location = locationFor(a);
      const r = await reviews(ctx, location, a.rowLimit ?? 50);
      return ok({ locationId: location.id, name: location.name, count: r.reviews.length, ...r });
    },
  );

  tool(
    'gbp_list_local_posts',
    {
      title: 'List Google Business Profile posts',
      description: 'Posts on the profile: postId, text, type (STANDARD, EVENT, OFFER), state (LIVE, PROCESSING, REJECTED ...), createdTime, button, event, permalink.',
      inputSchema: { ...base, rowLimit: rowLimitArg(200, 25) },
      annotations: READ,
    },
    async (a) => {
      const location = locationFor(a);
      const posts = await localPosts(ctx, location, a.rowLimit ?? 25);
      return ok({ locationId: location.id, count: posts.length, posts });
    },
  );

  tool(
    'gbp_reply_review',
    {
      title: 'Reply to a Google review',
      description:
        "Writes the PUBLIC reply to a review, or replaces the existing one. Google forbids automated replies: show the exact text for this one review and pass confirm: true only after the user's explicit yes to it.",
      inputSchema: {
        ...base,
        reviewId: z.string().regex(/^[A-Za-z0-9_-]+$/),
        text: z.string().min(1).refine((v) => Buffer.byteLength(v) <= 4096, 'must be at most 4,096 bytes'),
        confirm: confirmArg,
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const location = locationFor(a);
      requireConfirm(a.confirm, 'Replying to a review');
      const reply = await replyToReview(ctx, location, a.reviewId, a.text);
      audit(location, 'reply_review', { reviewId: a.reviewId });
      return ok({ replied: true, reviewId: a.reviewId, ...reply });
    },
  );

  tool(
    'gbp_delete_review_reply',
    {
      title: 'Delete a reply to a Google review',
      description: 'Takes the business\'s own reply to a review away. The review itself stays; only its author or Google can remove it. Requires confirm: true.',
      inputSchema: { ...base, reviewId: idArg('a review id from gbp_list_reviews'), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const location = locationFor(a);
      requireConfirm(a.confirm, 'Deleting a reply', "can't be undone. Show the user the reply");
      await deleteReviewReply(ctx, location, a.reviewId);
      audit(location, 'delete_review_reply', { reviewId: a.reviewId });
      return ok({ deleted: true, reviewId: a.reviewId });
    },
  );

  tool(
    'gbp_update_local_post',
    {
      title: 'Edit a Google Business Profile post',
      description:
        'Changes a post that is already on the profile. Only the parts you pass are replaced: text, photo, button, event, offer. Owners only, unless the workspace auto-approves. Requires confirm: true after the user approved the exact changes. Google checks the post again.',
      inputSchema: { ...base, postId: idArg('a post id from gbp_list_local_posts'), ...postParts, confirm: confirmArg },
      annotations: { ...DESTRUCTIVE, idempotentHint: true },
    },
    async ({ workspaceId, locationId, postId, confirm, ...given }) => {
      const location = locationFor({ workspaceId, locationId });
      const parts = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined));
      if (Object.keys(parts).length === 0) throw new ToolError('invalid_argument', 'Give at least one part to change: text, mediaId, button, event or offer.');
      checkLocalPost(ctx, location, given, 'The post');
      requirePublisher(location.workspaceId);
      requireConfirm(confirm, 'Editing a post');
      const post = await editLocalPost(ctx, location, postId, given);
      audit(location, 'edit_post', { postId, parts: Object.keys(parts) });
      return ok({ updated: true, post });
    },
  );

  tool(
    'gbp_delete_local_post',
    {
      title: 'Delete a Google Business Profile post',
      description: 'Deletes a post from the profile FOR GOOD. Owners only. Requires confirm: true after the user saw which post it is.',
      inputSchema: { ...base, postId: idArg('a post id from gbp_list_local_posts'), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const location = locationFor(a);
      requireOwner(location.workspaceId, 'Deleting a post');
      requireConfirm(a.confirm, 'Deleting a post', "can't be undone. Show the user which post it is");
      await deleteLocalPost(ctx, location, a.postId);
      audit(location, 'delete_post', { postId: a.postId });
      return ok({ deleted: true, postId: a.postId });
    },
  );

  tool(
    'gbp_create_local_post',
    {
      title: 'Publish on Google Business Profile now',
      description:
        'Publishes a post on a Google Business Profile immediately: up to 1,500 characters, one photo, a button, and optionally an event or an offer (an offer needs an event with title and dates). Phone numbers in the text can get a post rejected; use a CALL button. Owners only, unless the workspace auto-approves (others: channel_submit_plan). Requires confirm: true after the user approved the exact post.',
      inputSchema: { workspaceId: workspaceIdArg, ...OP_ARGS.gbp_create_local_post.shape, confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => publishNow('gbp', 'gbp_create_local_post', a, 'a Google Business Profile post'),
  );
}

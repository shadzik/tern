/**
 * A fake Meta Graph API for tests. It enforces the behaviours the real API is documented to have where they
 * matter to Tern: appsecret_proof on token calls, reel-only metrics failing on feed posts, 30-day insight
 * ranges, follower_count needing 100+ followers, public media URLs being downloaded at container creation,
 * and container status moving from IN_PROGRESS to FINISHED.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

export const APP_ID = 'test-app-id';
export const APP_SECRET = 'test-app-secret';
export const VERSION = 'v27.0';
export const IG_ID = '17841400000000001';
export const IG_ID_2 = '17841400000000002';
export const PAGE_TOKEN = 'PAGE_TOKEN_1';
export const PAGE_TOKEN_2 = 'PAGE_TOKEN_2';
export const USER_LL_TOKEN = 'LL_USER_TOKEN';

const EFG = Buffer.from(JSON.stringify({ vencode_tag: 'x', duration_s: 14.6 })).toString('base64url');

type Media = { id: string; media_type: string; media_product_type: string; caption?: string; timestamp: string; comments_count: number; like_count: number; media_url?: string; permalink: string };

export interface MockState {
  calls: Array<{ method: string; path: string; params: Record<string, string> }>;
  replies: Array<{ commentId: string; message: string }>;
  hidden: Array<{ commentId: string; hide: string }>;
  containers: Map<string, { igId: string; params: Record<string, string>; polls: number; status: string; fetched: Array<{ url: string; type: string; bytes: number; magic: string }> }>;
  published: Array<{ igId: string; creationId: string; mediaId: string }>;
  followers: number;
  expireTokens: boolean;
  failPublishWithNetworkError: boolean;
  media: Media[];
}

export async function startMockMeta(redirectUri: () => string): Promise<{ url: string; state: MockState; close: () => Promise<void> }> {
  const state: MockState = {
    calls: [],
    replies: [],
    hidden: [],
    containers: new Map(),
    published: [],
    followers: 1500,
    expireTokens: false,
    failPublishWithNetworkError: false,
    media: [
      {
        id: '9001',
        media_type: 'VIDEO',
        media_product_type: 'REELS',
        caption: 'Reel one',
        timestamp: '2026-12-10T15:00:00+0000',
        comments_count: 3,
        like_count: 40,
        media_url: `https://scontent.cdninstagram.com/v/reel.mp4?efg=${EFG}&_nc_ht=x`,
        permalink: 'https://www.instagram.com/reel/AAA/',
      },
      {
        id: '9002',
        media_type: 'IMAGE',
        media_product_type: 'FEED',
        caption: 'Photo two',
        timestamp: '2026-12-09T15:00:00+0000',
        comments_count: 0,
        like_count: 12,
        media_url: 'https://scontent.cdninstagram.com/v/photo.jpg',
        permalink: 'https://www.instagram.com/p/BBB/',
      },
      {
        id: '9003',
        media_type: 'CAROUSEL_ALBUM',
        media_product_type: 'FEED',
        timestamp: '2026-12-08T15:00:00+0000',
        comments_count: 1,
        like_count: 7,
        permalink: 'https://www.instagram.com/p/CCC/',
      },
    ],
  };

  const app = express();
  app.use(express.urlencoded({ extended: false }));

  const err = (res: express.Response, status: number, code: number, message: string, extra: Record<string, unknown> = {}) =>
    res.status(status).json({ error: { message, type: 'OAuthException', code, fbtrace_id: 'TRACE', ...extra } });

  const validTokens = new Set([USER_LL_TOKEN, PAGE_TOKEN, PAGE_TOKEN_2]);
  let seq = 0;

  app.use(async (req, res) => {
    const params: Record<string, string> = { ...(req.query as Record<string, string>), ...(req.body ?? {}) };
    const segs = req.path.split('/').filter(Boolean);
    state.calls.push({ method: req.method, path: req.path, params });
    if (segs[0] !== VERSION) return err(res, 400, 2635, `Unexpected version ${segs[0]}`);
    const [a, b] = [segs[1] ?? '', segs[2]];

    // --- token endpoints (no user token) ---
    if (a === 'oauth' && b === 'access_token') {
      if (params['client_id'] !== APP_ID || params['client_secret'] !== APP_SECRET) return err(res, 400, 1, 'bad client');
      if (params['grant_type'] === 'fb_exchange_token') {
        if (params['fb_exchange_token'] !== 'SHORT_USER_TOKEN') return err(res, 400, 190, 'bad short token');
        return res.json({ access_token: USER_LL_TOKEN, token_type: 'bearer', expires_in: 5183944 });
      }
      if (params['code'] !== 'good-code') return err(res, 400, 100, 'Invalid verification code format.');
      if (params['redirect_uri'] !== redirectUri()) return err(res, 400, 100, 'redirect_uri mismatch');
      return res.json({ access_token: 'SHORT_USER_TOKEN', token_type: 'bearer', expires_in: 3600 });
    }
    if (a === 'debug_token') {
      if (params['access_token'] !== `${APP_ID}|${APP_SECRET}`) return err(res, 400, 190, 'bad app token');
      if (params['appsecret_proof']) return err(res, 400, 100, 'unexpected appsecret_proof on app token call');
      return res.json({
        data: {
          is_valid: true,
          user_id: 'fbu1',
          expires_at: Math.floor(Date.now() / 1000) + 5183944,
          data_access_expires_at: Math.floor(Date.now() / 1000) + 7776000,
          scopes: [
            'instagram_basic',
            'instagram_manage_insights',
            'instagram_manage_comments',
            'instagram_content_publish',
            'pages_show_list',
            'pages_read_engagement',
            'business_management',
          ],
        },
      });
    }

    // --- every other call needs a valid token + appsecret_proof ---
    const token = params['access_token'];
    if (!token || !validTokens.has(token) || state.expireTokens) return err(res, 400, 190, 'Error validating access token: Session has expired');
    const proof = crypto.createHmac('sha256', APP_SECRET).update(token).digest('hex');
    if (params['appsecret_proof'] !== proof) return err(res, 400, 100, 'Invalid appsecret_proof provided in the API argument');

    if (a === 'me' && !b) return res.json({ id: 'fbu1', name: 'Test Owner' });
    if (a === 'me' && b === 'accounts') {
      if (token !== USER_LL_TOKEN) return err(res, 400, 190, 'user token required');
      if (params['after'] === 'CURSOR2') {
        return res.json({
          data: [
            { id: 'pg2', name: 'Second Page', access_token: PAGE_TOKEN_2, instagram_business_account: { id: IG_ID_2, username: 'bakery', name: 'Bakery', followers_count: 40, media_count: 2 } },
            { id: 'pg3', name: 'No IG Page', access_token: 'PAGE_TOKEN_3' },
          ],
          paging: { cursors: { before: 'x', after: 'END' } },
        });
      }
      return res.json({
        data: [
          {
            id: 'pg1',
            name: 'Florist Page',
            access_token: PAGE_TOKEN,
            instagram_business_account: { id: IG_ID, username: 'florist', name: 'The Florist', followers_count: state.followers, media_count: 3 },
          },
        ],
        paging: {
          cursors: { before: 'x', after: 'CURSOR2' },
          next: `${req.protocol}://${req.get('host')}/${VERSION}/me/accounts?access_token=${token}&after=CURSOR2&limit=100`,
        },
      });
    }

    // --- IG user ---
    if ((a === IG_ID || a === IG_ID_2) && !b) {
      const fields = params['fields'] ?? '';
      const bd = /^business_discovery\.username\(([^)]+)\)/.exec(fields);
      if (bd) {
        if (bd[1] === 'personalacct') return err(res, 400, 110, 'Invalid user id', { error_subcode: 2207013 });
        const limit = Number(/media\.limit\((\d+)\)/.exec(fields)?.[1] ?? 25);
        return res.json({
          business_discovery: {
            id: '178999',
            username: bd[1],
            name: 'Rival',
            followers_count: 5000,
            media_count: 300,
            media: {
              data: Array.from({ length: Math.min(limit, 3) }, (_, i) => ({ id: `77${i}`, caption: `rival ${i}`, media_type: 'VIDEO', media_product_type: 'REELS', like_count: 100 + i, comments_count: i, view_count: 1000 * i, timestamp: '2026-12-01T00:00:00+0000', permalink: `https://www.instagram.com/reel/R${i}/` })),
            },
          },
          id: a,
        });
      }
      return res.json({ id: a, username: a === IG_ID ? 'florist' : 'bakery', name: 'The Florist', followers_count: state.followers, follows_count: 10, media_count: 3, profile_picture_url: 'https://scontent.cdninstagram.com/p.jpg', biography: 'Flowers', website: 'https://example-florist.test' });
    }
    if ((a === IG_ID || a === IG_ID_2) && b === 'media' && req.method === 'GET') {
      const limit = Number(params['limit'] ?? 25);
      const start = params['after'] ? Number(params['after']) : 0;
      const slice = state.media.slice(start, start + limit);
      const next = start + limit < state.media.length ? String(start + limit) : undefined;
      return res.json({
        data: slice.map((m) => ({ ...m })),
        paging: next
          ? { cursors: { after: next }, next: `${req.protocol}://${req.get('host')}/${VERSION}/${a}/media?access_token=${token}&fields=${encodeURIComponent(params['fields'] ?? '')}&limit=${limit}&after=${next}` }
          : { cursors: { after: 'END' } },
      });
    }
    if ((a === IG_ID || a === IG_ID_2) && b === 'insights') {
      const metrics = (params['metric'] ?? '').split(',');
      const since = Number(params['since']);
      const until = Number(params['until']);
      if (Number.isFinite(since) && Number.isFinite(until) && until - since > 30 * 86400) {
        return err(res, 400, 100, '(#100) There cannot be more than 30 days (2592000 s) between since and until');
      }
      if (metrics.includes('follower_count') && state.followers < 100) {
        return err(res, 400, 100, '(#100) follower_count is not available for accounts with fewer than 100 followers');
      }
      if (metrics.includes('bogus_metric')) return err(res, 400, 100, '(#100) metric[0] must be one of the following values: ...');
      if (params['metric_type'] === 'total_value') {
        return res.json({ data: metrics.map((m) => ({ name: m, period: 'day', title: m, total_value: { value: 1234 } })) });
      }
      const days: Array<{ value: number; end_time: string }> = [];
      for (let t = since; t < until; t += 86400) days.push({ value: 100 + days.length, end_time: new Date((t + 86400) * 1000).toISOString().replace('.000Z', '+0000') });
      return res.json({ data: metrics.map((m) => ({ name: m, period: 'day', values: days })) });
    }
    if ((a === IG_ID || a === IG_ID_2) && b === 'content_publishing_limit') {
      return res.json({ data: [{ quota_usage: state.published.length, config: { quota_total: 100, quota_duration: 86400 } }] });
    }
    if ((a === IG_ID || a === IG_ID_2) && b === 'media' && req.method === 'POST') {
      const id = `cont${++seq}`;
      const fetched: Array<{ url: string; type: string; bytes: number; magic: string }> = [];
      const fetchUrl = async (url: string) => {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`download failed ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        fetched.push({ url, type: r.headers.get('content-type') ?? '', bytes: buf.length, magic: buf.subarray(0, 12).toString('hex') });
        return { type: r.headers.get('content-type') ?? '', buf };
      };
      try {
        if (params['media_type'] === 'CAROUSEL') {
          const children = (params['children'] ?? '').split(',');
          if (children.length < 2) return err(res, 400, 100, 'carousel needs 2+ children');
          for (const c of children) if (state.containers.get(c)?.status !== 'FINISHED') return err(res, 400, 100, `child ${c} not finished`);
        } else if (params['media_type'] === 'REELS' || params['media_type'] === 'VIDEO') {
          const v = await fetchUrl(params['video_url']!);
          if (!v.type.startsWith('video/')) return err(res, 400, 9004, 'video_url is not a video');
          if (params['cover_url']) {
            const c = await fetchUrl(params['cover_url']);
            if (c.type !== 'image/jpeg' || c.buf[0] !== 0xff || c.buf[1] !== 0xd8) return err(res, 400, 9004, 'cover must be JPEG');
          }
        } else {
          const img = await fetchUrl(params['image_url']!);
          if (img.type !== 'image/jpeg' || img.buf[0] !== 0xff || img.buf[1] !== 0xd8) {
            return err(res, 400, 9004, 'Only photo or video can be accepted as media type.', { error_subcode: 2207052 });
          }
        }
      } catch (e) {
        return err(res, 400, 9004, `The media could not be fetched from this uri: ${String(e)}`, { error_subcode: 2207052 });
      }
      const isVideo = params['media_type'] === 'REELS' || params['media_type'] === 'VIDEO';
      state.containers.set(id, { igId: a, params, polls: 0, status: isVideo ? 'IN_PROGRESS' : 'FINISHED', fetched });
      return res.json({ id });
    }
    if ((a === IG_ID || a === IG_ID_2) && b === 'media_publish') {
      const c = state.containers.get(params['creation_id'] ?? '');
      if (!c || c.status !== 'FINISHED') return err(res, 400, 9007, 'Media ID is not available', { error_subcode: 2207027 });
      if (c.params['is_carousel_item']) return err(res, 400, 100, 'cannot publish a carousel item');
      c.status = 'PUBLISHED';
      const mediaId = `pub${state.published.length + 1}`;
      state.published.push({ igId: a, creationId: params['creation_id']!, mediaId });
      if (state.failPublishWithNetworkError) {
        state.media.unshift({ id: mediaId, media_type: 'IMAGE', media_product_type: 'FEED', caption: c.params['caption'], timestamp: new Date().toISOString(), comments_count: 0, like_count: 0, permalink: `https://www.instagram.com/p/${mediaId}/` });
        res.socket?.destroy();
        return;
      }
      return res.json({ id: mediaId });
    }

    // --- containers ---
    if (a.startsWith('cont') && !b) {
      const c = state.containers.get(a);
      if (!c) return err(res, 400, 100, 'Unsupported get request');
      c.polls++;
      if (c.status === 'IN_PROGRESS' && c.polls >= 2) c.status = 'FINISHED';
      return res.json({ id: a, status_code: c.status, status: c.status === 'FINISHED' ? 'Finished: Media has been uploaded and it is ready to be published.' : 'In Progress' });
    }

    // --- published media ---
    if (a.startsWith('pub') && !b) {
      return res.json({ id: a, permalink: `https://www.instagram.com/p/${a}/`, timestamp: '2026-12-16T10:00:00+0000', media_type: 'IMAGE', media_product_type: 'FEED' });
    }

    // --- media objects ---
    const media = state.media.find((m) => m.id === a);
    if (media && !b) return res.json({ id: media.id, media_type: media.media_type, media_product_type: media.media_product_type });
    if (media && b === 'insights') {
      const metrics = (params['metric'] ?? '').split(',');
      const reelOnly = ['ig_reels_avg_watch_time', 'reels_skip_rate', 'ig_reels_video_view_total_time', 'crossposted_views'];
      if (media.media_product_type !== 'REELS' && metrics.some((m) => reelOnly.includes(m))) {
        return err(res, 400, 100, '(#100) The Media Insights API does not support the ig_reels_avg_watch_time metric for this media product type.');
      }
      if (metrics.includes('crossposted_views')) return err(res, 400, 100, '(#100) crossposted_views: media was not shared to Facebook');
      return res.json({
        data: metrics.map((m) => ({
          name: m,
          period: 'lifetime',
          values: [{ value: m === 'ig_reels_avg_watch_time' ? 6543 : m === 'reels_skip_rate' ? 41.5 : 10 }],
        })),
      });
    }
    if (media && b === 'comments') {
      return res.json({
        data: [
          { id: '5001', text: 'How much is the bouquet?', username: 'fan1', timestamp: '2026-12-10T16:00:00+0000', like_count: 2, hidden: false, replies: { data: [{ id: '5003', text: 'DM us!', username: 'florist', timestamp: '2026-12-10T17:00:00+0000', like_count: 0, hidden: false }] } },
          { id: '5002', text: null, username: 'fan2', timestamp: '2026-12-10T16:30:00+0000', like_count: 0, hidden: false },
        ],
        paging: { cursors: { after: 'END' } },
      });
    }

    // --- comments ---
    if (/^\d+$/.test(a) && b === 'replies' && req.method === 'POST') {
      state.replies.push({ commentId: a, message: params['message'] ?? '' });
      return res.json({ id: `r${state.replies.length}` });
    }
    if (/^\d+$/.test(a) && !b && req.method === 'POST') {
      state.hidden.push({ commentId: a, hide: params['hide'] ?? '' });
      return res.json({ success: true });
    }
    return err(res, 400, 100, `Unsupported ${req.method} request: ${req.path}`);
  });

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/**
 * Stand-ins for Facebook Pages, Threads, TikTok, X, Google and LinkedIn. They accept only what each network documents (addresses, headers,
 * field names, page sizes, tokens) and answer everything else the way a refusal looks there, so a wrong request fails a test.
 */
import crypto from 'node:crypto';
import { json, type Handler, type NetHandler } from './support.js';

/** Everything that connects all networks. */
export const ENV = {
  THREADS_APP_ID: '4400',
  THREADS_APP_SECRET: 'th-secret',
  TIKTOK_CLIENT_KEY: 'tt-key',
  TIKTOK_CLIENT_SECRET: 'tt-secret',
  X_CLIENT_ID: 'x-id',
  X_CLIENT_SECRET: 'x-secret',
  GOOGLE_CLIENT_ID: 'g-id',
  GOOGLE_CLIENT_SECRET: 'g-secret',
  GOOGLE_BUSINESS_PROFILE: 'true',
  LINKEDIN_CLIENT_ID: 'li-id',
  LINKEDIN_CLIENT_SECRET: 'li-secret',
  LINKEDIN_PAGES_CLIENT_ID: 'lip-id',
  LINKEDIN_PAGES_CLIENT_SECRET: 'lip-secret',
};

export interface Call {
  method: string;
  url: URL;
  /** "host/path" without the query. */
  at: string;
  headers: Headers;
  query: Record<string, string>;
  json: any;
  form: Record<string, string>;
  multipart: FormData | undefined;
  bytes: Uint8Array | undefined;
}

/** A request in a form that is easy to look at. */
export function toCall(url: URL, init: RequestInit): Call {
  const { body } = init;
  const text = typeof body === 'string' ? body : '';
  const headers = new Headers(init.headers);
  const type = headers.get('content-type') ?? '';
  return {
    method: init.method ?? 'GET',
    url,
    at: `${url.hostname}${url.pathname}`,
    headers,
    query: Object.fromEntries(url.searchParams),
    json: type.startsWith('application/json') ? JSON.parse(text) : undefined,
    form: type.startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(text)) : {},
    multipart: body instanceof FormData ? body : undefined,
    bytes: body instanceof Uint8Array ? body : undefined,
  };
}

const GOOGLE_YT = ['youtube.readonly', 'youtube.upload', 'youtube.force-ssl', 'yt-analytics.readonly'].map((s) => `https://www.googleapis.com/auth/${s}`);
const only = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).filter((k) => !allowed.includes(k));

/** Which developer app a token call comes from, and what its tokens are allowed to do. */
type App = 'threads' | 'tiktok' | 'x' | 'google' | 'linkedin' | 'linkedin_pages';

/** The id of the TikTok account. It starts with a hyphen, like many of them. */
export const TIKTOK_ME = '-000Coach_1';

export function fakeNetworks() {
  const state = {
    calls: [] as Call[],
    /** Answers first. Return undefined to leave a call to the stand-in. */
    override: undefined as ((c: Call) => Response | undefined | Promise<Response | undefined>) | undefined,
    metaOverride: undefined as Handler | undefined,
    /** What a login grants; tests take scopes away here. */
    scopes: { threads: 'threads_basic threads_content_publish threads_read_replies threads_manage_replies threads_manage_insights threads_delete', tiktok: 'user.info.basic,user.info.profile,user.info.stats,video.list,video.publish,video.upload', x: 'tweet.read tweet.write tweet.moderate.write users.read media offline.access', google: [...GOOGLE_YT, 'https://www.googleapis.com/auth/business.manage'].join(' '), linkedin: 'openid,profile,w_member_social', linkedin_pages: 'r_organization_social,w_organization_social,rw_organization_admin,r_organization_social_feed,w_organization_social_feed' } as Record<App, string>,
    access: { threads: '', tiktok: '', x: '', google: '', linkedin: '', linkedin_pages: '' } as Record<App, string>,
    refresh: { threads: '', tiktok: '', x: '', google: '', linkedin: '', linkedin_pages: '' } as Record<App, string>,
    /** The PKCE challenge from X's login page. */
    challenge: '',
    media: new Map<string, { kind: string; bytes: Uint8Array[]; alt?: string; owner?: string }>(),
    posts: [] as Array<{ network: string; body: any }>,
    thumbnails: [] as string[],
    /** What was made for Threads, by the id of the container; `id` is that of the post once it is out. */
    threads: new Map<string, { args: Record<string, string>; status: string[]; id?: string }>(),
    /** The states that Threads goes through with photos and videos. */
    threadsStatus: ['IN_PROGRESS', 'FINISHED'],
    tiktok: {
      /** What the account may do, the way TikTok answers it. */
      creator: { creator_avatar_url: 'https://p.example/a', creator_username: 'coach.tok', creator_nickname: 'Coach on TikTok', privacy_level_options: ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'], comment_disabled: false, duet_disabled: false, stitch_disabled: false, max_video_post_duration_sec: 600 } as Record<string, unknown>,
      /** The server's domain is confirmed in the TikTok app. */
      domain: true,
      /** The states a post goes through. An object adds the reason, or the id of the post. */
      status: ['PROCESSING_DOWNLOAD', 'PUBLISH_COMPLETE'] as Array<string | Record<string, unknown>>,
      /** What was started, by its publish_id. */
      started: new Map<string, { path: string; body: any; status: Array<string | Record<string, unknown>>; bytes?: Uint8Array[]; ranges?: string[] }>(),
    },
    xVideo: ['succeeded'] as string[],
    linkedInStatus: ['PROCESSING', 'AVAILABLE'],
    localPost: ['PROCESSING', 'LIVE'],
    pagePost: undefined as Record<string, string> | undefined,
    reel: { video_status: 'ready', uploading_phase: { status: 'complete' }, processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete' } } as any,
  };
  let n = 0;
  const token = (app: App, withRefresh: boolean, extra = {}) => {
    n++;
    state.access[app] = `at-${app}-${n}`;
    if (withRefresh) state.refresh[app] = `rt-${app}-${n}`;
    return json({ access_token: state.access[app], token_type: 'bearer', scope: state.scopes[app], ...(withRefresh ? { refresh_token: state.refresh[app] } : {}), ...extra });
  };
  const google = (status: number, reason: string, message: string) => json({ error: { code: status, message, status: reason.toUpperCase(), errors: [{ reason, message }] } }, status);

  const tokens = (c: Call): Response | undefined => {
    const { grant_type: grant, code, redirect_uri: back = '', refresh_token: used } = c.form;
    if (c.at === 'api.x.com/2/oauth2/token') {
      if (c.headers.get('authorization') !== `Basic ${Buffer.from('x-id:x-secret').toString('base64')}`) return json({ error: 'unauthorized_client', error_description: 'Missing valid authorization header' }, 401);
      if (grant === 'authorization_code') {
        const proof = crypto.createHash('sha256').update(c.form['code_verifier'] ?? '').digest('base64url');
        if (code !== 'good' || !back.endsWith('/connect/x/callback') || proof !== state.challenge) return json({ error: 'invalid_request', error_description: 'Value passed for the authorization code was invalid.' }, 400);
        return token('x', true, { expires_in: 7200 });
      }
      // Each refresh token works once.
      if (grant !== 'refresh_token' || used !== state.refresh.x) return json({ error: 'invalid_request', error_description: 'Value passed for the token was invalid.' }, 400);
      return token('x', true, { expires_in: 7200 });
    }
    if (c.at === 'open.tiktokapis.com/v2/oauth/token/') {
      // TikTok reports what is wrong with a login with status 200 too.
      const wrong = (error: string, about: string) => json({ error, error_description: about, log_id: 'x' });
      if (c.form['client_key'] !== 'tt-key' || c.form['client_secret'] !== 'tt-secret') return wrong('invalid_client', 'Client key or secret is incorrect.');
      const good = grant === 'authorization_code' ? code === 'good' && back.endsWith('/connect/tiktok/callback') : grant === 'refresh_token' && used === state.refresh.tiktok;
      return good ? token('tiktok', true, { expires_in: 86_400, refresh_expires_in: 15_552_000, open_id: TIKTOK_ME }) : wrong('invalid_grant', 'Authorization code is expired.');
    }
    if (c.at === 'oauth2.googleapis.com/token') {
      if (c.form['client_id'] !== 'g-id' || c.form['client_secret'] !== 'g-secret') return json({ error: 'invalid_client', error_description: 'Unauthorized' }, 401);
      if (grant === 'authorization_code') return code === 'good' && back.endsWith('/connect/google/callback') ? token('google', true, { expires_in: 3599 }) : json({ error: 'invalid_grant', error_description: 'Bad Request' }, 400);
      return used === state.refresh.google ? token('google', false, { expires_in: 3599 }) : json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
    }
    if (c.at === 'www.linkedin.com/oauth/v2/accessToken') {
      const app = c.form['client_id'] === 'li-id' && c.form['client_secret'] === 'li-secret' ? 'linkedin' : c.form['client_id'] === 'lip-id' && c.form['client_secret'] === 'lip-secret' ? 'linkedin_pages' : undefined;
      if (!app) return json({ error: 'invalid_client', error_description: 'Client authentication failed' }, 401);
      if (code !== 'good' || !back.endsWith('/connect/linkedin/callback')) return json({ error: 'invalid_request', error_description: 'Unable to retrieve access token' }, 400);
      return token(app, false, { expires_in: 5_184_000 });
    }
    return undefined;
  };

  const tiktok = (c: Call): Response | undefined => {
    const t = state.tiktok;
    // Ids of posts are bigger than JavaScript's numbers can hold, and TikTok sends some of them as numbers.
    const answer = (data: unknown, code = 'ok', status = 200, message = '') =>
      new Response(JSON.stringify({ data, error: { code, message, log_id: 'x' } }).replace(/"#(\d+)"/g, '$1'), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
    const no = (status: number, code: string, message = `about ${code}`) => answer({}, code, status, message);
    if (c.url.hostname === 'open-upload.tiktokapis.com') {
      const it = t.started.get(c.query['upload_id'] ?? '');
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(c.headers.get('content-range') ?? '');
      if (c.method !== 'PUT' || !it?.bytes || !range || c.headers.get('content-type') !== 'video/mp4' || c.headers.get('authorization') || !c.bytes) return no(400, 'invalid_upload');
      const [from, to, size] = range.slice(1).map(Number) as [number, number, number];
      const have = it.bytes.reduce((a, x) => a + x.length, 0);
      const { video_size, chunk_size, total_chunk_count: parts } = it.body.source_info;
      const last = it.bytes.length === parts - 1;
      if (from !== have || size !== video_size || to - from + 1 !== c.bytes.length || (last ? to !== size - 1 : c.bytes.length !== chunk_size)) return no(416, 'invalid_range');
      it.bytes.push(c.bytes);
      it.ranges!.push(range[0]);
      return new Response(null, { status: last ? 201 : 206 });
    }
    if (c.headers.get('authorization') !== `Bearer ${state.access.tiktok}`) return no(401, 'access_token_invalid', 'The access token is invalid or not found in the request.');
    const may = (scope: string) => state.scopes.tiktok.split(',').includes(scope);
    const path = c.url.pathname;
    const fields = c.query['fields']?.split(',') ?? [];
    if (path === '/v2/user/info/') {
      const all = {
        'user.info.basic': { open_id: TIKTOK_ME, union_id: 'u', avatar_url: 'https://p.example/a', display_name: 'Coach on TikTok' },
        'user.info.profile': { username: 'coach.tok', bio_description: 'Tennis for everyone', is_verified: false, profile_deep_link: 'https://vm.tiktok.com/x' },
        'user.info.stats': { follower_count: 1200, following_count: 30, likes_count: 45_000, video_count: 77 },
      };
      const user: Record<string, unknown> = {};
      for (const f of fields) {
        const [scope, group] = Object.entries(all).find(([, g]) => f in g) ?? [];
        if (!scope) return no(400, 'invalid_params');
        if (!may(scope)) return no(401, 'scope_not_authorized', 'The user did not authorize the scope required for completing this request.');
        user[f] = (group as Record<string, unknown>)[f];
      }
      return c.method === 'GET' && fields.length > 0 ? answer({ user }) : no(400, 'invalid_params');
    }
    if (c.method !== 'POST' || !c.json) return no(400, 'invalid_params');
    const b = c.json;
    const VIDEO = ['id', 'create_time', 'share_url', 'title', 'video_description', 'duration', 'width', 'height', 'like_count', 'comment_count', 'share_count', 'view_count', 'is_aigc'];
    if (path === '/v2/video/list/' || path === '/v2/video/query/') {
      if (!may('video.list')) return no(401, 'scope_not_authorized');
      if (fields.length === 0 || fields.some((f) => !VIDEO.includes(f))) return no(400, 'invalid_params');
      // 25 posts, one each day back from 2026-12-20, with ids that only text can hold.
      const all = Array.from({ length: 25 }, (_, i) => {
        const id = String(7_580_000_000_000_000_001n + BigInt(24 - i));
        return { id, create_time: Date.UTC(2026, 11, 20 - i, 12) / 1000, share_url: `https://www.tiktok.com/@coach.tok/video/${id}`, title: `post ${i}`, video_description: i === 1 ? '' : `post ${i} #tennis`, duration: 20, width: 1080, height: 1920, like_count: 10 + i, comment_count: 2, share_count: 1, view_count: 1000 + i, is_aigc: i === 0 };
      });
      if (path.endsWith('/query/')) {
        const ids = b.filters?.video_ids;
        return Array.isArray(ids) && ids.length <= 20 && only(b, ['filters']).length === 0 ? answer({ videos: all.filter((v) => ids.includes(v.id)) }) : no(400, 'invalid_params');
      }
      if (only(b, ['cursor', 'max_count']).length > 0 || !(b.max_count <= 20)) return no(400, 'invalid_params');
      const rest = all.filter((v) => b.cursor === undefined || v.create_time * 1000 < b.cursor);
      const page = rest.slice(0, b.max_count);
      return answer({ videos: page, cursor: page.length > 0 ? page.at(-1)!.create_time * 1000 : 0, has_more: rest.length > page.length });
    }
    if (path === '/v2/post/publish/creator_info/query/') return may('video.publish') ? answer(t.creator) : no(401, 'scope_not_authorized');
    if (path === '/v2/post/publish/status/fetch/') {
      const it = t.started.get(b.publish_id);
      if (!it) return no(400, 'invalid_publish_id');
      const now = it.status.length > 1 ? it.status.shift()! : it.status[0]!;
      return answer({ downloaded_bytes: 1, ...(typeof now === 'string' ? { status: now, fail_reason: '' } : now) });
    }
    const init = { '/v2/post/publish/video/init/': 'video', '/v2/post/publish/inbox/video/init/': 'draft', '/v2/post/publish/content/init/': 'photos' }[path];
    if (!init) return undefined;
    const source = b.source_info ?? {};
    const direct = init === 'video' || b.post_mode === 'DIRECT_POST';
    if (!may(direct ? 'video.publish' : 'video.upload')) return no(401, 'scope_not_authorized');
    const info = b.post_info ?? {};
    if (init === 'photos') {
      const { photo_images: images } = source;
      if (only(b, ['media_type', 'post_mode', 'post_info', 'source_info', 'is_aigc']).length > 0 || b.media_type !== 'PHOTO' || !['DIRECT_POST', 'MEDIA_UPLOAD'].includes(b.post_mode)) return no(400, 'invalid_params');
      if (only(source, ['source', 'photo_cover_index', 'photo_images']).length > 0 || source.source !== 'PULL_FROM_URL' || source.photo_cover_index !== 0 || !Array.isArray(images) || images.length < 1 || images.length > 35) return no(400, 'invalid_params');
      if ((info.title ?? '').length > 90 || (info.description ?? '').length > 4000) return no(400, 'invalid_params');
      if (only(info, direct ? ['title', 'description', 'privacy_level', 'disable_comment', 'auto_add_music', 'brand_content_toggle', 'brand_organic_toggle'] : ['title', 'description']).length > 0) return no(400, 'invalid_params');
    } else {
      if (only(b, init === 'video' ? ['post_info', 'source_info'] : ['source_info']).length > 0) return no(400, 'invalid_params');
      if (only(info, ['title', 'privacy_level', 'disable_comment', 'disable_duet', 'disable_stitch', 'video_cover_timestamp_ms', 'brand_content_toggle', 'brand_organic_toggle', 'is_aigc']).length > 0 || (info.title ?? '').length > 2200) return no(400, 'invalid_params');
    }
    if (direct) {
      if (typeof info.brand_content_toggle !== 'boolean' || typeof info.brand_organic_toggle !== 'boolean') return no(400, 'invalid_params', 'brand toggles are required');
      if (!(t.creator['privacy_level_options'] as string[]).includes(info.privacy_level)) return no(403, 'privacy_level_option_mismatch');
      if (info.brand_content_toggle && info.privacy_level === 'SELF_ONLY') return no(400, 'invalid_params', 'Branded content visibility cannot be set to private.');
    }
    const urls: string[] = source.photo_images ?? [source.video_url];
    if (source.source === 'PULL_FROM_URL') {
      if (urls.some((u) => typeof u !== 'string' || !u.startsWith('https://')) || (init !== 'photos' && only(source, ['source', 'video_url']).length > 0)) return no(400, 'invalid_params');
      if (!t.domain) return no(403, 'url_ownership_unverified');
    } else {
      const { video_size: size, chunk_size: part, total_chunk_count: parts } = source;
      const MB = 1024 * 1024;
      const fits = parts === 1 ? part === size && size <= 64 * MB : part >= 5 * MB && part <= 64 * MB && parts === Math.floor(size / part);
      if (source.source !== 'FILE_UPLOAD' || only(source, ['source', 'video_size', 'chunk_size', 'total_chunk_count']).length > 0 || !fits) return no(400, 'invalid_params');
    }
    const id = `${init === 'photos' ? 'p' : 'v'}_pub_url~v2.${++n}`;
    const upload = source.source === 'FILE_UPLOAD';
    t.started.set(id, { path: path.replace('/v2/post/publish/', ''), body: b, status: [...t.status], ...(upload ? { bytes: [], ranges: [] } : {}) });
    return answer({ publish_id: id, ...(upload ? { upload_url: `https://open-upload.tiktokapis.com/video/?upload_id=${id}&upload_token=t` } : {}) });
  };

  const THREADS_ME = '26300000000000001';
  const threads = (c: Call): Response | undefined => {
    const says = (code: number, message: string, status = 400) => json({ error: { message, type: 'OAuthException', code, fbtrace_id: 'x' } }, status);
    // Whole numbers of this size come out rounded in JavaScript, so nobody may rely on the one in here.
    const answer = (extra: object) => new Response(JSON.stringify({ token_type: 'bearer', ...extra }).replace('"ID"', THREADS_ME), { headers: { 'content-type': 'application/json' } });
    const long = () => ((state.access.threads = `at-threads-${++n}`), answer({ access_token: state.access.threads, expires_in: 5_184_000 }));
    const p = c.url.pathname;
    const q = c.query;
    if (p === '/oauth/access_token') {
      const f = c.form;
      if (c.method !== 'POST' || f['client_id'] !== '4400' || f['client_secret'] !== 'th-secret') return says(101, 'Error validating client secret.');
      if (f['grant_type'] !== 'authorization_code' || f['code'] !== 'good' || !f['redirect_uri']?.endsWith('/connect/threads/callback')) return json({ error_type: 'OAuthException', code: 400, error_message: 'This authorization code has been used' }, 400);
      return answer({ access_token: 'at-threads-short', user_id: 'ID' });
    }
    if (p === '/access_token') return q['grant_type'] === 'th_exchange_token' && q['client_secret'] === 'th-secret' && q['access_token'] === 'at-threads-short' ? long() : says(190, 'Session key invalid');
    if (p === '/refresh_access_token') return q['grant_type'] === 'th_refresh_token' && q['access_token'] === state.access.threads ? long() : says(190, 'Error validating access token: The session has been invalidated');
    if (p === '/v1.0/debug_token') return q['input_token'] === state.access.threads ? json({ data: { type: 'USER', is_valid: true, scopes: state.scopes.threads.split(' ').filter(Boolean) } }) : says(190, 'Invalid OAuth access token.');
    if (c.headers.get('authorization') !== `Bearer ${state.access.threads}`) return says(190, 'Error validating access token: The session has been invalidated');
    const path = p.replace('/v1.0/', '');
    const fields = (allowed: string[]) => Boolean(q['fields']) && q['fields']!.split(',').every((x) => allowed.includes(x));
    const metric = (name: string, value: object) => ({ name, period: 'day', title: name, id: `${THREADS_ME}/insights/${name}/day`, ...value });
    if (path === 'me') return fields(['id', 'username', 'name', 'threads_biography', 'is_verified']) ? json({ id: THREADS_ME, username: 'coach', name: 'Coach Threads', threads_biography: 'Tennis', is_verified: true }) : says(100, 'fields');
    if (c.method === 'GET' && path === `${THREADS_ME}/threads`) {
      const all = ['id', 'text', 'media_type', 'permalink', 'timestamp', 'has_replies', 'is_quote_post', 'topic_tag', 'link_attachment_url'];
      if (!fields(all) || !(Number(q['limit']) <= 100) || only(q, ['fields', 'since', 'until', 'limit', 'after']).length > 0) return says(100, 'fields');
      const post = (id: string, more = {}) => ({ id, text: `post ${id}`, media_type: 'TEXT_POST', permalink: `https://www.threads.com/@coach/post/${id}`, timestamp: '2026-12-20T10:00:00+0000', has_replies: true, is_quote_post: false, ...more });
      if (q['after'] === 'c3') return json({ data: [] });
      return q['after']
        ? json({ data: [post('603', { media_type: 'IMAGE', topic_tag: 'Tennis' })], paging: { cursors: { before: 'b', after: 'c3' } } })
        : json({ data: [post('601'), { id: '602', media_type: 'REPOST_FACADE', permalink: 'https://www.threads.com/@other/post/1', timestamp: '2026-12-19T10:00:00+0000' }], paging: { cursors: { before: 'a', after: 'c2' } } });
    }
    if (path === `${THREADS_ME}/threads_insights`) {
      const names = q['metric']!.split(',');
      if (names.includes('followers_count')) return names.length === 1 && !q['since'] && !q['until'] ? json({ data: [metric('followers_count', { total_value: { value: 410 } })] }) : says(100, 'since');
      if (!(Number(q['since']) >= 1712991600) || !(Number(q['until']) > Number(q['since'])) || Number(q['until']) * 1000 > Date.now()) return says(100, 'since');
      const day = (at: string, value: number) => ({ value, end_time: `${at}T08:00:00+0000` });
      return json({
        data: names.map((m) => (m === 'views' ? metric(m, { values: [day('2026-12-02', 30), day('2026-12-03', 12)] }) : m === 'clicks' ? metric(m, { link_total_values: [{ value: 5, link_url: 'https://a.example' }, { value: 2, link_url: 'https://b.example' }] }) : metric(m, { total_value: { value: 3 } }))),
      });
    }
    const insights = /^(\d+)\/insights$/.exec(path);
    if (insights) return insights[1] === '999' ? says(100, 'Unsupported get request') : json({ data: q['metric']!.split(',').map((m) => metric(m, { period: 'lifetime', values: [{ value: m === 'views' ? 90 : 2 }] })) });
    if (path === '601/conversation') {
      if (!fields(['id', 'text', 'username', 'permalink', 'timestamp', 'media_type', 'replied_to', 'is_reply_owned_by_me', 'hide_status']) || q['reverse'] !== 'true') return says(100, 'fields');
      const reply = (id: string, to: string, more = {}) => ({ id, text: `reply ${id}`, username: 'fan', permalink: `https://www.threads.com/@fan/post/${id}`, timestamp: '2026-12-21T10:00:00+0000', media_type: 'TEXT_POST', replied_to: { id: to }, is_reply_owned_by_me: false, hide_status: 'NOT_HUSHED', ...more });
      return json({ data: [reply('613', '611', { username: 'coach', is_reply_owned_by_me: true }), reply('612', '601'), reply('611', '601')] });
    }
    if (c.method === 'POST' && path === `${THREADS_ME}/threads`) {
      const f = c.form;
      const container = (id: string) => state.threads.get(id);
      const text = ['media_type', 'text', 'topic_tag', 'reply_control', 'is_made_with_ai', 'alt_text'];
      const allowed = { TEXT: [...text, 'link_attachment', 'reply_to_id'], IMAGE: [...text, 'image_url', 'is_carousel_item'], VIDEO: [...text, 'video_url', 'is_carousel_item'], CAROUSEL: [...text, 'children'] }[f['media_type'] ?? ''];
      if (!allowed || only(f, allowed).length > 0) return says(100, `Param ${only(f, allowed ?? [])[0]} is not supported`);
      if (f['media_type'] === 'TEXT' && !f['text']) return says(100, 'text');
      if (f['media_type'] === 'IMAGE' && !/^https?:\/\/.+\/m\/med_/.test(f['image_url'] ?? '')) return says(100, 'image_url');
      if (f['media_type'] === 'VIDEO' && !/^https?:\/\/.+\/m\/med_/.test(f['video_url'] ?? '')) return says(100, 'video_url');
      if (f['is_carousel_item'] && (f['text'] || f['topic_tag'] || f['reply_control'] || f['is_made_with_ai'])) return says(100, 'item');
      if (f['media_type'] === 'CAROUSEL') {
        const children = f['children']!.split(',');
        if (children.length < 2 || children.length > 20 || !children.every((id) => container(id)?.args['is_carousel_item'] === 'true' && container(id)!.status[0] === 'FINISHED')) return says(100, 'children');
      }
      state.threads.set(`c${++n}`, { args: f, status: f['media_type'] === 'IMAGE' || f['media_type'] === 'VIDEO' ? [...state.threadsStatus] : ['FINISHED'] });
      return json({ id: `c${n}` });
    }
    if (c.method === 'POST' && path === `${THREADS_ME}/threads_publish`) {
      const it = state.threads.get(c.form['creation_id'] ?? '');
      if (it?.status[0] !== 'FINISHED' && it?.status[0] !== 'PUBLISHED') return says(24, 'The requested resource does not exist');
      if (!it.id) {
        it.id = `80${++n}`;
        it.status = ['PUBLISHED'];
        state.posts.push({ network: 'threads', body: it.args });
      }
      return json({ id: it.id });
    }
    if (c.method === 'GET' && state.threads.has(path)) {
      const it = state.threads.get(path)!;
      const status = it.status.length > 1 ? it.status.shift()! : it.status[0]!;
      return fields(['status', 'error_message']) ? json({ id: path, status, ...(status === 'ERROR' ? { error_message: 'INVALID_DURATION' } : {}) }) : says(100, 'fields');
    }
    if (c.method === 'GET' && /^80\d+$/.test(path)) return json({ id: path, permalink: `https://www.threads.com/@coach/post/${path}` });
    if (c.method === 'POST' && path === '611/manage_reply') return ['true', 'false'].includes(c.form['hide']!) ? json({ success: true }) : says(100, 'hide');
    if (c.method === 'DELETE' && path === '601') return json({ success: true, deleted_id: '601' });
    return undefined;
  };

  const x = (c: Call): Response | undefined => {
    if (c.headers.get('authorization') !== `Bearer ${state.access.x}`) return json({ title: 'Unauthorized', type: 'about:blank', status: 401, detail: 'Unauthorized' }, 401);
    const path = c.url.pathname;
    const invalid = (message: string) => json({ errors: [{ message }], title: 'Invalid Request', detail: 'One or more parameters to your request was invalid.' }, 400);
    const user = { id: '900', name: 'Coach', username: 'coach', subscription_type: 'None', public_metrics: { followers_count: 12, following_count: 3, tweet_count: 44 } };
    const post = (id: string, extra = {}) => ({ id, text: `post ${id}`, author_id: '901', created_at: '2026-12-20T10:00:00.000Z', conversation_id: '500', public_metrics: { like_count: 2, impression_count: 90, reply_count: 1, retweet_count: 4, quote_count: 0, bookmark_count: 0 }, ...extra });
    if (path === '/2/users/me') return json({ data: user });
    if (['/2/users/900/tweets', '/2/users/900/mentions', '/2/tweets/search/recent'].includes(path)) {
      const search = path.endsWith('recent');
      const allowed = ['post.fields', 'max_results', 'pagination_token', 'start_time', 'end_time', 'expansions', 'user.fields', ...(search ? ['query'] : path.endsWith('/tweets') ? ['exclude'] : [])];
      const wrong = only(c.query, allowed);
      if (wrong.length > 0) return invalid(`The query parameter [${wrong[0]}] is not one of [${allowed.join(',')}]`);
      const size = Number(c.query['max_results']);
      if (size < (search ? 10 : 5) || size > 100) return invalid('max_results');
      const more = !c.query['pagination_token'];
      const ids = more ? ['501', '502', '503', '504', '505'] : ['506'];
      return json({
        data: ids.map((id) => post(id, id === '502' ? { note_post: { text: 'the whole long post' } } : c.query['post.fields']!.includes('non_public') ? { non_public_metrics: { url_link_clicks: 7, user_profile_clicks: 1 } } : {})),
        includes: c.query['expansions'] ? { users: [{ id: '901', name: 'Ada', username: 'ada' }] } : undefined,
        meta: { ...(more ? { next_token: 'n2' } : {}) },
      });
    }
    if (path === '/2/media/upload' && c.method === 'GET') {
      const next = state.xVideo.length > 1 ? state.xVideo.shift()! : state.xVideo[0]!;
      return json({ data: { id: c.query['media_id'], processing_info: { state: next, ...(next === 'failed' ? { error: { message: 'unsupported codec' } } : {}) } } });
    }
    if (path === '/2/media/upload') {
      const file = c.multipart?.get('media');
      if (!(file instanceof Blob) || c.multipart?.get('media_category') !== 'tweet_image' || file.size > 5 * 1024 * 1024) return invalid('media');
      state.media.set(`m${++n}`, { kind: file.type, bytes: [] });
      return json({ data: { id: `m${n}` } });
    }
    if (path === '/2/media/upload/initialize') {
      if (only(c.json, ['media_type', 'total_bytes', 'media_category']).length > 0 || c.json.media_category !== 'tweet_video') return invalid('initialize');
      state.media.set(`m${++n}`, { kind: c.json.media_type, bytes: [] });
      return json({ data: { id: `m${n}` } });
    }
    const chunk = /^\/2\/media\/upload\/(m\d+)\/(append|finalize)$/.exec(path);
    if (chunk) {
      const m = state.media.get(chunk[1]!)!;
      if (chunk[2] === 'finalize') return json({ data: { id: chunk[1], processing_info: { state: 'pending', check_after_secs: 1 } } });
      const file = c.multipart?.get('media') as Blob;
      if (Number(c.multipart?.get('segment_index')) !== m.bytes.length || file.size > 8 * 1024 * 1024) return invalid('segment');
      return file.arrayBuffer().then((b) => (m.bytes.push(new Uint8Array(b)), json({ data: {} }))) as unknown as Response;
    }
    if (path === '/2/media/metadata') {
      const m = state.media.get(c.json.id);
      if (!m || typeof c.json.metadata?.alt_text?.text !== 'string') return invalid('metadata');
      m.alt = c.json.metadata.alt_text.text;
      return json({ data: { id: c.json.id } });
    }
    if (path === '/2/tweets' && c.method === 'POST') {
      if (only(c.json, ['text', 'media', 'reply', 'made_with_ai']).length > 0) return invalid('unknown field');
      if (c.json.reply?.in_reply_to_tweet_id === '999') return json({ title: 'Forbidden', detail: 'You are not permitted to reply to this post.', status: 403 }, 403);
      state.posts.push({ network: 'x', body: c.json });
      return json({ data: { id: '777', text: c.json.text } }, 201);
    }
    if (/^\/2\/tweets\/\d+\/hidden$/.test(path) && c.method === 'PUT') return json({ data: { hidden: c.json.hidden } });
    return undefined;
  };

  const youtube = (c: Call): Response | undefined => {
    if (c.headers.get('authorization') !== `Bearer ${state.access.google}`) return google(401, 'authError', 'Invalid Credentials');
    const path = c.url.pathname;
    const q = c.query;
    const part = (allowed: string[]) => (q['part'] ?? '').split(',').every((p) => allowed.includes(p));
    const bad = (why: string) => google(400, 'badRequest', why);
    const video = { snippet: { title: 'Serve <em>', publishedAt: '2026-12-01T10:00:00Z' }, statistics: { viewCount: '1200', likeCount: '30' }, contentDetails: { duration: 'PT1M5S' }, status: { privacyStatus: 'public', uploadStatus: 'processed' }, processingDetails: { processingStatus: 'succeeded' } };
    if (path === '/youtube/v3/channels') {
      if (q['mine'] !== 'true' || !part(['snippet', 'statistics', 'contentDetails'])) return bad('channels');
      return json({ items: [{ id: 'UCcoach', snippet: { title: 'Coach TV', customUrl: '@coachtv' }, statistics: { viewCount: '5000', subscriberCount: '321', hiddenSubscriberCount: false, videoCount: '9' }, contentDetails: { relatedPlaylists: { uploads: 'UUcoach' } } }] });
    }
    if (path === '/youtube/v3/playlistItems') return q['playlistId'] === 'UUcoach' && part(['contentDetails']) ? json({ items: [{ contentDetails: { videoId: 'vid-1' } }, { contentDetails: { videoId: 'vid-gone' } }] }) : bad('playlistItems');
    if (path === '/youtube/v3/videos') return q['id'] && part(['snippet', 'statistics', 'contentDetails', 'status', 'processingDetails']) ? json({ items: q['id'].split(',').filter((id) => id !== 'vid-gone').map((id) => ({ id, ...video })) }) : bad('videos');
    if (path === '/v2/reports') {
      if (q['ids'] !== 'channel==MINE' || !/^\d{4}-\d\d-\d\d$/.test(q['startDate']!) || only(q, ['ids', 'startDate', 'endDate', 'metrics', 'dimensions', 'filters', 'sort', 'maxResults']).length > 0) return bad('report');
      if (q['dimensions'] === 'video' && (!q['sort'] || !(Number(q['maxResults']) <= 200))) return bad('The query is not supported.');
      const heads = [...(q['dimensions'] ?? '').split(',').filter(Boolean), ...q['metrics']!.split(',')];
      return json({ columnHeaders: heads.map((name) => ({ name })), rows: [heads.map((h, i) => (h === 'video' ? 'vid-1' : h === 'day' ? '2026-12-01' : i))] });
    }
    if (path === '/youtube/v3/commentThreads') {
      const filters = ['videoId', 'allThreadsRelatedToChannelId', 'id'].filter((f) => q[f]);
      if (filters.length !== 1 || !part(['snippet', 'replies']) || Number(q['maxResults']) > 100) return bad('commentThreads');
      const comment = (id: string, who: string) => ({ id, snippet: { textOriginal: `text ${id}`, authorDisplayName: who, authorChannelId: { value: who }, publishedAt: '2026-12-02T10:00:00Z', likeCount: 1 } });
      return json({ items: [{ snippet: { videoId: 'vid-1', totalReplyCount: 3, canReply: true, topLevelComment: comment('Ugx1', 'UCfan') }, replies: { comments: [comment('Ugx1.r1', 'UCcoach')] } }] });
    }
    if (path === '/youtube/v3/comments' && c.method === 'POST') return c.json?.snippet?.parentId === 'Ugx1' && c.json.snippet.textOriginal && q['part'] === 'snippet' ? json({ id: 'Ugx1.new' }) : bad('comments');
    if (path === '/youtube/v3/comments/setModerationStatus') return q['id'] && ['heldForReview', 'published'].includes(q['moderationStatus']!) ? new Response(null, { status: 204 }) : bad('moderation');
    if (path === '/upload/youtube/v3/thumbnails/set') {
      if (q['videoId'] !== 'new-video' || !['image/jpeg', 'image/png'].includes(c.headers.get('content-type')!) || !c.bytes?.length) return bad('thumbnail');
      state.thumbnails.push(q['videoId']);
      return json({ items: [{}] });
    }
    return undefined;
  };

  const business = (c: Call): Response | undefined => {
    if (c.headers.get('authorization') !== `Bearer ${state.access.google}`) return google(401, 'authError', 'Invalid Credentials');
    const q = c.query;
    const post = (s: string, body: any = {}) => ({ name: 'accounts/11/locations/22/localPosts/33', state: s, searchUrl: s === 'LIVE' ? 'https://local.google.com/place?p=33' : undefined, ...body });
    const bad = (why: string) => google(400, 'INVALID_ARGUMENT', why);
    switch (`${c.method} ${c.at}`) {
      case 'GET mybusinessaccountmanagement.googleapis.com/v1/accounts':
        return Number(q['pageSize'] ?? 20) <= 20 ? json({ accounts: [{ name: 'accounts/10', accountName: 'Our group', type: 'LOCATION_GROUP' }, { name: 'accounts/11', accountName: 'Eva Example', type: 'PERSONAL' }] }) : bad('pageSize');
      case 'GET mybusinessbusinessinformation.googleapis.com/v1/accounts/10/locations':
        return json({});
      case 'GET mybusinessbusinessinformation.googleapis.com/v1/accounts/11/locations':
        return q['readMask'] ? json({ locations: [{ name: 'locations/22', title: 'Tennis Hall', languageCode: 'de', storefrontAddress: { addressLines: ['Court Street 1'], locality: 'Linz' }, metadata: { mapsUri: 'https://maps.google.com/?cid=22', hasVoiceOfMerchant: true } }] }) : bad('readMask');
      case 'GET businessprofileperformance.googleapis.com/v1/locations/22:fetchMultiDailyMetricsTimeSeries': {
        const metrics = c.url.searchParams.getAll('dailyMetrics');
        if (metrics.length !== 7 || q['dailyRange.start_date.month'] !== '12' || !q['dailyRange.end_date.day']) return bad('dailyRange');
        const values = [{ date: { year: 2026, month: 12, day: 1 }, value: '5' }, { date: { year: 2026, month: 12, day: 2 } }];
        return json({ multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: metrics.map((dailyMetric) => ({ dailyMetric, timeSeries: { datedValues: values } })) }] });
      }
      case 'GET businessprofileperformance.googleapis.com/v1/locations/22/searchkeywords/impressions/monthly':
        return q['monthlyRange.start_month.year'] && q['monthlyRange.end_month.month'] ? json({ searchKeywordsCounts: [{ searchKeyword: 'tennis linz', insightsValue: { value: '40' } }, { searchKeyword: 'padel', insightsValue: { threshold: '15' } }] }) : bad('monthlyRange');
      case 'GET mybusiness.googleapis.com/v4/accounts/11/locations/22/reviews':
        return Number(q['pageSize']) <= 50 ? json({ averageRating: 4.5, totalReviewCount: 2, reviews: [{ reviewId: 'rev-1', starRating: 'FIVE', comment: 'Great', reviewer: { displayName: 'Jo' }, createTime: '2026-12-01T10:00:00Z' }, { reviewId: 'rev-2', starRating: 'FOUR' }] }) : bad('pageSize');
      case 'PUT mybusiness.googleapis.com/v4/accounts/11/locations/22/reviews/rev-1/reply':
        return c.json?.comment ? json({ comment: c.json.comment, reviewReplyState: 'PENDING', updateTime: '2026-12-23T10:00:00Z' }) : bad('comment');
      case 'GET mybusiness.googleapis.com/v4/accounts/11/locations/22/localPosts':
        return json({ localPosts: [post('LIVE', { summary: 'Open day', topicType: 'STANDARD' })] });
      case 'POST mybusiness.googleapis.com/v4/accounts/11/locations/22/localPosts': {
        const b = c.json;
        if (!['STANDARD', 'EVENT', 'OFFER'].includes(b.topicType) || (b.topicType === 'STANDARD') !== !b.event || (b.callToAction?.actionType === 'CALL' && b.callToAction.url)) return bad('post');
        state.posts.push({ network: 'gbp', body: b });
        return json(post(state.localPost.shift()!, b));
      }
      case 'GET mybusiness.googleapis.com/v4/accounts/11/locations/22/localPosts/33':
        return json(post(state.localPost.length > 1 ? state.localPost.shift()! : state.localPost[0]!));
    }
    return undefined;
  };

  const linkedIn = (c: Call): Response | undefined => {
    const app = c.headers.get('authorization') === `Bearer ${state.access.linkedin}` ? 'linkedin' : c.headers.get('authorization') === `Bearer ${state.access.linkedin_pages}` ? 'linkedin_pages' : undefined;
    const says = (status: number, code: string, message: string) => json({ status, code, message }, status);
    const path = decodeURIComponent(c.url.pathname);
    if (path.startsWith('/dms-uploads/')) {
      const [, , kind, id, part] = path.split('/');
      // Photos need the token, parts of a video must come without it.
      if ((kind === 'image') !== Boolean(app)) return says(401, 'UNAUTHORIZED', 'token');
      state.media.get(id!)!.bytes[Number(part)] = c.bytes!;
      return new Response(null, { status: kind === 'image' ? 201 : 200, headers: { etag: `"tag-${part}"` } });
    }
    if (!app) return says(401, 'INVALID_ACCESS_TOKEN', 'Invalid access token');
    if (path === '/v2/userinfo') return json({ sub: 'pErSon', name: 'Eva Example' });
    if (c.headers.get('linkedin-version') !== '202611' || c.headers.get('x-restli-protocol-version') !== '2.0.0') return says(400, 'VERSION_MISSING', 'A version must be present.');
    const me = app === 'linkedin' ? 'urn:li:person:pErSon' : 'urn:li:organization:55';
    // Names inside ids have to be encoded, the brackets around them must not be.
    const search = c.url.search;
    if (/[?&](?:author|organization|organizationalEntity)=urn:/.test(search) || (c.query['timeIntervals'] && !search.includes('timeIntervals=(timeRange:(start:'))) return says(400, 'ILLEGAL_ARGUMENT', 'encoding');
    const range = /start:(\d+),end:(\d+)/.exec(search);
    const day = (value: object) => ({ timeRange: { start: Number(range![1]), end: Number(range![1]) + 86_400_000 }, ...value });
    switch (`${c.method} ${path}`) {
      case 'GET /rest/organizationAcls':
        return c.query['q'] === 'roleAssignee' ? json({ elements: [{ role: 'ANALYST', organization: 'urn:li:organization:66', roleAssignee: 'urn:li:person:abc' }, { role: 'ADMINISTRATOR', organization: 'urn:li:organization:55', roleAssignee: 'urn:li:person:abc' }] }) : says(400, 'ILLEGAL_ARGUMENT', 'q');
      case 'GET /rest/organizations/55':
        return json({ localizedName: 'Tennis GmbH', vanityName: 'tennis-gmbh' });
      case 'GET /rest/posts':
        return c.headers.get('x-restli-method') === 'FINDER' && c.query['author'] === me ? json({ elements: [{ id: 'urn:li:share:1', commentary: 'We \\(Tern\\) {hashtag|\\#|tennis}', publishedAt: 1_764_000_000_000, content: { article: { source: 'https://a.example' } } }] }) : says(403, 'ACCESS_DENIED', 'no');
      case 'POST /rest/posts': {
        const b = c.json;
        const extra = only(b, ['author', 'commentary', 'visibility', 'distribution', 'lifecycleState', 'isReshareDisabledByAuthor', 'content']);
        if (b.author !== me || extra.length > 0 || (b.content?.multiImage && b.content.multiImage.images.length < 2)) return says(400, 'INVALID_VALUE_FOR_FIELD', 'post');
        state.posts.push({ network: app, body: b });
        return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:88' } });
      }
      case 'GET /rest/organizationalEntityShareStatistics':
        return json({ elements: [day({ totalShareStatistics: { impressionCount: 100, clickCount: 4, likeCount: 3, commentCount: 2, shareCount: 1, engagement: 0.1, uniqueImpressionsCount: 80 } })] });
      case 'GET /rest/organizationalEntityFollowerStatistics':
        return json({ elements: [day({ followerGains: { organicFollowerGain: 6, paidFollowerGain: 0 } })] });
      case 'GET /rest/organizationPageStatistics':
        return json({ elements: [day({ totalPageStatistics: { views: { allPageViews: { pageViews: 9 } } } })] });
      case 'GET /rest/networkSizes/urn:li:organization:55':
        return c.query['edgeType'] === 'COMPANY_FOLLOWED_BY_MEMBER' ? json({ firstDegreeSize: 1500 }) : says(400, 'ILLEGAL_ARGUMENT', 'edgeType');
      case 'GET /rest/socialActions/urn:li:share:1/comments':
        return json({ elements: [{ id: '5', commentUrn: 'urn:li:comment:(urn:li:activity:1,5)', actor: 'urn:li:person:x', message: { text: 'Nice' }, created: { time: 1_764_000_100_000 }, likesSummary: { totalLikes: 1 }, commentsSummary: { aggregatedTotalComments: 1 } }] });
      case 'GET /rest/socialActions/urn:li:comment:(urn:li:activity:1,5)/comments':
        return json({ elements: [{ id: '6', commentUrn: 'urn:li:comment:(urn:li:activity:1,6)', actor: me, message: { text: 'Thanks' } }] });
      case 'POST /rest/socialActions/urn:li:comment:(urn:li:activity:1,5)/comments':
        return c.json.actor === me && c.json.object === 'urn:li:activity:1' && c.json.parentComment && c.json.message.text ? json({ commentUrn: 'urn:li:comment:(urn:li:activity:1,7)' }, 201) : says(400, 'INVALID_VALUE_FOR_FIELD', 'comment');
    }
    const media = /^\/rest\/(images|videos)(?:\/(urn:li:(?:image|video):\w+))?$/.exec(path);
    if (media && c.method === 'POST' && c.query['action'] === 'initializeUpload') {
      const kind = media[1] === 'images' ? 'image' : 'video';
      const { owner, fileSizeBytes: size } = c.json.initializeUploadRequest;
      if (owner !== me) return says(403, 'ACCESS_DENIED', 'owner');
      const id = `${kind}${++n}`;
      state.media.set(id, { kind, bytes: [], owner });
      const at = (part: number) => `https://www.linkedin.com/dms-uploads/${kind}/${id}/${part}`;
      if (kind === 'image') return json({ value: { uploadUrl: at(0), image: `urn:li:image:${id}` } });
      const PART = 4 * 1024 * 1024;
      const uploadInstructions = Array.from({ length: Math.ceil(size / PART) }, (_, i) => ({ firstByte: i * PART, lastByte: Math.min(size, (i + 1) * PART) - 1, uploadUrl: at(i) }));
      return json({ value: { video: `urn:li:video:${id}`, uploadInstructions, uploadToken: 'up' } });
    }
    if (path === '/rest/videos' && c.query['action'] === 'finalizeUpload') {
      const f = c.json.finalizeUploadRequest;
      const m = state.media.get(f.video.split(':').pop())!;
      return f.uploadToken === 'up' && f.uploadedPartIds.join() === m.bytes.map((_, i) => `tag-${i}`).join() ? json({}) : says(400, 'INVALID_VALUE_FOR_FIELD', 'parts');
    }
    if (media?.[2] && c.method === 'GET') {
      // The permission for personal profiles can write but not read.
      if (app === 'linkedin') return says(403, 'ACCESS_DENIED', 'Not enough permissions to access: images.GET');
      return json({ status: state.linkedInStatus.length > 1 ? state.linkedInStatus.shift() : state.linkedInStatus[0] });
    }
    return undefined;
  };

  /** Facebook's part of the Graph API: install it as `meta.state.override`. */
  const facebook: Handler = async (c) => {
    const own = await state.metaOverride?.(c);
    if (own) return own;
    const { params: p } = c;
    const says = (code: number, message: string) => json({ error: { code, message, type: 'OAuthException' } }, 400);
    if (c.path === 'oauth/access_token') return json({ access_token: p['fb_exchange_token'] ? 'LONG' : 'SHORT', expires_in: 5_184_000 });
    if (c.path === 'debug_token') return json({ data: { is_valid: true, user_id: '77', scopes: ['pages_show_list', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_posts', 'pages_manage_engagement', 'read_insights', 'business_management'] } });
    if (c.path === 'me') return json({ id: '77', name: 'Eva Example' });
    if (c.path === 'me/accounts') return json({ data: [{ id: '700', name: 'Tennis Page', access_token: 'PAGE', username: 'tennispage', link: 'https://www.facebook.com/tennispage', followers_count: 250 }, { id: '701', name: 'No rights here' }] });
    if (!/^70\d/.test(c.path)) return undefined;
    if (p['access_token'] !== 'PAGE') return says(190, 'Error validating access token');
    if (c.method === 'POST') {
      switch (c.path) {
        case '700/photos':
          if (!/^https?:\/\/.+\/m\/med_/.test(p['url'] ?? '') || only(p, ['url', 'caption', 'published', 'alt_text_custom', 'access_token', 'appsecret_proof']).length > 0) return says(100, 'photo');
          if (p['published'] === 'true') state.pagePost = p;
          return json(p['published'] === 'true' ? { id: '70801', post_id: '700_801' } : { id: `7080${++n}` });
        case '700/feed':
          if (!p['message'] && !p['link'] && !p['attached_media[0]']) return says(100, 'empty');
          state.pagePost = p;
          return json({ id: '700_802' });
        case '700/video_reels':
          if (p['upload_phase'] === 'start') return json({ video_id: '70900', upload_url: 'https://rupload.facebook.com/video-upload/70900' });
          if (p['upload_phase'] !== 'finish' || p['video_id'] !== '70900' || p['video_state'] !== 'PUBLISHED') return says(100, 'finish');
          state.pagePost = p;
          return json({ success: true });
        case '700/photo_stories':
          return p['photo_id']?.startsWith('7080') && only(p, ['photo_id', 'access_token', 'appsecret_proof']).length === 0 ? json({ success: true, post_id: 811 }) : says(100, 'photo_id');
        case '700/video_stories':
          if (p['upload_phase'] === 'start') return json({ video_id: '70900', upload_url: 'https://rupload.facebook.com/video-upload/70900' });
          return p['upload_phase'] === 'finish' && p['video_id'] === '70900' && only(p, ['upload_phase', 'video_id', 'access_token', 'appsecret_proof']).length === 0
            ? json({ success: true, post_id: '812' })
            : says(100, 'finish');
        case '700/videos':
          state.pagePost = p;
          return p['file_url'] ? json({ id: '70901' }) : says(389, 'file_url');
        case '70900/thumbnails':
        case '70901/thumbnails':
          state.thumbnails.push(c.path);
          return p['source']?.startsWith('file:image/') && p['is_preferred'] === 'true' ? json({ success: true }) : says(100, 'thumbnail');
        case '700_801_5/comments':
          return p['message'] ? json({ id: '700_801_9' }) : says(100, 'message');
        case '700_801_5':
          return ['true', 'false'].includes(p['is_hidden']!) ? json({ success: true }) : says(100, 'is_hidden');
      }
      return undefined;
    }
    if (c.path === '700') return json({ id: '700', name: 'Tennis Page', followers_count: 260, link: 'https://www.facebook.com/tennispage' });
    if (c.path === '700/stories') {
      return json({ data: [{ post_id: '812', status: 'PUBLISHED', media_type: 'video', url: 'https://facebook.com/stories/700/812' }, { post_id: 811, status: 'PUBLISHED', media_type: 'photo', url: 'https://facebook.com/stories/700/811' }] });
    }
    if (c.path === '700/published_posts') {
      return json({ data: [{ id: '700_801', message: 'Hello', created_time: '2026-12-10T10:00:00+0000', permalink_url: 'https://www.facebook.com/700/posts/801', reactions: { summary: { total_count: 5 } }, comments: { summary: { total_count: 2 } } }, { id: '700_700', created_time: '2026-10-10T10:00:00+0000' }] });
    }
    if (/^700_\d+\/insights$/.test(c.path)) {
      if (c.path === '700_999/insights') return says(100, 'Unsupported get request');
      const metrics = p['metric']!.split(',');
      if (metrics.length > 1 && metrics.includes('post_clicks')) return says(100, 'The value must be a valid insights metric');
      return metrics[0] === 'post_clicks' ? says(100, 'The value must be a valid insights metric') : json({ data: metrics.map((name) => ({ name, period: 'lifetime', values: [{ value: 11 }] })) });
    }
    if (c.path === '700/insights') {
      const days: number[] = [];
      // Facebook marks each day with the moment it ends, at midnight in its own time zone.
      for (let t = Number(p['since']) + 8 * 3600; t <= Number(p['until']); t += 86_400) days.push(t);
      return json({ data: p['metric']!.split(',').map((name) => ({ name, period: 'day', values: days.map((t) => ({ value: 2, end_time: new Date(t * 1000).toISOString() })) })) });
    }
    if (c.path === '700_801/comments') return json({ data: [{ id: '700_801_5', message: 'When?', created_time: '2026-12-11T10:00:00+0000', is_hidden: false, like_count: 1, comment_count: 2, comments: { data: [{ id: '700_801_6', message: 'Soon', from: { id: '700', name: 'Tennis Page' } }] } }] });
    if (c.path === '70900' || c.path === '70901') return json(p['fields'] === 'status' ? { status: state.reel } : { permalink_url: '/reel/70900/' });
    if (/^700_80\d$/.test(c.path)) return json({ permalink_url: `https://www.facebook.com/700/posts/${c.path.slice(4)}` });
    return undefined;
  };

  const net: NetHandler = async (url, init) => {
    const call = toCall(url, init);
    state.calls.push(call);
    if (init.redirect !== 'manual') throw new Error(`redirects are followed at ${call.at}`);
    const own = (await state.override?.(call)) ?? tokens(call);
    if (own) return own;
    const answer =
      url.hostname === 'graph.threads.com' ? threads(call)
      : url.hostname.endsWith('.tiktokapis.com') ? tiktok(call)
      : url.hostname === 'api.x.com' ? x(call)
      : url.hostname === 'www.googleapis.com' || url.hostname === 'youtubeanalytics.googleapis.com' ? youtube(call)
      : url.hostname.endsWith('.googleapis.com') ? business(call)
      : url.hostname.endsWith('linkedin.com') ? linkedIn(call)
      : url.hostname === 'rupload.facebook.com' ? (call.at.endsWith('/video-upload/v27.0/70900') && call.headers.get('authorization') === 'OAuth PAGE' && call.headers.get('file_url') ? json({ success: true }) : json({ debug_info: { type: 'ProcessingFailedError', message: 'Request processing failed' } }, 400))
      : undefined;
    if (!answer) throw new Error(`unexpected call: ${call.method} ${url}`);
    return answer;
  };
  return { state, net, facebook };
}

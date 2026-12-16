# Tern: a self-hosted Instagram marketing MCP server

**English** | [Deutsch](README.de.md)

Tern is a self-hosted replacement for the hosted Otto MCP connector, scoped to Instagram. It has two parts:

- **`server/`**: an MCP server and small web app (TypeScript, Node 22.13+). It reads your Instagram posts, insights and comments, replies to and hides comments, publishes images, carousels and reels, keeps a media library, and schedules posts that a workspace owner approves in the browser. It talks to the Instagram Graph API through Facebook Login.
- **`plugin/`**: a Claude Code plugin with 36 marketing skills (weekly review, reel diagnosis, caption writer, carousel designer, posting plan and more). They are adapted from the MIT-licensed Otto Content Skills and pointed at Tern's tools.

Otto's server is closed source, so Tern is a clean implementation, not a copy. Its tool names and arguments follow what Otto's skills expect. The `otto_*` tools are renamed `tern_*`, and the Otto name and logo are not used (see `plugin/NOTICE`).

```
AI client (Claude Code, claude.ai, ...)  ──MCP over HTTPS + OAuth 2.1──▶  Tern server  ──Graph API v27.0──▶  Instagram
                                                                            │  SQLite (tokens encrypted)
Workspace owner's browser  ──sign in, connect Instagram, approve posts──▶  ┘  media files on disk
```

## What you need

1. **A server with a public HTTPS address**, for example a small VPS behind Caddy, or a Cloudflare Tunnel. Three things depend on it:
   - **Publishing.** Instagram downloads every image and video from a URL you give it, so the media must be reachable from the internet.
   - **The OAuth issuer.** The MCP SDK refuses an `http://` issuer anywhere except `localhost`.
   - **claude.ai custom connectors**, which need a public HTTPS URL.

   For reading only, `http://localhost` works with Claude Code on the same machine.
2. **An Instagram professional account** (Business or Creator) linked to a Facebook Page. The person who connects it must be able to manage that Page.
3. **A Meta app**, described below.

## 1. Create the Meta app

Meta's guide: <https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login>.

1. At <https://developers.facebook.com/apps>, create a **Business** app and add the **Facebook Login for Business** product.
2. In Facebook Login settings, add this to **Valid OAuth Redirect URIs**: `https://YOUR-HOST/connect/meta/callback`. It must match `PUBLIC_BASE_URL` exactly.
3. Tern asks for these permissions: `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, `business_management`. If you use a Facebook Login for Business *configuration* instead, put its id in `META_LOGIN_CONFIG_ID` and include the same permissions in it.
4. While the app is in **Development** mode, only people with a role on the app (admin, developer or tester) can connect. That is all you need for your own and your team's accounts; add teammates under **App roles**. App Review and Business Verification are only needed to connect accounts of people outside the app.
5. Copy the **App ID** and **App Secret** from App settings > Basic.

## 2. Run the server

```bash
cd server
npm ci
cp .env.example .env
npm run cli -- gen-key        # paste the output into ENCRYPTION_KEY in .env
```

Fill in `PUBLIC_BASE_URL`, `META_APP_ID` and `META_APP_SECRET` in `.env`. Behind a reverse proxy, also set `TRUST_PROXY=loopback` (or the proxy's address). Then create your login and a workspace:

```bash
npm run cli -- user:add --email you@example.com --name "Your Name"     # prints a generated password once
npm run cli -- workspace:add --name "My Brand" --owner you@example.com
npm run cli -- workspace:member --workspace ws_... --email teammate@example.com --role member   # optional
```

Build and start:

```bash
npm run build && npm start
```

`npm run dev` runs it with live reload. Run one instance only: the scheduler runs in-process and the database is SQLite. Back up `DATA_DIR` and `ENCRYPTION_KEY` together.

## 3. Connect Instagram

Open `https://YOUR-HOST`, sign in, and click **Connect Instagram** on the workspace page. Facebook asks which Pages and Instagram accounts to share; keep every permission switched on. The workspace page then lists the accounts. Tokens are stored encrypted. Tern uses the Page token, which does not expire unless you revoke access or change your Facebook password. If Meta rejects a token later, Tern flags the connection and tools reply `reconnect_required` with the link to fix it.

## 4. Connect Claude

**Claude Code: just the MCP server**

```bash
claude mcp add --transport http tern https://YOUR-HOST/mcp
```

Then run `/mcp` in Claude Code and choose **Authenticate**. A browser window opens: sign in to Tern, pick the workspace, click **Allow**.

**Claude Code: with the skills (plugin)**

```bash
export TERN_MCP_URL=https://YOUR-HOST/mcp     # before starting Claude Code; defaults to http://localhost:8787/mcp
```

In Claude Code:

```
/plugin marketplace add /path/to/instagram-otto
/plugin install tern@tern
```

**claude.ai**: Settings → Connectors → Add custom connector → `https://YOUR-HOST/mcp`.

You can revoke a connected app at any time on the workspace page under **Connect an AI client**.

## Tools

| Tool | What it does |
|---|---|
| `tern_list_workspaces`, `tern_list_connections`, `tern_connect_link`, `tern_health` | Workspace, connection status, connect link, health check |
| `meta_page_list` | Facebook Pages with their Instagram account ids |
| `meta_ig_list_media` | Posts with caption, type, permalink, counts, reel length (`durationSec`), media links |
| `meta_ig_media_insights` | Per-post metrics (up to 25 posts). Unsupported metrics are skipped per post; one bad id doesn't fail the batch |
| `meta_ig_account_insights` | Daily or total account metrics. Windows over 30 days are split automatically; the end date is exclusive |
| `meta_ig_list_comments` | Comments with replies |
| `meta_ig_business_discovery` | Public numbers and recent posts of another business or creator account |
| `meta_ig_reply_comment`, `meta_ig_set_comment_hidden` | Public reply or hide; needs `confirm: true` |
| `meta_ig_publish_image`, `meta_ig_publish_carousel`, `meta_ig_publish_reel` | Publish now; needs `confirm: true`; returns the permalink |
| `tern_publish_status` | Follow a publish job that was still processing |
| `media_create_upload`, `media_complete`, `media_list`, `media_get` | Media library. Direct or multipart upload; PNG and WebP become JPEG |
| `channel_submit_plan` | Schedule a post; an owner approves it at `approveUrl` (or the workspace auto-approves) |
| `tern_schedule_list`, `tern_schedule_move`, `tern_schedule_cancel` | List, move and cancel. A scheduled post changes only after an owner confirms in the browser |

## Safety model

- **Two layers on public actions.** Every public write (reply, hide, publish) needs `confirm: true` in the tool call. Scheduled posts also wait for a workspace **owner** to approve them in the web app, unless you turn on auto-approve. Members can draft and schedule but not approve.
- **MCP auth.** OAuth 2.1 with PKCE, dynamic client registration, and tokens bound to this server's `/mcp` resource. Refresh tokens rotate, and reusing an old one revokes the whole grant. Removing someone from a workspace or changing their password revokes their tokens.
- **Meta tokens.** Encrypted with AES-256-GCM, never logged, and sent with `appsecret_proof`. Every id that goes into a Graph API path is validated as numeric.
- **Media links.** Upload and download links are HMAC-signed and expire. Download links for Meta last 24 hours; viewing links last 1 hour.
- **Web app.** CSRF tokens plus an Origin check, `SameSite=Lax` HttpOnly cookies, and a CSP that blocks framing. Login attempts are rate-limited.
- **No double posts.** If a publish call times out, Tern asks Instagram whether it went through before reporting failure. A publish interrupted by a restart is marked failed, never retried automatically.

## Tests

```bash
cd server && npm test
```

There are 51 tests: unit tests, plus an end-to-end suite that runs the real server against a fake Graph API. The fake enforces `appsecret_proof`, rejects reel-only metrics on feed posts, enforces 30-day insight windows and the 100-follower rule, downloads media URLs during container creation, and moves reels through IN_PROGRESS to FINISHED. The suite covers the OAuth flow (including code replay and refresh-token reuse), connecting Instagram, every read tool, uploads (including multipart and PNG→JPEG), publishing all three formats, the uncertain-publish case, approvals with CSRF, the scheduler, and reconnecting after a dead token.

## Known limits

- **Not yet run against the live Graph API.** That needs your Meta app. The code follows Meta's v27.0 documentation. For a first live check: `tern_health`, then a read, then publish to a test account.
- **Facebook Login only.** The Instagram account must be linked to a Page. Instagram Login (no Page) is not implemented; it also lacks business discovery and `media_product_type`.
- **Not supported:** Stories, DMs and hashtag search. Facebook Pages, LinkedIn, YouTube, GA4, Search Console, Business Profile and ads are left to other connectors; the skills handle their absence.
- **`follower_count`.** Otto's skills use this account metric, but it no longer appears in Meta's metric table. Tern passes it through and lists it under `errors` if Meta refuses it.
- **`ig_reels_avg_watch_time` units.** Meta's reference gives no unit. Tern reports milliseconds, as Otto observed on live accounts.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" alt="Tern" height="80">
  </picture>
</p>

# Tern: a self-hosted Instagram marketing MCP server

**English** | [Deutsch](README.de.md)

Tern is a self-hosted replacement for the hosted Otto MCP connector, scoped to Instagram. It has two parts:

- **`server/`**: an MCP server and small web app (TypeScript, Node 22.13+). It reads your Instagram posts, insights and comments, replies to and hides comments, publishes images, carousels and reels, keeps a media library, and schedules posts that a workspace owner approves in the browser. It talks to the Instagram Graph API through Facebook Login.
- **`plugin/`**: a Claude Code plugin with 37 marketing skills (weekly review, reel diagnosis, caption writer, carousel designer, posting plan and more). 36 of them are adapted from the MIT-licensed Otto Content Skills and pointed at Tern's tools. `reel-editor` is Tern's own: it cuts your filmed clips into a finished reel.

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

Fill in `PUBLIC_BASE_URL`, `META_APP_ID` and `META_APP_SECRET` in `.env`. Behind a reverse proxy, also set `TRUST_PROXY=loopback` (or the proxy's address); for Apache, see [Running behind Apache](#running-behind-apache). Then create your login and a workspace:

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

Tern's web app speaks English, German and Polish. It follows the browser's language; the links at the bottom of each page switch it. Claude answers in the language you write in either way.

Open `https://YOUR-HOST`, sign in, and click **Connect Instagram** on the workspace page. Facebook asks which Pages and Instagram accounts to share; keep every permission switched on. The workspace page then lists the accounts. Tokens are stored encrypted. Tern uses the Page token, which does not expire unless you revoke access or change your Facebook password. If Meta rejects a token later, Tern flags the connection and tools reply `reconnect_required` with the link to fix it.

## 4. Connect Claude

**Claude Code: just the MCP server**

```bash
claude mcp add --transport http tern https://YOUR-HOST/mcp
```

Then run `/mcp` in Claude Code and choose **Authenticate**. A browser window opens: sign in to Tern, pick the workspace, click **Allow**. The app can then use only that workspace. If you belong to several, you can tick a box to allow all of them.

**Claude Code: with the skills (plugin)**

```bash
export TERN_MCP_URL=https://YOUR-HOST/mcp     # before starting Claude Code; defaults to http://localhost:8787/mcp
```

In Claude Code:

```
/plugin marketplace add /path/to/tern
/plugin install tern@tern
```

The `reel-editor` skill works on a Mac only, because the editing happens on your computer. It needs Node 20+, [ffmpeg](https://ffmpeg.org) (`brew install ffmpeg`, version 8 or later for HDR clips) and Apple's command line tools (`xcode-select --install`). Automatic captions need macOS 26 or later. Put your clips in a folder and ask Claude Code: "Make a reel from the clips in reels/serve-tip/clips."

**claude.ai**: Settings → Connectors → Add custom connector → `https://YOUR-HOST/mcp`.

You can revoke a connected app at any time on the workspace page under **Connect an AI client**.

## Running behind Apache

This runs Tern on the same server as Apache. Apache handles HTTPS and passes requests on to Tern, which listens only on `127.0.0.1:8787`.

Tern needs a host name of its own, such as `tern.example.com`. It can't share a site under a path like `example.com/tern`, because its OAuth and MCP addresses (`/.well-known/...`, `/authorize`, `/token`, `/mcp`) must be at the root of the host. Point the name at your server in DNS and make sure your certificate covers it: a wildcard certificate does, otherwise get a certificate for the new name.

**1. Configure Tern.** In `server/.env`:

```bash
PUBLIC_BASE_URL=https://tern.example.com   # the address people open, without a path
HOST=127.0.0.1                             # listen on loopback only, so Apache is the only way in
PORT=8787
TRUST_PROXY=loopback                       # trust the X-Forwarded-For header that Apache adds
```

Don't skip `TRUST_PROXY`. Without it every request seems to come from Apache's address, so everyone shares the rate limits Tern keeps per address: 10 failed sign-in attempts per 15 minutes, 50 OAuth token requests per 15 minutes and 20 client registrations per hour. A few wrong passwords would lock out the whole team. If Apache runs on another machine, set `HOST` to an address Apache can reach, firewall that port so only Apache can connect, and set `TRUST_PROXY` to Apache's IP address.

**2. Enable Apache's proxy modules.** On Debian and Ubuntu:

```bash
sudo a2enmod proxy proxy_http headers ssl
```

On RHEL, Fedora and related systems these modules are loaded by default (`mod_ssl` comes in its own package, which you already have if Apache serves HTTPS). If SELinux is enforcing, as it is there by default, allow Apache to connect to Tern:

```bash
sudo setsebool -P httpd_can_network_connect 1
```

**3. Add a virtual host.** Save this as `/etc/apache2/sites-available/tern.conf` and run `sudo a2ensite tern` (Debian, Ubuntu), or save it as `/etc/httpd/conf.d/tern.conf` (RHEL, Fedora). Use your host name and certificate paths, and add any other lines your HTTPS sites share, such as certbot's `Include /etc/letsencrypt/options-ssl-apache.conf`.

```apache
<VirtualHost *:80>
    ServerName tern.example.com
    Redirect permanent / https://tern.example.com/
</VirtualHost>

<VirtualHost *:443>
    ServerName tern.example.com

    SSLEngine on
    SSLCertificateFile    /etc/letsencrypt/live/tern.example.com/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/tern.example.com/privkey.pem

    # Pass everything to Tern. Don't put a password prompt or an IP allowlist in front of it:
    # Meta downloads media from /m/..., and AI clients sign in through /.well-known/..., /authorize and /token.
    ProxyPass        / http://127.0.0.1:8787/
    ProxyPassReverse / http://127.0.0.1:8787/
    ProxyPreserveHost On
    RequestHeader set X-Forwarded-Proto "https"

    # "Publish now" tool calls wait up to PUBLISH_WAIT_SECONDS (default 50) before answering.
    ProxyTimeout 120
</VirtualHost>
```

**4. Check the config and reload Apache.**

```bash
sudo apachectl configtest
sudo systemctl reload apache2      # the service is called httpd on RHEL and Fedora
curl https://tern.example.com/healthz
```

The last command should print `{"ok":true}`.

**5. Keep Tern running** with systemd. Save this as `/etc/systemd/system/tern.service`:

```ini
[Unit]
Description=Tern MCP server
After=network-online.target
Wants=network-online.target

[Service]
User=tern
WorkingDirectory=/opt/tern/server
ExecStart=/usr/bin/node dist/src/index.js
Environment=NODE_ENV=production
Restart=on-failure
# When it stops, Tern first finishes the posts Instagram is still processing. That can take 10 minutes.
TimeoutStopSec=11min

[Install]
WantedBy=multi-user.target
```

Set `User` to the account that owns the `server` folder, `WorkingDirectory` to that folder (Tern reads `.env` from it and keeps `data/` in it), and `ExecStart` to your Node binary (`command -v node` shows it; Node 22.13 or later). Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tern
sudo journalctl -u tern -f         # follow the log
```

**If something goes wrong**

- **503 Service Unavailable:** Apache can't reach Tern. On the server, check `systemctl status tern` and `curl http://127.0.0.1:8787/healthz`. On RHEL and Fedora, check the SELinux setting from step 2.
- **"Cross-site sign-in blocked" or "Cross-site request blocked":** `PUBLIC_BASE_URL` doesn't match the address in the browser. Check the `https://`, the host name, and that there's no port in it.
- **413 Request Entity Too Large on uploads:** something in front of Tern limits request size, usually ModSecurity (its `SecRequestBodyLimit` and `SecRequestBodyNoFilesLimit` settings). Tern sends up to 32 MB in one upload request and splits bigger files into 16 MB parts, so allow at least 32 MB for the Tern host.
- **502 Proxy Error on a slow tool call**, with `The timeout specified has expired` in Apache's error log: Tern took longer than `ProxyTimeout`. Raise it, and keep it above `PUBLISH_WAIT_SECONDS`.

## Tools

| Tool | What it does |
|---|---|
| `tern_list_workspaces`, `tern_list_connections`, `tern_connect_link`, `tern_health` | Workspace, connection status, connect link, health check |
| `meta_page_list` | Facebook Pages with their Instagram account ids |
| `meta_ig_list_media` | Posts with caption, type, permalink, counts, reel length (`durationSec`), media links |
| `meta_ig_media_insights` | Per-post metrics (up to 25 posts). Unsupported metrics are skipped per post; one bad id doesn't fail the batch |
| `meta_ig_account_insights` | Daily or total account metrics. Windows over 30 days are split automatically; the end date is exclusive |
| `meta_ig_list_comments` | Comments with replies (up to 200 per comment) |
| `meta_ig_business_discovery` | Public numbers and recent posts of another business or creator account |
| `meta_ig_reply_comment`, `meta_ig_set_comment_hidden` | Public reply or hide; needs `confirm: true` |
| `meta_ig_publish_image`, `meta_ig_publish_carousel`, `meta_ig_publish_reel` | Publish now; needs `confirm: true` and a workspace owner (members only if the workspace auto-approves); returns the permalink |
| `tern_publish_status` | Follow a publish job that was still processing |
| `media_create_upload`, `media_complete`, `media_list`, `media_get` | Media library. Direct or multipart upload; PNG and WebP become JPEG |
| `channel_submit_plan` | Schedule a post; an owner approves it at `approveUrl` (or the workspace auto-approves). Images given by URL are copied into the media library |
| `tern_schedule_list`, `tern_schedule_move`, `tern_schedule_cancel` | List, move and cancel. A scheduled post changes only after an owner confirms in the browser |

## Safety model

- **Two layers on public actions.** Every public write (reply, hide, publish) needs `confirm: true` in the tool call. Scheduled posts also wait for a workspace **owner** to approve them in the web app, unless you turn on auto-approve. Without auto-approve, members can draft and schedule, but not approve or publish directly.
- **Owners approve what they see.** If a post is moved while an owner has its page open, their approval is refused and they are asked to look again. Images given by URL are copied when the post is scheduled, so they can't change after the approval.
- **MCP auth.** OAuth 2.1 with PKCE, dynamic client registration, and tokens bound to this server's `/mcp` resource. A connected app can use only the workspace picked at sign-in, unless the user allows all of theirs. Refresh tokens rotate, and reusing an old one revokes the whole grant. Removing someone from a workspace or changing their password revokes their tokens.
- **Meta tokens.** Encrypted with AES-256-GCM, never logged, and sent with `appsecret_proof`. Every id that goes into a Graph API path is validated as numeric.
- **Media links.** Upload and download links are HMAC-signed and expire. Download links for Meta last 24 hours; viewing links last 1 hour.
- **Web app.** CSRF tokens plus an Origin check, `SameSite=Lax` HttpOnly cookies, and a CSP that blocks framing. Failed sign-ins are limited to 10 per address and 20 per account in 15 minutes.
- **Data folder.** `DATA_DIR` holds the database and all media. At every start, Tern makes sure that only the system user it runs as can open the folder.
- **No double posts.** If a publish call times out, Tern asks Instagram whether it went through before reporting failure. A publish interrupted by a restart is marked failed, never retried automatically.
- **No late posts.** If Tern can't start a post within an hour of its time, for example because the server was off, the post goes back to waiting for approval instead of going out late.

## Tests

```bash
(cd server && npm test)
node --test plugin/tests/reel.test.mjs     # the reel-editor skill; from the repo folder, on a Mac with ffmpeg
```

There are 95 tests: unit tests, a regression test for every bug fixed after a code review, tests of the web pages in all three languages, and an end-to-end suite that runs the real server against a fake Graph API. The fake enforces `appsecret_proof`, rejects reel-only metrics on feed posts, enforces 30-day insight windows and the 100-follower rule, downloads media URLs during container creation, and moves reels through IN_PROGRESS to FINISHED. The end-to-end suite covers the OAuth flow (including code replay and refresh-token reuse), connecting Instagram, every read tool, uploads (including multipart and PNG→JPEG), publishing all three formats, the uncertain-publish case, approvals with CSRF, the scheduler, and reconnecting after a dead token.

## Logo

Tern has two marks. The tick, a diving tern that is also a check mark, stands for the app. The glide, a tern from the side, stands for reports and pictures. Both are in `assets/`; files ending in `-dark` are for dark backgrounds. The drawings are made in `server/src/web/brand.ts`. After changing one, run `npm run assets` in `server/`: it updates the files and the reports.

## Known limits

- **Not yet run against the live Graph API.** That needs your Meta app. The code follows Meta's v27.0 documentation. For a first live check: `tern_health`, then a read, then publish to a test account.
- **Facebook Login only.** The Instagram account must be linked to a Page. Instagram Login (no Page) is not implemented; it also lacks business discovery and `media_product_type`.
- **Not supported:** Stories, DMs and hashtag search. Facebook Pages, LinkedIn, YouTube, GA4, Search Console, Business Profile and ads are left to other connectors; the skills handle their absence.
- **`follower_count`.** Otto's skills use this account metric, but it no longer appears in Meta's metric table. Tern passes it through and lists it under `errors` if Meta refuses it.
- **`ig_reels_avg_watch_time` units.** Meta's reference gives no unit. Tern reports milliseconds, as Otto observed on live accounts.

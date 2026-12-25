<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" alt="Tern" height="80">
  </picture>
</p>

# Tern: a self-hosted marketing MCP server

**English** | [Deutsch](README.de.md)

Tern is a self-hosted replacement for the hosted Otto MCP connector. It connects Claude to:

- **Social networks:** Instagram, Facebook Pages, Threads, TikTok, X, YouTube, LinkedIn and Google Business Profile
- **Numbers:** Google Analytics, Search Console, Tag Manager and Google Sheets
- **Ads:** Meta, Google, LinkedIn, X and ChatGPT
- **Websites and shops:** WordPress, Shopify, GitHub and Vercel
- **Research:** web pages, page speed, Meta's Ad Library and Reddit
- **Pictures:** made with AI by OpenAI, if you want that

You connect only what you use. Tern has two parts:

- **`server/`**: an MCP server and small web app (TypeScript, Node 22.13+). It reads your posts, numbers, comments and reviews, replies to and hides comments, publishes posts, photos and videos, keeps a media library, and schedules posts that a workspace owner approves in the browser. It also reads your website's numbers and your ad results, prepares ads that start switched off, and drafts posts and products for your website. It uses only official APIs, with developer apps and keys of your own.
- **`plugin/`**: a Claude Code plugin with 39 marketing skills (weekly review, reel diagnosis, caption writer, carousel designer, LinkedIn posts, campaign plans, what people search for and more). 38 of them are adapted from the MIT-licensed Otto Content Skills and pointed at Tern's tools. `reel-editor` is Tern's own: it cuts your filmed clips into a finished reel.

Otto's server is closed source, so Tern is a clean implementation, not a copy. Its tool names and arguments follow what Otto's skills expect. The `otto_*` tools are renamed `tern_*`, and the Otto name and logo are not used (see `plugin/NOTICE`).

```
AI client (Claude Code, claude.ai, ...)  ──MCP over HTTPS + OAuth 2.1──▶  Tern server  ──official APIs──▶  social networks, Google, ads,
                                                                            │  SQLite (tokens encrypted)      websites and shops
Workspace owner's browser  ──sign in, connect accounts, approve posts───▶  ┘  media files on disk
```

## What you need

1. **A server with a public HTTPS address**, for example a small VPS behind Caddy, or a Cloudflare Tunnel. Three things depend on it:
   - **Publishing.** Instagram, Facebook and Threads download every photo and video from a URL you give them, and so do Google Business Profile and, for photos, TikTok, so the media must be reachable from the internet.
   - **The OAuth issuer.** The MCP SDK refuses an `http://` issuer anywhere except `localhost`.
   - **claude.ai custom connectors**, which need a public HTTPS URL.

   For reading only, `http://localhost` works with Claude Code on the same machine.
2. **For Instagram, a professional account** (Business or Creator) linked to a Facebook Page. The person who connects it must be able to manage that Page.
3. **A developer app or key** for each network and service you want to use, described below.

## 1. Create the developer apps

Tern uses apps of your own to talk to the networks. For Instagram, create a Meta app; the same app also covers Facebook Pages. The same Meta app can also cover Meta Ads, and one Google app covers everything from Google. Threads has keys of its own, and TikTok, X and LinkedIn need apps of their own. Everything is optional, and a network without keys isn't offered anywhere in Tern. ChatGPT Ads, WordPress, Shopify, GitHub and Vercel need no app here: you paste a key in the browser.

**[Setting up connections](docs/connections.md)** has the steps for each one, the redirect address to enter and what the network charges or limits.

## 2. Run the server

```bash
cd server
npm ci
cp .env.example .env
npm run cli -- gen-key        # paste the output into ENCRYPTION_KEY in .env
```

Fill in `PUBLIC_BASE_URL` and the keys of your apps in `.env`. Behind a reverse proxy, also set `TRUST_PROXY=loopback` (or the proxy's address); for Apache, see [Running behind Apache](#running-behind-apache). Then create your login and a workspace:

```bash
npm run cli -- user:add --email you@example.com --name "Your Name"     # prints a generated password once
npm run cli -- workspace:add --name "My Brand" --owner you@example.com
npm run cli -- workspace:member --workspace ws_... --email teammate@example.com --role member   # optional
```

Build and start:

```bash
npm run build && npm start
```

If someone forgets their password, `npm run cli -- user:password --email ...` sets a new one. With a mail server in `.env` (`SMTP_HOST` and the lines below it), people can do that themselves: the sign-in page then has the link "Forgot your password?". Test the settings with `npm run cli -- mail:test --to you@example.com`. Either way, a new password signs the person out everywhere, and AI apps such as Claude have to be connected again.

Everyone with an account can create more workspaces on the website, for example one per brand or customer: "New workspace" is on the account page, on the page of each workspace and in the list of all of them. Owners rename and delete a workspace on its own page. Deleting asks for the password again and removes the workspace for everyone, with its posts, files and logins; Tern tells the other members by email. AI apps that were connected in that workspace have to be connected again.

With a mail server, owners can also invite people to their workspace: open the workspace page and click "Invite and manage" under "Members". The person gets an email with a link, chooses a password there and is in; whoever has an account already signs in and agrees. The link works for 7 days and only for the invited address. Owners change roles and remove people on the same page, and everyone can leave a workspace there. A workspace always keeps at least one owner. When someone is removed, their posts, files and logins to networks stay; when they leave by themselves, they take their logins along. Without a mail server, use `workspace:member` as shown above.

On the page of a post, owners approve or reject it, and "Edit" changes its texts, its choices (such as who sees a YouTube video) and its time. Members can edit a post as long as nobody has approved it. A scheduled post can only be changed or canceled by an owner; what they save goes out at its time without another approval. The account, the pictures and the videos of a post stay as they are: for others, ask Claude for a new post.

"Calendar" on the page of a workspace shows a month at a glance: what waits for approval, what is scheduled, what was published and what failed. Every post stands on its day in the time zone that it was planned in, and a click opens it.

With a mail server, Tern also writes emails about what happens while nobody is looking. Owners hear about posts and changes that wait for their approval, about posts that were not published, and about logins to networks that stopped working or end within a week. Whoever planned a post hears that it was rejected or not published. Everything that happens within a few minutes goes into one email, in the language that the person last used on the website. On the account page, everyone chooses which of these emails they want.

Once a week, on Wednesday at seven in the time zone of your latest planned post (UTC if there is none yet), everyone in a workspace also gets a report: what each account did from Monday to Sunday, how that compares with the week before, which post was seen most, and how many posts are planned for the next seven days. It comes on Wednesday because Instagram and YouTube need two to three days for their numbers. YouTube and Google can take even longer; then the report covers the last seven days that they have, and says so. X is left out, because it charges for every number. Personal LinkedIn profiles have none. If nothing happened and nothing is planned, there is no email. A button on the page of the workspace sends the latest report at once, and a link in each email switches it off. Tern deletes the numbers again as soon as the emails are out.

"Account" in the header opens the person's account page. There they can:

- **Add passkeys** and sign in with a face, a fingerprint or the PIN of a device instead of the password. The password goes on working. Browsers only offer passkeys if `PUBLIC_BASE_URL` starts with `https://` and has a domain, or is `localhost`. A passkey belongs to that domain: after a move to another one, everyone adds a new one. `npm run cli -- user:passkeys-off --email ...` removes all passkeys of an account.
- **Turn on the two-factor login.** After the password, Tern then also asks for a code from an authenticator app, such as 1Password, Google Authenticator or the Passwords app on an iPhone. Everyone also gets ten backup codes for the day the phone is missing. If someone has neither, make sure that it is really them who ask, then run `npm run cli -- user:two-factor-off --email ...`.
- **Download their data** as a ZIP file: everything from the workspaces they own, and from the others what they added themselves. Passwords and access keys are never in it.
- **Delete their account.** Tern first shows what goes and what stays. Workspaces that nobody else uses are deleted with everything in them. If others use a workspace that has no other owner, the person hands it over or deletes it for everyone. Their logins to networks and services are removed everywhere. Posts that are already published stay on the networks.

You can export and delete for someone with `npm run cli -- user:export --email ... --to export.zip` and `npm run cli -- user:delete --email ...`. The second only shows what would be deleted until you add `--yes`. Backups still contain deleted accounts and workspaces until those backups are deleted too. The activity log notes the IP address of each sign-in, and Tern removes it after 90 days.

`npm run dev` runs it with live reload. Run one instance only: the scheduler runs in-process and the database is SQLite.

### Updating

In the `server` folder:

```bash
npm run cli -- backup            # needs BACKUP_DIR, see below
git pull
npm ci && npm run build
sudo systemctl restart tern      # or stop it and run npm start again
```

Tern brings its database up to date by itself when it starts. If the build fails, don't restart: the version that is running goes on.

### Backups

Set `BACKUP_DIR` in `.env` to a folder outside `DATA_DIR`, best on another disk. Tern then copies the database there once a day while it runs, checks the copy, and keeps each picture and video once. Backups older than `BACKUP_KEEP_DAYS` (14 if you don't set it) are deleted, but only after a new one worked. `npm run cli -- backup` takes one right away, for example before an update.

Keep a copy of `ENCRYPTION_KEY` somewhere else, such as a password manager. It is not in the backups, and without it nobody can use the logins in them, including you. A disk in the same machine doesn't help if the machine is lost, so also copy the folder to another place, for example with `rsync` or `restic`.

To go back to a backup, stop Tern and run:

```bash
npm run cli -- backup:list
npm run cli -- backup:restore --from /mnt/backup/tern/tern-2026-12-23T03-00-00Z.db
```

This only shows what is in the backup. Add `--yes` to use it. Tern moves the present data into a folder next to it and doesn't delete it. Then it makes sure that nothing goes wrong because of the time in between:

- Posts that may be published already wait until an owner has looked at them.
- Accounts and workspaces that were deleted after the backup are deleted again.
- Everyone has to sign in again.

Everything else is as it was at the time of the backup. That includes passwords, connected AI apps, and posts that were canceled or moved since then. Some networks, such as X, replace their logins all the time, so a few accounts may have to be connected again.

### Deleting old files

Pictures and videos stay in the media library until an owner deletes them. If the disk fills up, let Tern do it: with `KEEP_PUBLISHED_FILES_DAYS=30` in `.env`, it deletes a file 30 days after the last post with it went out. The post stays on the network, and its text stays in Tern. The shortest time is 3 days, because some networks fetch a file up to two days later.

These files stay:

- files that no post has gone out with yet
- files that a post still needs, because it waits for approval or for its time
- files of a post that failed or was called off in the last 30 days, because somebody may try it again
- files that an owner marked with **Keep selected files** on the **Files** page

The Files page shows the day next to each file, and Claude knows it too. Using a file again, also in an ad, starts its days anew. When you switch this on or make the time shorter, the days of all files start at that moment, so nobody loses anything without having seen it coming. If you take the line out, Tern deletes nothing by itself any more. In the backups, deleted files stay until those backups are too old.

## 3. Connect your accounts

Tern's web app speaks English, German and Polish. It follows the browser's language; the links at the bottom of each page switch it. Claude answers in the language you write in either way.

Open `https://YOUR-HOST`, sign in, and connect each network and service on the workspace page. The network asks what to share; keep every permission switched on. For WordPress, Shopify, GitHub, Vercel and ChatGPT Ads, Tern asks for a key instead and tries it out before storing it. The workspace page then lists the accounts. Tokens are stored encrypted, and Tern renews them by itself. LinkedIn and Meta Ads are the exceptions: their logins end after about 60 days, and the workspace page shows when. If a network rejects a login later, Tern flags the connection and tools reply `reconnect_required` with the link to fix it.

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

Claude Code uploads pictures and videos from your computer by itself. The Claude app can't, so upload them on the workspace page under **Files** and tell Claude which ones to use.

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

Don't skip `TRUST_PROXY`. Without it every request seems to come from Apache's address, so everyone shares the rate limits Tern keeps per address: 10 failed sign-in attempts per 15 minutes, 10 requests for a new password per hour and 500 AI apps that register per hour. A few wrong passwords would lock out the whole team. If Apache runs on another machine, set `HOST` to an address Apache can reach, firewall that port so only Apache can connect, and set `TRUST_PROXY` to Apache's IP address.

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
- **413 Request Entity Too Large on uploads:** something in front of Tern limits request size, usually ModSecurity (its `SecRequestBodyLimit` and `SecRequestBodyNoFilesLimit` settings). Claude Code sends up to 32 MB in one request and splits bigger files into 16 MB parts. On the website, all files of one upload arrive in a single request of up to 1 GB, so allow that much for the Tern host. Without ModSecurity, Apache allows it already.
- **502 Proxy Error on a slow tool call**, with `The timeout specified has expired` in Apache's error log: Tern took longer than `ProxyTimeout`. Raise it, and keep it above `PUBLISH_WAIT_SECONDS`.

## Tools

Claude sees only the tools it can use. With only the Meta app set up there are 45; with everything connected, 241. The tools for numbers, ads and websites appear once a workspace has connected the service.

| Tool | What it does |
|---|---|
| `tern_list_workspaces`, `tern_list_connections`, `tern_connect_link`, `tern_health` | Workspace, connection status, connect link, health check |
| `meta_page_list` | Facebook Pages with their Instagram account ids |
| **Instagram** | |
| `meta_ig_list_media` | Posts with caption, type, permalink, counts, reel length (`durationSec`), media links |
| `meta_ig_list_stories` | The stories that are up right now. Instagram tells their numbers for 24 hours only; Tern keeps those of the stories it published |
| `meta_ig_media_insights` | Per-post metrics (up to 25 posts). Unsupported metrics are skipped per post; one bad id doesn't fail the batch |
| `meta_ig_account_insights` | Daily or total account metrics. Windows over 30 days are split automatically; the end date is exclusive |
| `meta_ig_list_comments` | Comments with replies (up to 200 per comment) |
| `meta_ig_business_discovery` | Public numbers and recent posts of another business or creator account |
| `meta_ig_reply_comment`, `meta_ig_set_comment_hidden`, `meta_ig_delete_comment` | Public reply, hide or delete; needs `confirm: true` |
| `meta_ig_publish_image`, `meta_ig_publish_carousel`, `meta_ig_publish_reel` | Publish now; needs `confirm: true` and a workspace owner (members only if the workspace auto-approves); returns the permalink |
| `meta_ig_publish_story` | Publish up to 10 images or videos as stories, in order. Stickers, links and music can only be added in the app |
| `meta_ig_delete_media` | Delete a post; only with `INSTAGRAM_DELETE_POSTS=true` |
| **Facebook Pages** | |
| `meta_page_posts`, `meta_page_post_insights`, `meta_page_insights` | Posts, numbers per post, daily numbers of the Page |
| `meta_page_list_comments`, `meta_page_reply_comment`, `meta_page_set_comment_hidden`, `meta_page_delete_comment` | Read, answer, hide and delete comments |
| `meta_page_create_post`, `meta_page_publish_video`, `meta_page_publish_story` | Publish text, a link, photos, a reel, a video or stories |
| `meta_page_update_post`, `meta_page_delete_post` | Change the text of a post, or delete it |
| **Threads** | |
| `threads_list_accounts`, `threads_list_posts`, `threads_post_insights`, `threads_account_insights` | Followers, posts, numbers per post and of the account |
| `threads_list_replies`, `threads_reply_post`, `threads_set_reply_hidden` | Read, answer and hide replies to your posts |
| `threads_create_post`, `threads_delete_post` | Publish text, a link card, or up to 20 photos and videos; delete a post |
| **TikTok** | |
| `tiktok_list_accounts`, `tiktok_list_posts` | Followers, public posts with their numbers |
| `tiktok_posting_options`, `tiktok_send_draft` | What the account may post now; send a video or photos to the TikTok app as a draft. Posts are scheduled with `channel_submit_plan` |
| **X** | |
| `x_list_accounts`, `x_list_posts`, `x_list_mentions`, `x_list_replies` | Followers, posts with their numbers, mentions, replies of the last 7 days |
| `x_reply_post`, `x_set_reply_hidden`, `x_create_post` | Answer mentions, hide replies, publish text, photos or a video |
| **YouTube** | |
| `youtube_list_channels`, `youtube_list_recent_videos`, `youtube_top_videos` | Channels, uploads, most viewed videos |
| `youtube_channel_analytics`, `youtube_daily_overview`, `youtube_traffic_sources`, `youtube_demographics`, `youtube_geo_countries`, `youtube_devices`, `youtube_playback_locations`, `youtube_subscriber_status` | YouTube Analytics reports |
| `youtube_list_comments`, `youtube_reply_comment`, `youtube_set_comment_hidden` | Read, answer and hide comments |
| `youtube_upload_video` | Upload a video or Short |
| **LinkedIn** | |
| `linkedin_page_list`, `linkedin_page_posts`, `linkedin_page_insights` | Company Pages, their posts, daily numbers |
| `linkedin_page_list_comments`, `linkedin_page_reply_comment` | Read and answer comments |
| `linkedin_page_create_post`, `linkedin_profile_create_post` | Publish on a company Page or a personal profile |
| `linkedin_page_delete_post` | Delete a post of the Page |
| **Google Business Profile** | |
| `gbp_list_locations`, `gbp_location_details`, `gbp_daily_metrics`, `gbp_search_keywords`, `gbp_list_local_posts` | Locations, what the profile says, daily numbers, searches that showed the profile, posts |
| `gbp_list_reviews`, `gbp_reply_review`, `gbp_delete_review_reply` | Read and answer reviews, take a reply back |
| `gbp_create_local_post`, `gbp_update_local_post`, `gbp_delete_local_post` | Publish, change and delete a post, an event or an offer |
| **Numbers** | |
| `ga4_*` (16) | Google Analytics: any report, ready-made ones for traffic sources, landing pages, events, places, devices and the shop funnel, and the property's setup. Can add key events and custom dimensions |
| `gsc_*` (9) | Search Console: what people search, whether Google has a page, sitemaps |
| `gtm_*` (2) | Tag Manager: the published tags, triggers and variables. Read-only |
| `sheets_*` (3) | Google Sheets: tabs, values, add rows below a table |
| **Ads** | |
| `meta_list_*`, `meta_*_insights`, `meta_create_*`, `meta_update_*`, `meta_ads_search_targeting` (17) | Meta Ads: accounts, campaigns, ad sets, ads and creatives with their results; create and change them |
| `ad_library_*` (3) | Public ads of other companies in Meta's Ad Library |
| `google_ads_*` (15) | Google Ads: results, any GAQL report, Search campaigns with keywords and responsive ads |
| `linkedin_ads_*` (9) | LinkedIn Ads: results, campaigns and ad sets with their audience |
| `x_ads_*` (13) | X Ads: results, reach, campaigns and line items |
| `chatgpt_ads_*` (19) | ChatGPT Ads: results, campaigns, ad groups and ads |
| **Websites and shops** | |
| `wordpress_*` (18) | Posts, pages, media, categories, tags, comments and revisions. New texts are drafts |
| `shopify_*` (11) | Orders with the visits that led to them, products, stock, customers. New products are drafts |
| `github_*` (4), `vercel_*` (4) | Read files and propose changes as pull requests; follow and repeat deployments |
| **Research** | |
| `voc_fetch_url`, `voc_search_reddit`, `pagespeed_analyze` | The text of a web page, Reddit posts, how fast a page is |
| **For all social networks** | |
| `tern_publish_status` | Follow a publish job that was still processing |
| `media_create_upload`, `media_complete`, `media_list`, `media_get`, `media_delete` | Media library. Direct or multipart upload; PNG and WebP become JPEG. Claude can look at the pictures. Files are kept until an owner deletes them, here or on the website under "Files", or for some days after the last post if the server is [set up that way](#deleting-old-files) |
| `media_create_image` | Has a picture made by OpenAI from a description, also after pictures from the library, and puts it into the library. Only with an [OpenAI key](docs/connections.md#pictures-made-with-ai) |
| `channel_submit_plan` | Schedule a post; an owner approves it at `approveUrl` (or the workspace auto-approves). Images given by URL are copied into the media library |
| `tern_schedule_list`, `tern_schedule_move`, `tern_schedule_cancel` | List, move and cancel. A scheduled post changes only after an owner confirms in the browser |

## Safety model

- **Two layers on public actions.** Every public write (reply, hide, publish, delete) needs `confirm: true` in the tool call. Scheduled posts also wait for a workspace **owner** to approve them in the web app, unless you turn on auto-approve. Without auto-approve, members can draft and schedule, but not approve or publish directly.
- **Ads can't start by accident.** Tern creates campaigns, ad sets and ads switched off, and only for workspace owners, even with auto-approve. Turning something on, changing a budget and deleting also need `confirm: true`. Switching off is always possible for an owner without it.
- **Websites get drafts.** New posts, pages and products are drafts. Putting one live, or changing what is live, takes an owner and `confirm: true`. Changes to a repository become pull requests that Tern never merges.
- **AI pictures are labeled.** Tern remembers which pictures it had made by AI, and shows it to the owner who approves a post with one. On Instagram, Threads, TikTok and X it sets the network's AI label, unless you decide against it. The other networks have no label that Tern can set, so there Claude is told to say it in the text if the picture could pass for a photo.
- **Deleting takes an owner.** Only owners can delete a published post, and Claude has to show it first.
- **Owners approve what they see.** If a post is moved or edited while an owner has its page open, their approval is refused and they are asked to look again. Images given by URL are copied when the post is scheduled, so they can't change after the approval.
- **MCP auth.** OAuth 2.1 with PKCE, dynamic client registration, and tokens bound to this server's `/mcp` resource. A connected app can use only the workspace picked at sign-in, unless the user allows all of theirs. Refresh tokens rotate, and reusing an old one revokes the whole grant. An app that registers but that nobody allows is forgotten after 30 days. Removing someone from a workspace or changing their password revokes their tokens.
- **Tokens.** Encrypted with AES-256-GCM and never logged. Calls to Meta carry `appsecret_proof`. Every id that goes into the address of an API call is validated first.
- **Media links.** Upload and download links are HMAC-signed and expire. Download links for the networks last 24 hours; viewing links last 1 hour.
- **Web app.** CSRF tokens plus an Origin check, `SameSite=Lax` HttpOnly cookies, and a CSP that blocks framing. Failed sign-ins are limited to 10 per address and 20 per account in 15 minutes.
- **Passkeys.** Tern stores only the public part, which is of no use to anyone else. It checks the website, the signature and that the device has recognized its owner, and accepts each answer once. That is why a passkey needs no code on top. Adding one takes the password, and a code if the two-factor login is on; the person gets an email. Removing one signs out the browsers that used it. A new password does not remove passkeys. The sign-in page and the page that creates a passkey load one small script from Tern itself, because browsers hand out passkeys only to scripts; the web app has no others.
- **Two-factor login.** Optional for each person. Each code works once, and after 5 wrong ones in 15 minutes or 20 in a day Tern refuses more and warns the person by email. A link for a new password does not skip the code. The key for the app is encrypted, and backup codes are stored only as signatures. Connected AI apps are not asked for a code; they were approved by someone who was signed in.
- **Data folder.** `DATA_DIR` holds the database and all media. At every start, Tern makes sure that only the system user it runs as can open the folder.
- **No double posts.** If a publish call times out, Tern asks the network whether it went through where that is possible, and otherwise says that the post may be out. It never sends it again by itself. A publish interrupted by a restart is marked failed, never retried automatically.
- **No late posts.** If Tern can't start a post within an hour of its time, for example because the server was off, the post goes back to waiting for approval instead of going out late.

## Tests

```bash
(cd server && npm test)
node --test plugin/tests/reel.test.mjs     # the reel-editor skill; from the repo folder, on a Mac with ffmpeg
```

There are 670 tests: unit tests, a regression test for every bug fixed after a code review, tests of the web pages in all three languages, and end-to-end suites that run the real server against stand-ins for all the networks and services. The stand-ins refuse what the real networks refuse according to their documentation. The one for Instagram enforces `appsecret_proof`, rejects reel-only metrics on feed posts, enforces 30-day insight windows and the 100-follower rule, downloads media URLs during container creation, and moves reels through IN_PROGRESS to FINISHED. The end-to-end suites cover the OAuth flow (including code replay and refresh-token reuse), connecting every network and service, every read tool, who may change ads, websites and published posts, uploads (including multipart and PNG→JPEG), publishing every format, the uncertain-publish case, approvals with CSRF, the scheduler, and reconnecting after a dead token.

## Building on Tern

Another project can add its own pages, tables and rules without changing Tern's code. [Building on Tern](docs/extensions.md) shows how, with a complete example.

## Logo

Tern has two marks. The tick, a diving tern that is also a check mark, stands for the app. The glide, a tern from the side, stands for reports and pictures. Both are in `assets/`; files ending in `-dark` are for dark backgrounds. The drawings are made in `server/src/web/brand.ts`. After changing one, run `npm run assets` in `server/`: it updates the files and the reports.

## Known limits

- **Not yet run against the live networks.** That needs your developer apps. The code follows the networks' documentation as of December 2026. For a first live check of each network: `tern_list_connections`, then a read, then publish to a test account.
- **Facebook Login only.** The Instagram account must be linked to a Page. Instagram Login (no Page) is not implemented; it also lacks business discovery and `media_product_type`.
- **Stories have no stickers.** Neither Instagram nor Facebook lets another program add polls, links, music or mentions to a story. Post such a frame in the app.
- **Not supported:** DMs, hashtag search, chains of posts and polls on X and Threads, and comments on TikTok, which TikTok gives no app. For LinkedIn and X Ads, the ads themselves are added in their ads managers.
- **Reddit and the Ad Library** depend on Reddit approving your app and Meta confirming your identity. The skills handle their absence.
- **Limits set by the networks:** no numbers per post on LinkedIn and Google Business Profile, nothing to read on personal LinkedIn profiles, and replies on X only to people who mentioned or quoted you.
- **`follower_count`.** Otto's skills use this account metric, but it no longer appears in Meta's metric table. Tern passes it through and lists it under `errors` if Meta refuses it.
- **`ig_reels_avg_watch_time` units.** Meta's reference gives no unit. Tern reports milliseconds, as Otto observed on live accounts.

## License

- **Everything outside `plugin/`** is under the [Functional Source License](LICENSE.md) (FSL-1.1-MIT). You may use, change and share Tern for any purpose except a competing one: nobody else may offer it as a commercial product or service that replaces Tern or does much the same. Each version also becomes available under the MIT License two years after it was published.
- **`plugin/`** is under the [MIT License](plugin/LICENSE). [NOTICE](plugin/NOTICE) says which skills are adapted from Otto's.
- **Older versions,** up to commit `904c717`, were published under the MIT License and stay under it.

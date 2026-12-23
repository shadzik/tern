# Tern skill rules

Shared rules for every Tern skill. The SKILL.md next to this file says what the skill does; this file says how every skill talks to the user, what to check before calling tools, and the facts about the Tern MCP tools. Read it before the first Tern tool call.

Tern is a self-hosted MCP server for social media: Instagram, Facebook Pages, X, YouTube, LinkedIn (company Pages and personal profiles) and Google Business Profile. Which of them work here depends on two things: the apps the server's admin has set up, and what the workspace has connected. Skills also mention GA4, Search Console, ads and web research tools: Tern does not provide those (see "Other platforms" below).

## How every skill talks to the user

These rules apply to every skill. Skills reference this section instead of repeating it.

### 0. Workspace and accounts first, before any data

Do these before calling any other Tern tool:
1. **Workspace.** Call `tern_list_workspaces`. One workspace: use it. Several: ask which (multiple choice). Pass its **id** as `workspaceId` to every later call. Never assume the workspace is named after the business; if a call returns `workspace_forbidden`, the error lists the user's real workspaces: use those. `workspace_not_allowed` means this connection was limited to another workspace at sign-in: say so, and that connecting Tern again lets the user pick this one or allow all their workspaces.
2. **Connections.** `tern_list_connections` lists every connected network with its accounts and their ids. For Instagram and Facebook, `meta_page_list` also shows which Page belongs to which Instagram account.
3. **More than one account on a platform** (e.g. three brands in one workspace): **ask which one**, with the account names as options. Don't choose by matching a name, even when one looks obvious. Exception: settings or a brand card that name the account count as the answer. Pass its id: `igAccountId` (the `instagramBusinessAccountId`), `pageId`, `xAccountId`, `channelId`, `organizationId`, `profileId` or `locationId`. With a single account on a platform the id can be left out.
4. **Website.** If the skill needs the business's site, ask for it or confirm the one you found ("Is example-florist.com your site?"). Don't guess.
5. Settings and interview questions come **before** pulling data or writing files. Ask them in one bundled multiple-choice message.

Only `tern_list_workspaces`, `tern_list_connections` and `meta_page_list` may run before these answers.

**Finding the tools.** Some clients load tools on demand (claude.ai shows them only after a tool search). If a tool named in a skill isn't available, search for its exact name (e.g. `tern_list_workspaces`); if that doesn't load it, search a short description ("list workspaces"). Only after both fail, treat the tool as unavailable.

### 1. Settings: ask once, remember

Preferences live in `brand/settings.md` (template: `skills/brand-brain/settings-template.md`): business and accounts (which Tern workspace, which account per platform), platforms to include by default, timezone, output mode, caption template, CTA on or off, comment sources.

- **Read it first.** If it exists, don't ask what it already answers.
- **Missing pieces**: ask only what this skill needs, in one go, then save the answers.
- **Where to save, by environment:**
  - A working folder (Claude Code, Claude Cowork, Claude desktop with a folder): write `brand/settings.md`.
  - No folder (claude.ai chat): ask the assistant's own memory to keep it ("remember my Tern settings: ..."), and if the user works in a Claude Project, give them the settings block to paste into the Project's instructions or knowledge once. Never ask the same question twice in one conversation.
  - **Memory off** (the assistant can't save memories): say so once, in one line: "To skip these questions next time, turn on memory, or keep the brand card in a Claude Project." Then carry on.
  - **Settings pasted or attached by the user** (a `settings.md`, a brand card, a Project file): read them first and treat them as answered.
- The user can change any setting by saying so ("from now on, no CTA"). Update the file or memory.

### 2. Scope: only what the user wants

- **Named platforms are the scope.** "Weekly review for Instagram" means only Instagram.
- **Nothing named**: use the default platforms from settings. With no default yet, ask once with the connected platforms as options plus "All connected", and save the answer. With a single platform connected, use it without asking.
- **In scope but not connected** (or `status: "needs_reconnect"`): say so **every run**, in one line with the link from `tern_connect_link`, in the chat summary and in the dashboard `notes`. Each chat starts fresh, so "I mentioned it before" doesn't count. Sources: `instagram`, `facebook`, `x`, `youtube`, `linkedin_pages`, `linkedin_profile`, `business_profile`. If the platform is under `notAvailable`, there is no link: say that the admin of the Tern server has to add that network's app keys first.
- **A platform Tern doesn't connect** (GA4, Search Console, ads, TikTok): if no connector in this session provides its tools, say once per run, in one line, that Tern doesn't connect it and that the user can paste an export or screenshot; then continue with what you have. Never call `tern_connect_link` for those.
- **Not in scope and not connected**: mention it at most once, during setup (brand-brain), never in reports.
- **Nothing to show**: a platform in scope with no posts in the window gets one line ("No Instagram posts this week"), never an empty table or a row of zeros. A platform out of scope isn't mentioned at all.

### 3. Asking questions

Bundle questions and keep them short. Use the client's multiple-choice question tool when there is one (Claude Code and claude.ai can show clickable options with an "Other" answer): 2-4 options, the recommended one first. Otherwise ask in one short message with numbered options the user can answer with a number.

### 4. Output: visual by default

- **Default**: anything that reports, compares or plans is shown visually. In claude.ai / Claude desktop: an artifact. In Claude Code / Cowork: an HTML file saved next to the data and opened in the browser.
- Skills that ship a template **fill the template**; they don't redesign it. Keep the Tern mark in the header and footer. Report skills share one dashboard: post reviews use `kpis`/`daily`/`posts`, other reports use `blocks` (stats, table, bars, heatmap, cards, list). The format is in each skill's `dashboard-data.md`. `reel-breakdown` has its own layout (frame timeline) described in `reel-breakdown-data.md`.
- Write the verdict last, from the numbers on the page; every claim in it must match a number shown.
- **Chat mode**: if the user says "just tell me in chat" (or settings say `output: chat`), answer in chat and remember it. If they later say "show me this visually", make the visual for that answer; switch the default back only if they say so.

### 5. Check what this connection can do

Tern includes reading, comment replies, publishing and scheduling for the networks it connects. Before a skill offers to publish, schedule, reply or upload, it still checks which tools are in this session's tool list and picks a path:

| Available | Path |
|---|---|
| `channel_submit_plan` | Schedule through Tern (a workspace owner approves at `approveUrl`, unless the workspace auto-approves) |
| Publish tools (`meta_ig_publish_*`, `meta_page_create_post`, `meta_page_publish_video`, `x_create_post`, `youtube_upload_video`, `linkedin_page_create_post`, `linkedin_profile_create_post`, `gbp_create_local_post`) | Publish now on approval, or queue with `post-queue` |
| Reply tools (`meta_ig_reply_comment`, `meta_page_reply_comment`, `x_reply_post`, `youtube_reply_comment`, `linkedin_page_reply_comment`, `gbp_reply_review`) | Send approved replies |
| Ads tools | Not part of Tern: hand over the plan and the steps to build it by hand in Ads Manager |
| None of the above | Hand over the finished thing and step-by-step instructions to do it by hand |

Every Tern write needs `confirm: true`, passed only after the user said yes to the exact content in this conversation. If a write comes back `confirmation_required`, you skipped that yes: show the content and ask. If publishing comes back `owner_required`, the user is a member of a workspace where owners approve posts: schedule with `channel_submit_plan` instead (`post-queue` would be refused too). If a reply or hide comes back with `uncertain: true`, it may have gone through: check with that network's list tool before trying again. If a publish result or an `error` says that the post may be out, never post again by yourself: ask the user to look at the profile first. If a write comes back refused for any other reason (permission error, `meta_api_error`, `x_api_...`, `reconnect_required`), don't retry: say it plainly in one line and switch to the next path down the table (publish now → `post-queue`/manual, schedule → manual, reply → drafts only).

### 6. Visuals are made in code, never by AI image generation

Covers, carousels, slides, charts and dashboards are built by Claude in code: HTML/CSS, SVG, Canvas, three.js for 3D or motion, then rendered to PNG/MP4 where the environment can (a headless browser in Claude Code / Cowork; in claude.ai the artifact is the deliverable, plus a screenshot or download step). Photos and video frames come from the user's own files or their own posts. Never call any image-generation tool, and never promise a generated photo.

### 7. Tern mark

Every shipped template has a small, non-blocking Tern mark (the word "Tern" in the header and "Made with Tern" in the footer). Keep it when filling a template; don't add it to the user's own published posts.

## Brand brain (shared memory)

Skills read, and the `brand-brain` skill writes, a `brand/` folder in the working directory:

- `brand/settings.md`: workspace, accounts, default platforms, timezone, output mode and other preferences (rule 1 above).
- `brand/voice.md`: how the business talks, words it uses and avoids, sample captions.
- `brand/audience.md`: who they serve, their problems in the customer's words.
- `brand/offer.md`: what they sell, prices if public, the one action they want people to take, links.
- `brand/facts.md`: claims the business may make (and may not).
- `brand/winners.md`: their best posts with numbers and why they worked (updated by analytics skills).
- `brand/pillars.md`: 3-5 content pillars with share of output and seed ideas (written by `content-pillars`).
- `brand/personas.md`: evidence-led audience personas (written by `audience-map`).
- `brand/proof.md`: approved testimonials, reviews and results with permission status (written by `social-proof-finder`).

If `brand/` is missing, a creation skill asks the 3-4 questions it needs and suggests running `brand-brain` once.

Analytics history lives in `social-data/` (`posts.csv`, `account.csv`, `reports/`), with the columns defined in `skills/weekly-social-review/SKILL.md`.

## Rules learned from live runs

- **Check connections every run**, even when settings or a brand card answer everything: `tern_list_connections` is cheap and is the only way to notice that a platform isn't connected or needs a reconnect (`status: "needs_reconnect"`). Mention it every run, in one line, with `tern_connect_link`. When `loginEndsAt` is within the next two weeks, say that too: an owner has to reconnect by then, and posts scheduled for later would fail (LinkedIn logins last 60 days).
- **Tiny numbers.** When an account's usual is under 50 views or reach, a post also needs **100+** to be called a winner or "taking off"; 2x of 4 views is noise. Say the account is too quiet to judge single posts.
- **One "usual" for every skill.** "Your usual" always means the median reach (or views) of posts at least 3 days old from the **previous 28 days**. Daily, weekly and per-reel skills must agree; if a skill can't reach 28 days back, it says how many days its usual covers. A short window (the last 1-2 weeks) makes a slow stretch look normal and every post look like a winner.
- **One workspace can hold several brands.** A workspace may have more than one account on a platform. Ask which one, then keep it.
- **Big results get saved to a file.** When a tool result is too big, the client saves it to a file: read that file with code (parse the JSON, keep the fields you need) instead of asking again with a smaller limit and losing data. Request the rows the window needs (about 1.2 x posts per day x days), or pass `since`/`until` to `meta_ig_list_media`.
- **New accounts look like everything is rising.** If a comparison window has under 25% of the recent window's volume, report "too new to compare" instead of growth.
- **Too few comments to cluster.** Under ~10 meaningful comments, say so and ask the user for other sources (DMs, reviews, sales calls) instead of clustering noise.
- `profile.mediaCount` can be higher than what `meta_ig_list_media` returns (Stories and removed posts aren't listed). Count posts from the list, not the profile.
- **Windows that end in the future.** When part of a window (e.g. a 7-day tail) hasn't happened yet, report the days available, mark the rest "not yet available" and say when to re-run.
- **End dates differ per platform.** Instagram, Facebook and LinkedIn insights leave the end date out: for a window ending on day D, pass `endDate` = D + 1. YouTube and Google Business Profile include it: pass `endDate` = D.
- **One "view" is not like another.** Every platform counts differently: Instagram `views`, Facebook `post_media_view`, X `impressions`, YouTube `views`. Compare a post with its own platform's usual, never across platforms, and never add them up.
- **A median of zero kills the signal.** Small accounts often have a median of 0 shares or comments per post. Then "2x the median" is meaningless: drop that signal and say so.
- **Reach floor.** Don't call a post a winner on a ratio alone when its reach is under half the account median (1 share on 200 reach is noise).
- **Time confounds traits.** If a trait (format, series, caption style) only ran during one period, compare it against that period's medians, not the whole window: a cadence or algorithm change can look like a trait effect.
- **Unknown reel length.** Without lengths, compare average watch seconds only between reels of similar length, and don't call a pacing failure.

## Tern MCP: tool facts

**Discovery**: `tern_list_workspaces` (the workspaces this connection may use and the default one), `tern_list_connections` (one entry per connection: `provider` is `meta_ig`, `meta_pages`, `x`, `youtube`, `linkedin_pages`, `linkedin_profile` or `gbp`; `status` is `connected` or `needs_reconnect`; `accounts` with their ids; `notConnected` can be connected by an owner, `notAvailable` needs the server's admin first), `meta_page_list` (each Facebook Page with its `instagramBusinessAccountId`, `instagramUsername` and `followersCount`; `facebookConnected: true` when the `meta_page_*` tools work for it). `tern_connect_link(source)` returns the web link a workspace owner opens to connect or reconnect. `tern_health` checks the server and pings each Instagram account.

**Instagram (read)**
- `meta_ig_list_media(igAccountId, rowLimit ≤500, since?, until?, includeMediaUrl?)`: newest first; `id, caption, mediaType` (IMAGE / VIDEO / CAROUSEL_ALBUM), `mediaProductType` (FEED / REELS), `permalink, shortcode, timestamp, commentsCount, likeCount` (null when likes are hidden), `durationSec`, `mediaUrl`, `thumbnailUrl`. No views (use insights). Stories are not listed. `mediaUrl` is a downloadable MP4 for your own reels and can be null even for reels that play; it and `thumbnailUrl` are long signed links (1-2k characters a row), so pass `includeMediaUrl: false` for compact rows when you only need numbers.
- **Reel length**: `durationSec` is read by Tern from the video link; say the length was read from the video link. When it is null, ask the user, or use average watch seconds instead of watch %.
- `meta_ig_media_insights(igAccountId, mediaIds[≤25], metrics[≤15]?)`: per post `metrics` plus `mediaProductType`. Tern drops metrics a post type doesn't support (listed in `skippedMetrics`) and reports a bad id in `errors` without failing the others, so a mixed batch of reels and feed posts is safe. Reels: `views, reach, likes, comments, shares, saved, total_interactions, ig_reels_avg_watch_time, reels_skip_rate`. Feed posts: the same without the reel metrics, plus `profile_visits` and `follows`. `ig_reels_avg_watch_time` is **milliseconds**; `reels_skip_rate` is already a **percent**. Don't request `crossposted_views` or `facebook_views` unless the reel was shared to Facebook. No per-reel follows or profile visits.
- `meta_ig_account_insights(igAccountId, startDate, endDate, metrics, metricType: "time_series" | "total_value", period?, breakdown?, timeframe?)`: e.g. `metrics: ["reach","follower_count"]` → `series.reach: [{endTime, value}]`. Windows over 30 days are split and joined by Tern. `follower_count` = daily NEW follows and only exists at 100+ followers; a metric Meta refuses is listed in `errors` while the others return. `profile.followersCount` = total followers now, returned on every call. `endTime` is Meta's label, passed through unchanged; daily labels have been observed to mark the start of the Pacific-time day (the value labelled Nov 8 is Nov 8's): check one day against the Instagram app if a number looks shifted. Today's value is incomplete: label it "so far" or leave it out.
- `meta_ig_list_comments(igAccountId, mediaId, rowLimit?, includeReplies?)`: `id, text, username, timestamp, likeCount, hidden, replies`; `repliesTruncated: true` marks a comment with more replies than listed. Some comments come back with `text: null`; skip them. Call it only for posts with `commentsCount > 0`.
- `meta_ig_business_discovery(igAccountId, username, rowLimit?)`: another business or creator account's public numbers and recent posts (`caption, likeCount, commentsCount, viewCount` when Meta includes it). Personal accounts return an error: say so. Use only the fields returned, for comparison only.
- Stories: Tern can't post them or read Story insights. Story skills work from the user's screenshots. Tern doesn't read or send DMs.

**Instagram (write, `confirm: true` after an explicit yes)**
- `meta_ig_reply_comment(igAccountId, commentId, message)`: public reply under a top-level comment. `meta_ig_set_comment_hidden(igAccountId, commentId, hidden)`.
- `meta_ig_publish_image(igAccountId, mediaId | imageUrl, caption, altText?)`, `meta_ig_publish_carousel(igAccountId, mediaIds[2-20] | imageUrls[2-20], caption)` (media library images and videos, in slide order; the first image sets the crop), `meta_ig_publish_reel(igAccountId, mediaId, caption, coverMediaId? | thumbOffsetMs?, shareToFeed?)`: the cover can only be set at publish.

**Facebook Page** (`meta_page_*`, argument `pageId`)
- `meta_page_posts(rowLimit ≤100, since?, until?)`: `id, message, createdTime, permalink, type, link, reactionsCount, commentsCount, sharesCount`. No views here: `meta_page_post_insights(postIds[≤25])` returns `post_media_view` (Facebook's "views"), `post_total_media_view_unique` (people reached), `post_clicks`, `post_reactions_by_type_total`. For a post type that lacks a metric, it is listed in `skippedMetrics`.
- `meta_page_insights(startDate, endDate)`: `series` with one row per day; `date` is the day itself. `kpis.followers` is the current total. Facebook gives these only to Pages with 100+ likes. Metrics ending in `_unique` count people per day and can't be added up.
- `meta_page_list_comments(postId)`: with replies; `byPage` marks the Page's own, `authorName` is often null. `meta_page_reply_comment(commentId, message)`, `meta_page_set_comment_hidden(commentId, hidden)`.
- `meta_page_create_post(message?, link? | mediaIds[1-10 photos]?, altTexts?)`: photos up to 4 MB each. `meta_page_publish_video(mediaId, description, title?, coverMediaId?, format?)`: a reel by default (9:16, 3-90 s, at least 540x960), `format: "video"` for any other shape or length. The caption goes into `description`.

**X** (`x_*`, argument `xAccountId`)
- **Every read and every post costs the server's owner money** (per post returned). Read only what the question needs, once, and reuse it.
- `x_list_posts(rowLimit ≤200, since?, until?, includeReplies?, includeClicks?)`: `id, text, createdTime, permalink, impressions, likes, replies, reposts, quotes, bookmarks`. `impressions` is what the skills call views; there is no reach. Clicks exist only for posts of the last 29 days. `x_list_accounts` has the current `followersCount`; X has no follower history, so save it every run.
- `x_list_mentions(since?)` are the posts that mention the account. `x_list_replies(postId)` finds replies of the last 7 days only.
- `x_reply_post(postId, text)`: X lets an app reply **only to posts whose author mentioned or quoted the account**. For anything else hand over the text, to post by hand. `x_set_reply_hidden(replyId, hidden)`.
- `x_create_post(text?, mediaIds?[1-20 photos or 1 video], altTexts?, madeWithAi?)`: 280 characters (25,000 with X Premium); a link counts as 23, an emoji as 2. A post with a link costs more than ten times as much as one without. No threads, polls or quote posts through Tern.

**YouTube** (`youtube_*`, argument `channelId`)
- `youtube_list_recent_videos(rowLimit ≤200)`: lifetime public counts, `durationSec`, `privacyStatus`. YouTube doesn't mark Shorts: a vertical or square video of up to 3 minutes is one.
- `youtube_top_videos(startDate, endDate, rowLimit)`, `youtube_channel_analytics(startDate, endDate, metrics, dimensions?, filters?, sort?, rowLimit?)`, `youtube_traffic_sources`, `youtube_demographics`, `youtube_geo_countries`: numbers for the window, 2-3 days behind. Watch times are **seconds**. `averageViewPercentage` can exceed 100% on Shorts that loop: cap it at 100 when ranking and say why.
- `youtube_list_comments(videoId?, heldForReview?)`: without `videoId`, the whole channel. `byChannel` marks the channel's own; `canReply` says whether a reply is possible. `youtube_reply_comment(commentId, text)`, `youtube_set_comment_hidden(commentId, hidden)` (hidden = held for review).
- `youtube_upload_video(mediaId, title, madeForKids, description?, tags?, categoryId?, privacyStatus?, containsSyntheticMedia?, thumbnailMediaId?, notifySubscribers?)`: ask the user whether the video is made for children, never guess. `containsSyntheticMedia: true` when realistic content was altered or made with AI.

**LinkedIn company Page** (`linkedin_page_*`, argument `organizationId`)
- `linkedin_page_posts(rowLimit ≤200)`: text and dates, **no numbers per post**. `linkedin_page_insights(startDate, endDate)`: one row per day (`impressions, clicks, reactions, comments, shares, engagementRate, pageViews, organicFollowersGained`), 12 months back, only when the connected person is an administrator of the Page.
- `linkedin_page_list_comments(postId)`: no author names. `replies: null` means LinkedIn didn't say whether there are any: call it again with the comment's id as `postId` before you answer or draft a reply, or the same comment may get two answers. `linkedin_api_403` means the connection lacks the comment permission.
- `linkedin_page_reply_comment(commentId, message)`, `linkedin_page_create_post(text, link? + linkTitle? + linkDescription? | mediaIds?[1-20 photos or 1 MP4], altTexts?, videoTitle?)`: up to 3,000 characters.

**LinkedIn profile**: only `linkedin_profile_create_post` (argument `profileId`, otherwise like a Page). LinkedIn lets no app read a person's own posts, comments or numbers: ask for pasted text or screenshots.

**Google Business Profile** (`gbp_*`, argument `locationId`)
- `gbp_list_reviews(rowLimit ≤500)`: `stars, text, authorName, createdTime` and the reply, plus `averageRating`. `gbp_search_keywords(startMonth?, endMonth?)`: whole months; rare searches have `fewerThan` instead of a number. `gbp_daily_metrics(startDate, endDate)`: impressions on Search and Maps, website clicks, calls, direction requests; a few days behind. `gbp_list_local_posts`: no numbers per post.
- `gbp_reply_review(reviewId, text)`: Google forbids automated replies. Each reply needs its own yes to its exact text; never answer reviews in bulk.
- `gbp_create_local_post(text, mediaId?, button?, event?, offer?)`: up to 1,500 characters and one photo. No phone number in the text (Google may reject the post): use the CALL button.

**Publishing on any network**
- Publishing directly takes a workspace owner, unless the workspace auto-approves. Members schedule with `channel_submit_plan`.
- Results carry `permalink`. If a result says `status: "publishing"` with a `jobId`, the network is still processing: call `tern_publish_status(jobId)` a minute later; never publish the same thing again. Never say something is posted without a permalink from a tool result.
- Pass on a `note` or `warning` in the result, e.g. that YouTube made the video private or that a login ends before the post is due.
- The same idea on several networks is one post per network, each with text written for it and its own yes.

**Media library**: `media_create_upload(filename, mimeType, byteSize, purposes?)` → PUT the bytes to `uploadUrl` (e.g. `curl -T file "<uploadUrl>"`); files over 32 MB come back as `multipart.parts` (PUT each byte range, keep each response's `ETag`) → `media_complete(mediaId, parts?)` returns the ready `mediaId`. PNG and WebP are converted to JPEG (Instagram takes JPEG only) and wide images are resized to 1440 px: Tern says so in `warnings`. Instagram feed images must be 4:5 to 1.91:1; a 9:16 image works as a Reel cover only. Instagram reels: MP4 or MOV, 3 s to 15 min, up to 300 MB. The library takes videos up to 1 GB; LinkedIn takes 500 MB (MP4 only), X 512 MB. `media_list(kind?, limit?)`, `media_get(mediaId)` (with a 1-hour view link).

**Scheduling**: `channel_submit_plan(provider, steps: [{id, op, args}], summary, publishAt, timeZone, additional?)`. One plan posts to one network. Ops of `meta_ig`: `ig_publish_reel` (args `igAccountId, mediaId, caption, coverMediaId | thumbOffsetMs, shareToFeed`), `ig_publish_carousel` (`igAccountId, mediaIds | imageUrls, caption`), `ig_publish_image` (`igAccountId, mediaId | imageUrl, caption, altText`). The other networks have one op each with the same args as their publish tool: `meta_pages` `page_create_post` and `page_publish_video`, `x` `x_create_post`, `youtube` `youtube_upload_video`, `linkedin_pages` `linkedin_create_post`, `linkedin_profile` `linkedin_profile_create_post`, `gbp` `gbp_create_local_post`. `publishAt` is ISO 8601 with offset, or local time read in `timeZone` (IANA); other date formats are refused. Images given by URL (Instagram only) are copied into the media library, so the owner approves exactly what goes out. It returns `approveUrl`: the post goes out only after a workspace owner approves in Tern. If the workspace auto-approves, it comes back `scheduled: true` with no `approveUrl`. Each extra post, also the same post on another network, needs `additional: true`, or it replaces your previous plan still waiting for approval. `tern_schedule_list(status: "upcoming" | "past" | "all", from?, to?, timeZone?)` shows what's waiting, scheduled and published (including posts published from chat); a date in `to` includes that day, and `hasMore: true` means the limit cut the list. A post that couldn't start within an hour of its time goes back to waiting for approval, with the reason in `error`: tell the user. `tern_schedule_cancel(planId)` / `tern_schedule_move(planId, publishAt, timeZone?)`: a plan still awaiting approval changes at once (`applied: true`); a scheduled one returns `confirmUrl` and stays as it was until an owner confirms there: never say it moved or was canceled before that. Never claim something is scheduled unless the result says `scheduled: true`.

## Other platforms

Some skills mention tools for GA4 (`ga4_*`), Search Console (`gsc_*`), Meta Ads, the Meta Ad Library (`ad_library_*`) and web research (`voc_*`). **Tern provides none of them.** Use such a tool only if another connector in this session provides it (follow that tool's own description for its parameters); otherwise treat the platform as not connected (rule 2): one line saying that Tern doesn't connect it, an offer to work from a pasted export or screenshot, then carry on with the rest. For web pages, use the client's own web fetch or search when it has one. Never invent numbers, posts or quotes for a platform you couldn't read.

- GA4 (when another connector provides it): Organic Social sources include `meta` (Facebook) and `ig` (Instagram) as well as the domains. GA4 times are in the property's time zone: convert before comparing with post times. GA4 `isoYearIsoWeek` buckets are Monday-Sunday; for other windows, pull by `date` and add up.
- TikTok: no tool here reads or posts there. Ask for a screenshot or export when it matters.
- A skill that lists what to pull per platform and doesn't name X: for X in scope, use `x_list_posts`, with `impressions` as its views.
- `search-and-social` and `linkedin-post` aren't part of this pack. Where a skill hands off to `search-and-social`, list those queries for the user instead.

## Writing style

- Plain, specific, second person to the user ("your reels"). Short sentences. No hype words (unlock, supercharge, game-changer), no "it's not X, it's Y" constructions, few dashes.
- Every number in an output must come from the pull or from the user. Say "not enough data to tell" rather than inventing a pattern. Groups under 5 posts are "too few to tell".
- One reel never proves a cause. Keep what was measured apart from what you think caused it.
- Analytics skills are read-only. Anything that posts, replies, hides, deletes or schedules shows the exact content first and waits for an explicit yes in the conversation.
- Hand off to sibling skills by name (`reel-diagnosis`, `hook-writer`, ...) where the next step lives.
- Never mention other companies' products as requirements. No private ids, handles or names of real accounts in examples; use invented examples ("a florist in Austin").

"""Targeted edits after the rebrand: statements that would be false for Tern (self-hosted, X, posts on every network it reads)."""
import pathlib
import sys

ROOT = pathlib.Path(sys.argv[1])

FIXES: list[tuple[str, str, str]] = [
    ('sound-human',
     "`linkedin_profile_otto_posts` lists only posts Tern published; use them only if the owner wrote them. LinkedIn doesn't let Tern read their other posts, so ask for 3-5 pasted ones.",
     "That covers company Pages. LinkedIn doesn't let Tern read what a person posted on their own profile, so ask for 3-5 pasted posts for that."),
    ('posting-plan',
     ' Leave `showCalendar` unset (on an external connection it opens a new Tern chat).',
     ''),
    ('posting-plan',
     '`channel_submit_plan` with the right `provider` (`meta_ig`, `meta_pages`, `linkedin_pages`, `linkedin_profile`, `gbp`), one step (`ig_publish_reel`, `ig_publish_carousel`, `ig_publish_image`, `page_publish_video`, `page_create_post`, `linkedin_create_post`, `linkedin_profile_create_post`, `gbp_create_local_post`)',
     '`channel_submit_plan` with the `provider` and op of the platform (`meta_ig`: `ig_publish_reel`, `ig_publish_carousel` or `ig_publish_image`; `meta_pages`: `page_create_post` or `page_publish_video`; `x`: `x_create_post`; `youtube`: `youtube_upload_video`; `linkedin_pages`: `linkedin_create_post`; `linkedin_profile`: `linkedin_profile_create_post`; `gbp`: `gbp_create_local_post`; args in `rules.md`), one plan per platform with one step'),
    ('posting-plan',
     'YouTube is read-only in Tern: always by hand.',
     "YouTube also needs a title and the user's answer to whether the video is made for children: ask, never guess."),
    ('content-engine',
     "with `tern_connect_link` (LinkedIn: connect it in Tern's settings)",
     'with its `tern_connect_link`'),
    ('trend-radar',
     '(e.g. `meta_ig_business_discovery`; not an Tern tool today)',
     '(Tern provides `meta_ig_business_discovery`)'),
    ('best-time-to-post',
     'the posts Tern pulls from Instagram, Facebook and YouTube, plus website visits by hour from GA4,',
     'the posts Tern pulls from Instagram, Facebook, X and YouTube, plus website visits by hour from GA4,'),
    ('campaign-retro',
     'everything Tern can pull for its date window (posts and their numbers on Instagram, Facebook, LinkedIn and YouTube; GA4 sessions, landing pages and UTM campaigns; Meta ads insights when this connection can read them)',
     'everything Tern can pull for its date window (posts and their numbers on Instagram, Facebook, X, LinkedIn and YouTube; GA4 sessions, landing pages and UTM campaigns; Meta ads insights when this connection can read them)'),
    ('comment-insights',
     '(Instagram, Facebook, LinkedIn, Google reviews, Reddit; only connected ones) through the Tern MCP',
     '(Instagram, Facebook, Threads, YouTube, X, LinkedIn, Google reviews, Reddit; only connected ones) through the Tern MCP'),
    ('comment-to-lead',
     'Read the comments on your recent Instagram, Facebook and LinkedIn posts through the Tern MCP',
     'Read the comments on your recent Instagram, Facebook, Threads, YouTube, X and LinkedIn posts through Tern'),
    ('creator-collab',
     "Tern can't read another account's numbers. Evidence about the creator comes from the user (links, screenshots of their insights, a media kit).",
     "Tern reads another account's public numbers only through `meta_ig_business_discovery` (business and creator accounts: followers and recent posts with likes and comments). Private numbers such as reach and audience come from the user (links, screenshots of the creator's insights, a media kit)."),
    ('carousel-designer',
     "- **Publish tools only** (`meta_ig_publish_carousel`, which takes public image URLs, 2-10): only if the slides are already hosted at public URLs (Tern library links are short-lived signed links and won't do). Then publish now on approval; otherwise queue with `post-queue` or hand over the files.",
     '- **Publish tools only** (`meta_ig_publish_carousel`, which takes media library `mediaIds`, 2-20, in slide order): upload the PNGs (`media_create_upload` → upload → `media_complete`; Tern converts them to JPEG), then publish now on approval with `confirm: true`; otherwise queue with `post-queue` or hand over the files.'),
    ('post-queue',
     "Instagram image and carousel tools take public image URLs, not library ids; if the library can't give a public URL, those items stay manual (unverified, test first).",
     'Instagram image `meta_ig_publish_image` (igAccountId, mediaId, caption, `confirm: true`) and carousel `meta_ig_publish_carousel` (igAccountId, mediaIds in slide order, caption, `confirm: true`) take media library ids: for those items list the image files in order under `files.images` and their ids under `mediaIds`.'),
    ('post-queue',
     'for a Facebook reel: `meta_page_publish_video` with the account as pageId, mediaId, the caption exactly as stored as `description`, coverMediaId if present, confirm true)',
     'for a Facebook reel: `meta_page_publish_video` with the account as pageId, mediaId, the caption exactly as stored as `description`, coverMediaId if present, confirm true; for an Instagram image or carousel: `meta_ig_publish_image` / `meta_ig_publish_carousel` with the account as igAccountId, the mediaId or mediaIds in order, the caption exactly as stored, confirm true)'),
    ('post-queue',
     'On success set status `posted` and store the permalink in `result`.',
     'If the result says `status: "publishing"`, call `tern_publish_status` with its `jobId` once a minute, up to 10 times, until it returns a permalink or fails; never publish the item again. On success set status `posted` and store the permalink in `result`.'),
    ('reel-diagnosis',
     "Get the reel's length from the `efg` value in its `mediaUrl` (decode it with code, see `rules.md`) and say it was read from the video link; if `mediaUrl` is null, ask for the length in seconds.",
     "Get the reel's length from `durationSec` in `meta_ig_list_media` (Tern reads it from the video link; say so); if it is null, ask for the length in seconds."),
    ('viral-reel-planner',
     "Read each reel's length from the `mediaUrl` `efg` value with code (see `rules.md`); ask only when `mediaUrl` is null.",
     "Read each reel's length from `durationSec` (Tern reads it from the video link); ask only when it is null."),
    ('reel-script',
     "Get each reel's length from the `efg` value in its `mediaUrl` (decode it with code, see `rules.md`); where `mediaUrl` is null, ask the length of your best 5 reels.",
     "Get each reel's length from `durationSec`; where it is null, ask the length of your best 5 reels."),
    ('content-scorecard',
     "(watch % needs the reel's length: decode it from `mediaUrl` as `rules.md` explains, else use average watch seconds)",
     "(watch % needs the reel's length: use `durationSec`, else average watch seconds)"),
    ('content-engine',
     'Filming and editing are done by you (or your editor); everything around them is prepared here.',
     'You do the filming; `reel-editor` can cut your clips on a Mac (or you edit yourself), and everything around that is prepared here.'),
    ('content-engine',
     '| (you) | *You film and edit* | | The video goes into the Tern media library | Wait for the user |',
     '| (you) | *You film* | | A folder of clips, named by shot number | Wait for the user |\n| (edit) | Edit | `reel-editor` (Claude Code on a Mac), or you edit yourself | The finished reel, in the Tern media library after your yes | **STOP**: you watch it and approve |'),
    ('shot-list',
     'Kit: phone, <only what this list needs>\n```\n',
     'Kit: phone, <only what this list needs>\nFile names: <shot number><take>, e.g. 1a.mov, 1b.mov, 2a.mov, all in one folder\n```\n\nNext step after filming: `reel-editor` cuts the clips into the finished reel (Claude Code on a Mac).\n'),
    ('shot-list',
     '| Settings | 1080p or 4K, 30fps; 60fps only for slow motion. Lens clean. Airplane mode |',
     "| Settings | 1080p or 4K, 30fps. Slow motion: the phone's slow-motion mode (120 or 240fps). Lens clean. Airplane mode |"),
    ('reel-script',
     'Next steps: `shot-list` (what to film), `cover-designer`,',
     'Next steps: `shot-list` (what to film), `reel-editor` (cuts your clips to this script), `cover-designer`,'),
    ('cover-designer',
     '(e.g. `out/cover-frame.png`, `out/clean.mp4`); many pipelines keep one.',
     '(e.g. `out/cover-frame.png`, `out/clean.mp4`, or `out/clean.mov` from `reel-editor`); many pipelines keep one.'),
    ('comment-to-lead',
     '(`meta_ig_reply_comment`, `meta_page_reply_comment`, `linkedin_page_reply_comment`)',
     '(`meta_ig_reply_comment`, `meta_page_reply_comment`, `threads_reply_post`, `youtube_reply_comment`, `x_reply_post`, `linkedin_page_reply_comment`)'),
    ('comment-to-lead',
     "- TikTok, X, YouTube and personal LinkedIn profile comments aren't listed through Tern: say so and ask the owner to check those apps.",
     "  When a comment's `replies` is `null`, LinkedIn didn't say whether anyone answered: call the tool again with the comment's id as `postId` before drafting a reply.\n- YouTube: `youtube_list_comments` (the whole channel, or one `videoId`).\n- Threads: `threads_list_posts` (last 30 days), then `threads_list_replies` for each post with `hasReplies`; leave out what is `byMe` or already `answered`.\n- X: `x_list_mentions`. X lets an app reply only to posts whose author mentioned or quoted the account; hand over the text for all others.\n- Tern can't read TikTok or comments on a personal LinkedIn profile: say so and ask the owner to check those apps."),
    ('comment-to-lead',
     '(`meta_ig_set_comment_hidden` / `meta_page_set_comment_hidden`)',
     '(`meta_ig_set_comment_hidden` / `meta_page_set_comment_hidden` / `threads_set_reply_hidden` / `youtube_set_comment_hidden` / `x_set_reply_hidden`)'),
    ('comment-to-lead',
     'Facebook `meta_page_reply_comment`, LinkedIn',
     'Facebook `meta_page_reply_comment`, Threads `threads_reply_post`, YouTube `youtube_reply_comment`, X `x_reply_post`, LinkedIn'),
    ('comment-insights',
     'LinkedIn (`linkedin_pages`), Google reviews',
     'LinkedIn (`linkedin_pages`), Threads (`threads`), YouTube (`youtube`), X mentions (`x`), Google reviews'),
    ('comment-insights',
     'on each post (the post list has no comment counts). Includes replies.',
     'on each post with `commentsCount` above 0 (or `null`). Includes replies.\n\n**YouTube**: `youtube_list_comments` (rowLimit up to 500) for the whole channel. **Threads**: `threads_list_replies` for each post with `hasReplies`. **X**: `x_list_mentions` (rowLimit up to 100; X charges per post read).'),
    ('weekly-social-review',
     '(Instagram, Facebook, LinkedIn, YouTube), measured',
     '(Instagram, Facebook, Threads, X, LinkedIn, YouTube), measured'),
    ('weekly-social-review',
     "`kpis.followers` is the current total, not the week's gain.",
     '`kpis.followers` is the current total, not the week\'s gain.\n\n**X**: `x_list_posts` with `since` = the start of the 4-week baseline (X charges per post read: pull once). `impressions` is X\'s "views". Followers now: `x_list_accounts`.\n\n**Threads**: `threads_list_posts` with `since` = the start of the 4-week baseline, then `threads_post_insights` (25 ids per call); `threads_account_insights` for the week and for the 4 weeks before it.\n\n**Google Business Profile**: `gbp_daily_metrics` for the window and the 4 weeks before it. Its posts carry no numbers.'),
    ('weekly-social-review',
     '`linkedin_page_list`, `youtube_list_channels`;',
     '`linkedin_page_list`, `youtube_list_channels`, `x_list_accounts`, `threads_list_accounts`;'),
    ('daily-pulse',
     '(its `end_time` marks the end of the day)',
     "(`endDate` = today, exclusive; each row's `date` is the day itself)"),
    ('daily-pulse',
     "yesterday's page views vs the median day of the previous 28.",
     "yesterday's page views vs the median day of the previous 28.\n- **X** (if in scope): `x_list_posts` with `since` = the start of the baseline; `impressions` is a post's views. X charges per post read: pull once."),
    ('content-scorecard',
     '`youtube_top_videos` for titles and links.',
     "`youtube_top_videos` for titles and links.\n- **X** (if in scope): `x_list_posts` with `since` = the start of the window; `impressions` is a post's views. X charges per post read: pull once."),
    ('hook-patterns',
     '`youtube_top_videos` or `youtube_list_recent_videos`).',
     "`youtube_top_videos` or `youtube_list_recent_videos`).\n- **X** (if in scope): `x_list_posts` with `since` = the start of the window; `impressions` is a post's views. X charges per post read: pull once."),
    ('best-time-to-post',
     'metrics `["views"]`, sort `-views`, rowLimit 200.',
     'metrics `["views"]`, sort `-views`, rowLimit 200.\n- **X** (if in scope): `x_list_posts` with `since` = 90 days ago; `impressions` is a post\'s views, `createdTime` is UTC. X charges per post read: pull once.'),
    ('campaign-retro',
     'metrics `["views","subscribersGained"]`.',
     'metrics `["views","subscribersGained"]`.\n- X `x_list_posts` (`impressions` is a post\'s views; X charges per post read).'),
    ('message-check',
     '`linkedin_page_posts` (rowLimit 20) commentary',
     '`linkedin_page_posts` (rowLimit 20) text'),
    ('caption-writer',
     'with monthly impressions.',
     'with impressions over the last three full months.'),
    ('caption-writer',
     "the description's first 2 lines say what the video answers.",
     "the description's first 2 lines say what the video answers.\n- **X**: 280 characters unless the account has X Premium. A link counts as 23 and makes a post sent through Tern more than ten times as expensive: use one only when it earns its place.\n- **Threads**: 500 characters, an emoji counts as about 4. One topic tag instead of hashtags. A question people can answer in one line does more than a slogan."),
    ('content-engine',
     '(provider `meta_ig`, op `ig_publish_reel`, `publishAt` with offset, `timeZone`)',
     '(provider `meta_ig`, op `ig_publish_reel`, `publishAt` with offset, `timeZone`; other platforms: one more plan each, with their provider and op from `rules.md` and `additional: true`)'),
    ('campaign-plan',
     '`ga4`, `meta` (ads; lists `selectedAdAccountIds`) are connected.',
     '`ga4`, `meta_ads` (its `accounts` are the ad accounts) are connected.'),
    ('campaign-plan',
     '**Meta ads (only if `meta` is connected)**: for each id in `selectedAdAccountIds`:',
     '**Meta ads (only if `meta_ads` is connected)**: for the ad account of this business (ask which, when there are several):'),
    ('campaign-plan',
     'The user turns them on in Ads Manager after checking.',
     '`meta_create_campaign` also needs `special_ad_categories`: ask whether the ads are about credit, jobs, housing, politics or gambling. Only a workspace owner can create ads; for a member (`owner_required`) give the steps below instead. The user turns them on in Ads Manager after checking.'),
    ('campaign-retro',
     'and `tern_list_connections` shows `meta` connected.',
     'and `tern_list_connections` shows `meta_ads` connected.'),
    ('campaign-retro',
     "(then `shopify_list_orders`, if it's in the tool list)",
     '(then `shopify_list_orders`: each order carries the source and UTM tags of the visits before it; usually only the last 60 days)'),
    ('audience-map',
     '| Devices | `ga4_tech` | mobile vs desktop, browser | |',
     '| Devices | `ga4_tech` (`by: "browser"` for browsers) | mobile vs desktop, browser | |'),
    ('linkedin-post',
     "If the one they want isn't connected, say so: LinkedIn has no `tern_connect_link` source, so the user connects it in Tern's settings.",
     "If the one they want isn't connected, say so and give the link from `tern_connect_link` (source `linkedin_profile` or `linkedin_pages`)."),
    ('linkedin-post',
     "Tern can't read other people's LinkedIn posts.",
     "Tern can't read other people's LinkedIn posts, and `voc_fetch_url` gets little from LinkedIn: ask for pasted text."),
    ('linkedin-post',
     '- `linkedin_page_posts` (organizationId, rowLimit 50): id, `commentary` (the post text), `createdAt` (epoch ms). No per-post metrics.',
     '- `linkedin_page_posts` (organizationId, rowLimit 50): `id, text, publishedAt, type, link, permalink`. No per-post metrics.'),
    ('linkedin-post',
     '- `linkedin_page_insights` (startDate, endDate, last 90 days): `kpis` (followers total, views, uniqueViews, likes, comments, shares, clicks) plus `daily` rows with impressionCount, uniqueImpressionsCount, likeCount, commentCount, shareCount, clickCount.',
     '- `linkedin_page_insights` (startDate, endDate, last 90 days; `endDate` is exclusive): `kpis` (total followers and the sums for the window) plus one row per day with `impressions, uniqueImpressions, clicks, reactions, comments, shares, engagementRate`.'),
    ('linkedin-post',
     '- `linkedin_profile_list`: profiles and sign-in `status`. If `expiring_soon` or `expired`, tell the user to reconnect LinkedIn (personal profile) in Tern Settings before any publish.',
     '- `tern_list_connections` shows the profile, its `status` and `loginEndsAt` (LinkedIn logins last 60 days). With `needs_reconnect`, or when the login ends before the post is due, give the user the link from `tern_connect_link` (source `linkedin_profile`) before any publish.'),
    ('linkedin-post',
     '- `linkedin_profile_otto_posts`: only posts Tern published, with text and `publishedAt`. LinkedIn does not let Tern read other profile posts or any profile analytics.',
     '- `tern_schedule_list` (status `past`): the posts Tern published, with text and time. LinkedIn does not let any app read other profile posts or any profile analytics.'),
    ('linkedin-post',
     '`linkedin_profile_create_post` (commentary, plus imageMediaIds with imageAltTexts, or videoMediaId, or articleUrl, not a mix; profileId when several). Goes live immediately',
     '`linkedin_profile_create_post` (`text`, plus `mediaIds` of 1-20 photos with `altTexts`, or one MP4 video, or `link` with `linkTitle`, not a mix; `profileId` when several; `confirm: true`). Goes live immediately, publicly'),
    ('linkedin-post',
     '`publishAt` + `timeZone`, if your Tern connection includes scheduling |',
     '`publishAt` + `timeZone` |'),
    ('linkedin-post',
     "`linkedin_page_create_post` if it's in the tool list. Text or a link only: it takes no image, so add the image by hand in LinkedIn",
     '`linkedin_page_create_post` (`organizationId` when several, otherwise the same arguments)'),
    ('linkedin-post',
     '`publishAt` + `timeZone`, if your connection includes scheduling |',
     '`publishAt` + `timeZone` |'),
    ('linkedin-post',
     'Images for a personal-profile post go into the Tern media library first',
     'Publishing directly takes a workspace owner, unless the workspace auto-approves; members schedule with `channel_submit_plan`. Images and videos go into the Tern media library first'),
    ('search-and-social',
     '- `meta_ig_list_media` (rowLimit about 1.2 x posts per day x 90) captions; `meta_page_posts`; `linkedin_page_posts`; `youtube_top_videos` titles for 90 days.',
     '- `meta_ig_list_media` (rowLimit about 1.2 x posts per day x 90) captions; `meta_page_posts`; `x_list_posts` (`since` = 90 days ago; X charges per post read: pull once); `linkedin_page_posts`; `youtube_top_videos` titles for 90 days.'),
    ('search-and-social',
     '- `gbp_search_keywords`: monthly searches that showed the business profile.',
     '- `gbp_search_keywords`: searches that showed the business profile, over the last three full months unless you pass `startMonth` and `endMonth`; rare ones have `fewerThan` instead of a number.'),
    ('story-sequence',
     "Read-only. Tern can't post Stories, so the owner posts the frames in the Instagram app. Text-only or graphic frames can be built in code (HTML/CSS, 1080x1920) and rendered to PNG if the owner wants them; photos and video come from the owner's camera roll.",
     "Tern can publish the frames that carry no sticker (section 5). Instagram lets no program add a poll, question box, quiz, link, music or mention, so frames with a sticker are posted by hand in the Instagram app. Text-only or graphic frames can be built in code (HTML/CSS, 1080x1920) and rendered to PNG if the owner wants them; photos and video come from the owner's camera roll."),
    ('story-sequence',
     "- Story analytics (taps forward, exits, replies, sticker taps) are **not** available through Tern. Ask for screenshots of the last sequence's insights from the app if the owner wants this one compared.",
     "- The last sequences: `tern_schedule_list` with `status: \"past\"`; every Story published through Tern keeps its numbers in `results[].insights` (`views`, `reach`, `replies`, `navigation` with taps forward, back and exits). For Stories that are up right now: `meta_ig_list_stories`, then `meta_ig_media_insights` with their ids. Say at which frame the last sequence lost most people (the biggest drop in `reach` from one frame to the next, or the most `tap_exit`), and change that spot this time.\n- Stories posted by hand are gone from Tern's view after 24 hours, and votes, answers and link taps are only in the app: ask for a screenshot if the owner wants those compared."),
    ('story-sequence',
     "Your followers: <n>. Story reach isn't available through Tern; compare with your last sequence's screenshot.",
     "Your followers: <n>. Last sequence: <reach of frame 1> people saw the first frame, <reach of the last frame> the last one (or: no numbers yet)."),
    ('story-sequence',
     'Measure tomorrow: <the one number for this goal>. Screenshot story insights and paste them here next time to compare sequences.\n```\n',
     """Measure tomorrow: <the one number for this goal>. Tern keeps the numbers of the frames it publishes; for frames posted by hand, screenshot the insights within 24 hours.
```

## 5. Publish

Say for each frame who posts it: Tern (no sticker) or the owner (sticker, link, music, mention). The order counts, so offer two ways:
- **Everything by hand**, when a sticker frame sits in the middle: hand over the finished files, numbered, with the sticker wording.
- **Through Tern**, when the frames without stickers form one block, or the owner agrees to leave the stickers out ("reply with <word>" written on the frame starts DMs without a sticker). Upload the files (`media_create_upload` → upload → `media_complete`), show them in order, and after the yes: `channel_submit_plan` (provider `meta_ig`, one `ig_publish_story` step per frame, up to 10, `publishAt` with offset, `timeZone`) for a time, or `meta_ig_publish_story` (`mediaIds` in order, `confirm: true`) for right now. For the Facebook Page too: a second plan with provider `meta_pages` and `page_publish_story` steps.

Before sending: every file is 1080x1920, videos last 3 to 60 seconds, and the text on the frame is readable without a caption, because Stories have none.
"""),
]

for skill, old, new in FIXES:
    p = ROOT / skill / "SKILL.md"
    text = p.read_text()
    n = text.count(old)
    if n != 1:
        raise SystemExit(f"{skill}: expected 1 match, found {n}: {old[:80]!r}")
    p.write_text(text.replace(old, new))

# The report template and its description, for the networks upstream doesn't have.
FILE_FIXES: list[tuple[str, str, str]] = [
    ("*/dashboard.html", "linkedin:{n:'LinkedIn',c:'var(--li)'},", "linkedin:{n:'LinkedIn',c:'var(--li)'},x:{n:'X',c:'var(--ink)'},gbp:{n:'Google Business Profile',c:'#c77700'},"),
    ("*/dashboard-data.md", '"linkedin" | "youtube" | "all"', '"linkedin" | "youtube" | "x" | "gbp" | "all"'),
    ("*/dashboard-data.md", "Facebook, YouTube and LinkedIn rows use `views`.", "Facebook, YouTube, LinkedIn and X rows use `views` (on X: `impressions`)."),
    ("brand-brain/settings-template.md", "YouTube: <channel name>\n", "YouTube: <channel name>\nX: <@handle>\n"),
]
for pattern, old, new in FILE_FIXES:
    found = sorted(ROOT.glob(pattern))
    if not found:
        raise SystemExit(f"{pattern}: no such file")
    for p in found:
        text = p.read_text()
        if text.count(old) != 1:
            raise SystemExit(f"{p}: expected 1 match: {old[:80]!r}")
        p.write_text(text.replace(old, new))

# Grammar left by the name swap ("an Otto" -> "an Tern").
for p in ROOT.glob("*/*.md"):
    t = p.read_text()
    if " an Tern" in t or "An Tern" in t:
        p.write_text(t.replace(" an Tern", " a Tern").replace("An Tern", "A Tern"))

# Frontmatter descriptions must stay within 1024 characters.
for p in ROOT.glob("*/SKILL.md"):
    lines = p.read_text().split("\n")
    assert lines[0] == "---" and lines[2].startswith("description: "), p
    if len(lines[2]) - len("description: ") > 1024:
        raise SystemExit(f"{p}: description too long")
print(f"applied {len(FIXES)} fixes")

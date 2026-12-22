"""Targeted edits after the rebrand: statements that would be false for Tern (Instagram-only, self-hosted)."""
import pathlib
import sys

ROOT = pathlib.Path(sys.argv[1])

FIXES: list[tuple[str, str, str]] = [
    # --- other platforms are not part of Tern ---
    ("sound-human",
     "`linkedin_profile_otto_posts` lists only posts Tern published; use them only if the owner wrote them. LinkedIn doesn't let Tern read their other posts, so ask for 3-5 pasted ones.",
     "Tern doesn't connect LinkedIn: use a LinkedIn connector if this session has one, otherwise ask for 3-5 pasted posts."),
    ("posting-plan", " Leave `showCalendar` unset (on an external connection it opens a new Tern chat).", ""),
    ("posting-plan",
     "`channel_submit_plan` with the right `provider` (`meta_ig`, `meta_pages`, `linkedin_pages`, `linkedin_profile`, `gbp`), one step (`ig_publish_reel`, `ig_publish_carousel`, `ig_publish_image`, `page_publish_video`, `page_create_post`, `linkedin_create_post`, `linkedin_profile_create_post`, `gbp_create_local_post`)",
     "`channel_submit_plan` with `provider: \"meta_ig\"` (Tern schedules Instagram only; other platforms go by hand or through their own connector), one step (`ig_publish_reel`, `ig_publish_carousel` or `ig_publish_image`, with `igAccountId` in its args)"),
    ("posting-plan", "YouTube is read-only in Tern: always by hand.", "YouTube isn't connected through Tern: always by hand."),
    ("topic-finder", "(yours through Tern; other channels from what you paste)", "(yours through a YouTube connector, if one is present; other channels from what you paste)"),
    ("topic-finder", "Tern's YouTube tools read only your own channel.", "Tern has no YouTube tools (a YouTube connector, if present, usually reads only your own channel)."),
    ("topic-finder", "LinkedIn posts carry no per-post numbers through Tern, so", "LinkedIn posts carry no per-post numbers, so"),
    ("competitor-watch", "(Tern's YouTube tools read only your own channel)", "(Tern has no YouTube tools)"),
    ("comment-to-lead", "reconnect LinkedIn Pages in Tern or paste the comments", "reconnect LinkedIn Pages in that connector or paste the comments"),
    ("content-engine", "with `tern_connect_link` (LinkedIn: connect it in Tern's settings)",
     "with `tern_connect_link` for Instagram (Tern connects Instagram only; other platforms need their own connector, see `rules.md`)"),
    ("campaign-plan", "only if this Tern connection has Meta ads write tools", "only if another connector in this session has Meta ads write tools (Tern has none)"),
    ("campaign-plan", "**Ads write tools available**: offer to build it in Tern.", "**Ads write tools available** (from another connector): offer to build it with that connector."),
    ("campaign-plan", "builds paused Meta campaigns in Tern only if your connection has ads write tools",
     "builds paused Meta campaigns only if another connector in the session has ads write tools"),
    ("campaign-plan", "pulled through the Tern MCP: organic medians on Instagram, Facebook and LinkedIn, GA4 conversions, and Meta ads history (CPM, CTR, CPC, cost per result) if connected.",
     "pulled through Tern (Instagram organic medians) and, when other connectors provide them, Facebook and LinkedIn medians, GA4 conversions and Meta ads history (CPM, CTR, CPC, cost per result)."),
    ("repurpose", "YouTube: Tern returns numbers and titles, not transcripts,", "YouTube: no tool here returns transcripts,"),
    ("message-check", "(Search Console via Tern)", "(Search Console, when a connector for it is present)"),
    ("trend-radar", "real signals Tern can pull (Search Console queries compared across two windows, YouTube traffic and top videos, your own breakout posts, recent comments, Reddit when reachable)",
     "real signals (your own breakout posts and recent comments through Tern; Search Console queries compared across two windows, YouTube traffic and top videos, and Reddit when other connectors provide them)"),
    ("trend-radar", "(e.g. `meta_ig_business_discovery`; not an Tern tool today)", "(Tern provides `meta_ig_business_discovery`)"),
    ("hook-test", "live Instagram or YouTube numbers pulled through Tern.", "live Instagram numbers pulled through Tern (YouTube numbers through a YouTube connector, if present)."),
    ("best-time-to-post", "the posts Tern pulls from Instagram, Facebook and YouTube, plus website visits by hour from GA4,",
     "your Instagram posts pulled through Tern (plus Facebook, YouTube and GA4 visits by hour when other connectors provide them),"),
    ("hook-patterns", "the numbers Tern pulls from Instagram, Facebook and YouTube", "the numbers Tern pulls from Instagram (Facebook and YouTube through their own connectors, if present)"),
    ("content-pillars", "evidence in your Tern data (Search Console queries, Business Profile searches, comments, your best posts per platform)",
     "evidence in your data (your best Instagram posts and comments through Tern; Search Console queries and Business Profile searches when other connectors provide them)"),
    ("campaign-retro", "everything Tern can pull for its date window (posts and their numbers on Instagram, Facebook, LinkedIn and YouTube; GA4 sessions, landing pages and UTM campaigns; Meta ads insights when this connection can read them)",
     "everything you can pull for its date window (Instagram posts and their numbers through Tern; Facebook, LinkedIn, YouTube, GA4 sessions, landing pages, UTM campaigns and Meta ads insights when other connectors provide them)"),
    ("content-scorecard", "on the Tern-connected platforms in scope (Instagram, Facebook, LinkedIn, YouTube)",
     "on the connected platforms in scope (Instagram through Tern; Facebook, LinkedIn and YouTube through their own connectors, if present)"),
    ("utm-builder", "a check in GA4 through Tern (sessionSource / sessionCampaignName)", "a check in GA4 (sessionSource / sessionCampaignName, when a GA4 connector is present)"),
    ("audience-map", "by your real data through the Tern MCP (comments, Google reviews, YouTube age/gender and country, GA4 location and device, Search Console queries)",
     "by your real data (Instagram comments and posts through Tern; Google reviews, YouTube age/gender and country, GA4 location and device and Search Console queries when other connectors provide them)"),
    ("comment-insights", "(Instagram, Facebook, LinkedIn, Google reviews, Reddit; only connected ones) through the Tern MCP",
     "(Instagram through Tern; Facebook, LinkedIn, Google reviews and Reddit only when other connectors provide them)"),
    ("social-proof-finder", "(Google reviews, positive comments on Instagram and Facebook, testimonials on your own site, DMs and emails you share) through the Tern MCP",
     "(positive Instagram comments through Tern; Google reviews, Facebook comments and site testimonials when other tools can read them; DMs and emails you share)"),
    ("comment-to-lead", "Read the comments on your recent Instagram, Facebook and LinkedIn posts through the Tern MCP",
     "Read the comments on your recent Instagram posts through Tern (Facebook and LinkedIn through their own connectors, if present)"),
    # --- Tern capabilities that differ from the original ---
    ("creator-collab", "Tern can't read another account's numbers. Evidence about the creator comes from the user (links, screenshots of their insights, a media kit).",
     "Tern reads another account's public numbers only through `meta_ig_business_discovery` (business and creator accounts: followers and recent posts with likes and comments). Private numbers such as reach and audience come from the user (links, screenshots of the creator's insights, a media kit)."),
    ("carousel-designer",
     "- **Publish tools only** (`meta_ig_publish_carousel`, which takes public image URLs, 2-10): only if the slides are already hosted at public URLs (Tern library links are short-lived signed links and won't do). Then publish now on approval; otherwise queue with `post-queue` or hand over the files.",
     "- **Publish tools only** (`meta_ig_publish_carousel`, which takes media library `mediaIds`, 2-20, in slide order): upload the PNGs (`media_create_upload` → upload → `media_complete`; Tern converts them to JPEG), then publish now on approval with `confirm: true`; otherwise queue with `post-queue` or hand over the files."),
    ("post-queue",
     "Instagram image and carousel tools take public image URLs, not library ids; if the library can't give a public URL, those items stay manual (unverified, test first).",
     "Instagram image `meta_ig_publish_image` (igAccountId, mediaId, caption, `confirm: true`) and carousel `meta_ig_publish_carousel` (igAccountId, mediaIds in slide order, caption, `confirm: true`) take media library ids: for those items list the image files in order under `files.images` and their ids under `mediaIds`."),
    ("post-queue",
     "for a Facebook reel: `meta_page_publish_video` with the account as pageId, mediaId, the caption exactly as stored as `description`, coverMediaId if present, confirm true)",
     "for a Facebook reel: `meta_page_publish_video` with the account as pageId, mediaId, the caption exactly as stored as `description`, coverMediaId if present, confirm true; for an Instagram image or carousel: `meta_ig_publish_image` / `meta_ig_publish_carousel` with the account as igAccountId, the mediaId or mediaIds in order, the caption exactly as stored, confirm true)"),
    ("post-queue", "On success set status `posted` and store the permalink in `result`.",
     "If the result says `status: \"publishing\"`, call `tern_publish_status` with its `jobId` once a minute, up to 10 times, until it returns a permalink or fails; never publish the item again. On success set status `posted` and store the permalink in `result`."),
    # --- reel length: Tern returns durationSec ---
    ("reel-diagnosis",
     "Get the reel's length from the `efg` value in its `mediaUrl` (decode it with code, see `rules.md`) and say it was read from the video link; if `mediaUrl` is null, ask for the length in seconds.",
     "Get the reel's length from `durationSec` in `meta_ig_list_media` (Tern reads it from the video link; say so); if it is null, ask for the length in seconds."),
    ("viral-reel-planner",
     "Read each reel's length from the `mediaUrl` `efg` value with code (see `rules.md`); ask only when `mediaUrl` is null.",
     "Read each reel's length from `durationSec` (Tern reads it from the video link); ask only when it is null."),
    ("reel-script",
     "Get each reel's length from the `efg` value in its `mediaUrl` (decode it with code, see `rules.md`); where `mediaUrl` is null, ask the length of your best 5 reels.",
     "Get each reel's length from `durationSec`; where it is null, ask the length of your best 5 reels."),
    ("content-scorecard",
     "(watch % needs the reel's length: decode it from `mediaUrl` as `rules.md` explains, else use average watch seconds)",
     "(watch % needs the reel's length: use `durationSec`, else average watch seconds)"),
    # --- reel-editor is Tern's own skill: point the others to it ---
    ("content-engine",
     "Filming and editing are done by you (or your editor); everything around them is prepared here.",
     "You do the filming; `reel-editor` can cut your clips on a Mac (or you edit yourself), and everything around that is prepared here."),
    ("content-engine",
     "| (you) | *You film and edit* | | The video goes into the Tern media library | Wait for the user |",
     "| (you) | *You film* | | A folder of clips, named by shot number | Wait for the user |\n| (edit) | Edit | `reel-editor` (Claude Code on a Mac), or you edit yourself | The finished reel, in the Tern media library after your yes | **STOP**: you watch it and approve |"),
    ("shot-list",
     "Kit: phone, <only what this list needs>\n```\n",
     "Kit: phone, <only what this list needs>\nFile names: <shot number><take>, e.g. 1a.mov, 1b.mov, 2a.mov, all in one folder\n```\n\nNext step after filming: `reel-editor` cuts the clips into the finished reel (Claude Code on a Mac).\n"),
    ("shot-list",
     "| Settings | 1080p or 4K, 30fps; 60fps only for slow motion. Lens clean. Airplane mode |",
     "| Settings | 1080p or 4K, 30fps. Slow motion: the phone's slow-motion mode (120 or 240fps). Lens clean. Airplane mode |"),
    ("reel-script",
     "Next steps: `shot-list` (what to film), `cover-designer`,",
     "Next steps: `shot-list` (what to film), `reel-editor` (cuts your clips to this script), `cover-designer`,"),
    ("cover-designer",
     "(e.g. `out/cover-frame.png`, `out/clean.mp4`); many pipelines keep one.",
     "(e.g. `out/cover-frame.png`, `out/clean.mp4`, or `out/clean.mov` from `reel-editor`); many pipelines keep one."),
]

for skill, old, new in FIXES:
    p = ROOT / skill / "SKILL.md"
    text = p.read_text()
    n = text.count(old)
    if n != 1:
        raise SystemExit(f"{skill}: expected 1 match, found {n}: {old[:80]!r}")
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

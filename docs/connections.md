# Setting up connections

**English** | [Deutsch](connections.de.md)

Tern talks to each network with an app of your own, so your posts and numbers never pass through anybody else's service. You create each app once, in the network's developer portal, and put its keys into `server/.env`. Set up only what you need: a network without keys isn't offered anywhere in Tern.

A few services need no app. For those, an owner pastes a key on the workspace page, and nothing goes into `.env`.

**Social networks**

| Connection | Keys in `.env` | Redirect address to enter in the app |
|---|---|---|
| [Instagram and Facebook Pages](#instagram-and-facebook-pages) | `META_APP_ID`, `META_APP_SECRET` | `https://YOUR-HOST/connect/meta/callback` |
| [Threads](#threads) | `THREADS_APP_ID`, `THREADS_APP_SECRET` | `https://YOUR-HOST/connect/threads/callback` |
| [TikTok](#tiktok) | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | `https://YOUR-HOST/connect/tiktok/callback` |
| [X](#x) | `X_CLIENT_ID`, `X_CLIENT_SECRET` | `https://YOUR-HOST/connect/x/callback` |
| [YouTube](#youtube) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://YOUR-HOST/connect/google/callback` |
| [Google Business Profile](#google-business-profile) | the same, plus `GOOGLE_BUSINESS_PROFILE=true` | the same |
| [LinkedIn profile](#linkedin) | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `https://YOUR-HOST/connect/linkedin/callback` |
| [LinkedIn company Page](#linkedin) | `LINKEDIN_PAGES_CLIENT_ID`, `LINKEDIN_PAGES_CLIENT_SECRET` | the same |

**Numbers, ads and websites**

| Connection | Keys in `.env` | Redirect address to enter in the app |
|---|---|---|
| [Google Analytics, Search Console, Tag Manager, Google Sheets](#google-analytics-search-console-tag-manager-and-sheets) | the Google keys, plus `GOOGLE_SERVICES` | `https://YOUR-HOST/connect/google/callback` |
| [Google Ads](#google-ads) | the same, with `google_ads` in `GOOGLE_SERVICES` | the same |
| [Meta Ads](#meta-ads-and-the-ad-library) | the Meta keys, plus `META_ADS=true` | `https://YOUR-HOST/connect/meta/callback` |
| [LinkedIn Ads](#linkedin-ads) | `LINKEDIN_ADS_CLIENT_ID`, `LINKEDIN_ADS_CLIENT_SECRET` | `https://YOUR-HOST/connect/linkedin/callback` |
| [X Ads](#x-ads) | `X_ADS_CLIENT_ID`, `X_ADS_CLIENT_SECRET` | `https://YOUR-HOST/connect/x/callback` |
| [ChatGPT Ads](#chatgpt-ads), [WordPress](#wordpress), [Shopify](#shopify), [GitHub](#github-and-vercel), [Vercel](#github-and-vercel) | none: paste a key on the workspace page | none |
| [Page speed and Reddit](#page-speed-and-reddit) | `PAGESPEED_API_KEY`, `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` (all optional) | none; nobody has to connect these |
| [Pictures made with AI](#pictures-made-with-ai) | `OPENAI_IMAGE_KEY` | none; nobody has to connect this |

`https://YOUR-HOST` is the value of `PUBLIC_BASE_URL`, and the address must match it exactly. After changing `.env`, restart Tern (`sudo systemctl restart tern`). Then open the workspace page and click **Connect** next to the network or service. Only workspace owners can connect accounts.

The portals change their menus often. If a name below doesn't match what you see, look for the closest one.

## Instagram and Facebook Pages

Both use one Meta app. Meta's guides: [creating an app](https://developers.facebook.com/documentation/development/create-an-app), [the Instagram use case](https://developers.facebook.com/documentation/development/create-an-app/instagram-use-case), [the Page use case](https://developers.facebook.com/documentation/development/create-an-app/pages-use-case).

1. At <https://developers.facebook.com/apps>, create an app. In the step **Use cases**, choose the filter **Content management** and tick **Manage messaging and content on Instagram** and **Manage everything on your Page**. If you need only one of the two networks, its use case is enough.

   You can add use cases later, but you can't remove any. Those that don't go with the ones you ticked are grayed out. Leave out the one for **Facebook Login**: Meta doesn't allow it together with the one for Pages.
2. In the step **Business**, choose your business portfolio, or connect one later. You need it only to connect accounts of people outside the app.
3. In the dashboard, open the Instagram use case and choose **API setup with Facebook Login**. An app can have only one of the two setups, and Tern doesn't work with the one for Instagram Login. Under content management, click **Add all required permissions**. Then open **Permissions and features** and add `instagram_manage_comments` and `instagram_manage_insights`.
4. Open the Page use case and add `pages_read_engagement`, `pages_read_user_content`, `pages_manage_posts`, `pages_manage_engagement` and `read_insights`.
5. Under **Facebook Login for Business > Settings**, add `https://YOUR-HOST/connect/meta/callback` to **Valid OAuth Redirect URIs**.
6. Under **App settings > Basic**, copy the **App ID** and the **App secret** into `META_APP_ID` and `META_APP_SECRET`.

An older app of the type **Business** with the product **Facebook Login for Business** works too.

In the end, the app needs all the permissions that Tern asks for:

- for Instagram: `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, `business_management`
- for Facebook Pages: `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `pages_manage_posts`, `pages_manage_engagement`, `read_insights`, `business_management`

You don't need a Facebook Login for Business *configuration*. If you use one, put its id in `META_LOGIN_CONFIG_ID` and include the Instagram permissions in it. For Facebook Pages, make a second configuration and put its id in `META_PAGES_LOGIN_CONFIG_ID`. Leave that out only if the first one contains both lists.

People with a role on the app (**App roles**: admin, developer or tester) can connect without App Review. That is all you need for your own and your team's accounts. To connect accounts of people outside the app, you need Business Verification and App Review, and the app has to be published.

**Check that others can see your posts.** A new app is in **Development** mode, and Meta shows what it publishes on Facebook only to people with a role on it. Publish a test post on Facebook and look at it without being logged in. If it isn't there, publish the app: choose **Publish** in the menu on the left. Meta asks for some details first, which you enter under **App settings > Basic**: an app icon (512 to 1024 pixels wide and high), the address of your privacy policy, and an address that tells people how to have their data deleted. If you do business in the EU, it also wants a contact for data protection. For apps with the Instagram use case, Meta's guide asks for a verified business as well.

Good to know:

- When you connect Facebook, tick every Page Tern should use, and leave the Pages ticked that you chose before. Facebook takes away access to the ones you untick.
- Facebook shows Page insights only for Pages with 100 or more likes.
- Meta downloads your photos and videos from your server, so `PUBLIC_BASE_URL` (or `MEDIA_PUBLIC_BASE_URL`) must be reachable from the internet.
- Deleting Instagram posts is off by default. To allow it, add the permission `instagram_manage_contents` to the app (and to your configuration, if you use one), set `INSTAGRAM_DELETE_POSTS=true`, and reconnect Instagram.

## Threads

Threads belongs to Meta, but it needs the **Threads** use case, and that has an id and a secret of its own. Meta's guide: <https://developers.facebook.com/docs/threads/get-started>.

1. At <https://developers.facebook.com/apps>, create an app and choose the use case **Access the Threads API**. You can also add it to the Meta app you already have, unless it is grayed out there.
2. Tern asks for these permissions, so add them to the use case: `threads_basic`, `threads_content_publish`, `threads_read_replies`, `threads_manage_replies`, `threads_manage_insights`, `threads_delete`.
3. In the **Settings** of the use case, enter these three addresses:
   - **Client OAuth Settings** (valid OAuth redirect URIs): `https://YOUR-HOST/connect/threads/callback`
   - **Deauthorize callback URL**: `https://YOUR-HOST/connect/threads/deauthorize`
   - **Data Deletion Requests URL**: `https://YOUR-HOST/connect/threads/delete`
4. On the same page, copy the **Threads App ID** and the **Threads App secret** into `THREADS_APP_ID` and `THREADS_APP_SECRET`. The app also has an ordinary App ID and App secret; those don't work here.
5. Under **App roles > Roles**, add each Threads account you want to connect as a **Threads Tester**. Its owner then accepts the invitation in Threads, under **Website permissions** in the [account settings](https://www.threads.com/settings/account).

That is enough for your own accounts. To connect accounts of people without a role in the app, Meta has to review it.

Good to know:

- Threads downloads your photos and videos from your server, so `PUBLIC_BASE_URL` (or `MEDIA_PUBLIC_BASE_URL`) must be reachable from the internet.
- A login lasts 60 days. Tern renews it by itself about once a month, so it goes on for as long as the server runs.
- An app can answer only under the posts of the account that is connected.
- When somebody removes your app in Threads, the second address tells Tern that the login has ended. When they ask for their data to be deleted, the third one makes Tern delete the login, the account's name and numbers and the links to its posts, and cancel what was still waiting to go out.

## TikTok

1. At <https://developers.tiktok.com>, open **Manage apps**, click **Connect an app**, and choose the platform **Web** with your website's address. TikTok's guide: <https://developers.tiktok.com/doc/getting-started-create-an-app/>.
2. Under **Products**, click **Add products** and add **Login Kit** and **Content Posting API**. Enter `https://YOUR-HOST/connect/tiktok/callback` as the **Redirect URI** of Login Kit, and switch on **Direct Post** in the Content Posting API.
3. Under **Scopes**, click **Add Scopes** and add the ones Tern asks for: `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`, `video.publish`, `video.upload`.
4. For photos, TikTok has to know that the address they come from is yours. Click **URL properties**, then **Verify properties**, and confirm the domain of `PUBLIC_BASE_URL` (or of `MEDIA_PUBLIC_BASE_URL`, if you set it). Videos also work without this: Tern then uploads them itself.
5. Copy the **Client key** and the **Client secret** into `TIKTOK_CLIENT_KEY` and `TIKTOK_CLIENT_SECRET`.

**What TikTok has to check.** There are two steps, and TikTok decides both:

- **The app itself.** Until TikTok has reviewed it, it works in a **Sandbox** only: create one with the switch next to the app's name, and add up to 10 accounts under **Sandbox settings > Target users**. For the review, TikTok wants a public website that links to its terms and privacy policy, a text on how the app uses each scope, and a video of the whole way from signing in to the post. Its [guidelines](https://developers.tiktok.com/doc/app-review-guidelines/) turn down apps for private use. A server for your own team alone will therefore probably stay in the sandbox.
- **Public posts.** Until TikTok has also [audited](https://developers.tiktok.com/application/content-posting-api) the app, every post that Tern publishes is visible to the account itself only, the account has to be set to private at that moment, and only 5 people can post in 24 hours. Once the audit is through, set `TIKTOK_AUDITED=true`: only then does Tern offer the other choices.

**Drafts don't need the audit.** Tern sends the video to the inbox of the TikTok app, where somebody adds the text and TikTok's own sounds and posts it. Without the audit, this is the better way.

Good to know:

- TikTok wants a person to choose who sees a post, whether others may comment or use it, and whether it advertises something. So Claude can't schedule a finished TikTok post, not even with auto-approve: an owner makes these choices on the approval page.
- An account can post about 15 times a day through apps like Tern, and five drafts can wait at a time. How long a video may be depends on the account, up to 10 minutes.
- TikTok gives apps the views, likes, comments and shares of public posts, but no watch time and no texts of comments. Those are in TikTok Studio.
- A login lasts 180 days. Tern asks TikTok for a new one in time, also when nobody uses the account. Should TikTok not give one, the workspace's owners get an email a week before the login ends.

## X

**X charges for its API.** You buy credits in the developer console, and every post you send or read costs something. In December 2026: $0.015 for a post, $0.20 for a post with a link, $0.005 for each post read ($0.001 for your own). Set a spending limit in the console.

1. At <https://developer.x.com>, create a project and an app, and buy credits.
2. In the app's **User authentication settings**, choose **Read and write** as the app permission and **Web App, Automated App or Bot** as the type. Enter `https://YOUR-HOST/connect/x/callback` as the callback address and your website as the website URL.
3. Copy the **OAuth 2.0 Client ID** and **Client Secret** into `X_CLIENT_ID` and `X_CLIENT_SECRET`. The API key and bearer token are something else; Tern doesn't need them.

Good to know: X lets an app reply only to posts whose author mentioned or quoted your account. Search for replies goes back 7 days.

## YouTube

1. At <https://console.cloud.google.com>, create a project. Under **APIs & Services > Library**, enable the **YouTube Data API v3** and the **YouTube Analytics API**.
2. Set up the **OAuth consent screen**. If everybody who connects has an account in your own Google Workspace, choose **Internal** and skip the next step. Otherwise choose **External**.
3. **Publish the app** ("In production"). While it is in "Testing", every login ends after 7 days, and only the test users you list can connect. You don't have to submit the app for verification for your own team: Google then shows a warning during the login that it hasn't verified the app, and you can continue from there.
4. Under **Credentials**, create an **OAuth client ID** of the type **Web application** with `https://YOUR-HOST/connect/google/callback` as an authorized redirect URI. Copy the client id and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

When you connect, pick the Google account, then the channel, and tick every box.

Good to know: Google gives a project 10,000 units a day for reading and 100 uploads a day. Numbers are 2 to 3 days behind.

**Disconnecting:** YouTube's rules ask for more than other networks. When somebody disconnects YouTube, leaves a workspace, or deletes a workspace or an account with a YouTube login in it, Tern withdraws the permission at Google and deletes what it has stored from YouTube, such as the links to published videos. Google then takes back everything that this Google account has allowed your project. So its logins to Analytics, Search Console and the other Google services stop too, in every workspace, and have to be connected again. Tern names the logins that this may concern before it does anything. If Google can't be reached, Tern tries again every hour for 6 days.

**While it is connected:** once a day, Tern reads the channel again to see whether the permission still exists and which videos do; links to deleted videos disappear. That costs 1 unit per channel and 1 per 50 videos. If somebody takes the permission back in their Google account, the workspace page says so. Reconnected within 4 weeks, nothing is lost; after that, Tern deletes the login and what it has stored from YouTube, because YouTube allows 30 days at most.

## Google Business Profile

Google opens these APIs only to projects it has approved, and that can take a while. YouTube works without it.

1. Request access: follow <https://developers.google.com/my-business/content/prereqs> and submit the form "Application for Basic API Access" for the project you use for YouTube. Your profile must be verified and active for at least 60 days, and your business needs a website.
2. Once approved, enable these APIs in the project: **Google My Business API**, **My Business Account Management API**, **My Business Business Information API** and **Business Profile Performance API**. The first one shows up only after the approval.
3. Set `GOOGLE_BUSINESS_PROFILE=true` in `.env`, next to the Google client id and secret from [YouTube](#youtube).

Good to know: Google forbids automated replies to reviews. Tern sends one only after you said yes to its exact text.

## LinkedIn

A personal profile and a company Page need two separate apps, because LinkedIn grants access to company Pages only to an app without any other product. Create both at <https://www.linkedin.com/developers/apps>.

**Personal profile** (posting only: LinkedIn lets no app read a person's posts, comments or numbers)

1. Create an app and add the products **Share on LinkedIn** and **Sign In with LinkedIn using OpenID Connect**.
2. On the **Auth** tab, add `https://YOUR-HOST/connect/linkedin/callback` to the authorized redirect URLs.
3. Copy the client id and secret into `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET`.

**Company Page**

1. Create a second app and request only the product **Community Management API**. LinkedIn reviews the request. Its first tier, "Development", allows 500 calls a day for the app and 100 per person.
2. Add the same redirect URL on the **Auth** tab.
3. Copy the client id and secret into `LINKEDIN_PAGES_CLIENT_ID` and `LINKEDIN_PAGES_CLIENT_SECRET`.
4. The person who connects the Page has to be one of its administrators (super admin).

Good to know: LinkedIn logins end after 60 days. The workspace page and the tools show when, and a workspace owner then has to reconnect. LinkedIn retires old API versions; set a newer one with `LINKEDIN_VERSION` (for example `202611`) if it starts refusing calls.

## Google Analytics, Search Console, Tag Manager and Sheets

These use the Google Cloud project and the OAuth client from [YouTube](#youtube). If you skipped YouTube, follow its steps 1 to 4 without the two YouTube APIs.

1. Under **APIs & Services > Library**, enable the APIs of the services you want.
2. List those services in `GOOGLE_SERVICES`, separated by commas.

   | Service | Name in `GOOGLE_SERVICES` | APIs to enable |
   |---|---|---|
   | Google Analytics (GA4) | `google_analytics` | **Google Analytics Data API** and **Google Analytics Admin API** |
   | Search Console | `search_console` | **Google Search Console API**, and **Web Search Indexing API** if you publish job postings or livestreams |
   | Tag Manager | `tag_manager` | **Tag Manager API** |
   | Google Sheets | `google_sheets` | **Google Sheets API** |
   | Google Ads | `google_ads` | **Google Ads API**, see [below](#google-ads) |

   For example: `GOOGLE_SERVICES=google_analytics,search_console`
3. Restart Tern and connect each service on the workspace page. Each one is a login of its own that asks only for what that service needs. Tick every box.

Good to know:

- Tern sees the properties, sites and containers that the Google account can open. In Tag Manager it only reads.
- Google Sheets has no list of files: give Claude the address of the spreadsheet. Tern can read it and add rows below a table, but never overwrites anything.
- **If Google can't be reached**, look at the DNS of the server. Many routers, Pi-holes and ad blockers block addresses with "analytics", "ads" or "tag" in their name. Tern needs `analyticsdata.googleapis.com`, `analyticsadmin.googleapis.com`, `tagmanager.googleapis.com`, `googleads.googleapis.com` and `pagespeedonline.googleapis.com`.

## Google Ads

1. Enable the **Google Ads API** in the same project. That alone only opens test accounts.
2. On the overview page of the Google Ads API in the Cloud console, click **Apply for access** and ask for **Explorer** access. It allows 2,880 operations a day on real accounts. A developer token is no longer needed.
3. Add `google_ads` to `GOOGLE_SERVICES`, restart Tern and connect Google Ads.

Accounts below a manager account work too. Tern builds Search campaigns; it can read all kinds.

## Meta Ads and the Ad Library

1. In the Meta app you use for Instagram, add the use case **Create & manage ads with Marketing API**.
2. Tern asks for `ads_read`, `ads_management`, `pages_show_list`, `pages_read_engagement` and `business_management`. If you use a Facebook Login for Business configuration, make one with these permissions and put its id in `META_ADS_LOGIN_CONFIG_ID`.
3. Set `META_ADS=true`, restart Tern and connect Meta Ads.

Good to know:

- Without App Review, Meta lets an app create ads only for people who are an administrator of both the app and the ad account.
- The login ends after about 60 days. The workspace page shows when, and an owner then has to reconnect.
- For ads that run in the EU, Meta wants to know who benefits from the ad and who pays for it. Set both as defaults in the settings of the ad account, or tell Claude.
- **Ad Library** (the public ads of other companies): Meta opens its API only to people who have confirmed their identity at <https://www.facebook.com/ID>. Until then Tern answers with a link to the Ad Library's website. It shows all ads that ran in the EU and the UK, and elsewhere only those about politics and social issues.

## LinkedIn Ads

1. At <https://www.linkedin.com/developers/apps>, create an app and request the product **Advertising API**. It can't be the app for your company Page.
2. On the **Auth** tab, add `https://YOUR-HOST/connect/linkedin/callback` to the authorized redirect URLs.
3. In the first tier, "Development", the app can read all of your ad accounts but change only up to five. Add those under **Products > Advertising API > View Ad Accounts**.
4. Copy the client id and secret into `LINKEDIN_ADS_CLIENT_ID` and `LINKEDIN_ADS_CLIENT_SECRET`.

Tern creates campaigns and ad sets. The ads themselves you add in Campaign Manager.

## X Ads

1. At <https://developer.x.com>, create a second app with the same settings and the same callback address as in [X](#x). It has to be an app of its own: X keeps only one login per person and app, so the other connection would end.
2. The app needs access to the X Ads API. In the developer console, open **API access > Manage** and attach the app to an **Ads plan**. Without one, X answers every call with error 403.
3. Copy the **OAuth 2.0 Client ID** and **Client Secret** into `X_ADS_CLIENT_ID` and `X_ADS_CLIENT_SECRET`.
4. Connect with the X account that can open the ad account in X Ads Manager.

For the same reason, connect one X account in only one workspace: a second login ends the first. Tern creates campaigns and ad groups. The posts to promote and the audience you choose in X Ads Manager.

## ChatGPT Ads

Create an **Advertiser API key** at <https://ads.openai.com/settings> and paste it on the workspace page. Each key belongs to one ad account; connect several keys for several accounts.

## WordPress

The website needs HTTPS, and its REST API must be reachable (some security plugins block it).

1. In WordPress, open **Users > Profile** and add an **application password** named Tern. The role **Editor** is enough.
2. On Tern's workspace page, enter the address of the website, the user name and the application password.

Tern can then do what this user may do. New posts and pages are drafts.

## Shopify

1. In the [Shopify Dev Dashboard](https://dev.shopify.com/dashboard), create an app in the organization your shop belongs to. The keys work only if both are in the same organization.
2. Give it these access scopes: `read_products`, `write_products`, `read_inventory`, `write_inventory`, `read_locations`, `read_orders`, `read_customers`.
3. Install the app in your shop.
4. On Tern's workspace page, enter the shop's address (`my-shop.myshopify.com`), the client ID and the client secret.

Shopify shows an app only the orders of the last 60 days, unless it grants the scope `read_all_orders`. Tern leaves out names and addresses of customers.

## GitHub and Vercel

- **GitHub:** create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the repositories of your website, with read and write access to **Contents** and **Pull requests**, and paste it. Tern proposes changes as pull requests and never merges them.
- **Vercel:** create a [token](https://vercel.com/account/settings/tokens) for the team your website belongs to, and paste it. Tern shows deployments and can build one again.

Both kinds of token end on the day you choose when you create them.

## Page speed and Reddit

These need no account. They are there for everyone who uses this Tern.

- **PageSpeed** works without a key until Google's limit for everybody is reached. For a limit of your own, enable the **PageSpeed Insights API** in your Google Cloud project, create an **API key** under **Credentials**, restrict it to that API, and put it in `PAGESPEED_API_KEY`.
- **Reddit** search appears only with `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET`, from an app of the type "web app" or "script" at <https://www.reddit.com/prefs/apps>. Reddit gives access only to apps it has approved, and has become reluctant to approve new ones. The skills do without it.

## Pictures made with AI

With an OpenAI key, Claude can have pictures made for posts, such as a background, a scene or an illustration. Without one, Tern doesn't offer this.

**OpenAI charges for every picture.** As of December 2026, a picture of about a megapixel costs around $0.02 at the quality `low`, $0.04 at `medium`, $0.05 at `high`, $0.09 at `xhigh` and $0.21 at `max`. Bigger ones, such as those for stories, cost more. Pictures that go along as a reference are charged too.

1. At <https://platform.openai.com>, create a **project** of its own for Tern, add credit, and set a **spending limit** for the project. Everyone in your workspaces can have pictures made, so this is what keeps the bill in check.
2. In that project, create an **API key** and put it into `OPENAI_IMAGE_KEY`. The name differs from the usual one on purpose, so that a key you have for something else doesn't switch this on.
3. If OpenAI answers that your organization has to be verified, do that in the settings of the organization.
4. Optional: `OPENAI_IMAGE_QUALITY` (standard: `medium`) and `OPENAI_IMAGE_MODEL` (standard: `gpt-image-2.6-flare`; `gpt-image-2.6-sunburst` is more precise at changing a picture).

What OpenAI gets: the description, the pictures from the library that somebody picked as a reference, and an identifier for the person that OpenAI can't trace back to them. A picture can take up to two minutes. Tern stores it exactly as it comes, including the marks in it that say it was made with AI. A workspace can have three made at the same time.

**The label.** Instagram no longer recommends realistic AI pictures to new people if they carry no label, according to press reports from December 2026. Tern therefore labels posts with its own AI pictures on Instagram, Threads, TikTok and X by itself. An owner can take the label off on the page for editing the post, for example for a plain drawing. For other material made with AI, say so to Claude, or set it on that page.

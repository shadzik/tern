# Setting up connections

**English** | [Deutsch](connections.de.md)

Tern talks to each network with an app of your own, so your posts and numbers never pass through anybody else's service. You create each app once, in the network's developer portal, and put its keys into `server/.env`. Set up only what you need: a network without keys isn't offered anywhere in Tern.

| Connection | Keys in `.env` | Redirect address to enter in the app |
|---|---|---|
| [Instagram and Facebook Pages](#instagram-and-facebook-pages) | `META_APP_ID`, `META_APP_SECRET` | `https://YOUR-HOST/connect/meta/callback` |
| [X](#x) | `X_CLIENT_ID`, `X_CLIENT_SECRET` | `https://YOUR-HOST/connect/x/callback` |
| [YouTube](#youtube) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://YOUR-HOST/connect/google/callback` |
| [Google Business Profile](#google-business-profile) | the same, plus `GOOGLE_BUSINESS_PROFILE=true` | the same |
| [LinkedIn profile](#linkedin) | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `https://YOUR-HOST/connect/linkedin/callback` |
| [LinkedIn company Page](#linkedin) | `LINKEDIN_PAGES_CLIENT_ID`, `LINKEDIN_PAGES_CLIENT_SECRET` | the same |

`https://YOUR-HOST` is the value of `PUBLIC_BASE_URL`, and the address must match it exactly. After changing `.env`, restart Tern (`sudo systemctl restart tern`). Then open the workspace page and click **Connect** next to the network. Only workspace owners can connect accounts.

The portals change their menus often. If a name below doesn't match what you see, look for the closest one.

## Instagram and Facebook Pages

Both use one Meta app. Meta's guide: <https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login>.

1. At <https://developers.facebook.com/apps>, create a **Business** app and add the **Facebook Login for Business** product.
2. In Facebook Login settings, add `https://YOUR-HOST/connect/meta/callback` to **Valid OAuth Redirect URIs**.
3. Tern asks for these permissions:
   - for Instagram: `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, `business_management`
   - for Facebook Pages: `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `pages_manage_posts`, `pages_manage_engagement`, `read_insights`, `business_management`

   If you use a Facebook Login for Business *configuration*, put its id in `META_LOGIN_CONFIG_ID` and include the Instagram permissions in it. For Facebook Pages, make a second configuration and put its id in `META_PAGES_LOGIN_CONFIG_ID`. Leave that out only if the first one contains both lists.
4. Copy the **App ID** and **App Secret** from App settings > Basic.

People with a role on the app (**App roles**: admin, developer or tester) can connect without App Review. That is all you need for your own and your team's accounts. App Review and Business Verification are only needed to connect accounts of people outside the app.

**Check that others can see your posts.** Some apps have a switch between **Development** and **Live** in the dashboard. Meta shows what an app publishes in Development mode only to people with a role on it. Publish a test post on Facebook and look at it without being logged in. If it isn't there, switch the app to Live.

Good to know:

- When you connect Facebook, tick every Page Tern should use, and leave the Pages ticked that you chose before. Facebook takes away access to the ones you untick.
- Facebook shows Page insights only for Pages with 100 or more likes.
- Meta downloads your photos and videos from your server, so `PUBLIC_BASE_URL` (or `MEDIA_PUBLIC_BASE_URL`) must be reachable from the internet.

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

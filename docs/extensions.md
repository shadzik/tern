# Building on Tern

Another project can add its own pages, tables and rules to Tern without changing Tern's code. It hands Tern an *extension*, an object that says what to add. Tern without an extension works exactly as described in the [README](../README.md).

Tern is under the [Functional Source License](../LICENSE.md): you may not offer it, with or without an extension, as a commercial product or service that competes with Tern.

## Set up the project

The project keeps one exact version of Tern in the folder `core`, and you decide when to move to a newer one.

```bash
git clone https://github.com/shadzik/tern.git core
git -C core checkout <commit>
```

Add `core/` to the project's `.gitignore` and write the commit down in the project, so that everyone builds with the same one. A git submodule would do that for you, but Tern's repository uses SHA-256, and git can only connect it to a project that does too (`git init --object-format=sha256`). Most projects use SHA-1.

`package.json`:

```json
{
  "name": "my-tern",
  "private": true,
  "type": "module",
  "workspaces": ["core/server"],
  "scripts": {
    "build": "npm run build -w tern-server && tsc",
    "start": "node dist/main.js",
    "cli": "node core/server/dist/src/cli.js"
  },
  "dependencies": { "tern-server": "*" },
  "devDependencies": { "@types/node": "^22.20.8", "typescript": "^5.9.3" }
}
```

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "strict": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "rootDir": "src",
    "types": ["node"]
  },
  "include": ["src"]
}
```

`src/main.ts`, with a small extension that can pause a workspace:

```ts
import { PlanError, ToolError, csrfField, currentSession, form, getRole, html, listMemberships, page, requireCsrf, requireLogin, start, type AppContext, type Extension } from 'tern-server';

const isPaused = (ctx: AppContext, workspaceId: string) => ctx.db.get('SELECT 1 FROM pause_workspaces WHERE workspace_id = ?', workspaceId) !== undefined;

const pause: Extension = {
  name: 'pause',

  migrations: ['CREATE TABLE pause_workspaces (workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE);'],

  menu: ({ lang }) => [{ label: { en: 'Pause', de: 'Pause', pl: 'Wstrzymaj' }[lang], href: '/pause' }],

  web(router, { ctx }) {
    router.get('/pause', requireLogin, (_req, res) => {
      const s = currentSession(res)!;
      const own = listMemberships(ctx.db, s.user.id).filter((w) => w.role === 'owner');
      page(
        res,
        'Pause',
        html`<h1>Pause</h1>${own.map(
          (w) => html`<form class="card row" method="post" action="/pause">${csrfField(s)}<input type="hidden" name="workspace" value="${w.id}">
            <strong>${w.name}</strong><span class="spacer"></span><button type="submit">${isPaused(ctx, w.id) ? 'Continue' : 'Pause'}</button></form>`,
        )}`,
      );
    });
    router.post('/pause', form, requireLogin, requireCsrf(ctx), (req, res) => {
      const workspaceId = String(req.body.workspace);
      if (getRole(ctx.db, workspaceId, currentSession(res)!.user.id) === 'owner') {
        if (isPaused(ctx, workspaceId)) ctx.db.run('DELETE FROM pause_workspaces WHERE workspace_id = ?', workspaceId);
        else ctx.db.run('INSERT INTO pause_workspaces (workspace_id) VALUES (?)', workspaceId);
      }
      res.redirect(303, '/pause');
    });
  },

  beforeTool(call, ctx) {
    if (!call.readOnly && isPaused(ctx, call.workspaceId)) throw new ToolError('paused', 'This workspace is paused. An owner can continue it on the page "Pause".');
  },

  beforePublish(plan, ctx) {
    if (isPaused(ctx, plan.workspaceId)) throw new PlanError('paused', 'This workspace was paused, so nothing was published.');
  },

  onEvent(event, ctx) {
    if (event.action === 'plan.failed') ctx.log.warn('a post failed', event.detail);
  },
};

start(() => [pause]);
```

Then build and start it. `.env` belongs in the project's own folder and has the same settings as [Tern's](../server/.env.example); your extension can read more of its own from `process.env`. `DATA_DIR` counts from there too.

```bash
npm install
npm run build
npm run cli -- user:add --email you@example.com
npm start
```

## What an extension can add

[`server/src/extension.ts`](../server/src/extension.ts) is the exact description. Everything but the name is optional.

| Part | What it does |
| --- | --- |
| `name` | Marks the extension's place in the database. Never change it. |
| `migrations` | SQL scripts for your own tables. Each one runs once, in order, and its version is counted apart from Tern's. Only add to the end of the list, and start the names of your tables with the extension's name. |
| `web` | Your pages. They come before Tern's, so they can also replace one or stand in front of it. |
| `menu` | Links in the header, for people who are signed in. |
| `notice` | A line at the top of Tern's pages, such as "Your trial ends in 3 days", with a link if you like. It is told which workspace the page is about. |
| `visitorMenu` | Links in the header for visitors who are not signed in, such as your prices. `end: 'link'` or `end: 'button'` puts one at the right end, for example "Sign in". Pages with a single question, such as the sign-in, don't show them. The third argument is the path of the page they are on, so a link to a part of that page can be just `#prices`. |
| `footer` | Links at the bottom of every page, for everyone, such as your imprint and privacy policy. |
| `signUpUrl` | Your page for creating an account. The sign-in page links to it, with the page to open afterwards in `?next=`. Pass that through `safeNext` before you redirect to it. |
| `signUpNote` | What people agree to when they create an account, such as a link to your terms. Tern shows it on its own page for people who were invited to a workspace. Such an account does not come from your sign-up page, so don't expect a row in your tables for everyone. |
| `contacts` | The addresses that people can write to: `support` when they need help, and `abuse` about misuse. Tern names them where it otherwise only speaks of the people who run the service, for example in emails about a sign-in that may not have been the owner's, and in invitations. Replies to Tern's emails go to `support`. |
| `exportData` | What your tables store about a person. It gets into the file with their data ("Download my data"), under `more` and the name of your extension. |
| `beforeTool` | Runs before each tool that an AI app uses. Throw a `ToolError` to refuse the call; the app gets its message. |
| `beforeUpload` | Runs before a file is added to the media library, by an AI app, from an address or on the website. Throw a `PlanError` to refuse it. The website asks once before anything is sent, with the size of all files together, and then again for each file. |
| `beforeImage` | Runs before a picture is made with AI, which costs you money. Throw a `PlanError` to refuse it. `running` says how many pictures of this workspace are being made at that moment. `onCharge` hears about those only when they are done, so add them to your own count, or several calls at once could go past your limit. |
| `beforeConnect` | Runs before a login to a network or service is added to a workspace. Throw a `PlanError` to refuse it. Tern asks before it sends the owner to the network, and again when they come back, because only then it is clear which account it is. It doesn't ask about an account that is only connected again. One login can bring several accounts, such as all Instagram accounts of one person. |
| `beforeMember` | Runs before an owner invites a new address (`step: 'invite'`) and before somebody joins with their invitation (`step: 'join'`). Throw a `PlanError` to refuse it. If there is no more room, the page for inviting people shows the message in place of its form. The command line and your own code are not asked. |
| `beforeReport` | Runs before the weekly report of a workspace is made. Throw a `PlanError` to refuse it: then Tern doesn't ask the networks for numbers, and nobody gets an email. The page of the workspace asks too, and doesn't offer the report if there is none. |
| `mayEmail` | Says whether somebody gets the emails about their workspaces, including the weekly report. Return `false` for a person whose account is blocked, for example. Emails about the account itself, such as a link for a new password, are not asked about. |
| `beforePublish` | Runs before each post goes out, scheduled or direct. Throw a `PlanError` to stop it; the post fails with that message. |
| `holdPosts` | Whether scheduled posts wait for now, for example during maintenance. While it returns `true`, Tern starts none of them. Once it returns `false`, they go out, and whichever is more than an hour late by then goes back to the owners, who can approve it again. Posts that somebody publishes right away don't wait. |
| `problem` | The message of one of your `PlanError`s in the other languages. Write the message itself in English: it is stored with the post, and the website and emails show what this returns for it. |
| `deletionNote` | What else happens when somebody deletes a workspace or their account, such as a subscription that ends. It is shown before they confirm. |
| `onCharge` | Hears what costs you money, so that you can count it per workspace. That is X (`network: 'x'`): each post, more if it has a link, each post and profile it sends, and small changes. `hasLink` says beforehand whether a text has a link. And it is OpenAI (`network: 'openai'`): each picture, with the model and the tokens that the price depends on. |
| `onEvent` | Hears about everything that is written to the activity log. |
| `onError` | Hears about every error in the log, for example so that you can email whoever runs the server. `message` is the same each time for the same kind of error, and `detail` has the rest. What only concerns one customer, such as a post that a network refuses, is not an error. |
| `start`, `stop` | For your own timers and connections. |

If `beforeTool`, `beforeUpload`, `beforeImage`, `beforeConnect`, `beforeMember`, `beforeReport` or `beforePublish` fails for another reason, the call, the file, the picture, the login, the invitation, the report or the post is stopped as well, so a mistake there never lets everything through. If `holdPosts` fails, scheduled posts wait until it works again. If `mayEmail` fails, Tern tries to send that email again later, for a day. If `signUpNote` fails, the page with the invitation fails too, so nobody creates an account without seeing it. If `exportData` fails, the download fails, so nobody gets half of their data. A mistake in `menu`, `footer`, `notice`, `deletionNote`, `problem`, `onCharge`, `onEvent` or `onError` is logged and stops nothing.

Change Tern's data with the functions that `tern-server` exports, such as `createUser` and `setMembership`, and only read its tables directly. `storageOf` says how many files a workspace has and how big they are together. For a page about the setup of the server, `missingSettings` names the lines that a network still needs in `.env`, `addressesOf` what has to be entered in its developer app, and `guideTo` the chapter of the guide. Tern's tables can change with a new version; `migrations` that refer to them should use nothing but their `id`.

For a start page that uses the whole width, give `page` the look `'wide'`. If the address of a page names its language, such as `/de`, call `speak(res, 'de')` first, and pass your links to other pages through `sameLanguage(res, …)`, so that visitors stay in that language. `head` and `addresses` add a description and the same page in the other languages, `bar` puts decoration of your own into the header of the page, and `/cover.png` is a picture that you can name as `og:image`.

If you sign someone in yourself, use `signIn`: it also asks for the code of the two-factor login, and then opens the page you name. `createSession` skips that and is only right for an account that was created a moment ago.

People can delete their account and their workspaces. So give every reference to `users(id)` or `workspaces(id)` either `ON DELETE CASCADE` or `ON DELETE SET NULL`; without one, it blocks the deletion. If you keep an email address or something else about a person, put it in a row with such a reference, so it goes along.

## Events

An event has `workspaceId`, `userId`, `action`, `detail` and `at`. It arrives after the change is saved. `userId` is `null` if Tern did it by itself.

| Action | When |
| --- | --- |
| `plan.submit` | A post was planned. It waits for an owner unless `detail.autoApproved` is true. |
| `plan.change_requested` | Someone wants to move or cancel an approved post, and an owner has to confirm it. |
| `plan.approve`, `plan.reject`, `plan.move`, `plan.cancel` | Someone decided on a post, or it was changed. |
| `publish.direct` | Someone publishes a post right away. |
| `plan.published`, `plan.failed` | The result of a post. `detail.interrupted` is true if the server stopped in the middle of it. |
| `plan.missed` | A post could not start in time and waits for approval again. `detail.restored` is true if it may be out already, because Tern went back to a backup. |
| `connection.broken` | A login stopped working and has to be connected again. |
| `network.connect`, `meta.connect`, `network.disconnect`, `meta.disconnect` | An account was connected or disconnected. `meta` is Instagram. Logins that go because somebody leaves, or because a workspace or an account is deleted, are not announced one by one. `detail.expired` is true if Tern removed a YouTube login that Google had not confirmed for 4 weeks. |
| `member.invite`, `member.invite_withdraw` | An owner invited someone to the workspace or took the invitation back. The address is not in the event. |
| `member.join`, `member.leave` | Someone accepted an invitation or left the workspace: `userId`. `detail.newAccount` is true if they created their account with the invitation. |
| `member.role`, `member.remove` | An owner changed someone's role or removed them. `detail.userId` is the person it was done to. |
| `workspace.create`, `workspace.rename` | Someone created a workspace on the website, or an owner renamed it: `detail.from` and `detail.to`. Workspaces from the command line or your own code are not announced. |
| `workspace.delete` | An owner deleted a workspace. `workspaceId` is `null`, and `detail.workspaceId` has the id. |
| `account.export`, `account.delete` | Someone downloaded their data or deleted their account. After a deletion, `userId` and `workspaceId` are `null`, and `detail` has the `userId` and the deleted `workspaceIds`. This is the moment to cancel a subscription, for example. |
| `account.two_factor_on`, `account.two_factor_off`, `account.backup_codes` | Someone turned the two-factor login on or off, or got new backup codes. If the server admin turned it off, `userId` is `null` and `detail.userId` is the person. |
| `account.passkey_added`, `account.passkey_removed` | Someone added or removed a passkey: `detail.passkey` has its id. If the server admin removed all of them, `userId` is `null`, and `detail` has the `userId` and their `count`. |
| `media.delete` | An owner deleted files from the media library: `detail.mediaIds`. |
| `backup.failed` | The daily backup did not work: `detail.error`. Told once, until a backup works again; meanwhile `ctx.backups.problem` says what is wrong. |
| `workspace.settings`, `web.login`, `web.password_reset`, `oauth.authorize` | Settings were saved, someone signed in, chose a new password through an email, or connected an AI app. For `web.login`, `detail.passkey` is there if a passkey was used. |

Replies, ads and changes to websites have actions that start with the network, such as `ig.reply`.

An event is told once. If the server stops at that moment, it is not told again, so check the table `audit_log` at the start if you can't afford to miss one.

If your extension writes to the activity log with `ctx.db.audit` about something that was done to another person, put that person's id into `detail.userId`. Tern then removes the entry when the person deletes their account. An IP address belongs into `detail.ip`: Tern removes it after 90 days. For a privacy policy, `tern-server` exports this and other periods: `KEEP_IP_DAYS`, `SESSION_TTL_MS` and `INVITATION_WORKS_MS`.

## Sending emails

If a mail server is set up in `.env` (`SMTP_HOST` and what follows it), `ctx.mail` sends emails that look like Tern. Otherwise it is `undefined`.

```ts
await ctx.mail?.send('someone@example.com', {
  lang: 'en',
  subject: 'Your trial ends tomorrow',
  paragraphs: ['Your posts stay where they are.'],
  button: { label: 'Choose a plan', href: `${ctx.cfg.publicBaseUrl}/plans` },
});
```

`items` adds a list, each entry with a `title` and a `text`. `attachments` adds text files, each with a `name`, a `type` such as `text/html` and its `content`. For `lang`, `languageOf(ctx, userId)` gives the language that the person last used on the website, or `undefined`.

It resolves when the mail server has taken the email and throws if it refused it. Some servers check an email for minutes before they answer, so don't make a visitor wait for it. Pass only addresses that you have checked, and limit how often a visitor can make your server write to an address that they typed in; `LoginLimiter` and `networkOf` help with that. Never put a page that a visitor can choose, such as `?next=`, into an email to somebody else: keep it in the visitor's browser with `keepNext`, and read it with `takeNext` once the link in the email was opened. For forms that people send before they are signed in, use `ownFormsOnly` in place of `requireCsrf`. In tests, hand `createContext` your own `mail` to catch the emails.

To test the settings, run `npm run cli -- mail:test --to you@example.com`.

## Moving to a newer Tern

Take a backup first (`npm run cli -- backup`), because Tern updates its tables at the next start.

```bash
git -C core fetch
git -C core checkout <commit>
npm install
npm run build
```

Then commit the new version of Tern and `package-lock.json` in your project.

import { html, type Raw } from '../html.js';

/** Every text of the web app. German and Polish have the same shape, so a missing translation doesn't compile. */
export const en = {
  signOut: 'Sign out',
  language: 'Language',
  tagline: 'Plan Instagram with Claude.',
  backToTern: 'Back to Tern',

  signIn: {
    title: 'Sign in',
    intro: 'Review, approve and track your posts.',
    email: 'Email',
    password: 'Password',
    admin: (command: Raw) => html`Accounts are created by the server admin with ${command}.`,
    wrong: 'Wrong email or password.',
    tooMany: 'Too many attempts. Wait 15 minutes and try again.',
  },

  status: {
    pending_approval: 'pending approval',
    approved: 'scheduled',
    publishing: 'publishing',
    published: 'published',
    failed: 'failed',
    rejected: 'rejected',
    canceled: 'canceled',
    superseded: 'superseded',
    skipped: 'skipped',
    connected: 'connected',
    needs_reconnect: 'needs reconnect',
    pending: 'pending',
    confirmed: 'confirmed',
    obsolete: 'obsolete',
  },
  role: { owner: 'owner', member: 'member' },
  postType: { ig_publish_reel: 'Reel', ig_publish_carousel: 'Carousel', ig_publish_image: 'Image post' },
  toAccount: (name: string) => `to @${name}`,
  fromChat: '(published from chat)',
  scheduledPost: 'Scheduled post',

  /** Shown once after an action, picked by the ?msg= in the address. */
  done: {
    connected: 'Instagram connected.',
    connected_no_ig:
      'Connected to Meta, but none of the Pages you picked has an Instagram professional account linked. Link the account to a Facebook Page in Instagram settings, then reconnect.',
    connected_missing_scopes: 'Connected, but some permissions were not granted. Reconnect and keep every permission switched on.',
    connect_canceled: 'The Meta login was canceled. Nothing changed.',
    disconnected: 'Connection removed.',
    saved: 'Saved.',
    approved: 'Approved. It will publish at the scheduled time.',
    rejected: 'Rejected. Nothing will be published.',
    change_confirmed: 'Change confirmed.',
    change_rejected: 'Change rejected. The schedule stays as it was.',
    revoked: 'Access revoked.',
  },

  workspaces: {
    title: 'Workspaces',
    all: 'All workspaces',
    none: (command: Raw) => html`You are not in any workspace yet. Ask the admin to run ${command}.`,
  },

  workspace: {
    waiting: 'Waiting for your approval',
    review: 'Review',
    reviewPost: (name: string) => `Review ${name}`,
    upcoming: 'Upcoming',
    noUpcoming: 'Nothing scheduled yet. Ask Claude to plan a post, and it shows up here.',
    recent: 'Recent',
    noRecent: 'Published posts show up here.',

    loginBroken: (login: string, reason: string | null, next: Raw | string) => html`The Meta login ${login} stopped working: ${reason ?? 'Meta refused it'}. ${next}`,
    reconnect: 'Reconnect Instagram',
    ownerReconnects: 'An owner needs to reconnect it.',
    startTitle: 'Connect Instagram to get started',
    startText: 'Tern then reads your posts and numbers, and publishes what you approve.',
    startMember: 'Only workspace owners can connect accounts. Ask one of them to do it here.',
    connect: 'Connect Instagram',

    notConnected: 'Not connected yet.',
    noAccount: "No Instagram professional account found on this login's Pages.",
    followers: (n: number, shown: string) => `${shown} ${n === 1 ? 'follower' : 'followers'}`,
    fbPage: (name: string) => `Page: ${name}`,
    missingPermissions: (names: string) => `Permissions not granted: ${names}`,
    metaLogin: (name: string) => `Meta login: ${name}`,
    disconnect: 'Disconnect',
    reconnectOrAdd: 'Reconnect or add accounts',
    ownersConnect: 'Only workspace owners can connect accounts.',

    aiClient: 'Connect an AI client',
    mcpUrl: 'MCP server URL:',
    thenMcp: 'Then run /mcp to sign in.',
    yourApps: 'Your connected apps',
    allYours: '(all your workspaces)',
    since: (day: string) => `since ${day}`,
    revoke: 'Revoke',
    revokeApp: (name: string) => `Revoke ${name}`,
    noApps: 'No apps connected yet.',

    settings: 'Settings',
    autoApprove: 'Auto-approve posts scheduled from chat',
    autoApproveHelp:
      'Off (recommended): every scheduled post waits for an owner to approve it here, and only owners can publish directly from chat. On: members can do both without an owner. Posts published directly from chat always need an explicit yes in the conversation.',
    save: 'Save',
    autoApproveIs: (on: boolean) => `Auto-approve: ${on ? 'on' : 'off'}`,

    members: 'Members',
    addPeople: (command: Raw) => html`Add people with ${command}.`,
    id: 'Workspace id:',
  },

  post: {
    title: 'Review post',
    backTo: (workspace: string) => `Back to ${workspace}`,
    publishes: 'Publishes',
    wasDue: 'Was due',
    plannedFor: 'Planned for',
    overdue: (when: string) => `This was due ${when}. Approving now publishes it right away.`,
    missingMedia: (id: string) => `missing media ${id}`,
    externalImages: 'External images. Instagram loads them from these addresses when the post goes out, so they can still change after you approve:',
    coverFrame: (ms: string) => `Cover frame at ${ms} ms.`,
    caption: 'Caption',
    noCaption: 'No caption',
    cover: 'Cover',
    approve: 'Approve',
    reject: 'Reject',
    ownerNeeded: 'An owner of this workspace needs to approve this.',
  },

  change: {
    title: 'Confirm change',
    cancel: 'Cancel this scheduled post?',
    move: 'Move this scheduled post?',
    now: 'Now',
    time: 'Time',
    newTime: 'New time',
    request: 'Request',
    tooLate: "The proposed time has already passed, so this move can't be confirmed any more. Ask for a new time.",
    confirm: 'Confirm',
    keep: 'Keep as is',
  },

  consent: {
    title: 'Allow access',
    question: (app: string | null) => `Allow ${app ?? 'an app'} to use Tern?`,
    scope:
      'It will be able to read your Instagram posts, insights and comments, upload media, and, when you confirm in the conversation, reply to comments and, where you are an owner, publish. Scheduled posts still wait for approval here unless auto-approve is on.',
    returnTo: (host: Raw) => html`After you allow, you return to ${host}. Only continue if you started this from your own AI app.`,
    workspace: 'Workspace',
    onlyThis: 'The app can use only this workspace, unless you tick the box.',
    alsoAll: 'Also allow all my other workspaces, including ones I join later',
    allow: 'Allow',
    deny: 'Deny',
  },

  error: {
    blocked: 'Blocked',
    crossSiteSignIn: 'Cross-site sign-in blocked.',
    crossSite: 'Cross-site request blocked.',
    formExpired: 'Form expired. Go back, reload the page and try again.',
    crashed: 'Something went wrong.',
    notFound: 'Not found',
    noSuchWorkspace: 'That workspace does not exist or you are not a member.',
    noSuchPost: 'That post does not exist.',
    noSuchChange: 'That change request does not exist.',
    notAllowed: 'Not allowed',
    ownersSettings: 'Only owners can change settings.',
    ownersDisconnect: 'Only owners can remove connections.',
    pickYours: 'Pick one of your workspaces.',
    noMetaApp: 'Meta app not configured',
    noMetaAppHelp: 'Set META_APP_ID and META_APP_SECRET on the server, then try again.',
    linkExpired: 'Link expired',
    linkExpiredHelp: 'This connection attempt expired or was started by someone else. Start again from the workspace page.',
    noConnection: 'Could not connect',
    noConnectionHelp: (reason: string | null, redirectUri: string) =>
      `Meta returned an error: ${reason ?? 'unexpected error'}. Check the app's redirect URI (${redirectUri}) and try again.`,
    requestExpired: 'Request expired',
    requestExpiredHelp: 'This sign-in request expired. Start the connection again from your AI app.',
    noWorkspace: 'No workspace',
    noWorkspaceHelp: 'You are not a member of any workspace yet.',
    noContinue: 'Could not continue',

    notSaved: 'Could not save',
    openAgain: 'Open the post again',
    ownersDecide: 'Only a workspace owner can approve or reject posts.',
    notWaiting: (status: string) => `This post is no longer waiting for approval. Its status is now “${status}”.`,
    postChanged: 'This post was changed after you opened the page, so nothing was saved. Check it again and decide then.',
    notApplied: 'Could not apply',
    ownersConfirm: 'Only a workspace owner can confirm schedule changes.',
    changeClosed: (status: string) => `This change request is no longer open. Its status is now “${status}”.`,
    timePassed: (when: string) => `The proposed time has already passed, so the post was not moved. It is still scheduled for ${when}. Ask for a new time.`,
    postMovedOn: (status: string) => `The change was not applied, because the post's status is now “${status}”.`,
  },

  /** Problems that Tern writes into its database in English; `i18n/index.ts` recognizes them. */
  stored: null as null | {
    missed: string;
    interrupted: string;
    metaError: (code: string | undefined, message: string) => string;
    hintReconnect: string;
    hintPermission: string;
    hintLater: string;
    badFile: (reason: string) => string;
    noAnswer: (seconds: string, reason: string) => string;
    stillProcessing: (seconds: string) => string;
    uncertain: (reason: string) => string;
    limit: (used: string, total: string) => string;
    accountGone: string;
    needsReconnect: (account: string, reason: string) => string;
    mediaGone: (id: string) => string;
  },
};

export type Texts = typeof en;

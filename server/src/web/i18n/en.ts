import { html, type Raw } from '../html.js';

/** Every text of the web app. German and Polish have the same shape, so a missing translation doesn't compile. */
export const en = {
  signOut: 'Sign out',
  language: 'Language',
  tagline: 'Plan your social media with Claude.',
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
  network: {
    meta_ig: 'Instagram',
    meta_pages: 'Facebook',
    x: 'X',
    youtube: 'YouTube',
    linkedin_pages: 'LinkedIn Page',
    linkedin_profile: 'LinkedIn profile',
    gbp: 'Google Business Profile',
  },
  postType: {
    ig_publish_reel: 'Instagram reel',
    ig_publish_carousel: 'Instagram carousel',
    ig_publish_image: 'Instagram image post',
    page_create_post: 'Facebook post',
    page_publish_video: 'Facebook reel',
    x_create_post: 'Post on X',
    youtube_upload_video: 'YouTube video',
    linkedin_create_post: 'LinkedIn post',
    linkedin_profile_create_post: 'LinkedIn post',
    gbp_create_local_post: 'Google post',
  },
  facebookVideo: 'Facebook video',
  toAccount: (name: string) => `to ${name}`,
  fromChat: '(published from chat)',
  scheduledPost: 'Scheduled post',

  /** Shown once after an action, picked by the ?msg= in the address. */
  done: {
    connected: 'Account connected.',
    connected_no_ig:
      'Connected to Meta, but none of the Pages you picked has an Instagram professional account linked. Link the account to a Facebook Page in Instagram settings, then reconnect.',
    connected_missing_scopes: 'Connected, but some permissions were not granted. Reconnect and keep every permission switched on.',
    connect_missing_scopes: 'Not connected: a permission was missing. Connect again and tick every box on the permission page.',
    connect_canceled: 'The login was canceled. Nothing changed.',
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

    loginBroken: (network: string, login: string, reason: string | null, next: Raw | string) => html`The ${network} login ${login} stopped working: ${reason ?? 'it was refused'}. ${next}`,
    reconnect: 'Reconnect now',
    ownerReconnects: 'An owner needs to reconnect it.',
    startTitle: 'Connect an account to get started',
    startText: 'Tern then reads your posts and numbers, and publishes what you approve.',
    startMember: 'Only workspace owners can connect accounts. Ask one of them to do it here.',
    connect: (network: string) => `Connect ${network}`,

    accounts: 'Accounts',
    connectShort: 'Connect',
    notConnected: 'Not connected yet.',
    noInstagram: "No Instagram professional account found on this login's Pages.",
    noAccount: 'Another login uses its accounts now. You can disconnect this one.',
    followers: (n: number, shown: string) => `${shown} ${n === 1 ? 'follower' : 'followers'}`,
    subscribers: (n: number, shown: string) => `${shown} ${n === 1 ? 'subscriber' : 'subscribers'}`,
    fbPage: (name: string) => `Page: ${name}`,
    missingPermissions: (names: string) => `Permissions not granted: ${names}`,
    login: (name: string) => `Login: ${name}`,
    loginEnds: (day: string) => `This login ends on ${day}. Reconnect before then.`,
    disconnect: 'Disconnect',
    disconnectName: (name: string) => `Disconnect ${name}`,
    reconnectName: (name: string) => `Reconnect ${name} or add accounts`,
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
    text: 'Text',
    noText: 'No text',
    detail: {
      format: 'Format',
      title: 'Title',
      link: 'Link',
      linkTitle: 'Link title',
      linkDescription: 'Link description',
      videoTitle: 'Video title',
      altTexts: 'Image descriptions',
      madeWithAi: 'Labeled as made with AI',
      privacy: 'Visibility',
      madeForKids: 'Made for kids',
      synthetic: 'Labeled as altered or made with AI',
      tags: 'Tags',
      category: 'Category number',
      notify: 'Notify subscribers',
      button: 'Button',
      eventTitle: 'Title',
      eventTime: 'Runs',
      coupon: 'Coupon code',
      redeemUrl: 'Redeem at',
      terms: 'Terms',
    },
    privacy: { public: 'Public', unlisted: 'Unlisted', private: 'Private' },
    button: { BOOK: 'Book', ORDER: 'Order online', SHOP: 'Buy', LEARN_MORE: 'Learn more', SIGN_UP: 'Sign up', CALL: 'Call now' },
    yes: 'Yes',
    no: 'No',
    loginEnds: (network: string, when: string) => `The ${network} login ends ${when}, before this post goes out. Reconnect it on the workspace page first.`,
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
      'It will be able to read the posts, numbers and comments of your connected accounts, upload media, and, when you confirm in the conversation, reply to comments and reviews and, where you are an owner, publish. Scheduled posts still wait for approval here unless auto-approve is on.',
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
    noSuchNetwork: "Tern can't connect to that network.",
    notSetUp: (network: string) => `${network} is not set up`,
    notSetUpHelp: (settings: string) => `The server admin has to add these settings first: ${settings}.`,
    nothingFound: 'Nothing to connect',
    nothingFoundHelp: {
      meta_pages: "This login gave Tern no Facebook Page. Connect again, choose at least one Page on Facebook's permission page, and make sure you may create content for it.",
      x: 'X did not say which account this is. Connect again.',
      youtube: 'This Google account has no YouTube channel. Connect again and pick the account that the channel belongs to.',
      linkedin_pages: 'This LinkedIn account is not an administrator of any company Page. Ask an administrator of the Page for that role, then connect again.',
      linkedin_profile: 'LinkedIn did not say whose profile this is. Connect again.',
      gbp: 'This Google account manages no business location. Connect again with the account that manages your Business Profile.',
    },
    linkExpired: 'Link expired',
    linkExpiredHelp: 'This connection attempt expired or was started by someone else. Start again from the workspace page.',
    noConnection: 'Could not connect',
    noConnectionHelp: (network: string, reason: string | null, redirectUri: string) =>
      `Error (${network}): ${reason ?? 'unexpected error'}. Check the app's redirect URI (${redirectUri}) and try again.`,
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
    hintPermission: (name: string) => string;
    hintLater: string;
    badFile: (reason: string) => string;
    noAnswer: (seconds: string, reason: string) => string;
    stillProcessing: (seconds: string) => string;
    uncertain: (reason: string) => string;
    limit: (used: string, total: string) => string;
    accountGone: string;
    needsReconnect: (account: string, reason: string) => string;
    mediaGone: (id: string) => string;
    apiError: (network: string, code: string | undefined, message: string) => string;
    hint: { app: string; login: string; credits: string; permission: string; limit: string };
    loginEnded: string;
    loginNeeded: (network: string, reason: string) => string;
    otherAccountGone: (network: string) => string;
    otherUncertain: (network: string, reason: string) => string;
    refused: (network: string, file: string, reason: string) => string;
    noReason: string;
    file: { photo: string; video: string };
    advice: { reel: string; xVideo: string; hidden: string; unplayable: string; nothing: string };
    tooSlow: (network: string, seconds: string) => string;
    noUpload: (network: string) => string;
    uploadBroke: (reason: string) => string;
    againstPolicy: string;
    note: {
      facebookBusy: string;
      cover: (reason: string) => string;
      noId: (network: string) => string;
      privacy: (real: string, wanted: string) => string;
      youtubeBusy: string;
      thumbnail: (reason: string) => string;
      googleChecks: string;
    };
  },
};

export type Texts = typeof en;

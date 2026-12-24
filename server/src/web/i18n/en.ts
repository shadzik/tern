import type { TikTokReason } from '../../networks/tiktok-text.js';
import { html, type Raw } from '../html.js';

/** Every text of the web app. German and Polish have the same shape, so a missing translation doesn't compile. */
export const en = {
  signOut: 'Sign out',
  language: 'Language',
  menu: 'Menu',
  aboutService: 'About this service',
  tagline: 'Plan your social media with Claude.',
  backToTern: 'Back to Tern',

  signIn: {
    title: 'Sign in',
    intro: 'Review, approve and track your posts.',
    email: 'Email',
    password: 'Password',
    admin: (command: Raw) => html`Accounts are created by the server admin with ${command}.`,
    noAccount: 'No account yet?',
    signUp: 'Create one',
    forgot: 'Forgot your password?',
    wrong: 'Wrong email or password.',
    tooMany: 'Too many attempts. Wait 15 minutes and try again.',
  },

  password: {
    title: 'Reset your password',
    intro: 'Enter your email address. We will send you a link to choose a new password.',
    send: 'Send link',
    back: 'Back to sign-in',
    badEmail: 'Enter a complete email address.',
    tooMany: 'Too many attempts. Try again in an hour.',
    sentTitle: 'Check your inbox',
    sent: (email: Raw) => html`If there is a Tern account for ${email}, we have sent it an email with a link. The link works for one hour.`,
    sentHelp: (again: (label: string) => Raw) => html`Nothing there? Check the address and your spam folder, or ${again('try again')}.`,
    newTitle: 'Choose a new password',
    newPassword: 'New password',
    help: 'At least 10 characters.',
    effect: 'This signs you out on all other devices. AI apps such as Claude have to be connected again. Scheduled posts are not affected.',
    save: 'Save password',
    short: 'The password needs at least 10 characters.',
    long: 'The password can have at most 200 characters.',
    oldLinkTitle: 'This link no longer works',
    oldLink: 'Links work for one hour and only once. Ask for a new one.',
    newLink: 'Get a new link',
    mail: {
      subject: 'Choose a new password',
      paragraphs: ['Someone, probably you, asked for a new password for your Tern account.'],
      button: 'Choose password',
      after: ['The link works for one hour and only once. If this was not you, ignore this email: your password stays as it is.'],
    },
  },

  account: {
    menu: 'Account',
    title: 'Your account',
    details: 'Details',
    name: 'Name',
    since: 'Since',
    workspaces: 'Your workspaces',
    back: 'Back to your account',

    download: 'Download your data',
    downloadText: 'You get a ZIP file with your account details and activity, your workspaces with all posts and connected accounts, and all pictures and videos.',
    downloadHelp: 'From workspaces that you do not own, it only contains what you added yourself. Passwords and access keys are never in it.',
    downloadButton: 'Download ZIP file',
    tooManyTitle: 'Too many downloads',
    tooManyText: 'You can download your data five times an hour. Try again later.',

    remove: 'Delete your account',
    removeText: 'This also deletes the workspaces that only you use. Before you confirm, you see exactly what goes and what stays.',
    removeStart: 'See what gets deleted',
    final: (link: (label: string) => Raw) => html`This cannot be undone. If you want to keep something, ${link('download your data')} first.`,
    fate: {
      pill: { delete: 'will be deleted', keep: 'stays for the others', choose: 'your decision' },
      delete: 'Only you use this workspace, so it is deleted with everything in it.',
      keep: 'You leave this workspace. The others keep it, with the posts and files that you added.',
      choose: 'Others use this workspace too, but you are its only owner.',
      posts: (n: string) => `Scheduled posts and drafts: ${n}`,
      media: (n: string) => `Pictures and videos: ${n}`,
      logins: (names: string) => `Your logins are removed: ${names}. Posts to these accounts fail until an owner connects them again.`,
      what: 'What should happen to it?',
      pick: 'Please choose',
      handOver: (email: string) => `Hand it over to ${email}`,
      deleteForAll: 'Delete it for everyone',
      handOverHelp: 'If you hand it over, everything in it stays. Tell the new owner about it, because Tern does not.',
    },
    alsoTitle: 'Good to know',
    apps: 'AI apps such as Claude lose access right away. The networks may still list Tern among your connected apps; you can remove it in their settings.',
    published: 'Posts that are already published stay on the networks.',
    confirmTitle: 'Confirm',
    password: 'Your password',
    removeNow: 'Delete account for good',
    cancel: 'Cancel',
    problem: {
      password: 'That is not your password. Nothing was deleted.',
      tooMany: 'Too many attempts. Wait 15 minutes and try again.',
      choose: 'Choose what should happen to each workspace. Nothing was deleted.',
      busy: 'A post is being published right now. Try again in a few minutes. Nothing was deleted.',
      changed: 'Something has changed in your workspaces in the meantime. Look at it again and confirm once more. Nothing was deleted.',
    },
    goneTitle: 'Your account is deleted',
    goneText: 'Everything that belonged only to you is gone.',
    mail: {
      subject: 'Your Tern account is deleted',
      paragraphs: ['Your account and everything that belonged only to you have been deleted. There is nothing left to do.', 'If this was not you, contact the people who run this service.'],
    },
  },

  notices: {
    setting: {
      title: 'Emails',
      text: 'Tern tells you what happens while you are not looking.',
      posts: 'Posts: one waits for your approval, was rejected or could not be published',
      logins: 'Logins to networks: one stopped working or ends soon',
      save: 'Save',
    },
    why: (url: string) => `You get this email because you are in this workspace. Choose here which emails you want: ${url}`,
    more: (n: string) => `and ${n} more`,
    approve: {
      subject: (n: number) => (n === 1 ? 'A post is waiting for your approval' : `${n} posts are waiting for your approval`),
      text: (workspace: string) => `In the workspace “${workspace}”. Nothing happens before you have decided.`,
      button: 'Take a look',
    },
    failed: {
      subject: (n: number) => (n === 1 ? 'A post was not published' : `${n} posts were not published`),
      text: (workspace: string) => `In the workspace “${workspace}”. Tern does not try again by itself, so that nothing appears twice.`,
      button: 'See the details',
    },
    rejected: {
      subject: (n: number) => (n === 1 ? 'Your post was rejected' : `${n} of your posts were rejected`),
      text: (workspace: string) => `An owner of the workspace “${workspace}” decided against publishing.`,
      button: 'See the details',
    },
    logins: {
      subject: (n: number) => `${n} logins need your attention`,
      broken: (network: string) => `${network} has to be connected again`,
      ending: (network: string) => `Your ${network} login ends soon`,
      text: (workspace: string) => `In the workspace “${workspace}”. Without a working login, Tern can neither read nor publish there.`,
      button: 'Open the workspace',
    },
    ends: (day: string) => `This login ends on ${day}. Reconnect it before that, and nothing is interrupted.`,
    toMove: (when: string) => `It should be moved to ${when}.`,
    toCancel: 'It should be canceled.',
  },

  twoFactor: {
    title: 'Two-factor login',
    text: 'After your password, Tern also asks for a code from an app on your phone. Someone who finds out your password still cannot get in.',
    status: 'Status',
    isOn: 'on',
    isOff: 'off',
    setUp: 'Set it up',
    manage: 'Change',

    scan: '1. Scan this with an authenticator app',
    scanText: 'Every app for such codes works, for example 1Password, Google Authenticator or the Passwords app on an iPhone. It then shows a new code every 30 seconds.',
    picture: 'QR code for your authenticator app',
    sameDevice: 'Open the app on this device',
    cannotScan: 'You cannot scan it?',
    typeKey: 'Enter this key in the app instead:',
    confirm: '2. Turn it on',
    onEffect: 'This signs you out on all other devices. AI apps such as Claude stay connected.',
    turnOn: 'Turn on',

    codesTitle: 'Your backup codes',
    codesText: 'If you do not have your phone with you, a backup code signs you in instead. Each one works once.',
    codesOnce: 'Save them now, in a password manager or on paper. Tern does not show them again.',
    download: 'Download',
    saved: 'I have saved them',
    nowOn: 'Two-factor login is on.',
    replaced: 'These codes replace the old ones.',

    codesLeft: 'Backup codes left',
    change: 'Change something',
    changeText: 'New backup codes replace the old ones. If you have a new phone, turn the two-factor login off and set it up again.',
    anyCode: 'Code from the app, or a backup code',
    newCodes: 'New backup codes',
    turnOff: 'Turn off',

    problem: {
      password: 'That is not your password. Nothing was changed.',
      code: 'This code is wrong, or it was already used. Wait until the app shows the next one and try again.',
      setupCode: 'This code does not match. Enter the one that the app shows right now. If it still fails, check that your phone sets its time automatically.',
      tooMany: 'Too many attempts. Wait 15 minutes and try again.',
      tooManyCodes: 'Too many wrong codes. Try again later. If you choose a new password, you can try again at once.',
    },

    signIn: {
      title: 'Enter your code',
      intro: 'Open your authenticator app and enter the code that it shows for Tern.',
      code: 'Code from the app',
      useBackup: 'Without your phone? Use a backup code',
      backupIntro: 'Enter one of the backup codes that you saved when you set up the two-factor login.',
      backupCode: 'Backup code',
      useApp: 'Use the app instead',
      nothingLeft: 'You have neither the app nor a backup code? The server admin can turn off the two-factor login for you.',
      back: 'Back to sign-in',
      lateTitle: 'That took too long',
      late: 'After the password, you have ten minutes to enter the code. Please sign in again.',
    },

    mail: {
      on: { subject: 'Two-factor login is on', text: 'From now on, it takes your password and a code from your app to sign in to Tern.' },
      off: { subject: 'Two-factor login is off', text: 'From now on, your password is enough to sign in to Tern. You can turn the two-factor login on again on your account page.' },
      backup: { subject: 'A backup code was used', text: (left: string) => `Someone, probably you, signed in to Tern with one of your backup codes. Codes left: ${left}.` },
      guessed: {
        subject: 'Someone may know your Tern password',
        text: 'Your password was entered correctly, but then several codes were wrong. If this was not you, someone knows your password. The two-factor login has kept them out. Choose a new password now.',
      },
      notYou: 'If this was not you, choose a new password at once and contact the people who run this service.',
    },
  },

  people: {
    title: 'People',
    manage: 'Invite and manage',
    inWorkspace: 'In this workspace',
    you: 'you',
    change: 'Change',
    changeName: (email: string) => `Change ${email}`,
    back: 'Back to the people',
    ownersOnly: 'Only owners can invite and manage people.',
    noPerson: 'This person is not in the workspace.',

    inviteTitle: 'Invite someone',
    role: 'Role',
    roles: 'Members plan posts. Owners also approve posts, connect accounts, manage ads and websites, and decide who is in the workspace.',
    send: 'Send invitation',
    addTitle: 'Add someone',
    add: (command: Raw) => html`Tern needs a mail server to send invitations. Without one, the server admin adds people with ${command}.`,
    problem: {
      badEmail: 'Enter a complete email address, such as name@example.com.',
      already: 'This person is already in the workspace.',
      tooMany: 'Too many invitations. Try again later.',
    },

    openTitle: 'Open invitations',
    until: (day: string) => `the link works until ${day}`,
    notSent: 'email not sent',
    again: 'Send again',
    againName: (email: string) => `Send the invitation to ${email} again`,
    withdraw: 'Withdraw',
    withdrawName: (email: string) => `Withdraw the invitation to ${email}`,

    roleIs: (role: string) => `Role: ${role}`,
    makeOwner: 'Make owner',
    makeMember: 'Make member',
    stepDown: 'Give up ownership',
    lastOwner: 'A workspace needs at least one owner. Make someone else an owner first.',
    removeTitle: 'Remove from the workspace',
    removeText: 'This person loses access at once, also through AI apps such as Claude. The posts and files that they added stay.',
    theirLogins: (names: string) => `The logins that they made stay connected: ${names}. Owners can disconnect them on the workspace page.`,
    remove: 'Remove',
    leave: 'Leave workspace',
    leaveText: 'You lose access at once, also through AI apps such as Claude. The posts and files that you added stay.',
    busy: 'A post is being published right now. Try again in a few minutes.',
  },

  invitation: {
    title: 'You are invited',
    text: (who: Raw, workspace: Raw) => html`${who} invites you to the workspace ${workspace}.`,
    join: 'Join workspace',
    haveAccount: (email: Raw) => html`You already have an account for ${email}.`,
    signIn: 'Sign in to join',
    password: 'Choose a password',
    create: 'Create account and join',
    other: (email: Raw, current: Raw) => html`This invitation is for ${email}, but you are signed in as ${current}.`,
    signOut: 'Sign out and continue',
    oldTitle: 'This invitation no longer works',
    old: 'It has expired or was withdrawn. Ask the person who invited you for a new one.',
    mail: {
      subject: 'You are invited to a workspace on Tern',
      text: (who: string, workspace: string | null) => `${who} invites you to ${workspace ? `the workspace "${workspace}"` : 'a workspace'} on Tern. That is where you plan social media posts together.`,
      button: 'View invitation',
      after: ['The link works for 7 days, and only for this email address. If you do not know the sender, ignore this email.'],
    },
  },

  status: {
    pending_approval: 'pending approval',
    approved: 'scheduled',
    publishing: 'publishing',
    published: 'published',
    draft_sent: 'draft sent',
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
    threads: 'Threads',
    tiktok: 'TikTok',
    x: 'X',
    youtube: 'YouTube',
    linkedin_pages: 'LinkedIn Page',
    linkedin_profile: 'LinkedIn profile',
    gbp: 'Google Business Profile',
    ga4: 'Google Analytics',
    gsc: 'Google Search Console',
    gtm: 'Google Tag Manager',
    sheets: 'Google Sheets',
    meta_ads: 'Meta Ads',
    google_ads: 'Google Ads',
    linkedin_ads: 'LinkedIn Ads',
    x_ads: 'X Ads',
    chatgpt_ads: 'ChatGPT Ads',
    wordpress: 'WordPress',
    shopify: 'Shopify',
    github: 'GitHub',
    vercel: 'Vercel',
  },
  postType: {
    ig_publish_reel: 'Instagram reel',
    ig_publish_story: 'Instagram story',
    ig_publish_carousel: 'Instagram carousel',
    ig_publish_image: 'Instagram image post',
    page_create_post: 'Facebook post',
    page_publish_video: 'Facebook reel',
    page_publish_story: 'Facebook story',
    threads_create_post: 'Post on Threads',
    tiktok_create_post: 'Post on TikTok',
    tiktok_send_draft: 'Draft for TikTok',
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
    connected_service: 'Connected. Your AI app gets the new tools when it loads its tools again: in Claude Code with /mcp, in other apps in a new conversation.',
    connected_no_ig:
      'Connected to Meta, but none of the Pages you picked has an Instagram professional account linked. Link the account to a Facebook Page in Instagram settings, then reconnect.',
    connected_missing_scopes: 'Connected, but some permissions were not granted. Reconnect and keep every permission switched on.',
    connect_missing_scopes: 'Not connected: a permission was missing. Connect again and tick every box on the permission page.',
    connect_canceled: 'The login was canceled. Nothing changed.',
    disconnected: 'Connection removed.',
    disconnected_youtube: 'YouTube is disconnected, and the permission at Google is withdrawn.',
    disconnected_waiting: 'YouTube is disconnected. Google has not confirmed yet that the permission is withdrawn, so Tern keeps trying. You can also remove Tern yourself in your Google account, under the apps with access.',
    saved: 'Saved.',
    approved: 'Approved. It will publish at the scheduled time.',
    rejected: 'Rejected. Nothing will be published.',
    post_canceled: 'Canceled. Nothing will be published.',
    change_confirmed: 'Change confirmed.',
    change_rejected: 'Change rejected. The schedule stays as it was.',
    revoked: 'Access revoked.',
    invited: 'The invitation is on its way.',
    invite_failed: 'The email could not be sent. Check the address, or send it again later.',
    invite_withdrawn: 'Invitation withdrawn. The link no longer works.',
    role_changed: 'Role changed.',
    person_removed: 'Removed from the workspace.',
    left: 'You have left the workspace.',
    joined: 'You are in. Welcome to the workspace.',
    two_factor_off: 'Two-factor login is off.',
    workspace_created: 'The workspace is ready.',
    workspace_deleted: 'The workspace is deleted.',
    files_added: 'The files are here. Now tell Claude what to do with them.',
    files_deleted: 'The files are deleted.',
    files_kept: 'Some files stay, because a post needs them by now.',
  },

  /** YouTube only. The first two texts are also shown when a YouTube login goes with a workspace or an account. */
  disconnect: {
    title: 'Disconnect YouTube',
    withdraws: 'Tern deletes its access to YouTube and withdraws the permission at Google. Google then takes back everything that this Google account has allowed Tern, not only YouTube.',
    stops: 'So these logins may stop too. If they use the same Google account, connect them again afterwards:',
    dataTitle: 'What Tern forgets',
    data: 'Tern deletes what it has stored from YouTube: the name and the numbers of the channel, and the links to the videos that you published from this workspace. The videos themselves stay on YouTube.',
    scheduled: (n: string) => `Scheduled videos for this channel: ${n}. They can only go out if the channel is connected again by then.`,
  },

  deletion: {
    title: 'Deleting your Threads data',
    text: 'When you remove Tern on Threads and ask for your data to be deleted, Tern does so at once: your login, the name and the numbers of your account, and the links to the posts that were published from Tern. Posts that were still waiting are canceled.',
    stays: 'What the members of a workspace wrote in Tern stays there, without your account. Your posts on Threads stay on Threads.',
    code: 'Confirmation code:',
  },

  workspaces: {
    title: 'Workspaces',
    all: 'All workspaces',
    none: 'You are not in any workspace. Create one, or ask an owner of an existing one to invite you.',
    back: 'Back to the workspace',
    ownersOnly: 'Only owners can rename or delete a workspace.',

    create: 'New workspace',
    createText: 'A workspace is for one brand or one customer. It has its own accounts, posts and people.',
    createNow: 'Create workspace',
    createApps: 'An AI app such as Claude only sees the new workspace if you allowed it to use all of yours. Otherwise, connect it again.',
    name: 'Name',
    rename: 'Rename',
    noName: 'Give the workspace a name.',
    tooMany: (n: number) => `You already own ${n} workspaces. Delete one that you no longer need, or ask the people who run this service.`,
    tooManyToday: 'You have created many workspaces today. Try again tomorrow.',

    remove: {
      title: 'Delete workspace',
      everything: 'The workspace is deleted for everyone, with everything in it: planned posts and their history, pictures and videos, connected accounts and invitations.',
      connected: (names: string) => `Connected: ${names}`,
      others: 'Others lose it too',
      told: 'Tern tells them by email. They keep their accounts.',
      notTold: 'Tell them about it, because Tern does not. They keep their accounts.',
      apps: 'AI apps that were connected in this workspace lose access, even if they may use all of your workspaces. Connect them again if you still need them.',
      now: 'Delete workspace for good',
      mail: {
        subject: 'A workspace on Tern was deleted',
        text: (name: string | null) => [
          `One of its owners has deleted ${name ? `the workspace "${name}"` : 'a workspace that you were in'}, with all posts, files and connected accounts in it.`,
          'Your own account stays as it is. Posts that are already published stay on the networks.',
        ],
      },
    },
  },

  files: {
    title: 'Files',
    upload: {
      title: 'Upload files',
      pick: 'Pictures and videos',
      help: (mb: string, files: string) => `JPEG, PNG or WebP up to ${mb} MB each, and MP4 or MOV. Up to ${files} files and 1 GB at a time.`,
      now: 'Upload',
      then: 'Stay on this page until the upload is finished. Then tell Claude, for example: “Plan a post with the photo I just uploaded.”',
      nothing: 'Choose at least one file.',
      tooMuch: 'That is more than 1 GB. Upload the files in smaller groups.',
      tooMany: 'Several uploads are still running. Wait until they are finished.',
      incomplete: 'The upload was cut off. Try again.',
      someFailed: (added: number) => (added === 0 ? 'Nothing was added.' : added === 1 ? 'One file was added, but not these:' : `${added} files were added, but not these:`),
      why: {
        type: 'Tern takes JPEG, PNG, WebP, MP4 and MOV. Save it in one of these formats first.',
        size: 'It is too large.',
        broken: 'It cannot be opened. It may be damaged.',
        tooManyFiles: 'These are too many files at once. Upload it again.',
      },
    },
    short: 'Upload pictures and videos here for posts that you plan in the Claude app.',
    library: 'In the library',
    summary: (n: string, size: string) => `Pictures and videos: ${n}, ${size}`,
    manage: 'Manage files',
    none: 'No files yet. What you upload, or give your AI app for a post, is kept here.',
    newest: 'Newest first',
    largest: 'Largest first',
    select: (name: string) => `Select ${name}`,
    added: (day: string) => `added ${day}`,
    inUse: 'Needed for a post that has not gone out yet',
    pages: 'Pages',
    pageOf: (n: string, all: string) => `Page ${n} of ${all}`,
    back: 'Back',
    next: 'Next',
    ownersOnly: 'Only owners of the workspace can delete files.',
    remove: {
      title: 'Delete files',
      select: 'Delete selected files',
      text: 'These files are deleted for good. Posts that are already published stay on the networks as they are. Here, they appear without the picture or video from then on.',
      stay: 'These stay, because a post still needs them',
      allInUse: 'The files that you selected stay, because posts that have not gone out yet need them.',
      nothing: 'Go back and select at least one file.',
      now: 'Delete for good',
    },
  },

  calendar: {
    title: 'Calendar',
    months: 'Month',
    today: 'This month',
    none: 'No posts in this month.',
    zone: (zone: string) => `Times are in the time zone ${zone}.`,
    how: 'Open a post to change its text or its time.',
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
    youtubeForgets: (day: string) => `If nobody reconnects it by ${day}, Tern has to delete this login and what it has stored from YouTube.`,
    reconnect: 'Reconnect now',
    ownerReconnects: 'An owner needs to reconnect it.',
    startTitle: 'Connect an account to get started',
    startText: 'Tern then reads your posts and numbers, and publishes what you approve.',
    startMember: 'Only workspace owners can connect accounts. Ask one of them to do it here.',
    connect: (network: string) => `Connect ${network}`,

    accounts: 'Accounts',
    connectShort: 'Connect',
    group: { posts: 'Social networks', numbers: 'Numbers', ads: 'Ads', websites: 'Websites' },
    more: (n: number) => `and ${n} more`,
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
      'Off (recommended): every scheduled post waits for an owner to approve it here, and only owners can publish directly from chat. On: members can do both without an owner. Posts published directly from chat always need an explicit yes in the conversation. Ads, published website content and deleting posts are not part of this: they always need an owner.',
    save: 'Save',
    autoApproveIs: (on: boolean) => `Auto-approve: ${on ? 'on' : 'off'}`,

    members: 'Members',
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
    storyText: 'A story has no text of its own. People see exactly this, for 24 hours.',
    noText: 'No text',
    detail: {
      format: 'Format',
      title: 'Title',
      link: 'Link',
      linkTitle: 'Link title',
      linkDescription: 'Link description',
      videoTitle: 'Video title',
      altTexts: 'Image descriptions',
      inFeed: 'Also shown in the feed',
      madeWithAi: 'Labeled as made with AI',
      topicTag: 'Topic',
      replyControl: 'Who can reply',
      visibility: 'Who can see it',
      allowComments: 'Allow comments',
      allowDuet: 'Allow Duet',
      allowStitch: 'Allow Stitch',
      advertises: 'Promotes a brand, product or service',
      addMusic: 'Let TikTok add music',
      coverMs: 'Cover frame',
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
    replyControl: { everyone: 'Everyone', followers_only: 'Followers', accounts_you_follow: 'Profiles you follow', mentioned_only: 'Only people mentioned in the post' },
    visibility: { everyone: 'Everyone', friends: 'Friends', followers: 'Followers', only_me: 'Only you', open: 'Still to be chosen' },
    advertises: {
      no: 'No',
      own_brand: 'Yes, your own brand (labeled “Promotional content”)',
      paid_partnership: 'Yes, another brand (labeled “Paid partnership”)',
      both: 'Yes, both (labeled “Paid partnership”)',
    },
    tiktok: {
      choose: 'Choose and approve',
      chooseFirst: 'Before this post is approved, somebody has to choose who can see it on TikTok. TikTok does not allow a suggestion for that.',
      agree: (rules: Raw) => html`By posting, you agree to TikTok's ${rules}.`,
      music: 'Music Usage Confirmation',
      branded: 'Branded Content Policy',
      and: 'and',
      agreePaid: (rules: Raw) => html`For another brand, you also agree to TikTok's ${rules}.`,
      wait: 'It can take a few minutes until TikTok shows the post on the profile.',
      draft: 'This goes to the TikTok app as a draft. Somebody has to open it there, finish it and post it.',
      draftText: 'TikTok takes no text with the draft of a video. Add it in the TikTok app.',
    },
    button: { BOOK: 'Book', ORDER: 'Order online', SHOP: 'Buy', LEARN_MORE: 'Learn more', SIGN_UP: 'Sign up', CALL: 'Call now' },
    yes: 'Yes',
    no: 'No',
    loginEnds: (network: string, when: string) => `The ${network} login ends ${when}, before this post goes out. Reconnect it on the workspace page first.`,
    cover: 'Cover',
    approve: 'Approve',
    reject: 'Reject',
    ownerNeeded: 'An owner of this workspace needs to approve this.',
  },

  edit: {
    title: 'Edit post',
    open: 'Edit',
    back: 'Back to the post',
    day: 'Day',
    time: 'Time',
    zone: (zone: string) => `Time zone: ${zone}`,
    fixed: 'The account, the pictures and the videos stay as they are. If you want others, ask Claude for a new post.',
    approved: 'This post is approved. What you save here goes out at that time without another approval.',
    save: 'Save',
    saveApprove: 'Save and approve',
    upTo: (n: string) => `Up to ${n} characters`,
    tagsHelp: 'Separate them with commas.',
    altText: (n: number, all: number, video: boolean) => (all === 1 ? (video ? 'Video description' : 'Image description') : `Description of ${video ? 'video' : 'picture'} ${n}`),
    choose: 'Choose…',
    tiktok: {
      account: (name: string) => `This post goes to ${name}. TikTok decides what this account can choose here.`,
      noAnswer: (reason: string) => `TikTok does not say at the moment what this account may post. Try again in a few minutes. ${reason}`,
      nothing: 'This account can not post through Tern at the moment. Try again later.',
      notChecked: 'TikTok has not checked the app of this server yet. Until then, only this account itself can see its posts from Tern, and it has to be set to private.',
      tooLong: (seconds: string, max: string) => `This video is ${seconds} seconds long, and TikTok lets this account post up to ${max} seconds. It can not go out like this.`,
      off: 'switched off for this account in TikTok',
    },
    buttonUrl: 'Link of the button',
    eventStart: 'Starts',
    eventEnd: 'Ends',
    cancel: 'Cancel this post',
    cancelText: 'It will not be published. This cannot be undone.',
    problem: {
      intro: 'Nothing is saved yet. Check the marked fields.',
      missing: 'Fill this in.',
      badUrl: 'Enter a complete web address, such as https://example.com.',
      badTime: 'Enter a complete date and time.',
      past: 'This time has passed. Choose one that is at least a minute away.',
      far: 'Choose a day within the next year.',
      empty: 'A post needs a text, a link or a picture.',
      angle: 'YouTube does not allow the characters < and > here.',
      linkTitle: 'A link needs a title, because LinkedIn does not read the page itself.',
      eventTimes: 'The end has to come after the start.',
      paidPrivate: 'TikTok does not allow this in a post that only you can see.',
      tooLong: (count: string, max: string) => `This is too long: ${count} characters, and ${max} are allowed.`,
      hashtags: (count: string, max: string) => `Instagram allows ${max} hashtags, and these are ${count}.`,
      mentions: (count: string, max: string) => `Instagram allows ${max} mentions with @, and these are ${count}.`,
      tags: (count: string, max: string) => `Together, the tags are too long: ${count} characters, and YouTube allows ${max}.`,
      links: (count: string, max: string) => `Threads allows ${max} different links in a post, and these are ${count}.`,
      topic: 'A topic must not contain a period or &.',
    },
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
      'It will be able to read everything that is connected, such as posts, numbers, comments, ads, spreadsheets, orders and websites. It can upload media and save drafts. When you confirm in the conversation, it can also change things there, such as replying to comments and reviews. Publishing, deleting posts, and changing ads or published website content work only where you are an owner. Scheduled posts still wait for approval here unless auto-approve is on.',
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
      threads: 'Threads did not say which account this is. Connect again.',
      tiktok: 'TikTok did not say which account this is. Connect again.',
      x: 'X did not say which account this is. Connect again.',
      youtube: 'This Google account has no YouTube channel. Connect again and pick the account that the channel belongs to.',
      linkedin_pages: 'This LinkedIn account is not an administrator of any company Page. Ask an administrator of the Page for that role, then connect again.',
      linkedin_profile: 'LinkedIn did not say whose profile this is. Connect again.',
      gbp: 'This Google account manages no business location. Connect again with the account that manages your Business Profile.',
      ga4: 'This Google account has access to no Google Analytics property. Connect again with an account that has.',
      gsc: 'This Google account has access to no website in Search Console. Connect again with an account that has.',
      gtm: 'This Google account has access to no Tag Manager container. Connect again with an account that has.',
      sheets: 'Google did not say which account this is. Connect again.',
      meta_ads: 'This Facebook account has access to no ad account. Connect again with an account that has, or ask for access in the Meta Business Suite.',
      google_ads: 'This Google account has access to no active Google Ads account. Connect again with an account that has.',
      linkedin_ads: 'This LinkedIn account has a role in no ad account. Ask for one in the Campaign Manager, then connect again.',
      x_ads: 'This X account has access to no ad account. Open ads.x.com once to set one up, or ask for access to an existing one.',
    },
    linkExpired: 'Link expired',
    linkExpiredHelp: 'This connection attempt expired or was started by someone else. Start again from the workspace page.',
    noConnection: 'Could not connect',
    noConnectionHelp: (network: string, reason: string | null, redirectUri: string) =>
      `Error (${network}): ${reason ?? 'unexpected error'}. Check the app's redirect URI (${redirectUri}) and try again.`,
    requestExpired: 'Request expired',
    requestExpiredHelp: 'This sign-in request expired. Start the connection again from your AI app.',
    noWorkspace: 'No workspace',
    noWorkspaceHelp: 'You are not a member of any workspace. Create one, then connect the app again.',
    noContinue: 'Could not continue',

    notSaved: 'Could not save',
    openAgain: 'Open the post again',
    ownersDecide: 'Only a workspace owner can approve or reject posts.',
    ownersEdit: 'Only a workspace owner can change a post that is already approved.',
    notWaiting: (status: string) => `This post is no longer waiting for approval. Its status is now “${status}”.`,
    postChanged: 'This post was changed after you opened the page, so nothing was saved. Check it again and decide then.',
    notApplied: 'Could not apply',
    ownersConfirm: 'Only a workspace owner can confirm schedule changes.',
    changeClosed: (status: string) => `This change request is no longer open. Its status is now “${status}”.`,
    timePassed: (when: string) => `The proposed time has already passed, so the post was not moved. It is still scheduled for ${when}. Ask for a new time.`,
    postMovedOn: (status: string) => `The change was not applied, because the post's status is now “${status}”.`,
  },

  /** The form for services that are connected with a key. */
  keys: {
    stored: 'Tern tries this out before it stores it encrypted. AI apps never see it.',
    cancel: 'Cancel',
    fillIn: 'Fill in every field.',
    odd: "This can't be right: it contains characters that never appear there. Copy it again.",
    noAccount: 'This works, but it gives access to no account.',
    refused: (network: string, reason: string) => `That did not work. ${network} says: ${reason}`,
    noAnswer: (network: string) => `${network} can't be reached right now. Try again in a few minutes.`,
    problem: {
      address: 'Enter the address of the website, such as example.com.',
      no_api: 'WordPress does not answer at this address. Check that the address is right, that it works with https, and that no security plugin blocks the REST API.',
      user: 'Check the user name. It is the one you sign in to WordPress with.',
      shop: 'Check the shop address and the client ID. The address looks like my-shop.myshopify.com.',
    },
    help: {
      chatgpt_ads: html`Create an Advertiser API key in the <a href="https://ads.openai.com/settings" rel="noreferrer">settings of your Ads Manager</a>. Each key belongs to one ad account.`,
      wordpress: html`In WordPress, open Users > Profile and add an application password named Tern. It is not the password you sign in with. Tern can then do what this user may do; the role Editor is enough.`,
      shopify: html`In the <a href="https://dev.shopify.com/dashboard" rel="noreferrer">Shopify Dev Dashboard</a>, create an app, give it the access scopes below and install it in your shop. App and shop must belong to the same Shopify organization.<br><span class="mono">read_products, write_products, read_inventory, write_inventory, read_locations, read_orders, read_customers</span>`,
      github: html`Create a <a href="https://github.com/settings/personal-access-tokens/new" rel="noreferrer">fine-grained token</a> for the repositories of your website, with read and write access to Contents and Pull requests. Tern proposes changes as pull requests and never merges them.`,
      vercel: html`Create a <a href="https://vercel.com/account/settings/tokens" rel="noreferrer">token at Vercel</a> for the team that your website belongs to.`,
    },
    field: {
      chatgpt_ads: { key: 'API key' },
      wordpress: { site: 'Address of the website', user: 'User name', password: 'Application password' },
      shopify: { shop: 'Shop address', clientId: 'Client ID', clientSecret: 'Client secret' },
      github: { token: 'Token' },
      vercel: { token: 'Token' },
    },
  },

  /** Problems that Tern writes into its database in English; `i18n/index.ts` recognizes them. */
  stored: null as null | {
    missed: string;
    interrupted: string;
    restored: string;
    metaError: (code: string | undefined, message: string) => string;
    hintReconnect: string;
    hintPermission: (name: string) => string;
    hintLater: string;
    badFile: (reason: string) => string;
    badStory: (reason: string) => string;
    noAnswer: (seconds: string, reason: string) => string;
    stillProcessing: (seconds: string) => string;
    uncertain: (reason: string) => string;
    limit: (used: string, total: string) => string;
    accountGone: string;
    needsReconnect: (account: string, reason: string) => string;
    mediaGone: (id: string) => string;
    apiError: (network: string, code: string | undefined, message: string) => string;
    hint: {
      app: string;
      login: string;
      credits: string;
      permission: string;
      limit: string;
      tiktokPrivate: string;
      tiktokDomain: string;
      tiktokDrafts: string;
      tiktokToday: string;
      tiktokBanned: string;
      tiktokPeople: string;
      tiktokApp: string;
    };
    loginEnded: string;
    channelGone: string;
    loginNeeded: (network: string, reason: string) => string;
    otherAccountGone: (network: string) => string;
    otherUncertain: (network: string, reason: string) => string;
    refused: (network: string, file: string, reason: string) => string;
    noReason: string;
    file: { photo: string; video: string; post: string };
    advice: { reel: string; xVideo: string; threads: string; hidden: string; unplayable: string; nothing: string };
    tooSlow: (network: string, seconds: string) => string;
    noUpload: (network: string) => string;
    uploadBroke: (network: string, reason: string) => string;
    tiktokRefused: (reason: string) => string;
    tiktokReason: Record<TikTokReason, string>;
    tiktokChoice: string;
    tiktokTooLong: (seconds: string, max: string) => string;
    againstPolicy: string;
    note: {
      facebookBusy: string;
      cover: (reason: string) => string;
      noId: (network: string) => string;
      privacy: (real: string, wanted: string) => string;
      youtubeBusy: string;
      videoGone: string;
      thumbnail: (reason: string) => string;
      googleChecks: string;
      tiktokBusy: string;
      draftBusy: string;
      draftReady: string;
    };
  },
};

export type Texts = typeof en;

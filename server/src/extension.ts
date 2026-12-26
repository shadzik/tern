import type { Router } from 'express';
import type { AppContext } from './context.js';
import type { AuditEvent } from './db.js';
import type { Logger } from './log.js';
import type { ImageTokens } from './media/images.js';
import type { NewFile } from './media/store.js';
import type { ProviderId } from './networks/types.js';
import type { TernOAuthProvider } from './oauth/provider.js';
import type { Plan, PlanService } from './plans/service.js';
import type { User } from './repo.js';
import type { Raw } from './web/html.js';
import type { Lang, Translation } from './web/i18n/index.js';

/** A link in the header or at the bottom of every page. */
export interface MenuItem {
  label: string;
  href: string;
  /** Only in `visitorMenu`: puts it at the right end of the header, as a link or as a button. */
  end?: 'link' | 'button';
}

/** A line at the top of a page, above everything else. */
export interface Notice {
  kind: 'info' | 'error';
  text: string;
  link?: MenuItem;
}

/**
 * What X has just charged whoever runs the server for; no other network does that. `linkPost` is a post with a link, which costs
 * far more than one without, and `change` is something small, such as hiding a reply.
 */
export interface XCharge {
  network: 'x';
  what: 'post' | 'linkPost' | 'postRead' | 'profileRead' | 'change';
  count: number;
  workspaceId: string;
}

/** A picture that OpenAI has made. What it costs depends on the model and on the tokens. */
export interface ImageCharge {
  network: 'openai';
  what: 'image';
  count: 1;
  workspaceId: string;
  model: string;
  tokens: ImageTokens;
}

export type Charge = XCharge | ImageCharge;

/** A tool that an AI app is about to use. The caller is a member of the workspace; that has been checked. */
export interface ToolCall {
  tool: string;
  readOnly: boolean;
  workspaceId: string;
  userId: string;
  /** The AI app, as in oauth_clients. */
  clientId: string;
  args: Readonly<Record<string, unknown>>;
}

/** A picture that somebody is about to have made. */
export interface NewImage {
  workspaceId: string;
  userId: string;
  /** Pictures of this workspace that are being made right now. `onCharge` has not heard of them yet, so add them to your count. */
  running: number;
}

/** A login to a network or service that an owner is about to add to a workspace. */
export interface NewLogin {
  workspaceId: string;
  userId: string;
  network: ProviderId;
}

/** Somebody who is about to be invited to a workspace, or to join it with their invitation. */
export interface NewMember {
  workspaceId: string;
  step: 'invite' | 'join';
}

/** Something that went wrong and that whoever runs the server should know, as it is in the log. */
export interface LoggedError {
  /** The same each time for the same kind of error. */
  message: string;
  /** What it was about this time, such as the ID of a workspace and what a network answered. Never a password or key. */
  detail: Readonly<Record<string, unknown>>;
}

/** What somebody is about to delete. */
export interface Deletion {
  user: User;
  lang: Lang;
  workspaceId: string;
  /** Whether the workspace goes, stays with its other owners, or `user` still has to choose, because it has members but no other owner. */
  fate: 'delete' | 'keep' | 'choose';
}

/** Email addresses of whoever runs the service. */
export interface Contacts {
  support?: string | undefined;
  abuse?: string | undefined;
}

/**
 * What another project can add to Tern without changing it. Everything but the name is optional. docs/extensions.md
 * explains it with an example.
 */
export interface Extension {
  /** Lowercase letters, digits and underscores. It marks this extension's place in the database, so never change it. */
  name: string;
  /** SQL scripts that run once each, in this order. Only add to the end. Start the names of tables with the extension's name. */
  migrations?: readonly string[];
  /** Where people can create an account themselves. The sign-in page links to it and adds `?next=`, the page to open afterwards. */
  signUpUrl?: string;
  /** What people agree to when they create an account, such as a link to the terms. Shown on Tern's own page for people who were invited. */
  signUpNote?(lang: Lang, ctx: AppContext): Raw | undefined;
  /**
   * Addresses that people can write to: `support` when they need help, `abuse` about misuse. Tern names them where it otherwise
   * only speaks of the people who run the service, and replies to its emails go to `support`.
   */
  contacts?: Contacts;
  /** Adds pages. They come before Tern's own, so they can also replace one or stand in front of it. */
  web?(router: Router, parts: { ctx: AppContext; plans: PlanService; oauth: TernOAuthProvider }): void;
  /** Links for the header, for people who are signed in. If it fails, the page is shown without them. */
  menu?(who: { user: User; lang: Lang }, ctx: AppContext): MenuItem[];
  /**
   * Links for the header, for visitors who are not signed in, such as your prices. If it fails, the page is shown without them.
   * `path` is the page they are on: a link to a part of that page can be just "#prices", so that it doesn't load again.
   */
  visitorMenu?(lang: Lang, ctx: AppContext, path: string): MenuItem[];
  /** Links for the bottom of every page, for everyone, such as the privacy policy. If it fails, the page is shown without them. */
  footer?(lang: Lang, ctx: AppContext): MenuItem[];
  /**
   * A line at the top of Tern's pages, for people who are signed in. `workspaceId` is the workspace that the page is about, if
   * any; the visitor is a member. If it fails, the page is shown without it.
   */
  notice?(who: { user: User; lang: Lang; workspaceId?: string }, ctx: AppContext): Notice | undefined;
  /**
   * What else happens when `user` deletes a workspace, or an account that has this workspace, such as a subscription that ends.
   * They read it before they confirm. If it fails, the page is shown without it.
   */
  deletionNote?(what: Deletion, ctx: AppContext): string | undefined;
  /** The message of one of this extension's own PlanErrors in another language, for the website and emails. Undefined for any other text. */
  problem?(text: string, lang: Lang): string | undefined;
  /** What this extension stores about a person, for the download of their data. If it fails, so does the download: it has to be complete. */
  exportData?(userId: string, ctx: AppContext): Record<string, unknown> | undefined;
  /** Runs before each tool. Throw a ToolError to refuse the call. Any other error refuses it too, and is logged. */
  beforeTool?(call: ToolCall, ctx: AppContext): void | Promise<void>;
  /**
   * Runs before a file is added to the media library, no matter how: by an AI app, from an address, or on the website. Throw a
   * PlanError to refuse it. The website also asks before anything is sent, then with the size of all files together.
   */
  beforeUpload?(file: NewFile, ctx: AppContext): void;
  /** Runs before a picture is made, which costs money. Throw a PlanError to refuse it. */
  beforeImage?(image: NewImage, ctx: AppContext): void;
  /**
   * Runs before a login to a network or service is added to a workspace. Throw a PlanError to refuse it. Tern asks before it sends
   * the owner to the network, if it is clear by then that the login is a new one, and again before it saves the login. It doesn't
   * ask about one that is only connected again.
   */
  beforeConnect?(login: NewLogin, ctx: AppContext): void;
  /**
   * Runs before a new address is invited to a workspace, and before somebody joins with their invitation. Throw a PlanError to
   * refuse it. The page for inviting people also asks, and shows the message instead of its form.
   */
  beforeMember?(member: NewMember, ctx: AppContext): void;
  /**
   * Runs before the weekly report of a workspace is made, also if somebody asks for it. Throw a PlanError to refuse it: then the
   * numbers are not even read, and nobody gets an email.
   */
  beforeReport?(workspaceId: string, ctx: AppContext): void;
  /**
   * Whether somebody gets the emails about their workspaces, such as posts that wait for approval and the weekly report. Return false
   * for a person whose account is blocked, for example. Those emails are then dropped, not kept for later.
   */
  mayEmail?(userId: string, ctx: AppContext): boolean;
  /** Runs before each post goes out, scheduled or not. Throw a PlanError to stop it: the post fails with that message. */
  beforePublish?(plan: Plan, ctx: AppContext): void | Promise<void>;
  /**
   * Whether scheduled posts wait for now, for example during maintenance. While this returns true, Tern starts none of them. After
   * that, they go out at once; whichever is more than an hour late by then goes back to the owners, who can approve it again. It is
   * asked every few seconds, so it has to be quick. Posts that somebody publishes right away don't wait. If it fails, they all wait.
   */
  holdPosts?(ctx: AppContext): boolean;
  /** Hears what the use of X and the making of a picture cost, right after it. An error here is logged and stops nothing. */
  onCharge?(charge: Charge, ctx: AppContext): void;
  /** Hears about everything that is written to the activity log, once it is saved. An error here is logged and stops nothing. */
  onEvent?(event: AuditEvent, ctx: AppContext): void | Promise<void>;
  /**
   * Hears about every error in the log, right after it is written, for example to tell whoever runs the server. Problems that only
   * concern one customer, such as a post that a network refuses, are not errors. A mistake here is logged and stops nothing.
   */
  onError?(error: LoggedError, ctx: AppContext): void;
  /** Runs once the server takes requests. Scheduled posts wait for it. If it fails, the server stops. */
  start?(ctx: AppContext): void | Promise<void>;
  /** Runs when the server stops, after the last event and before the database closes. */
  stop?(ctx: AppContext): void | Promise<void>;
}

/** All extensions of this server, as one. Without any, nothing here does anything. */
export class Extensions {
  readonly signUpUrl: string | undefined;
  readonly contacts: Contacts;
  readonly checkTools: boolean;
  readonly hearEvents: boolean;
  readonly hearErrors: boolean;
  private readonly busy = new Set<Promise<void>>();

  constructor(
    readonly list: readonly Extension[],
    private readonly ctx: () => AppContext,
  ) {
    const names = list.map((e) => e.name);
    for (const name of names) if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`Not a usable extension name: "${name}"`);
    if (new Set(names).size !== names.length) throw new Error(`Two extensions have the same name: ${names.join(', ')}`);
    this.signUpUrl = list.find((e) => e.signUpUrl)?.signUpUrl;
    this.contacts = { support: list.find((e) => e.contacts?.support)?.contacts!.support, abuse: list.find((e) => e.contacts?.abuse)?.contacts!.abuse };
    this.checkTools = list.some((e) => e.beforeTool);
    this.hearEvents = list.some((e) => e.onEvent);
    this.hearErrors = list.some((e) => e.onError);
  }

  /** If one fails, so does the page: nobody should create an account without seeing what they agree to. */
  signUpNote(lang: Lang): Raw | undefined {
    return this.list.map((e) => e.signUpNote?.(lang, this.ctx())).find((note) => note !== undefined);
  }

  menu(who: { user: User; lang: Lang }): MenuItem[] {
    return this.links('menu', (e) => e.menu?.(who, this.ctx()));
  }

  visitorMenu(lang: Lang, path: string): MenuItem[] {
    return this.links('menu', (e) => e.visitorMenu?.(lang, this.ctx(), path));
  }

  footer(lang: Lang): MenuItem[] {
    return this.links('footer', (e) => e.footer?.(lang, this.ctx()));
  }

  notices(who: { user: User; lang: Lang; workspaceId?: string }): Notice[] {
    return this.links('notice', (e) => {
      const notice = e.notice?.(who, this.ctx());
      return notice && [notice];
    });
  }

  deletionNotes(what: Deletion): string[] {
    return this.links('page for deleting', (e) => {
      const note = e.deletionNote?.(what, this.ctx());
      return note ? [note] : undefined;
    });
  }

  private links<T>(place: string, of: (e: Extension) => T[] | undefined): T[] {
    return this.list.flatMap((e) => {
      try {
        return of(e) ?? [];
      } catch (err) {
        this.ctx().log.error(`extension failed on the ${place}`, { extension: e.name, err: String(err) });
        return [];
      }
    });
  }

  /** A problem from the database in the language of `to`, no matter who wrote it. */
  problem(text: string, to: Translation): string {
    return this.links('problem', (e) => [e.problem?.(text, to.lang)]).find((own) => own !== undefined) ?? to.problem(text);
  }

  charge(charge: Charge): void {
    if (charge.count > 0) this.links('charge', (e) => (e.onCharge?.(charge, this.ctx()), undefined));
  }

  /** `log` is the plain log: a mistake here must not end up here again. */
  error(error: LoggedError, log: Logger): void {
    for (const e of this.list) {
      try {
        e.onError?.(error, this.ctx());
      } catch (err) {
        log.error('extension failed on an error', { extension: e.name, err: String(err) });
      }
    }
  }

  /** By the name of the extension. */
  exportData(userId: string): Record<string, unknown> {
    return Object.fromEntries(this.list.map((e) => [e.name, e.exportData?.(userId, this.ctx())] as const).filter(([, data]) => data !== undefined));
  }

  async beforeTool(call: ToolCall): Promise<void> {
    for (const e of this.list) await e.beforeTool?.(call, this.ctx());
  }

  beforeUpload(file: NewFile): void {
    for (const e of this.list) e.beforeUpload?.(file, this.ctx());
  }

  beforeImage(image: NewImage): void {
    for (const e of this.list) e.beforeImage?.(image, this.ctx());
  }

  beforeConnect(login: NewLogin): void {
    for (const e of this.list) e.beforeConnect?.(login, this.ctx());
  }

  beforeMember(member: NewMember): void {
    for (const e of this.list) e.beforeMember?.(member, this.ctx());
  }

  beforeReport(workspaceId: string): void {
    for (const e of this.list) e.beforeReport?.(workspaceId, this.ctx());
  }

  mayEmail(userId: string): boolean {
    return this.list.every((e) => e.mayEmail?.(userId, this.ctx()) ?? true);
  }

  async beforePublish(plan: Plan): Promise<void> {
    for (const e of this.list) await e.beforePublish?.(plan, this.ctx());
  }

  holdPosts(): boolean {
    return this.list.some((e) => {
      try {
        return e.holdPosts?.(this.ctx()) ?? false;
      } catch (err) {
        this.ctx().log.error('extension failed on the scheduled posts, so they wait', { extension: e.name, err: String(err) });
        return true;
      }
    });
  }

  /** Tells the extensions afterwards, so that they can neither delay nor break what just happened. */
  emit(event: AuditEvent): void {
    const ctx = this.ctx();
    for (const e of this.list) {
      if (!e.onEvent) continue;
      const work: Promise<void> = Promise.resolve()
        .then(() => e.onEvent!(event, ctx))
        .catch((err) => ctx.log.error('extension failed on an event', { extension: e.name, action: event.action, err: String(err) }))
        .finally(() => this.busy.delete(work));
      this.busy.add(work);
    }
  }

  async start(): Promise<void> {
    for (const e of this.list) await e.start?.(this.ctx());
  }

  async stop(): Promise<void> {
    while (this.busy.size > 0) await Promise.allSettled([...this.busy]);
    for (const e of [...this.list].reverse()) {
      try {
        await e.stop?.(this.ctx());
      } catch (err) {
        this.ctx().log.error('extension did not stop cleanly', { extension: e.name, err: String(err) });
      }
    }
  }
}

import path from 'node:path';
import { Backups } from './backup.js';
import type { Config } from './config.js';
import { Keyring } from './crypto.js';
import { Db, makePrivate } from './db.js';
import { Extensions, type Extension } from './extension.js';
import { createLogger, withErrors, type Logger } from './log.js';
import { createMailer, type Mailer } from './mail.js';
import { downloadPublicFile, publicFetch } from './media/download.js';
import { ImageMaker } from './media/images.js';
import { MediaStore } from './media/store.js';
import { GraphClient, MetaApiError } from './meta/graph.js';
import { ProductTypeCache } from './meta/instagram.js';
import { MetaOAuth } from './meta/oauth.js';
import type { ProviderId } from './networks/types.js';
import { Notices } from './notices.js';
import { Reports } from './report/weekly.js';
import { getConnection, markConnectionStatus, type IgAccount } from './repo.js';

export interface AppContext {
  cfg: Config;
  db: Db;
  keys: Keyring;
  log: Logger;
  /** Used for every call to a network, so tests can answer in its place. */
  fetch: typeof fetch;
  /** The same for addresses that a user typed in, such as a WordPress site: it only reaches the public internet. */
  publicFetch: typeof fetch;
  download: typeof downloadPublicFile;
  graph: GraphClient;
  metaOAuth: MetaOAuth;
  media: MediaStore;
  /** Makes pictures. Undefined without a key for it. */
  images: ImageMaker | undefined;
  productTypes: ProductTypeCache;
  /** Sends emails. Undefined if no mail server is set up. */
  mail: Mailer | undefined;
  /** Emails about posts and logins. */
  notices: Notices;
  /** What the accounts did last week, by email. */
  reports: Reports;
  /** A copy of the data every day. */
  backups: Backups;
  extensions: Extensions;
}

export function createContext(
  cfg: Config,
  opts: { fetchImpl?: typeof fetch; downloadImpl?: typeof downloadPublicFile; log?: Logger; mail?: Mailer; extensions?: readonly Extension[] } = {},
): AppContext {
  const plainLog = opts.log ?? createLogger(cfg.logLevel);
  const extensions = new Extensions(opts.extensions ?? [], () => ctx);
  // Extensions only hear what happens once their tables are there.
  let ready = false;
  const log = extensions.hearErrors ? withErrors(plainLog, (message, detail) => ready && extensions.error({ message, detail }, plainLog)) : plainLog;
  const db = new Db(path.join(cfg.dataDir, 'tern.db'));
  if (!makePrivate(cfg.dataDir)) {
    log.warn('other users of this machine can read the data folder: run chmod 700 on it', { dataDir: cfg.dataDir });
  }
  const keys = new Keyring(cfg.encryptionKey);
  const graph = new GraphClient({
    baseUrl: cfg.meta.graphBaseUrl,
    version: cfg.meta.graphVersion,
    appSecret: cfg.meta.appSecret,
    fetchImpl: opts.fetchImpl,
  });
  const ctx: AppContext = {
    cfg,
    db,
    keys,
    log,
    fetch: opts.fetchImpl ?? fetch,
    publicFetch: opts.fetchImpl ?? (cfg.allowPrivateMediaUrls ? fetch : publicFetch),
    download: opts.downloadImpl ?? downloadPublicFile,
    graph,
    metaOAuth: new MetaOAuth(cfg, graph),
    media: new MediaStore(cfg, db, keys, log, opts.downloadImpl, (file) => extensions.beforeUpload(file)),
    productTypes: new ProductTypeCache(),
    mail: opts.mail ?? createMailer(cfg, { replyTo: extensions.contacts.support }),
    extensions,
  } as AppContext;
  ctx.images = cfg.images ? new ImageMaker(ctx, cfg.images) : undefined;
  ctx.notices = new Notices(ctx);
  ctx.reports = new Reports(ctx);
  ctx.backups = new Backups(ctx);
  for (const e of ctx.extensions.list) db.migrateExtension(e.name, e.migrations ?? []);
  ready = true;
  if (ctx.mail || ctx.extensions.hearEvents) {
    db.onAudit = (event) => {
      ctx.notices.record(event);
      ctx.extensions.emit(event);
    };
  }
  return ctx;
}

export class ConnectionError extends Error {
  constructor(
    readonly code: 'reconnect_required' | 'not_connected',
    message: string,
    /** The workspace the account belongs to, which need not be the one chosen at sign-in. */
    readonly workspaceId: string,
    readonly network: ProviderId = 'meta_ig',
  ) {
    super(message);
    this.name = 'ConnectionError';
  }
}

/** The token used for Instagram calls: the Page token (does not expire) or, failing that, the user token. */
export function tokenForAccount(ctx: AppContext, account: IgAccount): string {
  const conn = getConnection(ctx.db, account.connectionId);
  if (!conn) throw new ConnectionError('not_connected', 'This Instagram account is no longer connected.', account.workspaceId);
  if (conn.status === 'needs_reconnect') {
    throw new ConnectionError(
      'reconnect_required',
      `The Meta connection for @${account.username} needs to be reconnected (${conn.statusDetail ?? 'token no longer valid'}).`,
      account.workspaceId,
    );
  }
  return ctx.keys.decrypt(account.pageTokenEnc ?? conn.userTokenEnc);
}

/** Records that a connection's token stopped working, so tools and the web app can say "reconnect". */
export function noteMetaError(ctx: AppContext, account: IgAccount, err: unknown): void {
  if (err instanceof MetaApiError && err.isAuthError) {
    if (getConnection(ctx.db, account.connectionId)?.status === 'connected') {
      ctx.db.audit(account.workspaceId, null, 'connection.broken', { network: 'meta_ig', connectionId: account.connectionId });
    }
    markConnectionStatus(ctx.db, account.connectionId, 'needs_reconnect', err.message.slice(0, 300));
    ctx.log.warn('meta connection needs reconnect', { workspaceId: account.workspaceId, igUserId: account.igUserId });
  }
}

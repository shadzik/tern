import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

const MIGRATIONS: string[] = [
  // v1
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    auto_approve INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );

  CREATE TABLE web_sessions (
    id_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE oauth_clients (
    client_id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE oauth_pending (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    state TEXT,
    scopes TEXT NOT NULL,
    resource TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scopes TEXT NOT NULL,
    resource TEXT NOT NULL,
    family_id TEXT NOT NULL,
    used_at INTEGER,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    client_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    scopes TEXT NOT NULL,
    resource TEXT NOT NULL,
    family_id TEXT NOT NULL,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX oauth_tokens_family ON oauth_tokens(family_id);

  CREATE TABLE meta_oauth_states (
    state_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE meta_connections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    fb_user_id TEXT NOT NULL,
    fb_user_name TEXT NOT NULL DEFAULT '',
    user_token_enc TEXT NOT NULL,
    user_token_expires_at INTEGER,
    data_access_expires_at INTEGER,
    scopes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'needs_reconnect')),
    status_detail TEXT,
    connected_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (workspace_id, fb_user_id)
  );

  CREATE TABLE ig_accounts (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    ig_user_id TEXT NOT NULL,
    connection_id TEXT NOT NULL REFERENCES meta_connections(id) ON DELETE CASCADE,
    page_id TEXT NOT NULL,
    page_name TEXT NOT NULL DEFAULT '',
    page_token_enc TEXT,
    username TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    profile_picture_url TEXT,
    followers_count INTEGER,
    media_count INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, ig_user_id)
  );

  CREATE TABLE media (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    declared_mime TEXT NOT NULL,
    mime_type TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('image', 'video')),
    declared_size INTEGER NOT NULL,
    byte_size INTEGER,
    sha256 TEXT,
    width INTEGER,
    height INTEGER,
    converted_from TEXT,
    purposes TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'failed')),
    error TEXT,
    part_size INTEGER NOT NULL,
    part_count INTEGER NOT NULL,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX media_ws_created ON media(workspace_id, created_at DESC);

  CREATE TABLE plans (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    steps TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    publish_at INTEGER NOT NULL,
    time_zone TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'pending_approval', 'approved', 'publishing', 'published', 'failed',
      'rejected', 'canceled', 'superseded')),
    source TEXT NOT NULL CHECK (source IN ('plan', 'direct')),
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    client_id TEXT,
    approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    approved_at INTEGER,
    decided_note TEXT,
    result TEXT,
    error TEXT,
    started_at INTEGER,
    finished_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX plans_due ON plans(status, publish_at);
  CREATE INDEX plans_ws ON plans(workspace_id, publish_at);

  CREATE TABLE plan_changes (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('cancel', 'move')),
    new_publish_at INTEGER,
    new_time_zone TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected', 'obsolete')),
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    decided_at INTEGER
  );

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT,
    user_id TEXT,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  `,
  // v2: a grant covers the workspace picked on the consent page, or all of the user's workspaces if they said so.
  // Grants made before this keep only the picked one.
  `
  ALTER TABLE oauth_codes ADD COLUMN all_workspaces INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE oauth_tokens ADD COLUMN all_workspaces INTEGER NOT NULL DEFAULT 0;
  `,
  // v3: networks besides Instagram. A connection is one login; a channel is a Page, profile or location it can use.
  // Instagram stays in meta_connections and ig_accounts. Unfinished logins last 15 minutes, so none are carried over.
  `
  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    network TEXT NOT NULL,
    external_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    token_enc TEXT NOT NULL,
    token_expires_at INTEGER,
    refresh_enc TEXT,
    refresh_expires_at INTEGER,
    scopes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'needs_reconnect')),
    status_detail TEXT,
    connected_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (workspace_id, network, external_id)
  );

  CREATE TABLE channels (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    network TEXT NOT NULL,
    external_id TEXT NOT NULL,
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    handle TEXT,
    url TEXT,
    token_enc TEXT,
    followers INTEGER,
    data TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, network, external_id)
  );
  CREATE INDEX channels_connection ON channels(connection_id);

  CREATE TABLE connect_states (
    state_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    network TEXT NOT NULL,
    verifier_enc TEXT,
    expires_at INTEGER NOT NULL
  );
  DROP TABLE meta_oauth_states;
  `,
  // v4: files of deleted workspaces. They are removed right away; this is for what could not be, or came in at that moment.
  `
  CREATE TABLE deleted_media (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
  `,
  // v5: invitations to a workspace. The link in the email is signed, so nothing here lets anyone in.
  `
  CREATE TABLE invitations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
    invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    failed INTEGER NOT NULL DEFAULT 0,
    accepted_at INTEGER,
    UNIQUE (workspace_id, email)
  );
  `,
  // v6: two-factor login. The app's secret is encrypted, and of the backup codes there are only signatures.
  `
  CREATE TABLE two_factor (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret_enc TEXT NOT NULL,
    last_step INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE backup_codes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    PRIMARY KEY (user_id, code_hash)
  );
  ALTER TABLE web_sessions ADD COLUMN two_factor_enc TEXT;
  `,
  // v7: logins that are gone here, but whose permission still has to be withdrawn at Google. Usually empty.
  `
  CREATE TABLE revocations (
    id TEXT PRIMARY KEY,
    token_enc TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // v8: when the network last confirmed a channel. YouTube's rules limit how long its data may be kept without that.
  `
  ALTER TABLE channels ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;
  UPDATE channels SET checked_at = updated_at;
  `,
  // v9: emails about posts and logins that still have to go out, and what people want to hear about, in which language.
  `
  CREATE TABLE notices (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, workspace_id, kind, subject_id)
  );
  ALTER TABLE users ADD COLUMN lang TEXT;
  ALTER TABLE users ADD COLUMN mail_posts INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE users ADD COLUMN mail_logins INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE connections ADD COLUMN reminded_for INTEGER;
  `,
  // v10: the weekly report. Its numbers are only kept until the emails are out. A week is written as the date of its Monday.
  `
  CREATE TABLE reports (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    week TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, week)
  );
  ALTER TABLE workspaces ADD COLUMN reported_week TEXT;
  ALTER TABLE users ADD COLUMN mail_report INTEGER NOT NULL DEFAULT 1;
  `,
  // 11: pictures that an AI made for Tern.
  `
  ALTER TABLE media ADD COLUMN ai_model TEXT;
  `,
  // 12: passkeys, only their public part. A session knows which one it began with, and ends with it.
  `
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    domain TEXT NOT NULL,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX passkeys_by_user ON passkeys(user_id);
  ALTER TABLE web_sessions ADD COLUMN passkey_id TEXT REFERENCES passkeys(id) ON DELETE CASCADE;
  `,
  // 13: whether somebody ever allowed an app that registered itself. For those from before, nobody knows, so they stay.
  `
  ALTER TABLE oauth_clients ADD COLUMN used_at INTEGER;
  UPDATE oauth_clients SET used_at = created_at;
  `,
  // 14: so that nothing takes longer because others have much. The scheduler looks for most of this every hour, and everybody waits
  // meanwhile. SQLite doesn't know how many rows a value has: where two indexes fit equally well, it may take the wrong one. So each
  // of these begins with what narrows the most. An index with a WHERE holds only the few rows that matter, and serves queries that
  // say the same, word for word.
  `
  CREATE INDEX memberships_user ON memberships(user_id);
  CREATE INDEX web_sessions_user ON web_sessions(user_id);
  CREATE INDEX web_sessions_end ON web_sessions(expires_at);
  CREATE INDEX oauth_tokens_user ON oauth_tokens(user_id, created_at);
  CREATE INDEX oauth_tokens_workspace ON oauth_tokens(workspace_id);
  CREATE INDEX oauth_tokens_end ON oauth_tokens(expires_at);
  CREATE INDEX media_creator ON media(created_by);
  CREATE INDEX media_unfinished ON media(created_at) WHERE status = 'uploading';
  CREATE INDEX plans_state ON plans(workspace_id, status, finished_at);
  CREATE INDEX plans_zone ON plans(workspace_id, source, created_at);
  CREATE INDEX plans_creator ON plans(created_by);
  CREATE INDEX plans_approver ON plans(approved_by);
  CREATE INDEX plans_started ON plans(started_at);
  CREATE INDEX plans_finished ON plans(status, finished_at);
  CREATE INDEX plans_youtube ON plans(workspace_id) WHERE provider = 'youtube';
  CREATE INDEX plans_tiktok_later ON plans(finished_at) WHERE provider = 'tiktok' AND instr(result, '"publishId"') > 0;
  CREATE INDEX plan_changes_plan ON plan_changes(plan_id);
  CREATE INDEX audit_user ON audit_log(user_id, action, created_at);
  CREATE INDEX audit_workspace ON audit_log(workspace_id, action);
  CREATE INDEX audit_action ON audit_log(action, created_at);
  CREATE INDEX audit_about ON audit_log(json_extract(detail, '$.userId')) WHERE json_extract(detail, '$.userId') IS NOT NULL;
  CREATE INDEX audit_ip ON audit_log(created_at) WHERE json_extract(detail, '$.ip') IS NOT NULL;
  CREATE INDEX audit_youtube ON audit_log(created_at) WHERE instr(detail, '"op":"youtube_') > 0;
  `,
  // 15: a server can be told to delete the files of published posts after some days. `used_at` is when a file was last used, from the
  // first post on that went out with it. `keep` is set for a file that an owner wants to stay. `file_rule` has at most one row: since
  // when the files are deleted after that many days.
  `
  ALTER TABLE media ADD COLUMN used_at INTEGER;
  ALTER TABLE media ADD COLUMN keep INTEGER NOT NULL DEFAULT 0;
  UPDATE media SET used_at = (
    SELECT MAX(COALESCE(p.finished_at, p.updated_at)) FROM plans p WHERE p.workspace_id = media.workspace_id AND p.status = 'published' AND instr(p.steps, media.id) > 0
  ) WHERE status = 'ready';
  CREATE INDEX media_used ON media(used_at, id) WHERE used_at IS NOT NULL AND keep = 0;
  CREATE TABLE file_rule (id INTEGER PRIMARY KEY CHECK (id = 1), days INTEGER NOT NULL, since INTEGER NOT NULL);
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * Takes the group's and other users' access to a folder away: it holds password hashes, tokens and unpublished media.
 * Returns false when that isn't possible, for example because the folder belongs to somebody else.
 */
export function makePrivate(dir: string): boolean {
  if (process.platform === 'win32') return true; // Windows has no such permission bits
  const mode = fs.statSync(dir).mode & 0o777;
  if ((mode & 0o077) === 0) return true;
  try {
    fs.chmodSync(dir, mode & 0o700);
    return true;
  } catch {
    return false;
  }
}

export type Row = Record<string, unknown>;
type Param = SQLInputValue | boolean | undefined;

function bind(params: Param[]): SQLInputValue[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

/** One line of the activity log. */
export interface AuditEvent {
  workspaceId: string | null;
  userId: string | null;
  action: string;
  detail: Record<string, unknown>;
  at: number;
}

export class Db {
  readonly raw: DatabaseSync;
  /** Hears about each new line of the activity log, once it is saved for good. */
  onAudit: ((event: AuditEvent) => void) | undefined;
  private txDepth = 0;
  private unsent: AuditEvent[] = [];

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL;');
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
    // Deleted means gone: SQLite would otherwise leave the old content in the file until the space is needed.
    this.raw.exec('PRAGMA secure_delete = ON;');
    this.migrate();
  }

  private migrate(): void {
    const current = Number((this.raw.prepare('PRAGMA user_version').get() as Row)['user_version'] ?? 0);
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.transaction(() => {
        this.raw.exec(MIGRATIONS[v]!);
        this.raw.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  /** Tables of an extension. They count their own versions, so new ones in Tern and in the extension don't get in each other's way. */
  migrateExtension(name: string, scripts: readonly string[]): void {
    if (scripts.length === 0) return;
    this.raw.exec('CREATE TABLE IF NOT EXISTS extension_versions (name TEXT PRIMARY KEY, version INTEGER NOT NULL)');
    const current = this.get<{ version: number }>('SELECT version FROM extension_versions WHERE name = ?', name)?.version ?? 0;
    for (let v = current; v < scripts.length; v++) {
      this.transaction(() => {
        this.raw.exec(scripts[v]!);
        this.run('INSERT INTO extension_versions (name, version) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version', name, v + 1);
      });
    }
  }

  get<T = Row>(sql: string, ...params: Param[]): T | undefined {
    return this.raw.prepare(sql).get(...bind(params)) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: Param[]): T[] {
    return this.raw.prepare(sql).all(...bind(params)) as T[];
  }

  run(sql: string, ...params: Param[]): { changes: number } {
    const r = this.raw.prepare(sql).run(...bind(params));
    return { changes: Number(r.changes) };
  }

  /** Synchronous transaction; nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    let out: T;
    try {
      out = fn();
      this.raw.exec('COMMIT');
    } catch (err) {
      // What it wrote to the activity log is undone too, so nobody hears about it.
      this.unsent = [];
      this.raw.exec('ROLLBACK');
      throw err;
    } finally {
      this.txDepth--;
    }
    this.sendAudits();
    return out;
  }

  audit(workspaceId: string | null, userId: string | null, action: string, detail: Record<string, unknown> = {}): void {
    const at = Date.now();
    this.run(
      'INSERT INTO audit_log (workspace_id, user_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)',
      workspaceId,
      userId,
      action,
      JSON.stringify(detail),
      at,
    );
    if (!this.onAudit) return;
    this.unsent.push({ workspaceId, userId, action, detail, at });
    if (this.txDepth === 0) this.sendAudits();
  }

  private sendAudits(): void {
    for (const event of this.unsent.splice(0)) this.onAudit?.(event);
  }

  close(): void {
    this.raw.close();
  }
}

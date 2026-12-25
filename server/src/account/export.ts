import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import type { Row } from '../db.js';
import { getUserById, listConnections, listIgAccounts, listMembers, listMemberships, type MembershipView } from '../repo.js';
import { listChannels, listNetworkConnections } from '../networks/store.js';
import { emailChoice, languageOf } from '../notices.js';
import { listInvitations } from '../people.js';
import { passkeysOf } from '../passkeys.js';
import { twoFactorOf } from '../two-factor.js';
import { zip, zipSize, type ZipEntry } from './zip.js';

const iso = (ms: unknown): string | null => (typeof ms === 'number' ? new Date(ms).toISOString() : null);

/** Letters of all languages stay; what Windows or macOS don't allow in the name of a folder doesn't. */
function folderName(name: string): string {
  const safe = name
    .replace(/[\s\p{Cc}\p{Cf}/\\:*?"<>|]+/gu, ' ')
    .trim()
    .slice(0, 60)
    .replace(/^[. ]+|[. ]+$/g, '');
  return safe || 'Workspace';
}

/** Gives every file a name of its own, also where upper and lower case are the same. */
function uniqueNames() {
  const taken = new Set<string>();
  return (name: string): string => {
    const { dir, name: base, ext } = path.posix.parse(name);
    let out = name;
    for (let i = 2; taken.has(out.toLowerCase()); i++) out = path.posix.join(dir, `${base} (${i})${ext}`);
    taken.add(out.toLowerCase());
    return out;
  };
}

/**
 * Everything that belongs to a person, as one ZIP file: data.json and their pictures and videos. Workspaces that they own
 * are complete; from others it only takes what they added. Passwords and tokens are never in it.
 */
export function prepareExport(ctx: AppContext, userId: string): { fileName: string; size: number; stream(): AsyncGenerator<Buffer> } {
  const { db } = ctx;
  const user = getUserById(db, userId);
  if (!user) throw new Error(`No user ${userId}`);
  const now = new Date();
  const files: ZipEntry[] = [];
  const unique = uniqueNames();

  const workspace = (w: MembershipView) => {
    const all = w.role === 'owner';
    const own = all ? '' : ' AND created_by = ?';
    const params = all ? [w.id] : [w.id, userId];
    const members = listMembers(db, w.id);
    const emailOf = (id: unknown): string | null => members.find((m) => m.id === id)?.email ?? null;
    const folder = `media/${folderName(w.name)}`;

    const media = db.all(`SELECT id, created_by FROM media WHERE workspace_id = ? AND status = 'ready'${own} ORDER BY created_at, id`, ...params).map((row) => {
      const rec = ctx.media.get(w.id, String(row['id']))!;
      const source = ctx.media.filePath(rec);
      const size = fs.statSync(source, { throwIfNoEntry: false })?.size;
      const name = size === undefined ? null : unique(`${folder}/${ctx.media.fileName(rec)}`);
      if (name && size !== undefined) files.push({ name, size, read: () => fs.createReadStream(source) });
      const { id, kind, mimeType, width, height, createdAt, aiModel } = rec;
      return { id, file: name, kind, type: mimeType, width, height, uploadedAt: iso(createdAt), uploadedBy: emailOf(row['created_by']), madeWithAi: aiModel !== null };
    });

    const posts = db.all(`SELECT * FROM plans WHERE workspace_id = ?${own} ORDER BY publish_at, id`, ...params).map((p) => ({
      id: p['id'],
      network: p['provider'],
      status: p['status'],
      publishAt: iso(p['publish_at']),
      timeZone: p['time_zone'],
      summary: p['summary'],
      content: JSON.parse(String(p['steps'])),
      result: p['result'] ? JSON.parse(String(p['result'])) : null,
      error: p['error'],
      note: p['decided_note'],
      createdAt: iso(p['created_at']),
      createdBy: emailOf(p['created_by']),
      approvedAt: iso(p['approved_at']),
      approvedBy: emailOf(p['approved_by']),
      finishedAt: iso(p['finished_at']),
    }));

    const mine = new Set(
      ['meta_connections', 'connections'].flatMap((table) => db.all(`SELECT id FROM ${table} WHERE workspace_id = ? AND connected_by = ?`, w.id, userId).map((r) => r['id'])),
    );
    const channels = listChannels(db, w.id);
    const instagram = listIgAccounts(db, w.id);
    const connections = [
      ...listConnections(db, w.id).map((c) => ({
        id: c.id,
        network: 'meta_ig',
        login: c.fbUserName,
        permissions: c.scopes,
        status: c.status,
        connectedAt: iso(c.createdAt),
        accounts: instagram
          .filter((a) => a.connectionId === c.id)
          .map((a) => ({ id: a.igUserId, name: a.name, handle: a.username, url: null as string | null, followers: a.followersCount })),
      })),
      ...listNetworkConnections(db, w.id).map((c) => ({
        id: c.id,
        network: c.network as string,
        login: c.name,
        permissions: c.scopes,
        status: c.status,
        connectedAt: iso(c.createdAt),
        accounts: channels.filter((a) => a.connectionId === c.id).map((a) => ({ id: a.id, name: a.name, handle: a.handle, url: a.url, followers: a.followers })),
      })),
    ].filter((c) => all || mine.has(c.id));

    return {
      id: w.id,
      name: w.name,
      role: w.role,
      contains: all ? 'everything' : 'only what you added yourself',
      ...(all ? { autoApprove: w.autoApprove, members: members.map(({ email, name, role }) => ({ email, name, role })), invitations: listInvitations(db, w.id).map((i) => ({ email: i.email, role: i.role, invitedBy: i.invitedBy, invitedAt: iso(i.createdAt) })) } : {}),
      connections: connections.map(({ id: _, ...c }) => c),
      posts,
      media,
    };
  };

  const list = <T>(sql: string, view: (row: Row) => T): T[] => db.all(sql, userId).map(view);
  const workspaces = listMemberships(db, userId);
  const nameOf = (id: unknown): unknown => workspaces.find((w) => w.id === id)?.name ?? id;
  const twoFactor = twoFactorOf(db, userId);
  const more = ctx.extensions.exportData(userId);
  const data = {
    about: `Everything that Tern at ${ctx.cfg.publicBaseUrl} stores about this account. Times are in UTC.`,
    exportedAt: now.toISOString(),
    account: { ...user, createdAt: iso(db.get('SELECT created_at FROM users WHERE id = ?', userId)!['created_at']) },
    language: languageOf(ctx, userId) ?? null,
    emails: emailChoice(ctx, userId),
    twoFactorLogin: twoFactor ? { since: iso(twoFactor.since), backupCodesLeft: twoFactor.backupCodes } : null,
    passkeys: passkeysOf(db, userId).map((p) => ({ name: p.name, domain: p.domain, addedAt: iso(p.since), lastUsedAt: p.usedAt ? iso(p.usedAt) : null })),
    signedIn: list('SELECT created_at, expires_at FROM web_sessions WHERE user_id = ? ORDER BY created_at', (r) => ({ since: iso(r['created_at']), until: iso(r['expires_at']) })),
    aiApps: list(
      `SELECT t.workspace_id, t.all_workspaces, t.created_at, t.expires_at, c.data FROM oauth_tokens t LEFT JOIN oauth_clients c ON c.client_id = t.client_id
       WHERE t.user_id = ? AND t.kind = 'refresh' AND t.revoked_at IS NULL ORDER BY t.created_at`,
      (r) => ({
        name: r['data'] ? (JSON.parse(String(r['data'])).client_name ?? null) : null,
        workspace: r['all_workspaces'] === 1 ? 'all' : nameOf(r['workspace_id']),
        lastRenewed: iso(r['created_at']),
        until: iso(r['expires_at']),
      }),
    ),
    workspaces: workspaces.map(workspace),
    activity: list('SELECT created_at, workspace_id, action, detail FROM audit_log WHERE user_id = ? ORDER BY id', (r) => ({
      at: iso(r['created_at']),
      action: r['action'],
      workspace: nameOf(r['workspace_id']),
      detail: JSON.parse(String(r['detail'])),
    })),
    ...(Object.keys(more).length > 0 ? { more } : {}),
  };
  const json = Buffer.from(JSON.stringify(data, null, 2));
  const entries: ZipEntry[] = [{ name: 'data.json', size: json.length, read: () => [json] }, ...files];
  /** With several gigabytes, this can take an hour, and a file that vanishes in the meantime would break it off. */
  async function* stream(): AsyncGenerator<Buffer> {
    const release = ctx.media.hold(workspaces.map((w) => w.id));
    try {
      yield* zip(entries, now);
    } finally {
      release();
    }
  }
  return { fileName: `tern-${now.toISOString().slice(0, 10)}.zip`, size: zipSize(entries), stream };
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { AccountError, deleteAccount, whatHappens } from './account/delete.js';
import { prepareExport } from './account/export.js';
import { BackupError, listBackups, takeBackup } from './backup.js';
import { loadConfig } from './config.js';
import { createContext } from './context.js';
import { Db } from './db.js';
import { createLogger } from './log.js';
import { createMailer } from './mail.js';
import { LABELS } from './networks/types.js';
import {
  createUser,
  createWorkspace,
  getUserByEmail,
  getWorkspace,
  removeMembership,
  setMembership,
  setUserPassword,
  type Role,
} from './repo.js';
import { passkeysOf, removeAllPasskeys } from './passkeys.js';
import { inspectBackup, restoreBackup } from './restore.js';
import { turnOffTwoFactor, twoFactorOf } from './two-factor.js';

const USAGE = `Tern admin CLI

  npm run cli -- gen-key
  npm run cli -- user:add --email you@example.com [--name "Your Name"] [--password ...]
  npm run cli -- user:password --email you@example.com [--password ...]
  npm run cli -- user:two-factor-off --email you@example.com
  npm run cli -- user:passkeys-off --email you@example.com
  npm run cli -- user:export --email you@example.com --to export.zip
  npm run cli -- user:delete --email you@example.com [--yes]
  npm run cli -- workspace:add --name "My Brand" --owner you@example.com
  npm run cli -- workspace:member --workspace ws_... --email teammate@example.com --role owner|member
  npm run cli -- workspace:remove-member --workspace ws_... --email teammate@example.com
  npm run cli -- list
  npm run cli -- mail:test --to you@example.com
  npm run cli -- backup
  npm run cli -- backup:list
  npm run cli -- backup:restore --from /path/to/tern-2026-12-23T03-00-00Z.db [--yes]

Without --password a strong random password is generated and printed once.
Without --yes, user:delete only says what it would delete, and backup:restore only what is in the backup.
backup copies the data into BACKUP_DIR right now, also while Tern runs. Stop Tern before you restore.
user:two-factor-off is for people who lost their phone and their backup codes. First make sure that it is really them who ask.
user:passkeys-off removes all passkeys of an account, for example because somebody else had access to it.
Reads DATA_DIR from the environment or .env (default ./data).`;

function generatePassword(): string {
  return crypto.randomBytes(18).toString('base64url');
}

/** These don't open the database the usual way, because that would already update it to this version of Tern. */
async function backupCommand(command: string, from: string | undefined, yes: boolean): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger('warn');
  if (command === 'backup:restore') {
    if (!from) throw new BackupError(`--from is required.\n\n${USAGE}`);
    const b = await inspectBackup(cfg, from);
    console.log(`Backup from ${new Date(b.at).toISOString()}: ${b.users} users, ${b.workspaces} workspaces, ${b.posts} scheduled posts, ${b.media} pictures and videos.`);
    if (b.missing > 0) console.log(`${b.missing} of the pictures and videos are missing in it.`);
    if (!yes) {
      console.log(`Nothing was changed. To replace the data in ${cfg.dataDir} with this backup, stop Tern and add --yes.`);
      return;
    }
    const r = await restoreBackup(cfg, from, log);
    console.log(`Done. You can start Tern again. The data from before is in ${r.moved}. Delete that folder once you no longer need it.`);
    console.log('Everything is as it was at the time of the backup: also passwords, connected AI apps, and posts that were canceled or moved since then. Everyone has to sign in again.');
    if (r.held > 0) console.log(`${r.held} posts may be published already. They wait until an owner has looked at them.`);
    if (r.deletedAgain > 0) console.log(`${r.deletedAgain} accounts and workspaces that were deleted after the backup are deleted again.`);
    for (const email of r.undecided) console.log(`${email} had deleted their account, but owns a workspace with other members. Look at it with: npm run cli -- user:delete --email ${email}`);
    return;
  }
  if (!cfg.backup) throw new BackupError('Tern makes no backups yet. Add BACKUP_DIR to .env.');
  if (command === 'backup:list') {
    const list = await listBackups(cfg.backup.dir);
    console.log(list.length > 0 ? list.map((b) => b.file).join('\n') : `There are no backups in ${cfg.backup.dir} yet.`);
  } else if (command === 'backup') {
    const { file } = await takeBackup({ dataDir: cfg.dataDir, ...cfg.backup, log });
    console.log(`Saved ${file}`);
  } else {
    throw new BackupError(`Unknown command: ${command}\n\n${USAGE}`);
  }
}

async function main(): Promise<void> {
  if (fs.existsSync('.env')) process.loadEnvFile('.env');
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      password: { type: 'string' },
      owner: { type: 'string' },
      workspace: { type: 'string' },
      role: { type: 'string' },
      to: { type: 'string' },
      from: { type: 'string' },
      yes: { type: 'boolean' },
    },
    allowPositionals: false,
  });

  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE);
    return;
  }
  if (command === 'gen-key') {
    console.log(crypto.randomBytes(32).toString('base64'));
    return;
  }

  if (command === 'mail:test') {
    if (!values.to) throw new Error('--to is required.');
    const mailer = createMailer(loadConfig());
    if (!mailer) throw new Error('No mail server is set up. Add SMTP_HOST and MAIL_FROM to .env.');
    const started = Date.now();
    const waiting = setTimeout(() => console.log('The mail server has the connection but is slow to answer. Waiting for up to 10 minutes...'), 10_000);
    await mailer.send(values.to, { lang: 'en', subject: 'Tern can send emails', paragraphs: ['This is a test. If you can read it, the mail settings are right.'] }).finally(() => clearTimeout(waiting));
    const seconds = Math.round((Date.now() - started) / 1000);
    console.log(`The mail server took the email to ${values.to}${seconds >= 10 ? ` after ${seconds} seconds` : ''}. If it doesn't arrive, look in the spam folder.`);
    return;
  }

  if (command.startsWith('backup')) {
    await backupCommand(command, values.from, values.yes === true);
    return;
  }

  const db = new Db(path.join(path.resolve(process.env['DATA_DIR'] ?? './data'), 'tern.db'));
  const need = (v: string | undefined, flag: string): string => {
    if (!v) throw new Error(`--${flag} is required.\n\n${USAGE}`);
    return v;
  };
  const userByEmail = (email: string) => {
    const u = getUserByEmail(db, email);
    if (!u) throw new Error(`No user with email ${email}. Create it with user:add.`);
    return u;
  };

  switch (command) {
    case 'user:add': {
      const password = values.password ?? generatePassword();
      const u = await createUser(db, need(values.email, 'email'), password, values.name ?? '');
      console.log(`Created user ${u.email} (${u.id}).`);
      if (!values.password) console.log(`Password: ${password}\n(Shown once. Change it with user:password.)`);
      break;
    }
    case 'user:password': {
      const u = userByEmail(need(values.email, 'email'));
      const password = values.password ?? generatePassword();
      await setUserPassword(db, u.id, password);
      console.log(`Password updated for ${u.email}. Existing sessions and MCP tokens were revoked.`);
      if (!values.password) console.log(`Password: ${password}`);
      if (twoFactorOf(db, u.id)) console.log('They still need a code from their app to sign in. If they lost it, use user:two-factor-off.');
      if (passkeysOf(db, u.id).length > 0) console.log('Their passkeys go on working. To remove them, use user:passkeys-off.');
      break;
    }
    case 'user:two-factor-off': {
      const u = userByEmail(need(values.email, 'email'));
      if (!turnOffTwoFactor(db, u.id)) throw new Error(`${u.email} does not use the two-factor login.`);
      db.audit(null, null, 'account.two_factor_off', { userId: u.id });
      console.log(`Two-factor login is off for ${u.email}. The password is enough now, so they should set it up again soon.`);
      break;
    }
    case 'user:passkeys-off': {
      const u = userByEmail(need(values.email, 'email'));
      const n = removeAllPasskeys(db, u.id);
      if (n === 0) throw new Error(`${u.email} has no passkeys.`);
      db.audit(null, null, 'account.passkey_removed', { userId: u.id, count: n });
      console.log(`Removed ${n} passkey${n === 1 ? '' : 's'} of ${u.email} and signed out the browsers that used ${n === 1 ? 'it' : 'them'}. The password still works.`);
      break;
    }
    case 'user:export': {
      const u = userByEmail(need(values.email, 'email'));
      const to = need(values.to, 'to');
      const ctx = createContext(loadConfig());
      const file = prepareExport(ctx, u.id);
      // It holds personal data, so only this user can read it, and it never replaces another file.
      await pipeline(file.stream(), fs.createWriteStream(to, { flags: 'wx', mode: 0o600 }));
      ctx.db.close();
      console.log(`Saved everything about ${u.email} in ${to} (${(file.size / 1e6).toFixed(1)} MB).`);
      break;
    }
    case 'user:delete': {
      const u = userByEmail(need(values.email, 'email'));
      const list = whatHappens(db, u.id);
      for (const w of list) {
        const what = {
          delete: `will be deleted, with ${w.posts} scheduled posts and drafts and ${w.media} pictures and videos`,
          keep: 'stays for the other members',
          choose: 'has other members but no other owner',
        }[w.fate];
        const logins = w.fate !== 'delete' && w.logins.length > 0 ? `; loses the logins to ${w.logins.map((n) => LABELS[n]).join(', ')}` : '';
        console.log(`  ${w.name}  (${w.id})  ${what}${logins}`);
      }
      const open = list.filter((w) => w.fate === 'choose');
      if (open.length > 0) {
        throw new Error('Nothing was deleted. First make another member the owner (workspace:member --role owner) or remove the other members (workspace:remove-member).');
      }
      if (!values.yes) {
        console.log(`Nothing was deleted yet. To delete the account ${u.email} for good, add --yes.`);
        break;
      }
      const ctx = createContext(loadConfig());
      try {
        await deleteAccount(ctx, u.id);
      } catch (err) {
        if (err instanceof AccountError) throw new Error(`Nothing was deleted. ${err.message}`);
        throw err;
      } finally {
        ctx.db.close();
      }
      console.log(`Deleted the account ${u.email}.`);
      break;
    }
    case 'workspace:add': {
      const owner = userByEmail(need(values.owner, 'owner'));
      const ws = createWorkspace(db, need(values.name, 'name'), owner.id);
      console.log(`Created workspace "${ws.name}" (${ws.id}) owned by ${owner.email}.`);
      break;
    }
    case 'workspace:member': {
      const wsId = need(values.workspace, 'workspace');
      if (!getWorkspace(db, wsId)) throw new Error(`No workspace ${wsId}.`);
      const role = need(values.role, 'role');
      if (role !== 'owner' && role !== 'member') throw new Error('--role must be owner or member');
      const u = userByEmail(need(values.email, 'email'));
      setMembership(db, wsId, u.id, role as Role);
      console.log(`${u.email} is now ${role} of ${wsId}.`);
      break;
    }
    case 'workspace:remove-member': {
      const wsId = need(values.workspace, 'workspace');
      const u = userByEmail(need(values.email, 'email'));
      removeMembership(db, wsId, u.id);
      console.log(`Removed ${u.email} from ${wsId} and revoked their MCP tokens for it.`);
      break;
    }
    case 'list': {
      const users = db.all<{ id: string; email: string }>('SELECT id, email FROM users ORDER BY email');
      const rows = db.all<{ id: string; name: string; email: string; role: string }>(
        `SELECT w.id, w.name, u.email, m.role FROM workspaces w
         LEFT JOIN memberships m ON m.workspace_id = w.id LEFT JOIN users u ON u.id = m.user_id ORDER BY w.name, m.role`,
      );
      console.log('Users:');
      for (const u of users) console.log(`  ${u.email}  (${u.id})${twoFactorOf(db, u.id) ? '  two-factor login' : ''}${passkeysOf(db, u.id).length > 0 ? '  passkeys' : ''}`);
      console.log('Workspaces:');
      for (const r of rows) console.log(`  ${r.name}  (${r.id})  ${r.email ?? '-'}  ${r.role ?? ''}`);
      break;
    }
    default:
      throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  }
  db.close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

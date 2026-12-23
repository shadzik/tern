import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { createMailer } from './mail.js';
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

const USAGE = `Tern admin CLI

  npm run cli -- gen-key
  npm run cli -- user:add --email you@example.com [--name "Your Name"] [--password ...]
  npm run cli -- user:password --email you@example.com [--password ...]
  npm run cli -- workspace:add --name "My Brand" --owner you@example.com
  npm run cli -- workspace:member --workspace ws_... --email teammate@example.com --role owner|member
  npm run cli -- workspace:remove-member --workspace ws_... --email teammate@example.com
  npm run cli -- list
  npm run cli -- mail:test --to you@example.com

Without --password a strong random password is generated and printed once.
Reads DATA_DIR from the environment or .env (default ./data).`;

function generatePassword(): string {
  return crypto.randomBytes(18).toString('base64url');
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
    await mailer.send(values.to, { lang: 'en', subject: 'Tern can send emails', paragraphs: ['This is a test. If you can read it, the mail settings are right.'] });
    console.log(`The mail server took the email to ${values.to}. If it doesn't arrive, look in the spam folder.`);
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
      for (const u of users) console.log(`  ${u.email}  (${u.id})`);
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

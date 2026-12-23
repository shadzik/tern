import crypto from 'node:crypto';
import type { AppContext } from './context.js';
import { timingSafeEqualStr } from './crypto.js';
import type { Db } from './db.js';

/*
 * A second step after the password: a code from an authenticator app (TOTP, RFC 6238 with the settings that every app
 * knows: SHA-1, 6 digits, 30 seconds), or one of ten backup codes for when the phone is gone.
 */

const STEP_MS = 30_000;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(bytes: Buffer): string {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{1,5}/g) ?? []).map((five) => LETTERS[parseInt(five.padEnd(5, '0'), 2)]).join('');
}

/** The code that an app shows during one step of 30 seconds. */
export function codeAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', secret).update(counter).digest();
  return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export const stepNow = (now = Date.now()): number => Math.floor(now / STEP_MS);

/**
 * The step that a code belongs to. Clocks differ a little and people type slowly, so the step before and after count too.
 * Each code works once: steps up to `after` are used up.
 */
function stepOf(secret: Buffer, code: string, after: number): number | undefined {
  const now = stepNow();
  return [now, now - 1, now + 1].find((step) => step > after && timingSafeEqualStr(codeAt(secret, step), code));
}

/** People type codes with spaces and dashes, the way that apps and Tern show them. */
const plain = (code: string): string => code.replace(/[\s-]/g, '').toLowerCase();
const hashOf = (ctx: AppContext, userId: string, code: string): string => ctx.keys.sign(ctx.keys.backupCodeKey, `${userId}.${plain(code)}`);

export type TwoFactor = { since: number; backupCodes: number };

/** Undefined if the person signs in with just the password. */
export function twoFactorOf(db: Db, userId: string): TwoFactor | undefined {
  return db.get<TwoFactor>(
    'SELECT created_at AS since, (SELECT COUNT(*) FROM backup_codes b WHERE b.user_id = t.user_id) AS backupCodes FROM two_factor t WHERE user_id = ?',
    userId,
  );
}

// ---------- Turning it on and off ----------

/** The secret that is offered for setting up an app. It stays the same for a session, so reloading the page after scanning does no harm. */
export function offeredSecret(ctx: AppContext, sessionIdHash: string): Buffer {
  const row = ctx.db.get<{ two_factor_enc: string | null }>('SELECT two_factor_enc FROM web_sessions WHERE id_hash = ?', sessionIdHash);
  if (row?.two_factor_enc) return Buffer.from(ctx.keys.decrypt(row.two_factor_enc), 'base64');
  const secret = crypto.randomBytes(20);
  ctx.db.run('UPDATE web_sessions SET two_factor_enc = ? WHERE id_hash = ?', ctx.keys.encrypt(secret.toString('base64')), sessionIdHash);
  return secret;
}

/** What the QR code says to the app. */
export function setupLink(secret: Buffer, email: string, userId: string): string {
  // The name only tells people which account the code is for. A QR code has no room for very long or unusual addresses.
  const name = /^[\x21-\x7e]{1,100}$/.test(email) ? email : userId;
  return `otpauth://totp/Tern:${encodeURIComponent(name)}?secret=${base32(secret)}&issuer=Tern`;
}

/** Replaces the backup codes. They are only stored as signatures, so this is the one time that anyone sees them. */
export function newBackupCodes(ctx: AppContext, userId: string): string[] {
  const codes = Array.from({ length: 10 }, () => base32(crypto.randomBytes(7)).slice(0, 10).toLowerCase().replace(/^.{5}/, '$&-'));
  ctx.db.transaction(() => {
    ctx.db.run('DELETE FROM backup_codes WHERE user_id = ?', userId);
    for (const code of codes) ctx.db.run('INSERT INTO backup_codes (user_id, code_hash) VALUES (?, ?)', userId, hashOf(ctx, userId, code));
  });
  return codes;
}

/** Turns it on with a code from the app that was just set up. Gives the backup codes, or undefined if the code is wrong. */
export function turnOnTwoFactor(ctx: AppContext, userId: string, sessionIdHash: string, code: string): string[] | undefined {
  const { db } = ctx;
  const secret = offeredSecret(ctx, sessionIdHash);
  const step = stepOf(secret, plain(code), 0);
  if (step === undefined) return undefined;
  return db.transaction(() => {
    db.run('INSERT INTO two_factor (user_id, secret_enc, last_step, created_at) VALUES (?, ?, ?, ?)', userId, ctx.keys.encrypt(secret.toString('base64')), step, Date.now());
    // Whoever is signed in somewhere else only needed the password for it.
    db.run('DELETE FROM web_sessions WHERE user_id = ? AND id_hash <> ?', userId, sessionIdHash);
    db.run('UPDATE web_sessions SET two_factor_enc = NULL WHERE id_hash = ?', sessionIdHash);
    return newBackupCodes(ctx, userId);
  });
}

/** False if it was not on. */
export function turnOffTwoFactor(db: Db, userId: string): boolean {
  return db.transaction(() => {
    db.run('DELETE FROM backup_codes WHERE user_id = ?', userId);
    return db.run('DELETE FROM two_factor WHERE user_id = ?', userId).changes > 0;
  });
}

// ---------- Using it ----------

/** Checks a code and uses it up. Says which kind it was, or undefined if it is wrong. The caller limits the attempts. */
export function useCode(ctx: AppContext, userId: string, code: string): 'app' | 'backup' | undefined {
  const { db } = ctx;
  return db.transaction(() => {
    const row = db.get<{ secret_enc: string; last_step: number }>('SELECT secret_enc, last_step FROM two_factor WHERE user_id = ?', userId);
    if (!row) return undefined;
    if (/^\d{6}$/.test(plain(code))) {
      const step = stepOf(Buffer.from(ctx.keys.decrypt(row.secret_enc), 'base64'), plain(code), row.last_step);
      if (step === undefined) return undefined;
      db.run('UPDATE two_factor SET last_step = ? WHERE user_id = ?', step, userId);
      return 'app';
    }
    return db.run('DELETE FROM backup_codes WHERE user_id = ? AND code_hash = ?', userId, hashOf(ctx, userId, code)).changes > 0 ? 'backup' : undefined;
  });
}

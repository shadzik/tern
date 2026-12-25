import type { Config } from './config.js';
import { newId } from './crypto.js';
import type { Db } from './db.js';
import type { NewPasskey, Site } from './webauthn.js';

/*
 * Passkeys: people sign in with their face, a finger or the PIN of a device instead of a password. The secret part stays
 * on the device or in a password manager. Tern only has the public part, which is of no use to anyone else.
 */

/** The website that passkeys belong to. Undefined if browsers don't offer any there: they need HTTPS and a domain. */
export function siteOf(cfg: Pick<Config, 'publicBaseUrl'>): Site | undefined {
  const { protocol, hostname, origin } = new URL(cfg.publicBaseUrl);
  const isLocal = hostname === 'localhost' || hostname.endsWith('.localhost');
  const isAddress = /^[\d.]+$/.test(hostname) || hostname.startsWith('[');
  return (protocol === 'https:' && !isAddress) || isLocal ? { rpId: hostname, origin } : undefined;
}

export interface Passkey {
  id: string;
  name: string;
  since: number;
  /** When it last signed somebody in, if ever. */
  usedAt: number | null;
  /** The domain it was made for. It works nowhere else, not even if Tern moves. */
  domain: string;
  credentialId: string;
}

export const MAX_PASSKEYS = 20;
export const MAX_PASSKEY_NAME = 60;

export function passkeysOf(db: Db, userId: string): Passkey[] {
  return db.all<Passkey & Record<string, unknown>>(
    'SELECT id, name, created_at AS since, used_at AS usedAt, domain, credential_id AS credentialId FROM passkeys WHERE user_id = ? ORDER BY created_at, rowid',
    userId,
  );
}

/** What the common ones call themselves. The numbers are public: github.com/passkeydeveloper/passkey-authenticator-aaguids */
const KEEPERS: Record<string, string> = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'Apple Passwords',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Password Manager',
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
  '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
  '50726f74-6f6e-5061-7373-50726f746f6e': 'Proton Pass',
};
/** A name for a passkey that got none: where it is kept, if it says so. */
export const keeperOf = (aaguid: string): string | undefined => KEEPERS[aaguid];

/** Gives its ID, or undefined if this passkey is known already. */
export function savePasskey(db: Db, userId: string, domain: string, name: string, p: NewPasskey): string | undefined {
  const id = newId('pk');
  const { changes } = db.run(
    `INSERT INTO passkeys (id, user_id, credential_id, domain, public_key, counter, name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (credential_id) DO NOTHING`,
    id, userId, p.credentialId, domain, p.publicKey, p.counter, name, Date.now(),
  );
  return changes > 0 ? id : undefined;
}

export interface KnownPasskey {
  id: string;
  userId: string;
  domain: string;
  publicKey: string;
  counter: number;
}

export const findPasskey = (db: Db, credentialId: string): KnownPasskey | undefined =>
  db.get<KnownPasskey & Record<string, unknown>>('SELECT id, user_id AS userId, domain, public_key AS publicKey, counter FROM passkeys WHERE credential_id = ?', credentialId);

export const passkeyUsed = (db: Db, id: string, counter: number): void => void db.run('UPDATE passkeys SET counter = ?, used_at = ? WHERE id = ?', counter, Date.now(), id);

/**
 * Removes one and signs out every browser that it had signed in, because whoever removes one has often lost a device.
 * `hereIdHash` is the session that stays.
 */
export function removePasskey(db: Db, userId: string, id: string, hereIdHash: string): void {
  db.transaction(() => {
    db.run('UPDATE web_sessions SET passkey_id = NULL WHERE id_hash = ? AND user_id = ?', hereIdHash, userId);
    db.run('DELETE FROM passkeys WHERE id = ? AND user_id = ?', id, userId);
  });
}

/** Removes all of them, with all browsers that they had signed in. Says how many there were. */
export function removeAllPasskeys(db: Db, userId: string): number {
  return db.run('DELETE FROM passkeys WHERE user_id = ?', userId).changes;
}

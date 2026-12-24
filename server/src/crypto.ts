import crypto from 'node:crypto';

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Short, URL-safe, prefixed identifier, e.g. `med_3kq...`. */
export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Key material derived from the single ENCRYPTION_KEY, so operators manage one secret.
 * Each purpose gets an independent HKDF subkey.
 */
export class Keyring {
  readonly encKey: Buffer;
  readonly mediaSigningKey: Buffer;
  readonly uploadSigningKey: Buffer;
  readonly passwordResetKey: Buffer;
  readonly invitationKey: Buffer;
  readonly secondStepKey: Buffer;
  readonly backupCodeKey: Buffer;
  readonly emailChoiceKey: Buffer;
  readonly imageUserKey: Buffer;

  constructor(master: Buffer) {
    if (master.length !== 32) throw new Error('master key must be 32 bytes');
    const derive = (info: string) => Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
    this.encKey = derive('tern/encryption/v1');
    this.mediaSigningKey = derive('tern/media-url/v1');
    this.uploadSigningKey = derive('tern/upload-url/v1');
    this.passwordResetKey = derive('tern/password-reset/v1');
    this.invitationKey = derive('tern/invitation/v1');
    this.secondStepKey = derive('tern/second-step/v1');
    this.backupCodeKey = derive('tern/backup-code/v1');
    this.emailChoiceKey = derive('tern/email-choice/v1');
    this.imageUserKey = derive('tern/image-user/v1');
  }

  /** AES-256-GCM. Output: `v1.<iv>.<tag>.<ciphertext>` (base64url parts). */
  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.encKey, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
  }

  decrypt(payload: string): string {
    const parts = payload.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unsupported ciphertext format');
    const [, ivB, tagB, ctB] = parts as [string, string, string, string];
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.encKey, Buffer.from(ivB, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ctB, 'base64url')), decipher.final()]).toString('utf8');
  }

  sign(key: Buffer, message: string): string {
    return crypto.createHmac('sha256', key).update(message).digest('base64url');
  }

  verify(key: Buffer, message: string, signature: string): boolean {
    return timingSafeEqualStr(this.sign(key, message), signature);
  }
}

// Password hashing: scrypt with a per-password salt. Format: scrypt$N$r$p$salt$hash
const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 128 * SCRYPT_N * SCRYPT_R * 2;

function scryptAsync(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, { N: n, r, p, maxmem: Math.max(SCRYPT_MAXMEM, 128 * n * r * 2) }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const expected = Buffer.from(parts[5]!, 'base64url');
  const actual = await scryptAsync(password, salt, n, r, p);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** A hash with the same cost as a real one, used to keep login timing uniform for unknown emails. */
export const DUMMY_PASSWORD_HASH =
  'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA$' + Buffer.alloc(SCRYPT_KEYLEN).toString('base64url');

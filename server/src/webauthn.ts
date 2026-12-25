import crypto from 'node:crypto';

/*
 * What a server has to check about passkeys, following "Web Authentication" by the W3C. Tern doesn't ask which make of
 * device holds a passkey (attestation), so there is nothing here about certificates of manufacturers.
 */

/** Something in what the browser sent is not as it has to be. The message is for the log, not for people. */
export class PasskeyError extends Error {}
/** The page was open for too long, or the same answer came twice. Trying again helps. */
export class ChallengeError extends PasskeyError {}

// ---------- CBOR (RFC 8949) ----------

type Cbor = number | string | boolean | null | Buffer | Cbor[] | Map<Cbor, Cbor>;

/** Reads one value, and says where it ends. Only knows what devices may use: no open-ended lengths, tags or fractions. */
function readCbor(data: Buffer, start = 0, depth = 0): [value: Cbor, end: number] {
  let at = start;
  const take = (n: number): Buffer => {
    if (at + n > data.length) throw new PasskeyError('CBOR ends too early');
    at += n;
    return data.subarray(at - n, at);
  };
  if (depth > 8) throw new PasskeyError('CBOR is nested too deeply');
  const first = take(1)[0]!;
  const kind = first >> 5;
  const info = first & 31;
  if (kind === 7) {
    if (info === 20 || info === 21) return [info === 21, at];
    if (info === 22) return [null, at];
    throw new PasskeyError('CBOR has a value of an unknown kind');
  }
  if (info > 27) throw new PasskeyError('CBOR has a length of an unknown kind');
  const n = info < 24 ? info : Number(BigInt(`0x${take(2 ** (info - 24)).toString('hex')}`));
  if (!Number.isSafeInteger(n)) throw new PasskeyError('CBOR has a number that is too large');
  const next = (): Cbor => {
    const [value, end] = readCbor(data, at, depth + 1);
    at = end;
    return value;
  };
  switch (kind) {
    case 0:
      return [n, at];
    case 1:
      return [-1 - n, at];
    case 2:
      return [take(n), at];
    case 3:
      return [take(n).toString('utf8'), at];
    case 4: {
      const list: Cbor[] = [];
      for (let i = 0; i < n; i++) list.push(next());
      return [list, at];
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let i = 0; i < n; i++) map.set(next(), next());
      return [map, at];
    }
    default:
      throw new PasskeyError('CBOR has a value of an unknown kind');
  }
}

// ---------- Public keys ----------

/** The two kinds of signature that every device knows at least one of, by their numbers at IANA: ES256 and RS256. */
export const ALGORITHMS = [-7, -257] as const;

/** Turns the key of a new passkey, which is in the format COSE (RFC 9052), into one that Node understands. */
function readKey(cose: Cbor): crypto.KeyObject {
  const get = (label: number): Cbor | undefined => (cose instanceof Map ? cose.get(label) : undefined);
  const bytes = (label: number): string => {
    const value = get(label);
    if (!Buffer.isBuffer(value)) throw new PasskeyError('the public key is incomplete');
    return value.toString('base64url');
  };
  try {
    if (get(1) === 2 && get(3) === -7 && get(-1) === 1) return crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: bytes(-2), y: bytes(-3) }, format: 'jwk' });
    if (get(1) === 3 && get(3) === -257) {
      const key = crypto.createPublicKey({ key: { kty: 'RSA', n: bytes(-1), e: bytes(-2) }, format: 'jwk' });
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048) return key;
      throw new PasskeyError('the public key is too short');
    }
  } catch (err) {
    // Node refuses, for example, a point that is not on the curve.
    throw err instanceof PasskeyError ? err : new PasskeyError(`the public key cannot be used: ${String(err)}`);
  }
  throw new PasskeyError('the public key is of an unknown kind');
}

// ---------- What the browser and the device say ----------

/** The website that passkeys are for. A browser only uses them there, which is why fake websites get nothing. */
export interface Site {
  /** The domain, without the port. */
  rpId: string;
  origin: string;
}

/** Checks what the browser says about the page that asked. `isOurs` uses up the challenge. */
function checkClientData(raw: Buffer, type: 'webauthn.create' | 'webauthn.get', site: Site, isOurs: (challenge: string) => boolean): void {
  let said: Record<string, unknown>;
  try {
    said = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as Record<string, unknown>;
  } catch {
    throw new PasskeyError('the client data is not JSON');
  }
  if (said?.['type'] !== type) throw new PasskeyError('this is for something else');
  if (said['origin'] !== site.origin) throw new PasskeyError('this comes from another website');
  if (said['crossOrigin'] === true || said['topOrigin'] !== undefined) throw new PasskeyError('this comes from a frame in another website');
  if (typeof said['challenge'] !== 'string' || !isOurs(said['challenge'])) throw new ChallengeError('the challenge is old, used or not ours');
}

const PRESENT = 0x01;
const VERIFIED = 0x04;
const CAN_BE_COPIED = 0x08;
const IS_COPIED = 0x10;
const HAS_KEY = 0x40;

/** Checks what the device says: for which website this is, and that it has recognized its owner by face, finger or PIN. */
function readDeviceData(data: Buffer, site: Site): { flags: number; counter: number } {
  if (data.length < 37) throw new PasskeyError('the device data is too short');
  if (!data.subarray(0, 32).equals(crypto.createHash('sha256').update(site.rpId).digest())) throw new PasskeyError('the device meant another website');
  const flags = data[32]!;
  if (!(flags & PRESENT) || !(flags & VERIFIED)) throw new PasskeyError('the device has not checked who is using it');
  if (flags & IS_COPIED && !(flags & CAN_BE_COPIED)) throw new PasskeyError('the device contradicts itself');
  return { flags, counter: data.readUInt32BE(33) };
}

export interface NewPasskey {
  credentialId: string;
  /** SPKI, as base64url. */
  publicKey: string;
  counter: number;
  /** The kind of password manager or device, as a UUID. All zeros if it doesn't say. */
  aaguid: string;
}

/** Checks the answer to `navigator.credentials.create()`. */
export function checkNewPasskey(answer: { clientDataJSON: Buffer; attestationObject: Buffer }, site: Site, isOurs: (challenge: string) => boolean): NewPasskey {
  checkClientData(answer.clientDataJSON, 'webauthn.create', site, isOurs);
  const [attestation] = readCbor(answer.attestationObject);
  const data = attestation instanceof Map ? attestation.get('authData') : undefined;
  if (!Buffer.isBuffer(data)) throw new PasskeyError('the device data is missing');
  const { flags, counter } = readDeviceData(data, site);
  if (!(flags & HAS_KEY) || data.length < 55) throw new PasskeyError('there is no key in the device data');
  const uuid = data.subarray(37, 53).toString('hex');
  const idEnd = 55 + data.readUInt16BE(53);
  const id = data.subarray(55, idEnd);
  if (id.length === 0 || id.length > 1023 || idEnd > data.length) throw new PasskeyError('the ID of the passkey has an impossible length');
  const [cose] = readCbor(data, idEnd);
  return {
    credentialId: id.toString('base64url'),
    publicKey: readKey(cose).export({ type: 'spki', format: 'der' }).toString('base64url'),
    counter,
    aaguid: uuid.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
  };
}

/** Checks the answer to `navigator.credentials.get()` with the stored passkey, and gives the new state of its counter. */
export function checkPasskey(
  answer: { clientDataJSON: Buffer; authenticatorData: Buffer; signature: Buffer },
  known: { publicKey: string; counter: number },
  site: Site,
  isOurs: (challenge: string) => boolean,
): number {
  checkClientData(answer.clientDataJSON, 'webauthn.get', site, isOurs);
  const { counter } = readDeviceData(answer.authenticatorData, site);
  const signed = Buffer.concat([answer.authenticatorData, crypto.createHash('sha256').update(answer.clientDataJSON).digest()]);
  const key = crypto.createPublicKey({ key: Buffer.from(known.publicKey, 'base64url'), format: 'der', type: 'spki' });
  if (!crypto.verify('sha256', signed, key, answer.signature)) throw new PasskeyError('the signature is wrong');
  // Passkeys that are kept in sync between devices don't count and always say 0. If one does count, it only counts up.
  if ((counter > 0 || known.counter > 0) && counter <= known.counter) throw new PasskeyError('the counter went back, so there may be a copy of this passkey');
  return counter;
}

// ---------- Challenges ----------

/**
 * Random values that a device signs, so that an answer only works here, now and once. Nothing is stored for one that was
 * only handed out: it carries its end and a signature. The key for that lives as long as this process, so after a restart
 * no old answer can come back.
 */
export class Challenges {
  private readonly key = crypto.randomBytes(32);
  private readonly used = new Map<string, number>();

  /** `purpose` says what it is for, and for whom. */
  issue(purpose: string, forMs: number): string {
    const end = Buffer.alloc(6);
    end.writeUIntBE(Date.now() + forMs, 0, 6);
    const claim = Buffer.concat([crypto.randomBytes(16), end]);
    return Buffer.concat([claim, this.sign(claim, purpose)]).toString('base64url');
  }

  /** True once for each challenge that was issued for this purpose and has not ended. */
  use(challenge: string, purpose: string): boolean {
    if (!/^[\w-]{72}$/.test(challenge)) return false;
    const bytes = Buffer.from(challenge, 'base64url');
    const claim = bytes.subarray(0, 22);
    const end = claim.readUIntBE(16, 6);
    const now = Date.now();
    if (!crypto.timingSafeEqual(bytes.subarray(22), this.sign(claim, purpose)) || end <= now || this.used.has(challenge)) return false;
    for (const [old, until] of this.used) if (until <= now) this.used.delete(old);
    this.used.set(challenge, end);
    return true;
  }

  private sign(claim: Buffer, purpose: string): Buffer {
    return crypto.createHmac('sha256', this.key).update(claim).update(purpose).digest();
  }
}

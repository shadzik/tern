import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { siteOf } from '../src/passkeys.js';
import { Challenges, PasskeyError, checkNewPasskey, checkPasskey } from '../src/webauthn.js';
import { Device, HAS_KEY, IS_COPIED, PRESENT, VERIFIED, cbor, type Twist } from './authenticator.js';

const MINUTE = 60_000;

afterEach(() => void vi.restoreAllMocks());

const SITE = { rpId: 'tern.example', origin: 'https://tern.example' };
const CREATE = { challenge: new Uint8Array(32).fill(7), rp: { id: SITE.rpId }, user: { id: new Uint8Array([1, 2]), name: 'x' }, pubKeyCredParams: [{ alg: -7 }, { alg: -257 }] };
const GET = { challenge: new Uint8Array(32).fill(8), rpId: SITE.rpId };
const isOurs = (options: { challenge: Uint8Array }) => (challenge: string) => challenge === Buffer.from(options.challenge).toString('base64url');
const buffers = <T extends object>(response: T) => Object.fromEntries(Object.entries(response).map(([k, v]) => [k, Buffer.from(v as ArrayBuffer)])) as Record<keyof T, Buffer>;
const reason = (f: () => unknown): string => {
  try {
    f();
  } catch (err) {
    if (err instanceof PasskeyError) return err.message;
    throw err;
  }
  return 'accepted';
};

describe('checking a passkey', () => {
  const make = (device: Device, twist: Twist = {}) => checkNewPasskey(buffers(device.create(CREATE, SITE.origin, twist).response), SITE, isOurs(CREATE));
  const use = (device: Device, known: { publicKey: string; counter: number }, twist: Twist = {}) => checkPasskey(buffers(device.get(GET, SITE.origin, twist).response), known, SITE, isOurs(GET));

  it('accepts honest ones of both kinds', () => {
    for (const alg of [-7, -257] as const) {
      const device = new Device({ alg });
      const made = make(device);
      expect([made.credentialId, made.counter, made.aaguid]).toEqual([device.held[0]!.id.toString('base64url'), 0, 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd']);
      expect(use(device, made)).toBe(0);
      expect(use(device, made)).toBe(0);
    }
  });

  const everywhere: Array<[string, Twist]> = [
    ['this is for something else', { client: { type: 'payment.get' } }],
    ['this comes from another website', { client: { origin: 'https://tern.example.evil.example' } }],
    ['this comes from another website', { client: { origin: 'http://tern.example' } }],
    ['this comes from another website', { client: { origin: 'https://tern.example:8443' } }],
    ['this comes from another website', { client: { origin: undefined } }],
    ['this comes from a frame in another website', { client: { crossOrigin: true } }],
    ['this comes from a frame in another website', { client: { topOrigin: 'https://evil.example' } }],
    ['the challenge is old, used or not ours', { client: { challenge: 'AAAA' } }],
    ['the challenge is old, used or not ours', { client: { challenge: undefined } }],
    ['the device meant another website', { rpId: 'evil.example' }],
    ['the device has not checked who is using it', { flags: PRESENT | HAS_KEY }],
    ['the device has not checked who is using it', { flags: VERIFIED | HAS_KEY }],
    ['the device contradicts itself', { flags: PRESENT | VERIFIED | IS_COPIED | HAS_KEY }],
    ['the device data is too short', { data: (d) => d.subarray(0, 36) }],
  ];

  it('refuses a new one if anything is not right', () => {
    const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
    const [x, y] = [Buffer.from(key.x!, 'base64url'), Buffer.from(key.y!, 'base64url')];
    const weak = Buffer.from(crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' }).n!, 'base64url');
    const cases: Array<[string, Twist]> = [
      ...everywhere,
      ['this is for something else', { client: { type: 'webauthn.get' } }],
      ['there is no key in the device data', { flags: PRESENT | VERIFIED }],
      ['there is no key in the device data', { data: (d) => d.subarray(0, 54) }],
      ['the ID of the passkey has an impossible length', { id: Buffer.alloc(0) }],
      ['the ID of the passkey has an impossible length', { id: Buffer.alloc(1024) }],
      ['the ID of the passkey has an impossible length', { data: (d) => d.subarray(0, 60) }],
      ['CBOR ends too early', { data: (d) => d.subarray(0, d.length - 1) }],
      ['the public key is of an unknown kind', { cose: new Map([[1, 1], [3, -8]]) }],
      ['the public key is of an unknown kind', { cose: new Map<number, number | Buffer>([[1, 2], [3, -35], [-1, 2], [-2, x], [-3, y]]) }],
      ['the public key is of an unknown kind', { cose: new Map<number, number | Buffer>([[1, 2], [3, -7], [-1, 8], [-2, x], [-3, y]]) }],
      ['the public key is incomplete', { cose: new Map<number, number | Buffer>([[1, 2], [3, -7], [-1, 1], [-2, x]]) }],
      ['the public key cannot be used', { cose: new Map<number, number | Buffer>([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, Buffer.alloc(32, 1)]]) }],
      ['the public key is too short', { cose: new Map<number, number | Buffer>([[1, 3], [3, -257], [-1, weak], [-2, Buffer.from([1, 0, 1])]]) }],
    ];
    for (const [why, twist] of cases) expect([why, reason(() => make(new Device(), twist)).split(':')[0]]).toEqual([why, why]);
    expect(make(new Device(), { id: Buffer.alloc(1023, 3) }).credentialId).toHaveLength(1364);
    expect(reason(() => checkNewPasskey({ clientDataJSON: Buffer.from('{'), attestationObject: Buffer.alloc(0) }, SITE, () => true))).toBe('the client data is not JSON');
    expect(reason(() => checkNewPasskey({ clientDataJSON: Buffer.from('null'), attestationObject: Buffer.alloc(0) }, SITE, () => true))).toBe('this is for something else');
  });

  it('refuses a sign-in if anything is not right', () => {
    const device = new Device();
    const made = make(device);
    const cases: Array<[string, Twist]> = [...everywhere, ['this is for something else', { client: { type: 'webauthn.create' } }]];
    for (const [why, twist] of cases) expect([why, reason(() => use(device, made, twist))]).toEqual([why, why]);
    const other = make(new Device());
    expect(reason(() => use(device, other))).toBe('the signature is wrong');
    const answer = buffers(device.get(GET, SITE.origin).response);
    for (const part of ['authenticatorData', 'signature', 'clientDataJSON'] as const) {
      const changed = Buffer.from(answer[part]);
      // In the client data, a space more: it says the same, but was not signed.
      const bad = { ...answer, [part]: part === 'clientDataJSON' ? Buffer.concat([changed, Buffer.from(' ')]) : (changed.writeUInt8(changed.at(-1)! ^ 1, changed.length - 1), changed) };
      expect([part, reason(() => checkPasskey(bad, made, SITE, isOurs(GET)))]).toEqual([part, 'the signature is wrong']);
    }
    expect(reason(() => checkPasskey({ ...answer, signature: Buffer.alloc(0) }, made, SITE, isOurs(GET)))).toBe('the signature is wrong');
  });

  it('notices a copy by the counter, if the device counts', () => {
    const device = new Device({ counts: true });
    const made = make(device);
    expect(made.counter).toBe(1);
    expect(use(device, made)).toBe(2);
    const later = { ...made, counter: 5 };
    for (const [counter, says] of [[6, 'accepted'], [5, 'the counter went back, so there may be a copy of this passkey'], [0, 'the counter went back, so there may be a copy of this passkey']] as const)
      expect([counter, reason(() => use(device, later, { counter }))]).toEqual([counter, says]);
  });

  it('does not trip over odd data from a device', () => {
    const attest = (attestationObject: Buffer) => reason(() => checkNewPasskey({ ...buffers(new Device().create(CREATE, SITE.origin).response), attestationObject }, SITE, isOurs(CREATE)));
    const cases: Array<[string, string]> = [
      ['', 'CBOR ends too early'],
      ['a1', 'CBOR ends too early'],
      ['01', 'the device data is missing'],
      ['a0', 'the device data is missing'],
      ['a168617574684461746101', 'the device data is missing'],
      ['bf', 'CBOR has a length of an unknown kind'],
      ['c0', 'CBOR has a value of an unknown kind'],
      ['f97e00', 'CBOR has a value of an unknown kind'],
      ['5bffffffffffffffff', 'CBOR has a number that is too large'],
      ['5b001fffffffffffff', 'CBOR ends too early'],
      ['9b001fffffffffffff', 'CBOR ends too early'],
      ['81'.repeat(5000), 'CBOR is nested too deeply'],
    ];
    for (const [hex, why] of cases) expect([hex.slice(0, 30), attest(Buffer.from(hex, 'hex'))]).toEqual([hex.slice(0, 30), why]);
    // A certificate of the manufacturer comes with lists, true, false and nothing in between. None of it matters.
    const data = (new Device().create(CREATE, SITE.origin).response.attestationObject);
    const rest = Buffer.from(data).subarray(Buffer.from(data).indexOf('authData') - 1);
    expect(attest(Buffer.concat([Buffer.from('a3', 'hex'), cbor('fmt'), Buffer.from('82f5f4', 'hex'), cbor('attStmt'), Buffer.from('f6', 'hex'), rest]))).toBe('accepted');
  });
});

describe('challenges', () => {
  it('work once, for a while, for their purpose and in this process', () => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const c = new Challenges();
    const one = c.issue('a', MINUTE);
    expect(one).toMatch(/^[\w-]{72}$/);
    expect(c.issue('a', MINUTE)).not.toBe(one);
    expect([c.use(one, 'b'), new Challenges().use(one, 'a'), c.use(`${one}A`, 'a'), c.use('', 'a')]).toEqual([false, false, false, false]);
    for (const at of [0, 25, 40, 71]) expect(c.use(`${one.slice(0, at)}${one[at] === 'A' ? 'B' : 'A'}${one.slice(at + 1)}`, 'a')).toBe(false);
    expect([c.use(one, 'a'), c.use(one, 'a')]).toEqual([true, false]);
    const [two, three] = [c.issue('a', MINUTE), c.issue('a', MINUTE)];
    now += MINUTE - 1;
    expect([c.use(two, 'a'), c.use(one, 'a')]).toEqual([true, false]);
    now += 1;
    expect([c.use(three, 'a'), c.use(two, 'a')]).toEqual([false, false]);
  });
});

it('offers passkeys where browsers allow them', () => {
  const cases: Array<[string, string | undefined]> = [
    ['https://ternai.app', 'ternai.app'], ['https://tern.example:8443', 'tern.example'], ['http://localhost:8787', 'localhost'], ['http://tern.localhost:8787', 'tern.localhost'],
    ['http://tern.example', undefined], ['http://127.0.0.1:8787', undefined], ['https://192.168.1.5', undefined], ['https://[::1]:8787', undefined], ['http://notlocalhost', undefined],
  ];
  for (const [publicBaseUrl, rpId] of cases) expect([publicBaseUrl, siteOf({ publicBaseUrl })]).toEqual([publicBaseUrl, rpId ? { rpId, origin: publicBaseUrl } : undefined]);
});

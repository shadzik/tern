/** A device with passkeys, and a browser that is just good enough for the script on Tern's pages. */
import crypto from 'node:crypto';
import vm from 'node:vm';

// ---------- The device ----------

type Cbor = number | string | Buffer | Map<number | string, Cbor>;
export function cbor(v: Cbor): Buffer {
  const head = (kind: number, n: number) => {
    if (n < 24) return Buffer.from([(kind << 5) | n]);
    if (n < 256) return Buffer.from([(kind << 5) | 24, n]);
    return Buffer.from([(kind << 5) | 25, n >> 8, n & 255]);
  };
  if (typeof v === 'number') return v < 0 ? head(1, -1 - v) : head(0, v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export const [PRESENT, VERIFIED, CAN_BE_COPIED, IS_COPIED, HAS_KEY] = [1, 4, 8, 16, 64];

/** What a test changes about an honest answer. */
export interface Twist {
  client?: Record<string, unknown>;
  rpId?: string;
  flags?: number;
  counter?: number;
  id?: Buffer;
  /** The public key as COSE. */
  cose?: Map<number, Cbor>;
  /** Changes the finished device data. */
  data?: (data: Buffer) => Buffer;
}

export interface Held {
  id: Buffer;
  userHandle: Buffer;
  rpId: string;
  key: crypto.KeyObject;
}
type Options = { challenge: Uint8Array; rpId?: string; rp?: { id: string }; user?: { id: Uint8Array; name: string }; pubKeyCredParams?: Array<{ alg: number }>; excludeCredentials?: Array<{ id: Uint8Array }> };

const APPLE = 'fbfc3007154e4ecc8c0b6e020557d7bd';
const NONE = '00'.repeat(16);
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const no = (name: string) => Object.assign(new Error(name), { name });
/** Browsers give these, and Node's own Buffers are often a part of a larger one. */
const own = (b: Buffer): ArrayBuffer => new Uint8Array(b).buffer;

/** Holds passkeys. If it counts, it has a counter for how often they were used; those that are kept in sync don't. */
export class Device {
  readonly held: Held[] = [];
  private counter = 0;
  constructor(private readonly o: { alg?: -7 | -257; counts?: boolean; aaguid?: string } = {}) {}

  private data(rpId: string, twist: Twist, extra = Buffer.alloc(0)): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(twist.counter ?? (this.o.counts ? ++this.counter : 0));
    const flags = twist.flags ?? PRESENT | VERIFIED | (this.o.counts ? 0 : CAN_BE_COPIED | IS_COPIED) | (extra.length ? HAS_KEY : 0);
    const data = Buffer.concat([crypto.createHash('sha256').update(twist.rpId ?? rpId).digest(), Buffer.from([flags]), counter, extra]);
    return twist.data?.(data) ?? data;
  }
  private client(type: string, options: Options, origin: string, twist: Twist): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge: b64(options.challenge), origin, crossOrigin: false, ...twist.client }));
  }

  create(options: Options, origin: string, twist: Twist = {}) {
    const rpId = options.rp!.id;
    if (this.held.some((h) => options.excludeCredentials?.some((c) => h.id.equals(c.id)))) throw no('InvalidStateError');
    const alg = this.o.alg ?? -7;
    if (!options.pubKeyCredParams!.some((p) => p.alg === alg)) throw no('NotSupportedError');
    const { publicKey, privateKey } = alg === -7 ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    const n = (s: string | undefined) => Buffer.from(s!, 'base64url');
    const cose: Map<number, Cbor> = alg === -7 ? new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, n(jwk.x)], [-3, n(jwk.y)]]) : new Map<number, Cbor>([[1, 3], [3, -257], [-1, n(jwk.n)], [-2, n(jwk.e)]]);
    const id = twist.id ?? crypto.randomBytes(20);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(id.length);
    const extra = Buffer.concat([Buffer.from(this.o.aaguid ?? (this.o.counts ? NONE : APPLE), 'hex'), length, id, cbor(twist.cose ?? cose)]);
    this.held.push({ id, userHandle: Buffer.from(options.user!.id), rpId, key: privateKey });
    const attestationObject = cbor(new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.data(rpId, twist, extra)]]));
    return { id: b64(id), response: { clientDataJSON: own(this.client('webauthn.create', options, origin, twist)), attestationObject: own(attestationObject) } };
  }

  get(options: Options, origin: string, twist: Twist = {}, held = this.held.findLast((h) => h.rpId === options.rpId)) {
    if (!held) throw no('NotAllowedError');
    const clientDataJSON = this.client('webauthn.get', options, origin, twist);
    const authenticatorData = this.data(options.rpId!, twist);
    const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, crypto.createHash('sha256').update(clientDataJSON).digest()]), held.key);
    return { id: b64(held.id), response: { clientDataJSON: own(clientDataJSON), authenticatorData: own(authenticatorData), signature: own(signature), userHandle: own(held.userHandle) } };
  }
}

// ---------- The browser ----------

const plain = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attribute = (tag: string, name: string) => plain(new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? '');

/** The form that the script fills in, read from a page. */
export function passkeyForm(page: string) {
  const found = /<form [^>]*data-passkey[^]*?<\/form>/.exec(page)?.[0];
  if (!found) return undefined;
  const tags = [...found.matchAll(/<[a-z][^>]*>/g)].map((m) => m[0]);
  const fields = Object.fromEntries(tags.filter((t) => t.startsWith('<input')).map((t) => [attribute(t, 'name'), attribute(t, 'value')]));
  return { action: attribute(tags[0]!, 'action'), kind: attribute(tags[0]!, 'data-passkey'), options: JSON.parse(attribute(tags[0]!, 'data-options')), fields, tags };
}

/** Options as the script hands them to the browser: bytes where the page has text. */
export const inBytes = (options: any): Options => {
  const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
  return {
    ...options,
    challenge: bytes(options.challenge),
    ...(options.user ? { user: { ...options.user, id: bytes(options.user.id) } } : {}),
    ...(options.excludeCredentials ? { excludeCredentials: options.excludeCredentials.map((c: { id: string }) => ({ ...c, id: bytes(c.id) })) } : {}),
  };
};
/** What the script puts into the form. */
export const inText = (answer: { id: string; response: Record<string, ArrayBuffer> }): string =>
  JSON.stringify({ id: answer.id, ...Object.fromEntries(Object.entries(answer.response).map(([k, v]) => [k, b64(new Uint8Array(v))])) });

interface Asked {
  publicKey: any;
  signal?: AbortSignal;
  mediation?: string;
}

/** Runs the script of a page. `create` and `get` are what the browser's own dialogs do. */
export function runScript(
  script: string,
  page: string,
  o: { create?: (asked: Asked) => unknown; get?: (asked: Asked) => unknown; supported?: boolean; offers?: boolean; fetch?: (path: string) => unknown },
) {
  const { fields, tags, kind, options, action } = passkeyForm(page)!;
  const element = (tag: string) => ({ hidden: / hidden[ >]/.test(tag), disabled: false, dataset: { say: attribute(tag, 'data-say') } as Record<string, string>, href: attribute(tag, 'href') });
  const lines = tags.filter((t) => t.includes('data-say=')).map(element);
  const button = element(tags.find((t) => t.startsWith('<button'))!);
  const back = element(tags.find((t) => t.startsWith('<a ')) ?? '<a >');
  const inputs = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { value }]));
  const heard = new Map<string, Array<(event: any) => unknown>>();
  const listen = (where: string) => (what: string, then: (event: any) => unknown) => void heard.set(`${where} ${what}`, [...(heard.get(`${where} ${what}`) ?? []), then]);
  const sent: Array<Record<string, string>> = [];
  const visited: string[] = [];
  const timers: Array<() => unknown> = [];
  const form = {
    ...element(tags[0]!),
    dataset: { passkey: kind, options: JSON.stringify(options) },
    elements: { namedItem: (name: string) => inputs[name] },
    querySelector: (what: string) => (what === 'button' ? button : back),
    querySelectorAll: () => lines,
    addEventListener: listen('form'),
    submit: () => void sent.push(Object.fromEntries(Object.entries(inputs).map(([name, { value }]) => [name, value]))),
  };
  const clock = { now: Date.now() };
  const document = { hidden: false, querySelector: () => form, addEventListener: listen('document') };
  // Safari has been seen to answer no and to offer passkeys in the field anyway.
  const PublicKeyCredential = o.offers ? { isConditionalMediationAvailable: async () => false } : {};
  const world: Record<string, unknown> = {
    document, atob, btoa, Uint8Array, AbortController, addEventListener: listen('window'),
    Date: { now: () => clock.now },
    navigator: { credentials: { create: async (asked: Asked) => o.create!(asked), get: async (asked: Asked) => o.get!(asked) } },
    location: { replace: (to: string) => void visited.push(to) },
    fetch: async (path: string) => o.fetch!(path),
    setInterval: (then: () => unknown) => void timers.push(then),
    ...(o.supported === false ? {} : { PublicKeyCredential }),
  };
  world['window'] = world;
  vm.runInNewContext(script, world);
  const fire = async (what: string, event: object = {}) => {
    for (const then of heard.get(what) ?? []) await then({ preventDefault() {}, ...event });
    await settle();
  };
  return {
    form, button, sent, visited, clock, document, action,
    press: () => fire('form submit'),
    comeBack: () => fire('window pageshow', { persisted: true }),
    tick: async () => {
      for (const then of timers) then();
      await settle();
    },
    said: () => lines.filter((l) => !l.hidden).map((l) => l.dataset['say']),
  };
}
export const settle = () => new Promise((r) => setTimeout(r, 5));
/** Waits for something that takes a request, up to three seconds. The clock of the tests may stand still. */
export async function soon(isSo: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (isSo()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('It did not happen');
}

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const MAX_REDIRECTS = 5;
/** No answer of a website's API comes near this. */
const MAX_ANSWER = 20 * 1024 * 1024;

/** Addresses that don't belong to the public internet: a URL given by a user must never reach this machine or its network. */
const notPublic = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  notPublic.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 96],
  ['64:ff9b::', 96], // NAT64 and 6to4 can wrap a private IPv4 address
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  notPublic.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(ip: string): boolean {
  const version = net.isIP(ip);
  return version !== 0 && !notPublic.check(ip, version === 6 ? 'ipv6' : 'ipv4');
}

export interface DownloadOptions {
  maxBytes: number;
  timeoutMs?: number;
  /** Tests only: allow plain http and addresses on this machine. */
  allowPrivate?: boolean;
  /** The kinds of file to ask for. Default: images. */
  accept?: string;
}

/** Runs as part of connecting, so the address that was checked is the address that is used. */
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, options, (err, address, family) => {
    const found = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!err && !found.every(isPublicAddress)) err = new Error('the host is not on the public internet');
    callback(err, address, family);
  });
};

async function requestOnce(url: URL, o: DownloadOptions, signal: AbortSignal): Promise<{ redirect: string } | { body: Buffer }> {
  if (url.protocol !== 'https:' && !(o.allowPrivate && url.protocol === 'http:')) throw new Error('only https:// addresses are allowed');
  // An IP address in the URL is used without a lookup, so it has to be checked here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!o.allowPrivate && net.isIP(host) && !isPublicAddress(host)) throw new Error('the host is not on the public internet');

  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const get = url.protocol === 'http:' ? http.get : https.get;
    get(
      url,
      {
        signal,
        agent: false,
        headers: { accept: o.accept ?? 'image/*', 'accept-encoding': 'identity', 'user-agent': o.accept ? 'page-reader' : 'image-fetcher' },
        ...(o.allowPrivate ? {} : { lookup: publicLookup }),
      },
      resolve,
    ).on('error', reject);
  });
  try {
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) return { redirect: res.headers.location };
    if (status !== 200) throw new Error(`the server answered HTTP ${status}`);
    const tooLarge = `the file is larger than ${o.maxBytes} bytes`;
    if (Number(res.headers['content-length'] ?? 0) > o.maxBytes) throw new Error(tooLarge);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
      size += (chunk as Buffer).length;
      if (size > o.maxBytes) throw new Error(tooLarge);
      chunks.push(chunk as Buffer);
    }
    return { body: Buffer.concat(chunks) };
  } finally {
    res.destroy();
  }
}

/** Downloads a file from a public https address, following redirects. Every hop is checked. */
export async function downloadPublicFile(url: string, o: DownloadOptions): Promise<Buffer> {
  const timeoutMs = o.timeoutMs ?? 30_000;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const r = await requestOnce(current, o, signal);
      if ('body' in r) return r.body;
      current = new URL(r.redirect, current);
    }
    throw new Error('too many redirects');
  } catch (err) {
    if (signal.aborted) throw new Error(`no complete answer within ${Math.round(timeoutMs / 1000)} s`);
    throw err;
  }
}

/** `fetch` for addresses that a user typed in: https only, and never to this machine or its network. Redirects are not followed. */
export const publicFetch = (async (input: string, init: RequestInit = {}): Promise<Response> => {
  const url = new URL(input);
  if (url.protocol !== 'https:') throw new Error('only https:// addresses are allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw new Error('the host is not on the public internet');
  const body = typeof init.body === 'string' ? Buffer.from(init.body) : init.body ? Buffer.from(init.body as Uint8Array) : undefined;
  const headers = { 'accept-encoding': 'identity', ...(init.headers as Record<string, string>), ...(body ? { 'content-length': String(body.length) } : {}) };
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = https.request(url, { method: init.method ?? 'GET', headers, signal: init.signal ?? undefined, agent: false, lookup: publicLookup }, resolve);
    req.on('error', reject);
    req.end(body);
  });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res) {
      size += (chunk as Buffer).length;
      if (size > MAX_ANSWER) throw new Error(`the answer is larger than ${MAX_ANSWER} bytes`);
      chunks.push(chunk as Buffer);
    }
  } finally {
    res.destroy();
  }
  const status = res.statusCode ?? 502;
  const answer = new Headers();
  for (const [k, v] of Object.entries(res.headers)) for (const one of [v].flat()) if (one !== undefined) answer.append(k, one);
  // A Response with one of these must not have a body.
  return new Response([204, 205, 304].includes(status) ? null : new Uint8Array(Buffer.concat(chunks)), { status, headers: answer });
}) as typeof fetch;

import fsp from 'node:fs/promises';
import type { AppContext } from '../context.js';
import { fileUsed } from '../media/library.js';
import { MediaError, type MediaRecord } from '../media/store.js';
import { MetaApiError } from '../meta/graph.js';
import { PublishError } from '../meta/publish.js';
import { ApiError } from './http.js';

/** A file for a network or a service, which may still fetch it later. */
export function readyMedia(ctx: AppContext, workspaceId: string, id: string): MediaRecord {
  const rec = ctx.media.get(workspaceId, id);
  if (!rec || rec.status !== 'ready') throw new MediaError('media_not_ready', `Media ${id} is not ready.`);
  fileUsed(ctx.db, id);
  return rec;
}

/** The call that makes a post public. When its outcome is unknown, nothing may repeat it: a person has to look first. */
export async function goPublic<T>(label: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if ((err instanceof MetaApiError || err instanceof ApiError) && err.uncertain) throw uncertain(label, err.message);
    throw err;
  }
}

export function uncertain(label: string, why: string): PublishError {
  return new PublishError(
    'publish_uncertain',
    `The publish request did not complete (${why.replace(/\.$/, '')}). The post may be on ${label} all the same: check there before trying again so nothing is posted twice.`,
  );
}

/** Errors about media that a network took but can't use. Worded alike, so the web app can translate them. */
export const mediaRefused = (label: string, kind: string, why: string, advice = '', detail: Record<string, unknown> = {}): PublishError =>
  new PublishError('container_error', `${label} could not process the ${kind} (${why.replace(/\.$/, '')}).${advice && ` ${advice}`}`, detail);

export const stillProcessing = (ctx: AppContext, label: string, kind: string): PublishError =>
  new PublishError('container_timeout', `${label} was still processing the ${kind} after ${ctx.cfg.containerTimeoutSeconds} s. Nothing was published.`);

/** An upload address from a network's answer. Files, and sometimes the token, only go to the network's own servers. */
export function uploadAddress(label: string, domain: 'linkedin.com' | 'googleapis.com' | 'tiktokapis.com', value: unknown): string {
  if (typeof value === 'string' && URL.canParse(value)) {
    const { protocol, hostname } = new URL(value);
    if (protocol === 'https:' && (hostname === domain || hostname.endsWith(`.${domain}`))) return value;
  }
  throw new PublishError('container_error', `${label} gave no usable upload address. Nothing was published.`);
}

/** Asks again and again until `check` returns a value. False when the time for processing media is up. */
export async function poll<T>(ctx: AppContext, check: () => Promise<T | undefined>): Promise<T | false> {
  const { containerPollMs, containerTimeoutSeconds } = ctx.cfg;
  const deadline = Date.now() + containerTimeoutSeconds * 1000;
  for (let delay = containerPollMs; ; delay = Math.min(delay * 2, containerPollMs * 6)) {
    const answer = await check();
    if (answer !== undefined) return answer;
    if (Date.now() + delay > deadline) return false;
    await new Promise((r) => setTimeout(r, delay));
  }
}

/** A passing problem while waiting means "not known yet"; anything else ends the waiting. */
export const isPassing = (err: unknown): boolean => err instanceof ApiError && (err.kind === 'transient' || err.kind === 'rate_limit');

/** Reads a part of a library file, so a long video never sits in memory as a whole. */
export async function readPart(ctx: AppContext, rec: MediaRecord, start: number, size: number): Promise<Uint8Array> {
  const file = await fsp.open(ctx.media.filePath(rec));
  try {
    const part = Buffer.alloc(size);
    let have = 0;
    while (have < size) {
      const { bytesRead } = await file.read(part, have, size - have, start + have);
      if (bytesRead === 0) throw new MediaError('media_damaged', `Media ${rec.id} is shorter than expected.`);
      have += bytesRead;
    }
    return part;
  } finally {
    await file.close();
  }
}

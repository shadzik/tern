import { setTimeout as pause } from 'node:timers/promises';
import type { AppContext } from '../context.js';
import { getWorkspace } from '../repo.js';
import { fileUsed } from './library.js';
import { MediaError } from './store.js';

const API = 'https://api.openai.com/v1/images';

/**
 * Width and height by the shape that was asked for. Every network takes these as they are, and the library keeps them
 * unchanged. OpenAI wants both sides to be multiples of 16.
 */
export const SHAPES = { square: '1088x1088', portrait: '1088x1360', story: '1152x2048', landscape: '1280x720' } as const;
export type Shape = keyof typeof SHAPES;

export const MAX_REFERENCES = 4;
/** Pictures that a workspace can have made at the same time. */
const MAX_RUNNING = 3;
/** OpenAI speaks of up to two minutes. */
const TIMEOUT_MS = 240_000;
const TRIES = 3;

/** OpenAI's words for "there is no money left", which look like "too many requests" at first sight. */
const NO_MONEY = new Set([
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded',
]);

/** What OpenAI charges for, in its own unit. */
export interface ImageTokens {
  text: number;
  /** The pictures that were sent along. */
  image: number;
  output: number;
}

export interface ImageRequest {
  workspaceId: string;
  userId: string;
  prompt: string;
  shape: Shape;
  /** Pictures from the library to change or to go by. */
  references: readonly string[];
}

interface Job extends ImageRequest {
  mediaId: string;
}

/** A passing problem. `after`: how long OpenAI wants to be left alone, in seconds. */
class Busy extends Error {
  constructor(readonly after: number | undefined) {
    super('busy');
  }
}

/** Has pictures made by OpenAI and puts them into the media library. */
export class ImageMaker {
  /** By media id. What is in here has not been paid for yet. */
  private readonly unpaid = new Map<string, string>();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly stopping = new AbortController();

  constructor(
    private readonly ctx: AppContext,
    private readonly settings: { key: string; model: string; quality: string },
  ) {}

  /**
   * Starts a picture. The library has a place for it from now on. `done` never fails: it says what went wrong, if anything.
   * Everything up to there happens at once, so that two calls at the same time can't both take the last picture of a limit.
   */
  start(o: ImageRequest): { mediaId: string; done: Promise<MediaError | undefined> } {
    const { media, extensions } = this.ctx;
    if (this.stopping.signal.aborted) throw new MediaError('interrupted', 'The server is being restarted. Try again in a minute.');
    const running = [...this.unpaid.values()].filter((id) => id === o.workspaceId).length;
    if (running >= MAX_RUNNING) {
      throw new MediaError('too_many_images', `${running} pictures are being made for this workspace at the moment. Wait until one of them is done.`);
    }
    extensions.beforeImage({ workspaceId: o.workspaceId, userId: o.userId, running });
    const mediaId = media.reserveImage({ ...o, filename: nameFor(o.prompt), model: this.settings.model });
    this.unpaid.set(mediaId, o.workspaceId);
    const done = this.make({ ...o, mediaId }).finally(() => {
      this.unpaid.delete(mediaId);
      this.jobs.delete(done);
    });
    this.jobs.add(done);
    return { mediaId, done };
  }

  /** Gives up what is not finished, before the database closes. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.jobs);
  }

  private async make(job: Job): Promise<MediaError | undefined> {
    const { ctx } = this;
    try {
      const { bytes, tokens } = await this.ask(job);
      // It is paid for now, no matter what happens to it here.
      this.unpaid.delete(job.mediaId);
      if (getWorkspace(ctx.db, job.workspaceId)) {
        ctx.extensions.charge({ network: 'openai', what: 'image', count: 1, workspaceId: job.workspaceId, model: this.settings.model, tokens });
      }
      await ctx.media.saveImage(job.workspaceId, job.mediaId, bytes);
      ctx.db.audit(job.workspaceId, job.userId, 'media.create_image', { mediaId: job.mediaId, model: this.settings.model });
      return undefined;
    } catch (err) {
      let problem: MediaError;
      if (this.stopping.signal.aborted) problem = new MediaError('interrupted', INTERRUPTED);
      else if (err instanceof MediaError) problem = err;
      else {
        ctx.log.error('picture not made', { workspaceId: job.workspaceId, err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
        problem = new MediaError('image_failed', 'The picture could not be made because of a mistake on this server.');
      }
      await ctx.media.giveUpImage(job.mediaId, problem.message).catch((e) => ctx.log.error('picture not given up', { mediaId: job.mediaId, err: String(e) }));
      return problem;
    }
  }

  private async ask(job: Job): Promise<{ bytes: Buffer; tokens: ImageTokens }> {
    const { ctx, settings } = this;
    const images = await Promise.all(
      job.references.map(async (id) => {
        const rec = ctx.media.get(job.workspaceId, id);
        if (rec?.status !== 'ready') throw new MediaError('media_not_found', `The picture ${id} is not in the library any more.`);
        fileUsed(ctx.db, id);
        return { image_url: `data:image/jpeg;base64,${(await ctx.media.smaller(rec, 1536)).toString('base64')}` };
      }),
    );
    const request = {
      model: settings.model,
      prompt: job.prompt,
      size: SHAPES[job.shape],
      quality: settings.quality,
      output_format: 'jpeg',
      output_compression: 90,
      // Tells OpenAI which requests are from the same person, but not from whom.
      safety_identifier: ctx.keys.sign(ctx.keys.imageUserKey, job.userId),
      ...(images.length > 0 ? { images } : {}),
    };
    for (let n = 1; ; n++) {
      try {
        return await this.send(images.length > 0 ? 'edits' : 'generations', request);
      } catch (err) {
        if (!(err instanceof Busy)) throw err;
        const seconds = err.after ?? 4 * n;
        if (n === TRIES || seconds > 30) throw new MediaError('images_busy', 'OpenAI has too much to do at the moment. Try again in a few minutes.');
        await pause(seconds * 1000, undefined, { signal: this.stopping.signal });
      }
    }
  }

  private async send(what: 'generations' | 'edits', request: unknown): Promise<{ bytes: Buffer; tokens: ImageTokens }> {
    let res: Response;
    let body: any;
    try {
      res = await this.ctx.fetch(`${API}/${what}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.settings.key}`, 'content-type': 'application/json' },
        body: JSON.stringify(request),
        redirect: 'manual',
        signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    } catch (err) {
      if (this.stopping.signal.aborted) throw err;
      // Not tried again: the picture may have been made, and paid for, without the answer getting here.
      this.ctx.log.warn('no answer from OpenAI', { err: String(err) });
      throw new MediaError('images_busy', 'OpenAI did not answer in time. Try again in a few minutes.');
    }
    if (!res.ok) throw this.refusal(res, body?.error);
    const data: unknown = body?.data?.[0]?.b64_json;
    if (typeof data !== 'string' || data === '') {
      this.ctx.log.error('OpenAI sent no picture', { status: res.status });
      throw new MediaError('image_failed', 'OpenAI answered without a picture. Try again in a few minutes.');
    }
    const { usage } = body;
    const inputs = usage?.input_tokens_details;
    const tokens = { text: whole(inputs?.text_tokens), image: whole(inputs?.image_tokens), output: whole(usage?.output_tokens) };
    return { bytes: Buffer.from(data, 'base64'), tokens };
  }

  private refusal(res: Response, error: any): Error {
    const { status } = res;
    const code = String(error?.code ?? '');
    const type = String(error?.type ?? '');
    // OpenAI repeats a part of a wrong key in its message.
    const message = typeof error?.message === 'string' ? error.message.replace(/sk-\S+/g, 'sk-…').slice(0, 500) : '';
    if (code === 'moderation_blocked') {
      const about = Array.isArray(error.moderation_details?.categories) ? error.moderation_details.categories.filter((c: unknown) => typeof c === 'string').join(', ') : '';
      return new MediaError('image_refused', `OpenAI's safety rules do not allow this picture${about ? ` (${about})` : ''}. Describe a different one; the same description will be refused again.`);
    }
    const noMoney = NO_MONEY.has(code) || NO_MONEY.has(type);
    if (!noMoney && (status === 429 || status >= 500)) {
      const after = Number(res.headers.get('retry-after'));
      return new Busy(after > 0 ? after : undefined);
    }
    if (noMoney || status === 401 || status === 403 || status === 404) {
      this.ctx.log.error('OpenAI makes no pictures for this server', { status, code: code || type, message });
      return new MediaError('images_unavailable', 'No pictures can be made at the moment, because OpenAI refuses this server. Trying again does not help: whoever runs the server has to look at its OpenAI account.');
    }
    return new MediaError('image_refused', `OpenAI did not accept this${message ? `: ${message}` : ''}`);
  }
}

export const INTERRUPTED = 'The server was restarted while this picture was being made. Start it again.';

const whole = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

/** A name that says what is on the picture, from the first words of its description. */
function nameFor(prompt: string): string {
  const words = prompt.toLowerCase().match(/[\p{Script=Latin}\p{N}]+/gu) ?? [];
  return `ai-${words.slice(0, 6).join('-').slice(0, 60) || 'picture'}.jpg`;
}

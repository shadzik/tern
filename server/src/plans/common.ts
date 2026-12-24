import type { AppContext } from '../context.js';
import { videoFacts } from '../media/mp4.js';
import type { MediaRecord } from '../media/store.js';

export class PlanError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PlanError';
  }
}

/** A finished library item of the right kind. `role` names the step, and the slide, in the error. */
export function requireReadyMedia(
  ctx: AppContext,
  workspaceId: string,
  id: string,
  kind: 'image' | 'video' | 'any',
  role: string,
): MediaRecord {
  const rec = ctx.media.get(workspaceId, id);
  if (!rec) throw new PlanError('media_not_found', `${role}: media ${id} is not in this workspace's library.`);
  if (rec.status !== 'ready') {
    throw new PlanError('media_not_ready', `${role}: media ${id} is ${rec.status}; finish the upload with media_complete first.`);
  }
  if (kind !== 'any' && rec.kind !== kind) {
    throw new PlanError('wrong_media_kind', `${role}: media ${id} is ${rec.kind === 'image' ? 'an image' : 'a video'}; a${kind === 'image' ? 'n image' : ' video'} is required.`);
  }
  return rec;
}

/** Whether Tern had this file made by an AI. */
export const isAiMade = (ctx: AppContext, workspaceId: string, id: string | undefined): boolean => Boolean(id && ctx.media.get(workspaceId, id)?.aiModel);

/** For networks with a label for what an AI made. Tern knows its own pictures, so it sets the label unless somebody decided about it. */
export function withAiLabel<T extends { madeWithAi?: boolean; mediaId?: string; mediaIds?: string[] }>(ctx: AppContext, workspaceId: string, args: T): T {
  const labeled = args.madeWithAi === undefined && [args.mediaId, ...(args.mediaIds ?? [])].some((id) => isAiMade(ctx, workspaceId, id));
  return labeled ? { ...args, madeWithAi: true } : args;
}

/** Both Instagram and Facebook take stories of 3 to 60 seconds. A file that doesn't tell its length is left to them. */
export function checkStoryLength(ctx: AppContext, rec: MediaRecord, label: string, role: string): void {
  const seconds = rec.kind === 'video' ? videoFacts(ctx.media.filePath(rec))?.seconds : undefined;
  // Programs for cutting videos often add a few frames, so be a little generous.
  if (seconds !== undefined && (seconds < 2.9 || seconds > 60.5)) {
    throw new PlanError('wrong_length', `${role}: the video is ${Math.round(seconds * 10) / 10} s long; ${label} takes stories of 3 to 60 s.`);
  }
}

/** What to tell the user about stories that will not fill the screen: only 9:16 does. */
export function storyShapeNote(ctx: AppContext, workspaceId: string, steps: Array<{ id: string; op: string; args: unknown }>): string | undefined {
  const odd = steps.flatMap((s) => {
    if (s.op !== 'ig_publish_story' && s.op !== 'page_publish_story') return [];
    const rec = ctx.media.get(workspaceId, (s.args as { mediaId: string }).mediaId);
    const { width, height } = (rec?.kind === 'video' ? videoFacts(ctx.media.filePath(rec)) : rec) ?? { width: null, height: null };
    if (!width || !height || Math.abs(width / height / (9 / 16) - 1) < 0.03) return [];
    return [`${s.id} is ${width}x${height}`];
  });
  return odd.length > 0 ? `A story only fills the screen at 9:16 (1080x1920); the network crops anything else or leaves empty space around it. ${odd.join(', ')}.` : undefined;
}

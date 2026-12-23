import type { AppContext } from '../context.js';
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

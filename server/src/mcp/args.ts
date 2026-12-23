import { z } from 'zod';

/** Arguments and labels that the tools of all networks and services share. */

export const workspaceIdArg = z.string().optional().describe('Workspace id from tern_list_workspaces. Defaults to the workspace chosen at sign-in.');
export const confirmArg = z
  .boolean()
  .optional()
  .describe('Must be true. Pass it only after the user approved this exact action in the conversation.');
export const dateArg = (what: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, `${what} must be YYYY-MM-DD`);
export const rowLimitArg = (max: number, standard: number) =>
  z.number().int().min(1).max(max).optional().describe(`Default ${standard}, max ${max}.`);

export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
/** Takes something away for good, or changes something that is live. */
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;
export const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

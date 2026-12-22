import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ConnectionError, type AppContext } from '../context.js';
import { MediaError } from '../media/store.js';
import { MetaApiError } from '../meta/graph.js';
import { PublishError } from '../meta/publish.js';
import { PlanError } from '../plans/service.js';

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface Caller {
  userId: string;
  /** Workspace chosen on the consent screen; tools default to it. */
  workspaceId: string;
  /** False: only that workspace may be used. True: the user also allowed all their other workspaces. */
  allWorkspaces: boolean;
  clientId: string;
}

export function ok(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...data }) }] };
}

export function fail(code: string, message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: code, message, ...extra }) }] };
}

function metaHint(err: MetaApiError): string | undefined {
  if (err.isAuthError) return 'The Meta token stopped working. Ask the workspace owner to reconnect with tern_connect_link.';
  if (err.isRateLimit) return 'Meta rate limit reached. Wait before calling again; do not retry in a loop.';
  if (err.isPermissionError) return 'The connection lacks a permission for this call. Reconnect and keep every permission switched on.';
  if (err.uncertain) {
    return 'The request may have gone through although no usable reply arrived. Check first (for a comment reply, look at its replies with meta_ig_list_comments) and repeat it only if it did not, so nothing is posted twice.';
  }
  if (err.code === 100) return 'Meta rejected a parameter (unsupported metric, field or id for this account or media type).';
  return undefined;
}

export function connectLink(ctx: AppContext, workspaceId: string): string {
  return `${ctx.cfg.publicBaseUrl}/app/w/${workspaceId}/connect/instagram`;
}

/** Runs a tool body and turns every known error into a structured `{ ok: false, error, message }` result. */
export async function run(
  ctx: AppContext,
  toolName: string,
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ToolError) return fail(err.code, err.message, err.extra);
    if (err instanceof PlanError) return fail(err.code, err.message, err.detail);
    if (err instanceof MediaError) return fail(err.code, err.message);
    if (err instanceof PublishError) return fail(err.code, err.message, err.detail);
    if (err instanceof ConnectionError) {
      return fail(err.code, err.message, { connectLink: connectLink(ctx, err.workspaceId) });
    }
    if (err instanceof MetaApiError) {
      const hint = metaHint(err);
      return fail('meta_api_error', err.userMessage ?? err.message, {
        ...(err.uncertain ? { uncertain: true } : {}),
        meta: { code: err.code, subcode: err.subcode, type: err.type, fbtraceId: err.fbtraceId },
        ...(hint ? { hint } : {}),
      });
    }
    if (err instanceof RangeError) return fail('invalid_argument', err.message);
    ctx.log.error('tool crashed', { tool: toolName, err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    return fail('internal_error', 'The server hit an unexpected error. Before retrying anything that publishes, check tern_schedule_list (status "past") so nothing is posted twice.');
  }
}

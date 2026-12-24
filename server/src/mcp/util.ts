import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ConnectionError, type AppContext } from '../context.js';
import { MediaError } from '../media/store.js';
import { MetaApiError } from '../meta/graph.js';
import { PublishError } from '../meta/publish.js';
import { ApiError, type ApiId } from '../networks/http.js';
import { LABELS, SOURCES, type ProviderId } from '../networks/types.js';
import { PlanError } from '../plans/common.js';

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

/** What a promise says, or 'timeout' if that takes longer. */
export async function inTime<T>(work: Promise<T>, seconds: number): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), seconds * 1000);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function ok(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...data }) }] };
}

export function fail(code: string, message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: code, message, ...extra }) }] };
}

const UNCERTAIN =
  'The request may have gone through although no usable reply arrived. Check first (for a comment reply, list the comments again) and repeat it only if it did not, so nothing is posted twice.';

/** Error codes such as linkedin_api_403 or ga4_api_429, which the skills look for. */
const apiName = (id: ApiId): string => (id === 'meta_pages' ? 'facebook' : id === 'linkedin_pages' || id === 'linkedin_profile' ? 'linkedin' : id);

function metaHint(err: MetaApiError): string | undefined {
  if (err.isAuthError) return 'The Meta token stopped working. Ask the workspace owner to reconnect with tern_connect_link.';
  if (err.isRateLimit) return 'Meta rate limit reached. Wait before calling again; do not retry in a loop.';
  if (err.isPermissionError) return 'The connection lacks a permission for this call. Reconnect and keep every permission switched on.';
  if (err.uncertain) return UNCERTAIN;
  if (err.code === 100) return 'Meta rejected a parameter (unsupported metric, field or id for this account or media type).';
  return undefined;
}

export function connectLink(ctx: AppContext, workspaceId: string, network: ProviderId = 'meta_ig'): string {
  return `${ctx.cfg.publicBaseUrl}/app/w/${workspaceId}/connect/${SOURCES[network]}`;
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
      return fail(err.code, err.message, { connectLink: connectLink(ctx, err.workspaceId, err.network) });
    }
    if (err instanceof MetaApiError) {
      const hint = metaHint(err);
      return fail('meta_api_error', err.userMessage ?? err.message, {
        ...(err.uncertain ? { uncertain: true } : {}),
        meta: { code: err.code, subcode: err.subcode, type: err.type, fbtraceId: err.fbtraceId },
        ...(hint ? { hint } : {}),
      });
    }
    if (err instanceof ApiError) {
      const hint = err.uncertain ? UNCERTAIN : err.hint;
      return fail(`${apiName(err.network)}_api_${err.httpStatus || 'error'}`, err.message, {
        network: LABELS[err.network],
        ...(err.uncertain ? { uncertain: true } : {}),
        ...(err.code ? { code: err.code } : {}),
        ...(hint ? { hint } : {}),
      });
    }
    if (err instanceof RangeError) return fail('invalid_argument', err.message);
    ctx.log.error('tool crashed', { tool: toolName, err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    return fail('internal_error', 'The server hit an unexpected error. Before retrying anything that publishes, check tern_schedule_list (status "past") so nothing is posted twice.');
  }
}

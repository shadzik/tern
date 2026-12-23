import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { resolveChannel } from '../networks/ops.js';
import { LABELS, type Channel, type NetworkId, type OtherNetwork } from '../networks/types.js';
import type { PlanExecutor } from '../plans/executor.js';
import { networkOf, validateStep, type Plan, type PlanService } from '../plans/service.js';
import { getRole, getWorkspace, listMemberships } from '../repo.js';
import { ToolError, ok, run, type Caller } from './util.js';

export interface ToolDeps {
  ctx: AppContext;
  plans: PlanService;
  executor: PlanExecutor;
}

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
export const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

/** What the tools of all networks share: who is calling, what they may do, and publishing right away. */
export function createKit(server: McpServer, deps: ToolDeps, caller: Caller) {
  const { ctx, plans, executor } = deps;

  /** The workspaces this connection may use: the one picked at sign-in, or all of the user's if they allowed that. */
  const workspaces = () =>
    listMemberships(ctx.db, caller.userId)
      .filter((w) => caller.allWorkspaces || w.id === caller.workspaceId)
      .map((w) => ({ id: w.id, name: w.name, role: w.role }));

  const workspaceFor = (requested: string | undefined): string => {
    const wsId = requested?.trim() || caller.workspaceId;
    if (!getRole(ctx.db, wsId, caller.userId)) {
      throw new ToolError('workspace_forbidden', `You are not a member of workspace ${wsId}.`, { workspaces: workspaces() });
    }
    if (!caller.allWorkspaces && wsId !== caller.workspaceId) {
      throw new ToolError(
        'workspace_not_allowed',
        `This connection was not given access to workspace ${wsId}. To use it, the user has to connect Tern again and pick it, or allow all their workspaces.`,
        { workspaces: workspaces() },
      );
    }
    return wsId;
  };

  /** The Page, profile or channel to work with. */
  const channelFor = (workspaceId: string | undefined, network: OtherNetwork, id: string | undefined): Channel =>
    resolveChannel(ctx, workspaceFor(workspaceId), network, id);

  /** Publishing directly skips the owner's approval, so it takes an owner, or a workspace that doesn't ask for approval. */
  const requirePublisher = (wsId: string) => {
    if (getRole(ctx.db, wsId, caller.userId) === 'owner' || getWorkspace(ctx.db, wsId)?.autoApprove) return;
    throw new ToolError(
      'owner_required',
      'Only a workspace owner can publish directly in this workspace. Use channel_submit_plan instead: the post goes out after an owner approves it.',
    );
  };

  const requireConfirm = (confirm: boolean | undefined, what: string) => {
    if (confirm !== true) {
      throw new ToolError(
        'confirmation_required',
        `${what} is public. Show the user the exact content, get an explicit yes, then call again with confirm: true.`,
      );
    }
  };

  const tool = <S extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: S; annotations: Record<string, boolean> },
    fn: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
  ) => {
    server.registerTool(name, config as any, ((args: any) => run(ctx, name, () => fn(args))) as any);
  };

  const publishResult = (plan: Plan): CallToolResult => {
    const first = plan.results.find((r) => r.status === 'published');
    const payload = {
      jobId: plan.id,
      provider: plan.provider,
      status: plan.status,
      published: plan.status === 'published',
      ...(plan.provider === 'meta_ig' ? { mediaId: first?.mediaId ?? null } : { postId: first?.postId ?? null }),
      permalink: first?.permalink ?? null,
      results: plan.results,
      ...(plan.error ? { error: plan.error } : {}),
    };
    if (plan.status === 'failed') {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, ...payload, error: 'publish_failed', message: plan.error }) }],
      };
    }
    return ok(payload);
  };

  /** Publishes one post at once: checks that the caller may, and that the user said yes, then waits for the result for a while. */
  const publishNow = async (
    provider: NetworkId,
    op: string,
    { workspaceId, confirm, ...given }: { workspaceId?: string; confirm?: boolean } & Record<string, unknown>,
    what: string,
  ): Promise<CallToolResult> => {
    const wsId = workspaceFor(workspaceId);
    requirePublisher(wsId);
    requireConfirm(confirm, `Publishing ${what}`);
    const args = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined));
    const step = validateStep(ctx, wsId, provider, { id: 'step-1', op, args }, 0);
    const name = what.replace(/^an? /, '');
    const summary = `${name[0]!.toUpperCase()}${name.slice(1)} (published from chat)`;
    const plan = plans.createDirect({ workspaceId: wsId, userId: caller.userId, clientId: caller.clientId, step, summary });
    const runP = executor.run(plan.id);
    if (!runP) throw new ToolError('internal_error', 'Could not start publishing.');
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ctx.cfg.publishWaitSeconds * 1000);
    });
    const done = await Promise.race([runP, timeout]);
    if (timer) clearTimeout(timer);
    if (done === 'timeout') {
      return ok({
        jobId: plan.id,
        status: 'publishing',
        published: false,
        message: `${LABELS[networkOf(step)]} is still processing the media. Call tern_publish_status with this jobId in a minute; do not publish again.`,
      });
    }
    return publishResult(done);
  };

  /** Writes down who did something in public that isn't a post, such as a reply. */
  const audit = (channel: Channel, action: string, detail: Record<string, unknown>) =>
    ctx.db.audit(channel.workspaceId, caller.userId, `${channel.network}.${action}`, { account: channel.id, ...detail });

  return { ctx, plans, tool, workspaces, workspaceFor, channelFor, requireConfirm, publishNow, publishResult, audit };
}

export type Kit = ReturnType<typeof createKit>;

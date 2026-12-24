import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { AppContext } from '../context.js';
import { resolveChannel } from '../networks/ops.js';
import { LABELS, type Channel, type LoginId, type NetworkId } from '../networks/types.js';
import type { PlanExecutor } from '../plans/executor.js';
import { shownStatus, validateStep, type Plan, type PlanService } from '../plans/service.js';
import { getRole, getWorkspace, listMemberships } from '../repo.js';
import { ToolError, ok, run, type Caller } from './util.js';

export * from './args.js';

export interface ToolDeps {
  ctx: AppContext;
  plans: PlanService;
  executor: PlanExecutor;
}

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

  /** The Page, profile, channel, ad account or site to work with. */
  const channelFor = (workspaceId: string | undefined, network: LoginId, id: string | undefined): Channel =>
    resolveChannel(ctx, workspaceFor(workspaceId), network, id);

  /** Publishing directly skips the owner's approval, so it takes an owner, or a workspace that doesn't ask for approval. */
  const requirePublisher = (wsId: string) => {
    if (getRole(ctx.db, wsId, caller.userId) === 'owner' || getWorkspace(ctx.db, wsId)?.autoApprove) return;
    throw new ToolError(
      'owner_required',
      'Only a workspace owner can publish directly in this workspace. Use channel_submit_plan instead: the post goes out after an owner approves it.',
    );
  };

  /** Ads, live websites and deletions cost money or can't be undone, so they take an owner in every workspace. */
  const requireOwner = (wsId: string, what: string) => {
    if (getRole(ctx.db, wsId, caller.userId) !== 'owner') throw new ToolError('owner_required', `${what}: only a workspace owner can do this.`);
  };

  const requireConfirm = (confirm: boolean | undefined, what: string, why = 'is public. Show the user the exact content') => {
    if (confirm !== true) {
      throw new ToolError('confirmation_required', `${what} ${why}, get an explicit yes, then call again with confirm: true.`);
    }
  };

  const tool = <S extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: S; annotations: Record<string, boolean> },
    fn: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
  ) => {
    const call = async (args: any): Promise<CallToolResult> => {
      if (ctx.extensions.checkTools) {
        const readOnly = config.annotations['readOnlyHint'] === true;
        await ctx.extensions.beforeTool({ tool: name, readOnly, workspaceId: workspaceFor(args.workspaceId), userId: caller.userId, clientId: caller.clientId, args });
      }
      return fn(args);
    };
    server.registerTool(name, config as any, ((args: any) => run(ctx, name, () => call(args))) as any);
  };

  const publishResult = (plan: Plan): CallToolResult => {
    const first = plan.results.find((r) => r.status === 'published');
    const payload = {
      jobId: plan.id,
      provider: plan.provider,
      status: shownStatus(plan),
      published: shownStatus(plan) === 'published',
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

  /**
   * Publishes at once: checks that the caller may, and that the user said yes, then waits for the result for a while.
   * `split` turns the arguments into those of several posts that go out one after another.
   */
  const publishNow = async (
    provider: NetworkId,
    op: string,
    { workspaceId, confirm, ...given }: { workspaceId?: string; confirm?: boolean } & Record<string, unknown>,
    what: string,
    split: (args: Record<string, unknown>) => Array<Record<string, unknown>> = (args) => [args],
  ): Promise<CallToolResult> => {
    const wsId = workspaceFor(workspaceId);
    requirePublisher(wsId);
    const draft = op === 'tiktok_send_draft';
    requireConfirm(confirm, `${draft ? 'Sending' : 'Publishing'} ${what}`);
    const steps = split(given).map((all, i) => {
      const args = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
      return validateStep(ctx, wsId, provider, { id: `step-${i + 1}`, op, args }, i);
    });
    const name = what.replace(/^an? /, '');
    const summary = `${name[0]!.toUpperCase()}${name.slice(1)} (${draft ? 'sent' : 'published'} from chat)`;
    const plan = plans.createDirect({ workspaceId: wsId, userId: caller.userId, clientId: caller.clientId, steps, summary });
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
        message: `${LABELS[provider]} is still processing the media. Call tern_publish_status with this jobId in a minute; do not publish again.`,
      });
    }
    return publishResult(done);
  };

  /** Writes down who did something in public that isn't a post, such as a reply. */
  const audit = (channel: Channel, action: string, detail: Record<string, unknown>) =>
    ctx.db.audit(channel.workspaceId, caller.userId, `${channel.network}.${action}`, { account: channel.id, ...detail });

  /** The frames of a sequence of stories, in order. */
  const eachFrame = ({ mediaIds, ...rest }: Record<string, unknown>) => (mediaIds as string[]).map((mediaId) => ({ ...rest, mediaId }));

  return { ctx, plans, tool, workspaces, workspaceFor, channelFor, requirePublisher, requireOwner, requireConfirm, publishNow, eachFrame, publishResult, audit };
}

export type Kit = ReturnType<typeof createKit>;

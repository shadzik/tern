import { z } from 'zod';
import type { AppContext } from '../context.js';
import { READ, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { str } from '../meta/instagram.js';
import { ApiError } from '../networks/http.js';
import { Session } from '../networks/session.js';
import { listChannels } from '../networks/store.js';
import type { Discovered } from '../networks/types.js';
import { allPages, googleUser, withToken } from './common.js';

const API = 'https://tagmanager.googleapis.com/tagmanager/v2';

export async function discoverTagManager(ctx: AppContext, token: string): Promise<Discovered> {
  const get = withToken(ctx, 'gtm', token);
  const account = await googleUser(ctx, 'gtm', token);
  const channels: Discovered['channels'] = [];
  // One after the other: Google allows very few calls per minute here.
  for (const a of await allPages(get, `${API}/accounts`, {}, 'account')) {
    for (const c of await allPages(get, `${API}/${a.path}/containers`, {}, 'container')) {
      channels.push({
        id: String(c.publicId),
        name: str(c.name) ?? String(c.publicId),
        handle: str(a.name),
        url: str(c.tagManagerUrl),
        data: { path: str(c.path), usage: c.usageContext ?? [] },
      });
    }
  }
  return { account, channels };
}

/** A tag's settings as plain names and values. Lists and maps stay in Google's form. */
const settings = (parameters: any[] | undefined) =>
  Object.fromEntries((parameters ?? []).map((p) => [String(p.key), p.type === 'list' ? p.list : p.type === 'map' ? p.map : (p.value ?? null)]));

export function registerTagManagerTools({ ctx, tool, workspaceFor, channelFor }: Kit): void {
  const containerIdArg = z.string().regex(/^[A-Z]+-[A-Z0-9]+$/, 'must look like GTM-ABC123').optional().describe('Container id from gtm_list_containers. Optional when the workspace has exactly one.');
  const containerFor = (a: { workspaceId?: string; containerId?: string }) => channelFor(a.workspaceId, 'gtm', a.containerId);

  tool(
    'gtm_list_containers',
    {
      title: 'List Tag Manager containers',
      description: 'Connected Google Tag Manager containers: containerId (GTM-...), name, accountName, usage (web, server ...), url.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const found = listChannels(ctx.db, workspaceFor(a.workspaceId), 'gtm');
      if (found.length === 0) containerFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ containers: found.map((c) => ({ containerId: c.id, name: c.name, accountName: c.handle, usage: c.data['usage'], url: c.url })) });
    },
  );

  tool(
    'gtm_live_version',
    {
      title: 'What Tag Manager runs on the website',
      description:
        'The published version of a container: its tags (name, type, paused, the names of the triggers that fire or block it, settings), triggers (name, type, conditions) and variables (name, type). Read-only: Tern never changes or publishes a container. part limits the answer to one of them.',
      inputSchema: { workspaceId: workspaceIdArg, containerId: containerIdArg, part: z.enum(['tags', 'triggers', 'variables']).optional() },
      annotations: READ,
    },
    async (a) => {
      const container = containerFor(a);
      let v: any;
      try {
        v = await new Session(ctx, container).get(`${API}/${container.data['path']}/versions:live`);
      } catch (err) {
        if (err instanceof ApiError && err.httpStatus === 404) throw new ToolError('not_published', 'This container has no published version yet.');
        throw err;
      }
      const triggers = new Map<string, string>((v.trigger ?? []).map((t: any) => [String(t.triggerId), String(t.name)]));
      // Google numbers its built-in triggers without listing them.
      const BUILT_IN: Record<string, string> = { 2147479553: 'All Pages', 2147479572: 'Consent Initialization - All Pages', 2147479573: 'Initialization - All Pages' };
      const names = (ids: string[] | undefined) => (ids ?? []).map((id) => triggers.get(id) ?? BUILT_IN[id] ?? id);
      const conditions = (list: any[] | undefined) => (list ?? []).map((f) => ({ operator: str(f.type), ...settings(f.parameter) }));
      const parts = {
        tags: (v.tag ?? []).map((t: any) => ({
          name: str(t.name),
          type: str(t.type),
          paused: t.paused === true,
          firesOn: names(t.firingTriggerId),
          ...(t.blockingTriggerId ? { blockedBy: names(t.blockingTriggerId) } : {}),
          settings: settings(t.parameter),
        })),
        triggers: (v.trigger ?? []).map((t: any) => ({
          name: str(t.name),
          type: str(t.type),
          conditions: [...conditions(t.filter), ...conditions(t.customEventFilter), ...conditions(t.autoEventFilter)],
        })),
        variables: (v.variable ?? []).map((x: any) => ({ name: str(x.name), type: str(x.type) })),
      };
      return ok({
        containerId: container.id,
        name: container.name,
        version: str(v.containerVersionId),
        versionName: str(v.name),
        ...(a.part ? { [a.part]: parts[a.part] } : parts),
      });
    },
  );
}

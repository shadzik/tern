import { z } from 'zod';
import { DESTRUCTIVE, READ, confirmArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { callApi, type ApiRequest } from '../networks/http.js';
import { Session } from '../networks/session.js';
import type { Channel } from '../networks/types.js';
import { keyTokens, type KeyLogin } from './common.js';

const API = 'https://api.vercel.com';

export const vercelLogin: KeyLogin = {
  fields: { token: 'secret' },
  async login(ctx, { token = '' }) {
    const get = async (path: string) => (await callApi(ctx.fetch, 'vercel', { url: `${API}${path}`, token })).body;
    const [{ user = {} }, { teams = [] }] = [await get('/v2/user'), await get('/v2/teams?limit=100')];
    const name = str(user.username) ?? str(user.name) ?? '';
    const channels = teams.map((t: any) => ({ id: String(t.id), name: str(t.name) ?? String(t.id), handle: str(t.slug), url: `https://vercel.com/${t.slug}`, data: { team: true } }));
    // Accounts from before Vercel had teams for everyone own their projects themselves.
    if (channels.length === 0 && user.id) channels.push({ id: String(user.id), name, data: { team: false } });
    return { tokens: keyTokens(token), found: { account: { id: String(user.id ?? ''), name }, channels } };
  },
};

const at = (ms: unknown) => (num(ms) === null ? null : new Date(ms as number).toISOString());
const webAddress = (host: unknown) => (typeof host === 'string' && host ? `https://${host.replace(/^https?:\/\//, '')}` : null);
const toDeployment = (d: any) => ({
  deploymentId: str(d.id) ?? str(d.uid),
  project: str(d.name),
  state: str(d.readyState) ?? str(d.state),
  target: str(d.target) ?? 'preview',
  url: webAddress(d.url),
  createdAt: at(d.createdAt ?? d.created),
  readyAt: at(d.ready),
  branch: str(d.meta?.githubCommitRef) ?? str(d.meta?.gitlabCommitRef) ?? str(d.meta?.bitbucketCommitRef),
  commit: str(d.meta?.githubCommitMessage) ?? str(d.meta?.gitlabCommitMessage) ?? str(d.meta?.bitbucketCommitMessage),
  ...(d.errorMessage ? { error: str(d.errorMessage) } : {}),
  inspectUrl: str(d.inspectorUrl),
});
const deploymentArg = z.string().regex(/^(https:\/\/)?[A-Za-z0-9_.-]+\/?$/, 'must be a deployment id (dpl_...) or its address').describe('Deployment id (dpl_...) or its address.');

export function registerVercelTools({ ctx, tool, channelFor, requireOwner, requireConfirm, audit }: Kit): void {
  const base = { workspaceId: workspaceIdArg, teamId: z.string().max(100).optional().describe('From tern_list_connections. Optional when there is exactly one.') };
  const teamFor = (a: { workspaceId?: string; teamId?: string }) => channelFor(a.workspaceId, 'vercel', a.teamId);
  const call = async (team: Channel, path: string, req: Omit<ApiRequest, 'url'> = {}) =>
    (await new Session(ctx, team).call({ ...req, url: `${API}${path}`, query: { ...req.query, teamId: team.data['team'] ? team.id : undefined } })).body;
  const oneDeployment = (team: Channel, deployment: string) => call(team, `/v13/deployments/${deployment.replace(/^https:\/\/|\/$/g, '')}`);

  tool(
    'vercel_list_projects',
    {
      title: 'List Vercel projects',
      description: 'Projects of the team: projectId, name, framework, repo, and the live deployment (state, url).',
      inputSchema: { ...base, search: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).optional().describe('Default 50.') },
      annotations: READ,
    },
    async (a) => {
      const body = await call(teamFor(a), '/v10/projects', { query: { search: a.search, limit: a.limit ?? 50 } });
      const projects: any[] = Array.isArray(body) ? body : (body.projects ?? []);
      return ok({
        count: projects.length,
        projects: projects.map((p) => {
          const live = p.targets?.production;
          return {
            projectId: str(p.id),
            name: str(p.name),
            framework: str(p.framework),
            repo: p.link?.repo ? [p.link.org ?? p.link.owner, p.link.repo].filter(Boolean).join('/') : null,
            live: live ? { deploymentId: str(live.id), state: str(live.readyState), url: webAddress(live.alias?.[0] ?? live.url) } : null,
          };
        }),
      });
    },
  );

  tool(
    'vercel_list_deployments',
    {
      title: 'List deployments',
      description: 'Deployments, newest first: deploymentId, project, state (QUEUED, BUILDING, READY, ERROR, CANCELED), target (production or preview), url, branch, commit, error.',
      inputSchema: { ...base, projectId: z.string().max(100).optional(), target: z.enum(['production', 'preview']).optional(), limit: z.number().int().min(1).max(100).optional().describe('Default 20.') },
      annotations: READ,
    },
    async (a) => {
      const { deployments = [] } = await call(teamFor(a), '/v7/deployments', { query: { projectId: a.projectId, target: a.target, limit: a.limit ?? 20 } });
      return ok({ count: deployments.length, deployments: deployments.map(toDeployment) });
    },
  );

  tool(
    'vercel_deployment_status',
    { title: 'Deployment status', description: 'State of one deployment, with its error if it failed.', inputSchema: { ...base, deployment: deploymentArg }, annotations: READ },
    async (a) => ok({ deployment: toDeployment(await oneDeployment(teamFor(a), a.deployment)) }),
  );

  tool(
    'vercel_redeploy',
    {
      title: 'Deploy again',
      description:
        'Builds a deployment again with the same settings, and with latestCommit: true from the newest commit of its branch. The target stays the same: doing this with a production deployment replaces the live website when the build succeeds. Then check vercel_deployment_status. Owners only; requires confirm: true.',
      inputSchema: { ...base, deployment: deploymentArg, latestCommit: z.boolean().optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const team = teamFor(a);
      requireOwner(team.workspaceId, 'Deploying');
      const old = toDeployment(await oneDeployment(team, a.deployment));
      const live = old.target === 'production';
      requireConfirm(a.confirm, `Deploying ${old.project} again`, live ? 'replaces the live website. Tell the user which project and version' : 'starts a new build. Tell the user which project and version');
      const body = await call(team, '/v13/deployments', {
        method: 'POST',
        query: { forceNew: '1' },
        json: { name: old.project, deploymentId: old.deploymentId, withLatestCommit: a.latestCommit, target: old.target === 'preview' ? undefined : old.target, meta: { action: 'redeploy' } },
        publishes: true,
      });
      const next = toDeployment(body);
      audit(team, 'redeploy', { from: old.deploymentId, to: next.deploymentId, target: old.target });
      return ok({ started: true, deployment: next });
    },
  );
}

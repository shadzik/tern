import { z } from 'zod';
import { SERVER_NAME } from '../config.js';
import { READ, WRITE, confirmArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { ApiError, callApi, type ApiRequest } from '../networks/http.js';
import { Session } from '../networks/session.js';
import type { Channel } from '../networks/types.js';
import { keyTokens, type KeyLogin } from './common.js';

const API = 'https://api.github.com';
const HEADERS = { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': SERVER_NAME };

export const githubLogin: KeyLogin = {
  fields: { token: 'secret' },
  async login(ctx, { token = '' }) {
    const { body: me, headers } = await callApi(ctx.fetch, 'github', { url: `${API}/user`, headers: HEADERS, token });
    // Looks like "2027-03-01 09:00:00 UTC".
    const ends = Date.parse((headers.get('github-authentication-token-expiration') ?? '').replace(' UTC', 'Z').replace(' ', 'T'));
    const login = str(me.login) ?? '';
    return {
      tokens: keyTokens(token, Number.isFinite(ends) ? ends : null),
      found: { account: { id: String(me.id ?? ''), name: login }, channels: login ? [{ id: login, name: login, url: `https://github.com/${login}` }] : [] },
    };
  },
};

const repoArg = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'must look like owner/name').describe('Repository as owner/name.');
const branchArg = z.string().regex(/^(?!\/|.*(?:\.\.|\/\/|@\{))[A-Za-z0-9_./-]{1,200}(?<![/.])$/, 'must be a branch name');
const pathArg = z.string().min(1).max(500).refine((p) => !p.startsWith('/') && !p.split('/').some((s) => s === '..' || s === '.' || s === ''), 'must be a path inside the repository, such as content/post.md');
const inPath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

export function registerGitHubTools({ ctx, tool, channelFor, requireOwner, requireConfirm, audit }: Kit): void {
  const base = { workspaceId: workspaceIdArg, githubAccount: z.string().max(100).optional().describe('From tern_list_connections. Only needed when several GitHub accounts are connected.') };
  const accountFor = (a: { workspaceId?: string; githubAccount?: string }) => channelFor(a.workspaceId, 'github', a.githubAccount);
  const call = async (account: Channel, path: string, req: Omit<ApiRequest, 'url'> = {}) => (await new Session(ctx, account).call({ ...req, url: `${API}${path}`, headers: HEADERS })).body;

  tool(
    'github_list_repos',
    {
      title: 'List GitHub repositories',
      description: 'Repositories that the connected token may use, last changed first: repo (owner/name), description, private, defaultBranch, homepage, pushedAt.',
      inputSchema: { ...base, limit: z.number().int().min(1).max(100).optional().describe('Default 50.'), page: z.number().int().min(1).optional() },
      annotations: READ,
    },
    async (a) => {
      const repos = await call(accountFor(a), '/user/repos', { query: { sort: 'pushed', per_page: a.limit ?? 50, page: a.page } });
      return ok({
        count: repos.length,
        repos: repos.map((r: any) => ({ repo: r.full_name, description: str(r.description), private: r.private === true, defaultBranch: str(r.default_branch), homepage: str(r.homepage) || null, pushedAt: str(r.pushed_at) })),
      });
    },
  );

  tool(
    'github_list_pull_requests',
    {
      title: 'List pull requests',
      description: 'Pull requests of a repository, newest first: number, title, state, draft, branch, base, author, createdAt, mergedAt, url.',
      inputSchema: { ...base, repo: repoArg, state: z.enum(['open', 'closed', 'all']).optional().describe('Default "open".'), limit: z.number().int().min(1).max(100).optional().describe('Default 30.') },
      annotations: READ,
    },
    async (a) => {
      const pulls = await call(accountFor(a), `/repos/${a.repo}/pulls`, { query: { state: a.state ?? 'open', per_page: a.limit ?? 30 } });
      return ok({
        repo: a.repo,
        count: pulls.length,
        pullRequests: pulls.map((p: any) => ({ number: p.number, title: str(p.title), state: str(p.state), draft: p.draft === true, branch: str(p.head?.ref), base: str(p.base?.ref), author: str(p.user?.login), createdAt: str(p.created_at), mergedAt: str(p.merged_at), url: str(p.html_url) })),
      });
    },
  );

  tool(
    'github_read_file',
    {
      title: 'Read a file or folder on GitHub',
      description: 'The text of a file (up to 1 MB), or the names in a folder. path "" is the top folder. Read a file before changing it with github_open_pull_request.',
      inputSchema: { ...base, repo: repoArg, path: z.union([z.literal(''), pathArg]), branch: branchArg.optional().describe('Default: the main branch.') },
      annotations: READ,
    },
    async (a) => {
      const found = await call(accountFor(a), `/repos/${a.repo}/contents/${inPath(a.path)}`, { query: { ref: a.branch } });
      if (Array.isArray(found)) return ok({ repo: a.repo, path: a.path, entries: found.map((e) => ({ name: str(e.name), type: str(e.type), size: num(e.size) })) });
      const bytes = found.encoding === 'base64' ? Buffer.from(String(found.content), 'base64') : undefined;
      if (found.type !== 'file' || !bytes || bytes.includes(0)) throw new ToolError('not_a_text_file', `${a.path} is not a text file of up to 1 MB.`);
      return ok({ repo: a.repo, path: a.path, sha: str(found.sha), text: bytes.toString('utf8') });
    },
  );

  tool(
    'github_open_pull_request',
    {
      title: 'Open a pull request',
      description:
        'Proposes changes to a repository. With files, Tern makes the new branch from base, writes them in one commit (each file complete; content null deletes it) and opens the pull request; without files, it opens one for a branch that exists. Nothing changes on the website until somebody merges it on GitHub, which Tern never does. Owners only; requires confirm: true after the user saw the changes.',
      inputSchema: {
        ...base,
        repo: repoArg,
        branch: branchArg.describe('Name of the branch with the changes, e.g. blog/spring-post.'),
        base: branchArg.optional().describe('Branch to change. Default: the main branch.'),
        title: z.string().min(1).max(250),
        body: z.string().max(60_000).optional().describe('What changes and why, in Markdown.'),
        files: z.array(z.object({ path: pathArg, content: z.string().max(1_000_000).nullable() })).min(1).max(50).optional(),
        draft: z.boolean().optional(),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const account = accountFor(a);
      requireOwner(account.workspaceId, 'Opening a pull request');
      requireConfirm(a.confirm, 'Opening a pull request', 'can be seen by everyone with access to the repository. Show the user the changes');
      const repo = `/repos/${a.repo}`;
      const target = a.base ?? (str((await call(account, repo)).default_branch) || 'main');
      if (a.branch === target) throw new ToolError('invalid_argument', 'branch must differ from base: Tern never writes to the branch itself.');
      if (a.files) {
        const parent = (await call(account, `${repo}/git/ref/heads/${inPath(target)}`)).object.sha;
        const { tree } = await call(account, `${repo}/git/commits/${parent}`);
        const next = await call(account, `${repo}/git/trees`, {
          method: 'POST',
          json: { base_tree: tree.sha, tree: a.files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', ...(f.content === null ? { sha: null } : { content: f.content }) })) },
        });
        const commit = await call(account, `${repo}/git/commits`, { method: 'POST', json: { message: a.title, tree: next.sha, parents: [parent] } });
        try {
          await call(account, `${repo}/git/refs`, { method: 'POST', json: { ref: `refs/heads/${a.branch}`, sha: commit.sha }, publishes: true });
        } catch (err) {
          if (err instanceof ApiError && err.httpStatus === 422) throw new ToolError('branch_exists', `GitHub did not create the branch ${a.branch} (${err.message}). Choose another name.`);
          throw err;
        }
      }
      const pull = await call(account, `${repo}/pulls`, { method: 'POST', json: { title: a.title, body: a.body, head: a.branch, base: target, draft: a.draft }, publishes: true });
      audit(account, 'open_pull_request', { repo: a.repo, number: pull.number, files: a.files?.map((f) => f.path) });
      return ok({ opened: true, repo: a.repo, number: num(pull.number), url: str(pull.html_url), branch: a.branch, base: target });
    },
  );
}

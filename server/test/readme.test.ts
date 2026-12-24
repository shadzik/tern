import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/tools.js';
import { saveConnection } from '../src/networks/store.js';
import { NETWORKS, SERVICES } from '../src/networks/types.js';
import { connected } from './services.js';
import { startTern } from './support.js';

async function tools(t: Awaited<ReturnType<typeof startTern>>): Promise<string[]> {
  const mcp = createMcpServer({ ctx: t.ctx, plans: t.tern.plans, executor: t.tern.executor }, { userId: t.owner.id, workspaceId: t.a, allWorkspaces: false, clientId: 'c' });
  const [server, client] = InMemoryTransport.createLinkedPair();
  await mcp.connect(server);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(client);
  return (await c.listTools()).tools.map((tool) => tool.name);
}

describe('the README', () => {
  it('says how many tools there are, and names those for posts and files', async () => {
    const meta = await tools(await startTern({}));
    const { t } = await connected(SERVICES, {}, { env: { OPENAI_IMAGE_KEY: 'key' } });
    for (const network of NETWORKS) {
      if (network === 'meta_ig') continue;
      saveConnection(t.ctx.db, t.ctx.keys, {
        workspaceId: t.a,
        userId: t.owner.id,
        network,
        tokens: { accessToken: 'a', refreshToken: null, expiresAt: null, refreshExpiresAt: null, scopes: [] },
        found: { account: { id: network, name: 'Eva' }, channels: [{ id: '1', name: 'Eva', handle: null, url: null, followers: 1, data: {} }] },
      });
    }
    const all = await tools(t);
    const [en, de] = ['README.md', 'README.de.md'].map((file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
    expect(en).toContain(`With only the Meta app set up there are ${meta.length}; with everything connected, ${all.length}.`);
    expect(de).toContain(`Ist nur die Meta-App eingerichtet, sind es ${meta.length}; ist alles verbunden, ${all.length}.`);
    for (const name of all.filter((n) => /^(tern|media|channel|meta_ig|meta_page|threads|tiktok|x(?!_ads)|youtube|linkedin(?!_ads)|gbp)_/.test(n))) {
      expect([name, en!.includes(`\`${name}\``), de!.includes(`\`${name}\``)]).toEqual([name, true, true]);
    }
  });
});

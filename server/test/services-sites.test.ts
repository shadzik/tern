/** WordPress, Shopify, GitHub, Vercel, and research on the open web. */
import { describe, expect, it } from 'vitest';
import { connected, good, json } from './services.js';

describe('WordPress', () => {
  const API = 'blog.example/wp-json/wp/v2';
  const post = (o: Record<string, unknown> = {}) => ({ id: 5, type: 'post', status: 'draft', title: { raw: 'A & B', rendered: 'A &amp; B' }, link: 'https://blog.example/?p=5', date: '2026-12-01T09:00:00', modified: '2026-12-02T09:00:00', slug: 'a-b', content: { raw: '<!-- wp:paragraph --><p>Hi</p>' }, excerpt: { raw: '' }, featured_media: 0, categories: [3], tags: [], ...o });

  it('lists and reads', async () => {
    const { call, last } = await connected(['wordpress'], {
      [`GET ${API}/posts`]: () => new Response(JSON.stringify([post({ status: 'publish' })]), { headers: { 'x-wp-total': '41' } }),
      [`GET ${API}/posts/5`]: post(),
      [`GET ${API}/pages/6`]: { ...post(), id: 6, type: 'page', categories: undefined, parent: 2 },
      [`GET ${API}/search`]: [{ id: 5, title: 'A &amp; B', url: 'https://blog.example/a-b', subtype: 'post' }],
      [`GET ${API}/media`]: [{ id: 8, title: { rendered: 'Court' }, source_url: 'https://blog.example/c.jpg', mime_type: 'image/jpeg', alt_text: 'A court' }],
      [`GET ${API}/posts/5/revisions`]: [{ id: 91, modified: '2026-12-01T00:00:00', title: { raw: 'Old' }, content: { raw: 'old text' } }],
      [`GET ${API}/comments`]: [{ id: 4, post: 5, parent: 0, author_name: 'Eva', content: { rendered: '<p>Nice &#8211; thanks</p>' }, status: 'hold', link: 'https://blog.example/#4' }],
      [`GET ${API}/categories`]: [{ id: 3, name: 'News', slug: 'news', count: 12 }],
    });
    const r = good(await call('wordpress_list_posts', { status: 'any', since: '2026-12-01', limit: 5, page: 2 }));
    expect(last().query).toEqual({ per_page: '5', page: '2', status: 'any', after: '2026-12-01T00:00:00' });
    expect(r).toMatchObject({ site: 'blog.example', total: 41, posts: [{ id: 5, title: 'A & B', status: 'publish', editUrl: 'https://blog.example/wp-admin/post.php?post=5&action=edit' }] });
    expect(good(await call('wordpress_get_post', { id: 5 }))).toMatchObject({ content: '<!-- wp:paragraph --><p>Hi</p>', categoryIds: [3], featuredMediaId: null });
    expect(last().query).toEqual({ context: 'edit' });
    expect(good(await call('wordpress_get_post', { type: 'page', id: 6 })).parentId).toBe(2);
    expect(good(await call('wordpress_search', { query: 'a' })).results).toEqual([{ id: 5, title: 'A & B', url: 'https://blog.example/a-b', type: 'post' }]);
    expect(good(await call('wordpress_list_media')).media[0]).toMatchObject({ id: 8, altText: 'A court' });
    expect(good(await call('wordpress_get_post_revisions', { id: 5, includeContent: true })).revisions).toEqual([{ revisionId: 91, modified: '2026-12-01T00:00:00', title: 'Old', content: 'old text' }]);
    expect(good(await call('wordpress_list_comments', { status: 'hold' })).comments[0]).toMatchObject({ id: 4, text: 'Nice – thanks', status: 'hold' });
    expect(good(await call('wordpress_list_categories')).categories).toEqual([{ id: 3, name: 'News', slug: 'news', posts: 12 }]);
  });

  it('writes drafts freely, but puts things live only for owners who said yes', async () => {
    const { call, member, last, calls, state } = await connected(['wordpress'], {
      [`POST ${API}/posts`]: (c: any) => post({ status: c.json.status }),
      [`GET ${API}/posts/5`]: post(),
      [`POST ${API}/posts/5`]: (c: any) => post(c.json.status ? { status: c.json.status } : {}),
      [`DELETE ${API}/posts/5`]: post({ status: 'trash' }),
      [`POST ${API}/comments/4`]: { status: 'approved' },
      [`POST ${API}/tags`]: { id: 12, name: 'Clay', slug: 'clay' },
    });
    expect(good(await member('wordpress_create_post', { title: 'A & B', content: '<p>Hi</p>', categoryIds: [3] }))).toMatchObject({ created: true, status: 'draft' });
    expect(last().json).toEqual({ title: 'A & B', content: '<p>Hi</p>', categories: [3], status: 'draft' });
    good(await member('wordpress_update_post', { id: 5, excerpt: 'Short' }));
    expect(last().json).toEqual({ excerpt: 'Short' });
    const writes = () => calls.filter((c) => c.method !== 'GET').length;
    const before = writes();
    expect((await member('wordpress_update_post', { id: 5, status: 'publish', confirm: true })).error).toBe('owner_required');
    expect((await call('wordpress_update_post', { id: 5, status: 'publish' })).error).toBe('confirmation_required');
    for (const status of ['publish', 'future', 'private']) {
      state.answers[`GET ${API}/posts/5`] = post({ status });
      expect((await member('wordpress_update_post', { id: 5, title: 'New', confirm: true })).error).toBe('owner_required');
      expect((await call('wordpress_update_post', { id: 5, title: 'New' })).error).toBe('confirmation_required');
    }
    expect((await member('wordpress_trash_post', { id: 5, confirm: true })).error).toBe('owner_required');
    expect((await call('wordpress_update_post', { id: 5 })).error).toBe('invalid_argument');
    expect(writes()).toBe(before);
    good(await call('wordpress_update_post', { id: 5, status: 'publish', publishAt: '2027-01-15T09:00', confirm: true }));
    expect(last().json).toEqual({ status: 'publish', date: '2027-01-15T09:00' });
    expect(good(await call('wordpress_trash_post', { id: 5, confirm: true })).trashed).toBe(true);
    expect(good(await member('wordpress_update_comment', { commentId: 4, status: 'approve', confirm: true })).status).toBe('approved');
    expect(good(await member('wordpress_create_tag', { name: 'Clay', confirm: true })).id).toBe(12);
  });

  it('uploads a photo with a harmless name', async () => {
    const { call, calls, t } = await connected(['wordpress'], { [`POST ${API}/media`]: { id: 8, source_url: 'https://blog.example/a.jpg', mime_type: 'image/jpeg' }, [`POST ${API}/media/8`]: {} });
    const photo = await t.image();
    t.ctx.db.run('UPDATE media SET filename = ? WHERE id = ?', 'Plätze "neu"\r\n.jpg', photo.id);
    expect((await call('wordpress_create_media', { mediaId: photo.id })).error).toBe('confirmation_required');
    expect(good(await call('wordpress_create_media', { mediaId: photo.id, altText: 'Two courts', confirm: true }))).toMatchObject({ id: 8 });
    expect(calls[0]!.headers.get('content-disposition')).toBe('attachment; filename="Pla-tze-neu.jpg"');
    expect(calls[0]!.bytes?.length).toBe(photo.byteSize);
    expect(calls[1]!.json).toEqual({ alt_text: 'Two courts' });
  });
});

describe('Shopify', () => {
  const API = 'POST tennis.myshopify.com/admin/api/2026-10/graphql.json';
  const product = { id: 'gid://shopify/Product/7', title: 'Racket', status: 'DRAFT', tags: [], totalInventory: 3, priceRangeV2: { minVariantPrice: { amount: '99.9', currencyCode: 'EUR' }, maxVariantPrice: { amount: '120.0' } } };
  const money = (amount: string) => ({ shopMoney: { amount, currencyCode: 'EUR' } });
  const page = (nodes: unknown[], endCursor?: string) => ({ nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } });
  /** Answers by the first field of the query. */
  const shop = (fields: Record<string, unknown>) => (c: any) => {
    const field = /\{\s*(\w+)/.exec(c.json.query)![1]!;
    if (!(field in fields)) throw new Error(`unexpected query: ${field}`);
    const answer = fields[field];
    const v = typeof answer === 'function' ? answer(c.json.variables) : answer;
    return v?.errors ? v : { data: { [field]: v } };
  };

  it('reads orders in the time zone of the shop, page by page, without names', async () => {
    const order = { id: 'gid://shopify/Order/1', name: '#1001', createdAt: '2026-12-01T10:00:00Z', displayFinancialStatus: 'PAID', currentTotalPriceSet: money('99.90'), totalRefundedSet: money('0.0'), discountCodes: ['SPRING10'], customer: { numberOfOrders: '2' }, customerJourneySummary: { firstVisit: { source: 'Instagram', landingPage: 'https://shop.example/?utm_source=ig', utmParameters: { source: 'ig' } }, lastVisit: null } };
    const { call, calls } = await connected(['shopify'], {
      [API]: shop({ orders: (v: any) => (v.after ? page([{ ...order, id: 'gid://shopify/Order/2' }]) : page([order], 'next')), order: { ...order, lineItems: { nodes: [{ title: 'Racket', quantity: 2, currentQuantity: 1, originalUnitPriceSet: money('49.95'), product: { id: 'gid://shopify/Product/7' } }] } } }),
    });
    const r = good(await call('shopify_list_orders', { startDate: '2026-12-01', endDate: '2026-12-02', query: 'discount_code:SPRING10 OR tag:a', rowLimit: 60 }));
    expect(calls[0]!.json.variables).toEqual({ first: 50, after: null, query: "created_at:>='2026-11-30T23:00:00.000Z' AND created_at:<'2026-12-02T23:00:00.000Z' AND (discount_code:SPRING10 OR tag:a)" });
    expect(calls[1]!.json.variables).toMatchObject({ after: 'next' });
    expect(r).toMatchObject({ count: 2, hasMore: false });
    expect(r.orders[0]).toMatchObject({ orderId: '1', total: { amount: 99.9, currency: 'EUR' }, customerOrders: 2, firstVisit: { source: 'Instagram', utm: { source: 'ig' } }, lastVisit: null });
    expect(good(await call('shopify_get_order', { orderId: '1' })).order.items[0]).toMatchObject({ quantity: 2, quantityNow: 1, unitPrice: { amount: 49.95 }, productId: '7' });
    expect(calls.map((c) => c.json.query).join()).not.toMatch(/email|displayName|address/i);
  });

  it('reads products, stock, places and customers', async () => {
    const { call, last } = await connected(['shopify'], {
      [API]: shop({
        shop: { name: 'Tennis Shop', primaryDomain: { url: 'https://shop.example' }, currencyCode: 'EUR' },
        products: page([product]),
        product: (v: any) => (v.id.endsWith('/7') ? { ...product, descriptionHtml: '<p>x</p>', media: { nodes: [] }, variants: { nodes: [{ id: 'gid://shopify/ProductVariant/70', price: '99.90', compareAtPrice: null, inventoryQuantity: 3, inventoryItem: { id: 'gid://shopify/InventoryItem/700' } }] } } : null),
        productVariants: page([{ id: 'gid://shopify/ProductVariant/70', sku: 'R-1', product: { id: 'gid://shopify/Product/7', title: 'Racket' }, inventoryItem: { id: 'gid://shopify/InventoryItem/700', tracked: true, inventoryLevels: { nodes: [{ location: { id: 'gid://shopify/Location/9', name: 'Vienna' }, quantities: [{ quantity: 3 }] }] } } }]),
        locations: { nodes: [{ id: 'gid://shopify/Location/9', name: 'Vienna', isActive: true, address: { city: 'Vienna', countryCode: 'AT' } }] },
        customers: page([{ id: 'gid://shopify/Customer/8', numberOfOrders: '3', amountSpent: { amount: '300.0', currencyCode: 'EUR' }, displayName: 'Eva', defaultEmailAddress: { emailAddress: 'eva@example.test' } }]),
      }),
    });
    expect(good(await call('shopify_shop_info'))).toMatchObject({ name: 'Tennis Shop', url: 'https://shop.example' });
    expect(good(await call('shopify_list_products')).products[0]).toMatchObject({ productId: '7', priceFrom: 99.9, priceTo: 120, currency: 'EUR', inventory: 3 });
    expect(good(await call('shopify_get_product', { productId: 'gid://shopify/Product/7' })).product.variants[0]).toMatchObject({ variantId: '70', price: 99.9, compareAtPrice: null, inventoryItemId: '700' });
    expect((await call('shopify_get_product', { productId: '404' })).error).toBe('not_found');
    expect(good(await call('shopify_list_inventory')).stock[0]).toMatchObject({ inventoryItemId: '700', sku: 'R-1', tracked: true, levels: [{ locationId: '9', location: 'Vienna', available: 3 }] });
    expect(good(await call('shopify_list_locations')).locations[0]).toMatchObject({ locationId: '9', active: true, country: 'AT' });
    good(await call('shopify_list_customers'));
    expect(last().json.query).not.toContain('emailAddress');
    expect(good(await call('shopify_list_customers', { includeContact: true })).customers[0]).toMatchObject({ customerId: '8', email: 'eva@example.test', orders: 3 });
  });

  it('creates drafts, and says so when only the price failed', async () => {
    let refuse = false;
    const { member, calls } = await connected(['shopify'], {
      [API]: shop({ productCreate: { product: { ...product, variants: { nodes: [{ id: 'gid://shopify/ProductVariant/70' }] } }, userErrors: [] }, productVariantsBulkUpdate: () => (refuse ? { userErrors: [{ message: 'Price is too high' }] } : { userErrors: [] }) }),
    });
    expect(good(await member('shopify_create_product', { title: 'Racket', price: 99.9 }))).toMatchObject({ product: { productId: '7', status: 'DRAFT', priceFrom: 99.9 }, adminUrl: 'https://admin.shopify.com/store/tennis/products/7' });
    expect(calls[0]!.json.variables).toEqual({ product: { title: 'Racket', status: 'DRAFT' } });
    expect(calls[1]!.json.variables).toEqual({ productId: 'gid://shopify/Product/7', variants: [{ id: 'gid://shopify/ProductVariant/70', price: '99.90' }] });
    refuse = true;
    expect(good(await member('shopify_create_product', { title: 'Racket', price: 99.9 }))).toMatchObject({ created: true, note: expect.stringContaining('Price is too high') });
  });

  it('changes live products and the stock only for owners who said yes', async () => {
    let status = 'DRAFT';
    const { call, member, calls, last, state } = await connected(['shopify'], {
      [API]: shop({ product: () => ({ ...product, status }), productUpdate: { product: { id: 'x' }, userErrors: [] }, productVariantsBulkUpdate: { userErrors: [] }, inventorySetQuantities: { userErrors: [] } }),
    });
    const changes = () => calls.filter((c) => c.json.query.startsWith('mutation'));
    good(await member('shopify_update_product', { productId: '7', title: 'New', seoTitle: 'Buy it' }));
    expect(changes()[0]!.json.variables).toEqual({ product: { id: 'gid://shopify/Product/7', title: 'New', seo: { title: 'Buy it' } } });
    expect((await member('shopify_update_product', { productId: '7', status: 'ACTIVE', confirm: true })).error).toBe('owner_required');
    status = 'ACTIVE';
    expect((await member('shopify_update_product', { productId: '7', title: 'New', confirm: true })).error).toBe('owner_required');
    expect((await call('shopify_update_product', { productId: '7', prices: [{ variantId: '70', price: 89 }] })).error).toBe('confirmation_required');
    expect(changes()).toHaveLength(1);
    good(await call('shopify_update_product', { productId: '7', status: 'ACTIVE', prices: [{ variantId: '70', price: 89, compareAtPrice: null }], confirm: true }));
    expect(changes().slice(1).map((c) => c.json.variables)).toEqual([{ productId: 'gid://shopify/Product/7', variants: [{ id: 'gid://shopify/ProductVariant/70', price: '89.00', compareAtPrice: null }] }, { product: { id: 'gid://shopify/Product/7', status: 'ACTIVE' } }]);
    const stock = { inventoryItemId: '700', locationId: '9', availableNow: 3, available: 10 };
    expect((await member('shopify_set_inventory', { ...stock, confirm: true })).error).toBe('owner_required');
    good(await call('shopify_set_inventory', { ...stock, confirm: true }));
    expect(last().json.variables.input).toEqual({ name: 'available', reason: 'correction', quantities: [{ inventoryItemId: 'gid://shopify/InventoryItem/700', locationId: 'gid://shopify/Location/9', quantity: 10, changeFromQuantity: 3 }] });
    state.answers = { [API]: shop({ inventorySetQuantities: { userErrors: [{ code: 'CHANGE_FROM_QUANTITY_STALE', message: 'The quantity has changed.' }] } }) };
    expect(await call('shopify_set_inventory', { ...stock, confirm: true })).toMatchObject({ error: 'shopify_rejected', message: 'The quantity has changed.' });
    // Shopify answers with 200 even when it refuses.
    state.answers = { [API]: { errors: [{ message: 'Access denied for customers field.', extensions: { code: 'ACCESS_DENIED' } }] } };
    expect(await call('shopify_list_customers')).toMatchObject({ code: 'ACCESS_DENIED', message: 'Access denied for customers field.', hint: expect.stringContaining('permission') });
  });
});

describe('GitHub and Vercel', () => {
  const REPO = 'api.github.com/repos/tennis/site';

  it('reads repositories and proposes changes in a branch of their own', async () => {
    const { call, member, calls, state } = await connected(['github'], {
      'GET api.github.com/user/repos': [{ full_name: 'tennis/site', default_branch: 'main', private: true, homepage: '' }],
      [`GET ${REPO}/pulls`]: [{ number: 3, title: 'Fix', state: 'open', head: { ref: 'fix' }, base: { ref: 'main' }, user: { login: 'eva' } }],
      [`GET ${REPO}/contents/content/a%20b.md`]: { type: 'file', encoding: 'base64', content: Buffer.from('Grüße').toString('base64'), sha: 's1' },
      [`GET ${REPO}/contents/`]: [{ name: 'content', type: 'dir', size: 0 }],
      [`GET ${REPO}`]: { default_branch: 'main' },
      [`GET ${REPO}/git/ref/heads/main`]: { object: { sha: 'c0' } },
      [`GET ${REPO}/git/commits/c0`]: { tree: { sha: 't0' } },
      [`POST ${REPO}/git/trees`]: { sha: 't1' },
      [`POST ${REPO}/git/commits`]: { sha: 'c1' },
      [`POST ${REPO}/git/refs`]: { ref: 'refs/heads/blog/spring' },
      [`POST ${REPO}/pulls`]: { number: 4, html_url: 'https://github.com/tennis/site/pull/4' },
    });
    expect(good(await call('github_list_repos')).repos).toMatchObject([{ repo: 'tennis/site', defaultBranch: 'main', homepage: null }]);
    expect(good(await call('github_list_pull_requests', { repo: 'tennis/site' })).pullRequests[0]).toMatchObject({ number: 3, branch: 'fix', base: 'main' });
    expect(good(await call('github_read_file', { repo: 'tennis/site', path: 'content/a b.md' })).text).toBe('Grüße');
    expect(good(await call('github_read_file', { repo: 'tennis/site', path: '' })).entries).toEqual([{ name: 'content', type: 'dir', size: 0 }]);
    for (const path of ['../x', '/etc/x', 'a//b']) await expect(call('github_read_file', { repo: 'tennis/site', path })).rejects.toThrow();
    const change = { repo: 'tennis/site', branch: 'blog/spring', title: 'Spring post', files: [{ path: 'content/s.md', content: '# Hi' }, { path: 'old.md', content: null }] };
    const before = calls.length;
    expect((await member('github_open_pull_request', { ...change, confirm: true })).error).toBe('owner_required');
    expect((await call('github_open_pull_request', change)).error).toBe('confirmation_required');
    expect(calls).toHaveLength(before);
    expect(good(await call('github_open_pull_request', { ...change, confirm: true }))).toMatchObject({ number: 4, base: 'main' });
    const sent = Object.fromEntries(calls.filter((c) => c.method === 'POST').map((c) => [c.at.split('/').pop(), c.json]));
    expect(sent['trees']).toEqual({ base_tree: 't0', tree: [{ path: 'content/s.md', mode: '100644', type: 'blob', content: '# Hi' }, { path: 'old.md', mode: '100644', type: 'blob', sha: null }] });
    expect(sent['commits']).toEqual({ message: 'Spring post', tree: 't1', parents: ['c0'] });
    expect(sent['refs']).toEqual({ ref: 'refs/heads/blog/spring', sha: 'c1' });
    expect(sent['pulls']).toEqual({ title: 'Spring post', head: 'blog/spring', base: 'main' });
    expect((await call('github_open_pull_request', { ...change, branch: 'main', confirm: true })).error).toBe('invalid_argument');
    state.answers[`POST ${REPO}/git/refs`] = () => json({ message: 'Reference already exists' }, 422);
    expect((await call('github_open_pull_request', { ...change, confirm: true })).error).toBe('branch_exists');
  });

  it('shows deployments and starts a new one only after a yes', async () => {
    const old = { id: 'dpl_1', name: 'site', readyState: 'READY', target: 'production', url: 'site-abc.vercel.app', createdAt: 1_764_547_200_000, meta: { githubCommitRef: 'main', githubCommitMessage: 'Fix' } };
    const { call, member, last, calls } = await connected(['vercel'], {
      'GET api.vercel.com/v10/projects': { projects: [{ id: 'prj_1', name: 'site', framework: 'nextjs', link: { org: 'tennis', repo: 'site' }, targets: { production: { id: 'dpl_1', readyState: 'READY', alias: ['shop.example'] } } }] },
      'GET api.vercel.com/v7/deployments': { deployments: [{ ...old, id: undefined, uid: 'dpl_1', state: 'READY', readyState: undefined }] },
      'GET api.vercel.com/v13/deployments/dpl_1': old,
      'GET api.vercel.com/v13/deployments/site-abc.vercel.app': old,
      'POST api.vercel.com/v13/deployments': { ...old, id: 'dpl_2', readyState: 'QUEUED' },
    });
    expect(good(await call('vercel_list_projects')).projects).toEqual([{ projectId: 'prj_1', name: 'site', framework: 'nextjs', repo: 'tennis/site', live: { deploymentId: 'dpl_1', state: 'READY', url: 'https://shop.example' } }]);
    expect(last().query['teamId']).toBe('team_1');
    expect(good(await call('vercel_list_deployments', { projectId: 'prj_1' })).deployments[0]).toMatchObject({ deploymentId: 'dpl_1', state: 'READY', branch: 'main' });
    expect(good(await call('vercel_deployment_status', { deployment: 'https://site-abc.vercel.app/' })).deployment.deploymentId).toBe('dpl_1');
    expect((await member('vercel_redeploy', { deployment: 'dpl_1', confirm: true })).error).toBe('owner_required');
    expect((await call('vercel_redeploy', { deployment: 'dpl_1' })).error).toBe('confirmation_required');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(good(await call('vercel_redeploy', { deployment: 'dpl_1', latestCommit: true, confirm: true })).deployment).toMatchObject({ deploymentId: 'dpl_2', state: 'QUEUED' });
    expect([last().query, last().json]).toEqual([{ forceNew: '1', teamId: 'team_1' }, { name: 'site', deploymentId: 'dpl_1', withLatestCommit: true, target: 'production', meta: { action: 'redeploy' } }]);
  });
});

describe('the open web', () => {
  it('reads a page as text, around the words that were asked for', async () => {
    const filler = '<p>Nothing to see here at all.</p>'.repeat(400);
    const html = `<!doctype html><html><head><meta charset="iso-8859-1"><title>Caf\xe9 &amp; Bar</title><meta name="description" content="Best > coffee"><script>var a = '<p>no</p>'</script></head><body><nav>Menu</nav><h1>Hello</h1>${filler}<ul><li>clay court shoes last</li></ul>${filler}</body></html>`;
    let status = 200;
    const { call } = await connected([], {}, {
      download: async () => {
        if (status !== 200) throw new Error(`the server answered HTTP ${status}`);
        return Buffer.from(html, 'latin1');
      },
    });
    const all = good(await call('voc_fetch_url', { url: 'https://cafe.example/' }));
    expect(all).toMatchObject({ title: 'Café & Bar', description: 'Best > coffee', truncated: true });
    expect(all.text.startsWith('Hello\nNothing to see')).toBe(true);
    expect(all.text).not.toMatch(/Menu|var a/);
    expect(good(await call('voc_fetch_url', { url: 'https://cafe.example/', query: 'clay shoes', maxChars: 300 })).text).toContain('- clay court shoes last');
    status = 403;
    expect((await call('voc_fetch_url', { url: 'https://cafe.example/' })).error).toBe('http_403');
    await expect(call('voc_fetch_url', { url: 'http://cafe.example/' })).rejects.toThrow();
  });

  it('searches Reddit and reads threads with one login for the app', async () => {
    const { call, calls, last } = await connected([], {
      'POST www.reddit.com/api/v1/access_token': { access_token: 'rt', expires_in: 3600 },
      'GET oauth.reddit.com/r/10s/search': { data: { children: [{ data: { title: 'Shoes?', selftext: 'Which', subreddit: '10s', score: 9, num_comments: 2, created_utc: 1_764_547_200, permalink: '/r/10s/comments/abc12/shoes/' } }, { data: { title: 'x', over_18: true } }] } },
      'GET oauth.reddit.com/comments/abc12': [{ data: { children: [{ data: { title: 'Shoes?', selftext: 'Which' } }] } }, { data: { children: [{ kind: 't1', data: { body: 'These hurt', score: 5, replies: { data: { children: [{ kind: 't1', data: { body: '[deleted]' } }, { kind: 't1', data: { body: 'Same\nhere', score: 2 } }] } } } }, { kind: 'more', data: {} }] } }],
    });
    const { posts } = good(await call('voc_search_reddit', { query: 'shoes hurt', subreddit: '10s' }));
    expect(posts).toEqual([{ title: 'Shoes?', text: 'Which', subreddit: '10s', score: 9, comments: 2, createdAt: '2025-12-01T00:00:00.000Z', permalink: 'https://www.reddit.com/r/10s/comments/abc12/shoes/' }]);
    expect(last().query).toMatchObject({ q: 'shoes hurt', restrict_sr: 'true', raw_json: '1', t: 'all' });
    expect(last().headers.get('authorization')).toBe('Bearer rt');
    expect(good(await call('voc_fetch_url', { url: posts[0].permalink }))).toMatchObject({ title: 'Shoes?', text: 'Shoes?\nWhich\n(5 points) These hurt\n> (2 points) Same here' });
    expect(calls.filter((c) => c.at.includes('access_token'))).toHaveLength(1);
    expect(calls[0]!.headers.get('user-agent')).toContain('tern');
  });

  it('tests the speed of a page', async () => {
    const { call, last } = await connected([], {
      'GET pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed': {
        id: 'https://shop.example/', loadingExperience: { overall_category: 'SLOW', metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 4100, category: 'SLOW' } } },
        lighthouseResult: { categories: { performance: { score: 0.47 }, seo: { score: 1 } }, audits: { 'largest-contentful-paint': { id: 'largest-contentful-paint', score: 0.1, displayValue: '4.1 s' }, big: { id: 'big', title: 'Reduce images', score: 0.2, details: { overallSavingsMs: 1200 } }, fine: { id: 'fine', title: 'Fine', score: 1 } } },
      },
    });
    const r = good(await call('pagespeed_analyze', { url: 'https://shop.example', categories: ['performance', 'seo'] }));
    expect(r).toMatchObject({ strategy: 'mobile', scores: { performance: 47, seo: 100 }, lab: { largestContentfulPaint: '4.1 s' }, visitors: { overall: 'SLOW', largest_contentful_paint_ms: { percentile: 4100 } }, problems: [{ title: 'Reduce images', savesMs: 1200 }] });
    expect(last().url.searchParams.getAll('category')).toEqual(['performance', 'seo']);
    expect([last().headers.get('x-goog-api-key'), last().url.search.includes('psi-key')]).toEqual(['psi-key', false]);
  });
});

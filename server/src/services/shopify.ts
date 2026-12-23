import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { ApiError, callApi, count, type ApiResponse } from '../networks/http.js';
import { shopifyTokens } from '../networks/oauth.js';
import { Session } from '../networks/session.js';
import type { Channel } from '../networks/types.js';
import { endOfDayInZone, parseDateTimeInZone } from '../time.js';
import { LoginProblem, given, type KeyLogin } from './common.js';

const VERSION = '2026-10';
const endpoint = (shop: string) => `https://${shop}/admin/api/${VERSION}/graphql.json`;

/** Shopify answers with 200 even when it refused the request. */
function dataOf({ body }: ApiResponse): any {
  const e = body.errors?.[0];
  if (!e) return body.data ?? {};
  const code = str(e.extensions?.code) ?? undefined;
  const kind = code === 'THROTTLED' ? 'rate_limit' : code === 'ACCESS_DENIED' ? 'permission' : code === 'INTERNAL_SERVER_ERROR' ? 'transient' : 'rejected';
  throw new ApiError('shopify', { kind, code, message: str(e.message) ?? 'Shopify refused the request' });
}

const SHOP = '{ shop { name myshopifyDomain ianaTimezone currencyCode primaryDomain { url } plan { publicDisplayName } } }';

export const shopifyLogin: KeyLogin = {
  fields: { shop: 'text', clientId: 'text', clientSecret: 'secret' },
  async login(ctx, { shop: input = '', clientId = '', clientSecret = '' }) {
    const typed = input.trim().toLowerCase();
    // People copy the address of the admin, too: admin.shopify.com/store/name
    const name = /^(?:https?:\/\/)?admin\.shopify\.com\/store\/([a-z0-9-]+)/.exec(typed)?.[1] ?? /^(?:https?:\/\/)?([a-z0-9][a-z0-9-]*)(?:\.myshopify\.com)?\/?$/.exec(typed)?.[1];
    if (!name || clientId.includes(':')) throw new LoginProblem('shop');
    const address = `${name}.myshopify.com`;
    const tokens = await shopifyTokens(ctx.fetch, address, `${clientId}:${clientSecret}`);
    const { shop } = dataOf(await callApi(ctx.fetch, 'shopify', { method: 'POST', url: endpoint(address), json: { query: SHOP }, token: tokens.accessToken }));
    return {
      tokens,
      found: {
        account: { id: address, name: str(shop?.name) ?? address },
        channels: [{ id: address, name: str(shop?.name) ?? address, url: str(shop?.primaryDomain?.url), data: { timeZone: str(shop?.ianaTimezone) ?? 'UTC', currency: str(shop?.currencyCode) } }],
      },
    };
  },
};

const gid = (type: string, id: string) => (id.startsWith('gid://') ? id : `gid://shopify/${type}/${id}`);
const plainId = (v: unknown) => String(v ?? '').split('/').pop()!.replace(/\?.*$/, '');
const money = (set: any) => (set?.shopMoney ? { amount: Number(set.shopMoney.amount), currency: str(set.shopMoney.currencyCode) } : null);
const MONEY = '{ shopMoney { amount currencyCode } }';
const VISIT = '{ source landingPage referrerUrl occurredAt utmParameters { source medium campaign content term } }';
const ORDER = `id name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus sourceName discountCodes tags currentTotalPriceSet ${MONEY} totalRefundedSet ${MONEY}
  customer { numberOfOrders } customerJourneySummary { firstVisit ${VISIT} lastVisit ${VISIT} }`;
const PRODUCT = 'id title handle status vendor productType tags totalInventory onlineStoreUrl updatedAt priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount } }';

const visit = (v: any) => v && given({ source: str(v.source) ?? undefined, landingPage: str(v.landingPage) ?? undefined, referrerUrl: str(v.referrerUrl) ?? undefined, utm: v.utmParameters ?? undefined, at: str(v.occurredAt) ?? undefined });
const toOrder = (o: any) => ({
  orderId: plainId(o.id),
  name: str(o.name),
  createdAt: str(o.createdAt),
  ...(o.cancelledAt ? { cancelledAt: o.cancelledAt } : {}),
  payment: str(o.displayFinancialStatus),
  fulfillment: str(o.displayFulfillmentStatus),
  total: money(o.currentTotalPriceSet),
  refunded: money(o.totalRefundedSet),
  source: str(o.sourceName),
  discountCodes: o.discountCodes ?? [],
  tags: o.tags ?? [],
  customerOrders: count(o.customer?.numberOfOrders),
  firstVisit: visit(o.customerJourneySummary?.firstVisit) ?? null,
  lastVisit: visit(o.customerJourneySummary?.lastVisit) ?? null,
});
const toProduct = (p: any) => ({
  productId: plainId(p.id),
  title: str(p.title),
  status: str(p.status),
  url: str(p.onlineStoreUrl),
  handle: str(p.handle),
  vendor: str(p.vendor),
  productType: str(p.productType),
  tags: p.tags ?? [],
  inventory: num(p.totalInventory),
  priceFrom: Number(p.priceRangeV2?.minVariantPrice?.amount ?? 0),
  priceTo: Number(p.priceRangeV2?.maxVariantPrice?.amount ?? 0),
  currency: str(p.priceRangeV2?.minVariantPrice?.currencyCode),
  updatedAt: str(p.updatedAt),
});

const idArg = (what: string) => z.string().regex(/^(gid:\/\/shopify\/\w+\/)?\d+$/, `must be a ${what} id`);
const FIELDS = {
  title: z.string().min(1).max(255).optional(),
  descriptionHtml: z.string().max(100_000).optional(),
  vendor: z.string().max(255).optional(),
  productType: z.string().max(255).optional(),
  tags: z.array(z.string().min(1).max(255)).max(250).optional().describe('Replaces all tags.'),
};

export function registerShopifyTools({ ctx, tool, channelFor, requireOwner, requireConfirm, audit }: Kit): void {
  const shopFor = (a: { workspaceId?: string; shop?: string }) => channelFor(a.workspaceId, 'shopify', a.shop);
  const base = { workspaceId: workspaceIdArg, shop: z.string().max(200).optional().describe('shop from tern_list_connections (name.myshopify.com). Optional when the workspace has exactly one.') };
  const limitArg = (max: number, standard: number) => z.number().int().min(1).max(max).optional().describe(`Default ${standard}, max ${max}.`);
  const queryArg = z.string().max(500).optional();

  const ask = async (shop: Channel, query: string, variables: Record<string, unknown> = {}, changes = false) =>
    dataOf(await new Session(ctx, shop).call({ method: 'POST', url: endpoint(shop.id), json: { query, variables }, publishes: changes, timeoutMs: 60_000 }));

  /** A change that Shopify may refuse with an explanation of its own. */
  const change = async (shop: Channel, name: string, query: string, variables: Record<string, unknown>) => {
    const result = (await ask(shop, query, variables, true))[name] ?? {};
    const errors: any[] = result.userErrors ?? [];
    if (errors.length > 0) throw new ToolError('shopify_rejected', errors.map((e) => str(e.message)).filter(Boolean).join(' '), { errors });
    return result;
  };

  /** Follows Shopify's pages. Small steps, because a query may only cost so much. */
  const listAll = async (shop: Channel, field: string, args: string, fields: string, variables: Record<string, unknown>, limit: number, step: number) => {
    const items: any[] = [];
    let after: string | null = null;
    do {
      const data = await ask(
        shop,
        `query($first: Int!, $after: String, $query: String) { ${field}(first: $first, after: $after, query: $query${args}) { nodes { ${fields} } pageInfo { hasNextPage endCursor } } }`,
        { ...variables, first: Math.min(step, limit - items.length), after },
      );
      items.push(...(data[field]?.nodes ?? []));
      after = data[field]?.pageInfo?.hasNextPage ? data[field].pageInfo.endCursor : null;
    } while (after && items.length < limit);
    return { items, hasMore: after !== null };
  };

  tool(
    'shopify_shop_info',
    { title: 'Shop details', description: 'Name, web address, currency, time zone and plan of the shop.', inputSchema: base, annotations: READ },
    async (a) => {
      const shop = shopFor(a);
      const s = (await ask(shop, SHOP)).shop ?? {};
      return ok({ shop: shop.id, name: str(s.name), url: str(s.primaryDomain?.url), currency: str(s.currencyCode), timeZone: str(s.ianaTimezone), plan: str(s.plan?.publicDisplayName) });
    },
  );

  tool(
    'shopify_list_orders',
    {
      title: 'List orders',
      description:
        'Orders between startDate and endDate (both included, in the time zone of the shop), newest first: orderId, name, createdAt, payment and fulfillment status, total (after edits and refunds), refunded, source, discountCodes, tags, customerOrders (how many this customer has made until today; 1 = only this one), and firstVisit and lastVisit before the order with source, landingPage and utm. query narrows further in Shopify\'s search language, e.g. "discount_code:SPRING10" or "financial_status:paid". Names and addresses are left out. Without a special permission Shopify gives only the last 60 days. hasMore: true means that rowLimit cut the list, so don\'t add it up.',
      inputSchema: { ...base, startDate: dateArg('startDate').optional(), endDate: dateArg('endDate').optional(), query: queryArg, rowLimit: limitArg(500, 50) },
      annotations: READ,
    },
    async (a) => {
      const shop = shopFor(a);
      const zone = str(shop.data['timeZone']) ?? 'UTC';
      const at = (ms: number) => `'${new Date(ms).toISOString()}'`;
      const query = [
        a.startDate && `created_at:>=${at(parseDateTimeInZone(`${a.startDate}T00:00`, zone))}`,
        a.endDate && `created_at:<${at(endOfDayInZone(a.endDate, zone))}`,
        a.query && `(${a.query})`,
      ].filter(Boolean).join(' AND ');
      const { items, hasMore } = await listAll(shop, 'orders', ', sortKey: CREATED_AT, reverse: true', ORDER, { query: query || null }, a.rowLimit ?? 50, 50);
      return ok({ shop: shop.id, timeZone: zone, count: items.length, hasMore, orders: items.map(toOrder) });
    },
  );

  tool(
    'shopify_get_order',
    {
      title: 'Get an order',
      description: 'One order with its items: title, variant, sku, quantity, price. No names or addresses.',
      inputSchema: { ...base, orderId: idArg('order') },
      annotations: READ,
    },
    async (a) => {
      const shop = shopFor(a);
      const { order } = await ask(
        shop,
        `query($id: ID!) { order(id: $id) { ${ORDER} lineItems(first: 100) { nodes { title variantTitle sku quantity currentQuantity originalUnitPriceSet ${MONEY} product { id } } } } }`,
        { id: gid('Order', a.orderId) },
      );
      if (!order) throw new ToolError('not_found', `No order ${a.orderId} in this shop.`);
      return ok({
        shop: shop.id,
        order: {
          ...toOrder(order),
          items: (order.lineItems?.nodes ?? []).map((i: any) => ({
            title: str(i.title),
            variant: str(i.variantTitle),
            sku: str(i.sku),
            quantity: num(i.quantity),
            quantityNow: num(i.currentQuantity),
            unitPrice: money(i.originalUnitPriceSet),
            productId: i.product ? plainId(i.product.id) : null,
          })),
        },
      });
    },
  );

  tool(
    'shopify_list_products',
    {
      title: 'List products',
      description:
        'Products of the shop: productId, title, status (ACTIVE, DRAFT, ARCHIVED, UNLISTED), url, vendor, productType, tags, inventory, priceFrom, priceTo. query is Shopify\'s search language, e.g. "status:active AND tag:summer" or plain words.',
      inputSchema: { ...base, query: queryArg, rowLimit: limitArg(250, 50) },
      annotations: READ,
    },
    async (a) => {
      const shop = shopFor(a);
      const { items, hasMore } = await listAll(shop, 'products', '', PRODUCT, { query: a.query ?? null }, a.rowLimit ?? 50, 50);
      return ok({ shop: shop.id, count: items.length, hasMore, products: items.map(toProduct) });
    },
  );

  tool(
    'shopify_get_product',
    {
      title: 'Get a product',
      description: 'One product with its description, search result texts (seo), images and variants (variantId, title, sku, price, inventory, inventoryItemId).',
      inputSchema: { ...base, productId: idArg('product') },
      annotations: READ,
    },
    async (a) => {
      const shop = shopFor(a);
      const { product: p } = await ask(
        shop,
        `query($id: ID!) { product(id: $id) { ${PRODUCT} descriptionHtml seo { title description } media(first: 20) { nodes { alt preview { image { url } } } }
          variants(first: 100) { nodes { id title sku price compareAtPrice inventoryQuantity inventoryItem { id } } } } }`,
        { id: gid('Product', a.productId) },
      );
      if (!p) throw new ToolError('not_found', `No product ${a.productId} in this shop.`);
      return ok({
        shop: shop.id,
        product: {
          ...toProduct(p),
          descriptionHtml: str(p.descriptionHtml),
          seo: p.seo ?? null,
          images: (p.media?.nodes ?? []).map((m: any) => ({ url: str(m.preview?.image?.url), alt: str(m.alt) })),
          variants: (p.variants?.nodes ?? []).map((v: any) => ({
            variantId: plainId(v.id),
            title: str(v.title),
            sku: str(v.sku),
            price: Number(v.price),
            compareAtPrice: v.compareAtPrice === null ? null : Number(v.compareAtPrice),
            inventory: num(v.inventoryQuantity),
            inventoryItemId: plainId(v.inventoryItem?.id),
          })),
        },
      });
    },
  );

  tool(
    'shopify_list_inventory',
    {
      title: 'List stock',
      description:
        'Stock per variant and location: inventoryItemId, sku, product, variant, tracked, and levels (locationId, location, available). query is Shopify\'s search language for variants, e.g. "sku:TS-01" or "product_id:123" or "inventory_quantity:<5".',
      inputSchema: { ...base, query: queryArg, rowLimit: limitArg(100, 25) },
      annotations: READ,
    },
    async (a) => {
      const shop = shopFor(a);
      const fields = 'id title sku product { id title } inventoryItem { id tracked inventoryLevels(first: 10) { nodes { location { id name } quantities(names: ["available"]) { quantity } } } }';
      const { items, hasMore } = await listAll(shop, 'productVariants', '', fields, { query: a.query ?? null }, a.rowLimit ?? 25, 15);
      return ok({
        shop: shop.id,
        count: items.length,
        hasMore,
        stock: items.map((v) => ({
          inventoryItemId: plainId(v.inventoryItem?.id),
          variantId: plainId(v.id),
          sku: str(v.sku),
          product: str(v.product?.title),
          productId: plainId(v.product?.id),
          variant: str(v.title),
          tracked: v.inventoryItem?.tracked === true,
          levels: (v.inventoryItem?.inventoryLevels?.nodes ?? []).map((l: any) => ({ locationId: plainId(l.location?.id), location: str(l.location?.name), available: num(l.quantities?.[0]?.quantity) })),
        })),
      });
    },
  );

  tool(
    'shopify_list_locations',
    { title: 'List shop locations', description: 'Stores and warehouses of the shop: locationId, name, active, city, country.', inputSchema: base, annotations: READ },
    async (a) => {
      const shop = shopFor(a);
      const data = await ask(shop, '{ locations(first: 100, includeInactive: true) { nodes { id name isActive address { city countryCode } } } }');
      const locations = (data.locations?.nodes ?? []).map((l: any) => ({ locationId: plainId(l.id), name: str(l.name), active: l.isActive === true, city: str(l.address?.city), country: str(l.address?.countryCode) }));
      return ok({ shop: shop.id, count: locations.length, locations });
    },
  );

  tool(
    'shopify_list_customers',
    {
      title: 'List customers',
      description:
        'Customers of the shop: customerId, orders, amountSpent, country, tags, createdAt, lastOrderAt. query is Shopify\'s search language, e.g. "orders_count:>3" or "total_spent:>200". includeContact: true adds name and email: only when the user asks for them, and never put them anywhere public.',
      inputSchema: { ...base, query: queryArg, includeContact: z.boolean().optional(), rowLimit: limitArg(250, 50) },
      annotations: READ,
    },
    async (a) => {
      const shop = shopFor(a);
      const contact = a.includeContact ? 'displayName defaultEmailAddress { emailAddress marketingState }' : '';
      const fields = `id numberOfOrders amountSpent { amount currencyCode } tags createdAt lastOrder { createdAt } defaultAddress { countryCodeV2 } ${contact}`;
      const { items, hasMore } = await listAll(shop, 'customers', '', fields, { query: a.query ?? null }, a.rowLimit ?? 50, 50);
      return ok({
        shop: shop.id,
        count: items.length,
        hasMore,
        customers: items.map((c) => ({
          customerId: plainId(c.id),
          ...(a.includeContact ? { name: str(c.displayName), email: str(c.defaultEmailAddress?.emailAddress), emailMarketing: str(c.defaultEmailAddress?.marketingState) } : {}),
          orders: count(c.numberOfOrders),
          amountSpent: Number(c.amountSpent?.amount ?? 0),
          currency: str(c.amountSpent?.currencyCode),
          country: str(c.defaultAddress?.countryCodeV2),
          tags: c.tags ?? [],
          createdAt: str(c.createdAt),
          lastOrderAt: str(c.lastOrder?.createdAt),
        })),
      });
    },
  );

  tool(
    'shopify_create_product',
    {
      title: 'Create a product draft',
      description: 'Adds a product as a DRAFT that customers can\'t see, with an optional price. Returns adminUrl for the user to add photos and check it.',
      inputSchema: { ...base, ...FIELDS, title: z.string().min(1).max(255), price: z.number().min(0).max(1_000_000).optional().describe('In the currency of the shop.') },
      annotations: WRITE,
    },
    async (a) => {
      const shop = shopFor(a);
      const { product: p } = await change(
        shop,
        'productCreate',
        `mutation($product: ProductCreateInput!) { productCreate(product: $product) { product { ${PRODUCT} variants(first: 1) { nodes { id } } } userErrors { field message } } }`,
        { product: { ...given({ title: a.title, descriptionHtml: a.descriptionHtml, vendor: a.vendor, productType: a.productType, tags: a.tags }), status: 'DRAFT' } },
      );
      audit(shop, 'create_product', { productId: plainId(p?.id) });
      let price = a.price;
      let note: string | undefined;
      try {
        if (price !== undefined) await setPrices(shop, p.id, [{ id: p.variants?.nodes?.[0]?.id, price: price.toFixed(2) }]);
      } catch (err) {
        // The product is there: an error alone would make somebody create it again.
        price = undefined;
        note = `The draft exists, but its price could not be set (${err instanceof Error ? err.message : String(err)}). Set it with shopify_update_product; don't create the product again.`;
      }
      const product = toProduct(p);
      return ok({
        created: true,
        shop: shop.id,
        product: price === undefined ? product : { ...product, priceFrom: price, priceTo: price },
        adminUrl: `https://admin.shopify.com/store/${shop.id.replace('.myshopify.com', '')}/products/${product.productId}`,
        ...(note ? { note } : {}),
      });
    },
  );

  const setPrices = (shop: Channel, productId: string, variants: Array<Record<string, unknown>>) =>
    change(
      shop,
      'productVariantsBulkUpdate',
      'mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) { productVariants { id price } userErrors { field message } } }',
      { productId, variants },
    );

  tool(
    'shopify_update_product',
    {
      title: 'Change a product',
      description:
        'Changes the given fields of a product and leaves the rest: texts, seoTitle and seoDescription (what Google shows), tags, status, and prices per variant. status ACTIVE makes it visible wherever it is published. Changing a DRAFT is free; anything else takes an owner and confirm: true after the user saw old and new values.',
      inputSchema: {
        ...base,
        productId: idArg('product'),
        ...FIELDS,
        seoTitle: z.string().max(255).optional(),
        seoDescription: z.string().max(1000).optional(),
        status: z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
        prices: z
          .array(z.object({ variantId: idArg('variant'), price: z.number().min(0).max(1_000_000), compareAtPrice: z.number().min(0).max(1_000_000).nullable().optional() }))
          .min(1)
          .max(100)
          .optional(),
        confirm: confirmArg,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const shop = shopFor(a);
      const id = gid('Product', a.productId);
      const seo = given({ title: a.seoTitle, description: a.seoDescription });
      const fields = given({
        title: a.title,
        descriptionHtml: a.descriptionHtml,
        vendor: a.vendor,
        productType: a.productType,
        tags: a.tags,
        status: a.status,
        seo: Object.keys(seo).length > 0 ? seo : undefined,
      });
      if (Object.keys(fields).length === 0 && !a.prices) throw new ToolError('invalid_argument', 'Say what to change.');
      const { product: before } = await ask(shop, 'query($id: ID!) { product(id: $id) { status } }', { id });
      if (!before) throw new ToolError('not_found', `No product ${a.productId} in this shop.`);
      if (before.status !== 'DRAFT' || (a.status && a.status !== 'DRAFT')) {
        requireOwner(shop.workspaceId, 'Changing a product that is or goes live');
        requireConfirm(a.confirm, 'Changing a product that is or goes live', 'changes the shop. Show the user the old and new values');
      }
      // Prices first: a product must not go live with the old ones.
      if (a.prices) {
        await setPrices(shop, id, a.prices.map((p) => ({ id: gid('ProductVariant', p.variantId), price: p.price.toFixed(2), ...(p.compareAtPrice === undefined ? {} : { compareAtPrice: p.compareAtPrice?.toFixed(2) ?? null }) })));
        audit(shop, 'update_prices', { productId: plainId(id), prices: a.prices });
      }
      if (Object.keys(fields).length > 0) {
        await change(shop, 'productUpdate', 'mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id } userErrors { field message } } }', { product: { id, ...fields } });
        audit(shop, 'update_product', { productId: plainId(id), fields: Object.keys(fields) });
      }
      const { product } = await ask(shop, `query($id: ID!) { product(id: $id) { ${PRODUCT} } }`, { id });
      return ok({ updated: true, shop: shop.id, statusBefore: str(before.status), product: toProduct(product ?? {}) });
    },
  );

  tool(
    'shopify_set_inventory',
    {
      title: 'Set the stock of a variant',
      description:
        'Sets how many of a variant are available at a location. availableNow is the number from shopify_list_inventory: if something was sold since, Shopify refuses and nothing changes. Owners only; requires confirm: true after the user saw the old and new number.',
      inputSchema: { ...base, inventoryItemId: idArg('inventory item'), locationId: idArg('location'), availableNow: z.number().int(), available: z.number().int().min(0).max(1_000_000), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const shop = shopFor(a);
      requireOwner(shop.workspaceId, 'Setting the stock');
      requireConfirm(a.confirm, 'Setting the stock', 'changes what customers can buy. Show the user the product, the old and the new number');
      await change(
        shop,
        'inventorySetQuantities',
        'mutation($input: InventorySetQuantitiesInput!, $key: String!) { inventorySetQuantities(input: $input) @idempotent(key: $key) { inventoryAdjustmentGroup { id } userErrors { code field message } } }',
        {
          input: {
            name: 'available',
            reason: 'correction',
            quantities: [{ inventoryItemId: gid('InventoryItem', a.inventoryItemId), locationId: gid('Location', a.locationId), quantity: a.available, changeFromQuantity: a.availableNow }],
          },
          key: crypto.randomUUID(),
        },
      );
      audit(shop, 'set_inventory', { inventoryItemId: plainId(a.inventoryItemId), locationId: plainId(a.locationId), from: a.availableNow, to: a.available });
      return ok({ updated: true, shop: shop.id, inventoryItemId: plainId(a.inventoryItemId), locationId: plainId(a.locationId), before: a.availableNow, available: a.available });
    },
  );
}

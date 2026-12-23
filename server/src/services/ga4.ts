import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, confirmArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { Session } from '../networks/session.js';
import { listChannels } from '../networks/store.js';
import type { Channel, Discovered } from '../networks/types.js';
import { allPages, googleUser, withSession, withToken } from './common.js';

const DATA = 'https://analyticsdata.googleapis.com/v1beta';
const ADMIN = 'https://analyticsadmin.googleapis.com/v1beta';

export async function discoverAnalytics(ctx: AppContext, token: string): Promise<Discovered> {
  const [account, summaries] = await Promise.all([
    googleUser(ctx, 'ga4', token),
    allPages(withToken(ctx, 'ga4', token), `${ADMIN}/accountSummaries`, { pageSize: 200 }, 'accountSummaries'),
  ]);
  const channels = summaries.flatMap((a) =>
    (a.propertySummaries ?? []).map((p: any) => {
      const id = String(p.property).replace(/^properties\//, '');
      return { id, name: str(p.displayName) ?? id, handle: str(a.displayName), url: `https://analytics.google.com/analytics/web/#/p${id}` };
    }),
  );
  return { account, channels };
}

interface Report {
  startDate: string;
  endDate: string;
  metrics: string[];
  dimensions?: string[];
  dimensionFilter?: unknown;
  metricFilter?: unknown;
  /** "-sessions" for the most sessions first. Default: the first metric, largest first. */
  sort?: string;
  rowLimit?: number;
}

async function runReport(ctx: AppContext, property: Channel, q: Report) {
  const sort = q.sort ?? (q.dimensions?.length ? `-${q.metrics[0]}` : undefined);
  const name = sort?.replace(/^-/, '');
  const by = q.metrics.includes(name ?? '') ? { metric: { metricName: name } } : { dimension: { dimensionName: name } };
  const { body } = await new Session(ctx, property).call({
    method: 'POST',
    url: `${DATA}/properties/${property.id}:runReport`,
    json: {
      dateRanges: [{ startDate: q.startDate, endDate: q.endDate }],
      metrics: q.metrics.map((m) => ({ name: m })),
      dimensions: (q.dimensions ?? []).map((d) => ({ name: d })),
      dimensionFilter: q.dimensionFilter,
      metricFilter: q.metricFilter,
      orderBys: sort && [{ ...by, desc: sort.startsWith('-') }],
      limit: String(q.rowLimit ?? 100),
    },
  });
  const dimensions: string[] = (body.dimensionHeaders ?? []).map((h: any) => h.name);
  const metrics: string[] = (body.metricHeaders ?? []).map((h: any) => h.name);
  const rows: Array<Record<string, string | number | null>> = (body.rows ?? []).map((r: any) => ({
    ...Object.fromEntries(dimensions.map((d, i) => [d, str(r.dimensionValues?.[i]?.value)])),
    ...Object.fromEntries(metrics.map((m, i) => [m, Number(r.metricValues?.[i]?.value ?? 0)])),
  }));
  const meta = body.metadata ?? {};
  return {
    rowCount: num(body.rowCount) ?? 0,
    rows,
    metadata: { timeZone: str(meta.timeZone), currencyCode: str(meta.currencyCode) },
    // Google hides rows with few people, and folds rare values into "(other)".
    ...(meta.subjectToThresholding ? { thresholded: true } : {}),
    ...(meta.dataLossFromOtherRow ? { hasOtherRow: true } : {}),
  };
}

const propertyIdArg = z.string().regex(/^\d+$/).optional().describe('Property id from ga4_list_properties. Optional when the workspace has exactly one.');
const dayArg = z
  .string()
  .regex(/^(\d{4}-\d{2}-\d{2}|today|yesterday|\d{1,4}daysAgo)$/, 'must be YYYY-MM-DD, "today", "yesterday" or "28daysAgo"')
  .describe("In the property's time zone; both dates are included.");
const nameArg = z.string().regex(/^[A-Za-z0-9_]+(:[A-Za-z0-9_[\]]+)?$/, 'must be a GA4 API name such as sessions or customEvent:plan');
/** Tern's own reports call key events "conversions", the word people know. */
const renamed = (rows: Array<Record<string, unknown>>) => rows.map(({ keyEvents, ...r }) => (keyEvents === undefined ? r : { ...r, conversions: keyEvents }));

export function registerAnalyticsTools({ ctx, tool, workspaceFor, channelFor, requireOwner, requireConfirm, audit }: Kit): void {
  const propertyFor = (a: { workspaceId?: string; propertyId?: string }) => channelFor(a.workspaceId, 'ga4', a.propertyId);
  const base = { workspaceId: workspaceIdArg, propertyId: propertyIdArg };
  const period = { startDate: dayArg, endDate: dayArg };

  tool(
    'ga4_list_properties',
    {
      title: 'List Google Analytics properties',
      description: 'Connected Google Analytics (GA4) properties: propertyId, name, accountName.',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const found = listChannels(ctx.db, workspaceFor(a.workspaceId), 'ga4');
      if (found.length === 0) propertyFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ properties: found.map((p) => ({ propertyId: p.id, name: p.name, accountName: p.handle })) });
    },
  );

  tool(
    'ga4_run_report',
    {
      title: 'Google Analytics report',
      description:
        'Any GA4 report. metrics, e.g. sessions, engagedSessions, totalUsers, newUsers, engagementRate, bounceRate, averageSessionDuration, screenPageViews, keyEvents, eventCount, totalRevenue. dimensions, e.g. date, isoYearIsoWeek, dayOfWeekName, hour, sessionDefaultChannelGroup, sessionSource, sessionMedium, sessionCampaignName, sessionManualAdContent, landingPage, pagePath, country, city, deviceCategory, eventName. dimensionFilter and metricFilter take the API\'s own form: {filter: {fieldName, stringFilter: {matchType: "EXACT" | "CONTAINS" | "PARTIAL_REGEXP", value}}}, or {andGroup: {expressions: [...]}}, {orGroup: ...}, {notExpression: ...}. sort: "-sessions" or "date"; default: first metric, largest first. rowCount says how many rows there are in all. Days and hours are in metadata.timeZone.',
      inputSchema: {
        ...base,
        ...period,
        metrics: z.array(nameArg).min(1).max(10),
        dimensions: z.array(nameArg).max(9).optional(),
        dimensionFilter: z.record(z.string(), z.unknown()).optional(),
        metricFilter: z.record(z.string(), z.unknown()).optional(),
        sort: z.string().regex(/^-?[A-Za-z0-9_:[\]]+$/).optional(),
        rowLimit: rowLimitArg(10_000, 100),
      },
      annotations: READ,
    },
    async (a) => {
      const property = propertyFor(a);
      return ok({ propertyId: property.id, startDate: a.startDate, endDate: a.endDate, ...(await runReport(ctx, property, a)) });
    },
  );

  /** A ready-made report. */
  const reportTool = (
    name: string,
    title: string,
    description: string,
    report: (a: { by?: string; eventName?: string }) => Pick<Report, 'metrics' | 'dimensions' | 'dimensionFilter' | 'sort'>,
    extra: { by?: z.ZodOptional<z.ZodString> | z.ZodOptional<z.ZodEnum<any>>; eventName?: z.ZodOptional<z.ZodString> } = {},
  ) =>
    tool(
      name,
      { title, description, inputSchema: { ...base, ...period, ...extra, rowLimit: rowLimitArg(1000, 100) }, annotations: READ },
      async (a: any) => {
        const property = propertyFor(a);
        const r = await runReport(ctx, property, { startDate: a.startDate, endDate: a.endDate, rowLimit: a.rowLimit, ...report(a) });
        return ok({ propertyId: property.id, startDate: a.startDate, endDate: a.endDate, ...r, rows: renamed(r.rows) });
      },
    );
  const event = (name: string | undefined) => name && { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: name } } };
  const eventNameArg = { eventName: z.string().max(40).optional().describe('Only this event.') };

  reportTool(
    'ga4_traffic_sources',
    'Where website visits come from',
    'One total per sessionDefaultChannelGroup (Organic Search, Organic Social, Direct, Referral, Paid Social ...) for the period: sessions, engagedSessions, totalUsers, newUsers, conversions (key events). by: "source" splits by sessionSource and sessionMedium instead.',
    (a) => ({
      dimensions: a.by === 'source' ? ['sessionSource', 'sessionMedium'] : ['sessionDefaultChannelGroup'],
      metrics: ['sessions', 'engagedSessions', 'totalUsers', 'newUsers', 'keyEvents'],
    }),
    { by: z.enum(['channel', 'source']).optional() },
  );
  reportTool(
    'ga4_landing_pages',
    'First pages of website visits',
    'Per landingPage: sessions, engagedSessions, bounceRate (0-1), averageSessionDuration (seconds), conversions (key events). Conversion rate = conversions / sessions.',
    () => ({ dimensions: ['landingPage'], metrics: ['sessions', 'engagedSessions', 'bounceRate', 'averageSessionDuration', 'keyEvents'] }),
  );
  reportTool('ga4_events', 'Website events', 'Per eventName: eventCount, totalUsers, conversions (above 0 only for key events).', () => ({
    dimensions: ['eventName'],
    metrics: ['eventCount', 'totalUsers', 'keyEvents'],
  }));
  reportTool(
    'ga4_events_by_page',
    'Website events by page',
    'Per eventName and pagePath: eventCount, totalUsers.',
    (a) => ({ dimensions: ['eventName', 'pagePath'], metrics: ['eventCount', 'totalUsers'], dimensionFilter: event(a.eventName) || undefined }),
    eventNameArg,
  );
  reportTool(
    'ga4_events_by_channel',
    'Website events by channel',
    'Per eventName and sessionDefaultChannelGroup: eventCount, totalUsers.',
    (a) => ({
      dimensions: ['eventName', 'sessionDefaultChannelGroup'],
      metrics: ['eventCount', 'totalUsers'],
      dimensionFilter: event(a.eventName) || undefined,
    }),
    eventNameArg,
  );
  const FUNNEL = ['view_item', 'add_to_cart', 'begin_checkout', 'add_shipping_info', 'add_payment_info', 'purchase'];
  tool(
    'ga4_ecommerce_funnel',
    {
      title: 'Shop funnel',
      description: `People and events per step of a shop: ${FUNNEL.join(', ')}. Each step counts everyone who did it in the period, in whatever order. A step with 0 may simply not be measured on the website.`,
      inputSchema: { ...base, ...period },
      annotations: READ,
    },
    async (a) => {
      const property = propertyFor(a);
      const r = await runReport(ctx, property, {
        startDate: a.startDate,
        endDate: a.endDate,
        dimensions: ['eventName'],
        metrics: ['totalUsers', 'eventCount'],
        dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: FUNNEL } } },
      });
      const steps = FUNNEL.map((step) => {
        const row = r.rows.find((x) => x['eventName'] === step);
        return { step, totalUsers: row?.['totalUsers'] ?? 0, eventCount: row?.['eventCount'] ?? 0 };
      });
      return ok({ propertyId: property.id, startDate: a.startDate, endDate: a.endDate, steps });
    },
  );
  reportTool(
    'ga4_ecommerce_by_category',
    'Shop numbers by product category',
    'Per itemCategory: itemsViewed, itemsAddedToCart, itemsPurchased, itemRevenue (in metadata.currencyCode). by: "itemName" lists products instead.',
    (a) => ({ dimensions: [a.by ?? 'itemCategory'], metrics: ['itemsViewed', 'itemsAddedToCart', 'itemsPurchased', 'itemRevenue'], sort: '-itemRevenue' }),
    { by: z.enum(['itemCategory', 'itemName']).optional() },
  );
  reportTool(
    'ga4_geo',
    'Website visitors by place',
    'Per country (by: "region" or "city" for finer rows): sessions, engagedSessions, totalUsers, conversions (key events). Many sessions with next to no engaged ones are usually bots.',
    (a) => ({
      dimensions: a.by && a.by !== 'country' ? ['country', a.by] : ['country'],
      metrics: ['sessions', 'engagedSessions', 'totalUsers', 'keyEvents'],
    }),
    { by: z.enum(['country', 'region', 'city']).optional() },
  );
  reportTool(
    'ga4_tech',
    'Website visitors by device',
    'Per deviceCategory (by: "browser" or "operatingSystem" for those): sessions, engagedSessions, bounceRate (0-1), averageSessionDuration (seconds), conversions (key events).',
    (a) => ({ dimensions: [a.by ?? 'deviceCategory'], metrics: ['sessions', 'engagedSessions', 'bounceRate', 'averageSessionDuration', 'keyEvents'] }),
    { by: z.enum(['deviceCategory', 'browser', 'operatingSystem']).optional() },
  );

  /** Lists a part of the property's setup. */
  const setupTool = (name: string, title: string, description: string, part: string, key: string, row: (x: any) => Record<string, unknown>) =>
    tool(name, { title, description, inputSchema: base, annotations: READ }, async (a) => {
      const property = propertyFor(a);
      const items = await allPages(withSession(new Session(ctx, property)), `${ADMIN}/properties/${property.id}/${part}`, { pageSize: 200 }, part);
      return ok({ propertyId: property.id, count: items.length, [key]: items.map(row) });
    });
  setupTool('ga4_list_key_events', 'List key events', 'What counts as a conversion in this property: eventName, countingMethod, createdTime.', 'keyEvents', 'keyEvents', (e) => ({
    eventName: str(e.eventName),
    countingMethod: str(e.countingMethod),
    createdTime: str(e.createTime),
  }));
  setupTool(
    'ga4_list_custom_dimensions',
    'List custom dimensions',
    'Custom dimensions of the property: name for ga4_run_report (such as customEvent:plan), displayName, scope, description.',
    'customDimensions',
    'customDimensions',
    (d) => ({
      name: `${{ USER: 'customUser', ITEM: 'customItem' }[d.scope as string] ?? 'customEvent'}:${d.parameterName}`,
      displayName: str(d.displayName),
      scope: str(d.scope),
      description: str(d.description),
    }),
  );
  setupTool('ga4_list_data_streams', 'List data streams', 'Websites and apps that send data to the property: type, name, measurementId, url.', 'dataStreams', 'dataStreams', (s) => ({
    type: str(s.type),
    name: str(s.displayName),
    measurementId: str(s.webStreamData?.measurementId),
    url: str(s.webStreamData?.defaultUri),
  }));

  const WHY = 'changes what the property measures. Tell the user exactly what will be added';
  const eventArg = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, 'starts with a letter; letters, digits and _ only; up to 40 characters');

  tool(
    'ga4_create_key_event',
    {
      title: 'Count an event as a conversion',
      description:
        'Marks an event as a key event from now on (past data stays as it is). countingMethod: ONCE_PER_EVENT (default) or ONCE_PER_SESSION. Owners only; requires confirm: true.',
      inputSchema: { ...base, eventName: eventArg, countingMethod: z.enum(['ONCE_PER_EVENT', 'ONCE_PER_SESSION']).optional(), confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const property = propertyFor(a);
      requireOwner(property.workspaceId, 'Adding a key event');
      requireConfirm(a.confirm, 'Adding a key event', WHY);
      const { body } = await new Session(ctx, property).call({
        method: 'POST',
        url: `${ADMIN}/properties/${property.id}/keyEvents`,
        json: { eventName: a.eventName, countingMethod: a.countingMethod ?? 'ONCE_PER_EVENT' },
        publishes: true,
      });
      audit(property, 'create_key_event', { eventName: a.eventName });
      return ok({ created: true, eventName: str(body.eventName), countingMethod: str(body.countingMethod) });
    },
  );

  tool(
    'ga4_create_custom_dimension',
    {
      title: 'Add a custom dimension',
      description:
        'Makes an event parameter, user property or item parameter usable in reports from now on. GA4 can archive a custom dimension but never change its parameter or scope. Owners only; requires confirm: true.',
      inputSchema: {
        ...base,
        parameterName: eventArg,
        displayName: z.string().min(1).max(82),
        scope: z.enum(['EVENT', 'USER', 'ITEM']),
        description: z.string().max(150).optional(),
        confirm: confirmArg,
      },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const property = propertyFor(a);
      requireOwner(property.workspaceId, 'Adding a custom dimension');
      if (a.scope === 'USER' && a.parameterName.length > 24) throw new ToolError('invalid_argument', 'A user property name has at most 24 characters.');
      requireConfirm(a.confirm, 'Adding a custom dimension', WHY);
      const { body } = await new Session(ctx, property).call({
        method: 'POST',
        url: `${ADMIN}/properties/${property.id}/customDimensions`,
        json: { parameterName: a.parameterName, displayName: a.displayName, scope: a.scope, description: a.description },
        publishes: true,
      });
      audit(property, 'create_custom_dimension', { parameterName: a.parameterName });
      return ok({ created: true, parameterName: str(body.parameterName), displayName: str(body.displayName), scope: str(body.scope) });
    },
  );
}

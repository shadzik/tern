import { z } from 'zod';
import type { AppContext } from '../context.js';
import { DESTRUCTIVE, READ, WRITE, confirmArg, dateArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ToolError, ok } from '../mcp/util.js';
import { str } from '../meta/instagram.js';
import { ApiError, count } from '../networks/http.js';
import { Session } from '../networks/session.js';
import { listChannels } from '../networks/store.js';
import type { Channel, Discovered } from '../networks/types.js';
import { checkRange, googleUser, withToken } from './common.js';

const API = 'https://searchconsole.googleapis.com';
const SITES = `${API}/webmasters/v3/sites`;
const enc = encodeURIComponent;

export async function discoverSearchConsole(ctx: AppContext, token: string): Promise<Discovered> {
  const [account, { siteEntry = [] }] = await Promise.all([googleUser(ctx, 'gsc', token), withToken(ctx, 'gsc', token)(SITES, {})]);
  return {
    account,
    channels: siteEntry
      // Google also lists sites that this person never proved to own; nothing about them can be read.
      .filter((s: any) => !/unverified/i.test(String(s.permissionLevel)))
      .map((s: any) => ({ id: String(s.siteUrl), name: String(s.siteUrl).replace(/^sc-domain:/, ''), data: { permission: str(s.permissionLevel) } })),
  };
}

const siteUrlArg = z
  .string()
  .max(500)
  .optional()
  .describe('siteUrl from gsc_list_sites, exactly as given there ("sc-domain:example.com" or "https://example.com/"). Optional when the workspace has exactly one.');
const pageUrlArg = z.string().url().max(2000).refine((u) => /^https?:\/\//i.test(u), 'must be a web address');
const DIMENSIONS = ['query', 'page', 'country', 'device', 'date', 'hour', 'searchAppearance'] as const;
const OPERATORS = ['equals', 'notEquals', 'contains', 'notContains', 'includingRegex', 'excludingRegex'] as const;

async function inspect(ctx: AppContext, site: Channel, url: string) {
  const { body } = await new Session(ctx, site).call({
    method: 'POST',
    url: `${API}/v1/urlInspection/index:inspect`,
    json: { inspectionUrl: url, siteUrl: site.id, languageCode: 'en-US' },
    timeoutMs: 60_000,
  });
  return body.inspectionResult ?? {};
}

const toSitemap = (s: any) => ({
  sitemapUrl: str(s.path),
  type: str(s.type),
  isIndex: s.isSitemapsIndex === true,
  isPending: s.isPending === true,
  lastSubmitted: str(s.lastSubmitted),
  lastDownloaded: str(s.lastDownloaded),
  errors: count(s.errors),
  warnings: count(s.warnings),
  contents: (s.contents ?? []).map((c: any) => ({ type: str(c.type), submitted: count(c.submitted) })),
});

export function registerSearchConsoleTools({ ctx, tool, workspaceFor, channelFor, requireOwner, requireConfirm, audit }: Kit): void {
  const siteFor = (a: { workspaceId?: string; siteUrl?: string }) => channelFor(a.workspaceId, 'gsc', a.siteUrl);
  const base = { workspaceId: workspaceIdArg, siteUrl: siteUrlArg };

  tool(
    'gsc_list_sites',
    {
      title: 'List Search Console sites',
      description: 'Connected Google Search Console properties: siteUrl and permission (siteOwner, siteFullUser, siteRestrictedUser).',
      inputSchema: { workspaceId: workspaceIdArg },
      annotations: READ,
    },
    async (a) => {
      const sites = listChannels(ctx.db, workspaceFor(a.workspaceId), 'gsc');
      if (sites.length === 0) siteFor(a); // Explains that nothing is connected and where to connect it.
      return ok({ sites: sites.map((s) => ({ siteUrl: s.id, permission: s.data['permission'] })) });
    },
  );

  tool(
    'gsc_search_analytics',
    {
      title: 'Google Search numbers',
      description:
        'How the site did in Google Search between startDate and endDate (both included, Pacific time; Google is 2-3 days behind, 16 months are kept). dimensions: query, page, country, device, date, searchAppearance (hour only with dataState "hourly_all"). Each row has its dimensions plus clicks, impressions, ctr (0-1), position. type: web (default), image, video, news, discover, googleNews. dimensionFilterGroups: [{filters: [{dimension, operator, expression}]}] with operator equals, notEquals, contains, notContains, includingRegex or excludingRegex; all filters must match. Google leaves out rare queries for privacy, so the rows add up to less than the total. Without dimensions you get one row of totals.',
      inputSchema: {
        ...base,
        startDate: dateArg('startDate'),
        endDate: dateArg('endDate'),
        dimensions: z.array(z.enum(DIMENSIONS)).max(5).optional(),
        type: z.enum(['web', 'image', 'video', 'news', 'discover', 'googleNews']).optional(),
        dimensionFilterGroups: z
          .array(
            z.object({
              groupType: z.literal('and').optional(),
              filters: z
                .array(z.object({ dimension: z.enum(['query', 'page', 'country', 'device', 'searchAppearance']), operator: z.enum(OPERATORS).optional(), expression: z.string().min(1).max(4096) }))
                .min(1)
                .max(20),
            }),
          )
          .max(5)
          .optional(),
        dataState: z.enum(['final', 'all', 'hourly_all']).optional().describe('"all" includes the newest days, whose numbers still change. Default "final".'),
        rowLimit: rowLimitArg(25_000, 100),
        startRow: z.number().int().min(0).optional().describe('For the rows after the first rowLimit.'),
      },
      annotations: READ,
    },
    async (a) => {
      checkRange(a);
      const site = siteFor(a);
      const { body } = await new Session(ctx, site).call({
        method: 'POST',
        url: `${SITES}/${enc(site.id)}/searchAnalytics/query`,
        json: {
          startDate: a.startDate,
          endDate: a.endDate,
          dimensions: a.dimensions,
          type: a.type,
          dimensionFilterGroups: a.dimensionFilterGroups,
          dataState: a.dataState,
          rowLimit: a.rowLimit ?? 100,
          startRow: a.startRow,
        },
        timeoutMs: 60_000,
      });
      const rows = (body.rows ?? []).map(({ keys = [], ...numbers }: any) => ({
        ...Object.fromEntries((a.dimensions ?? []).map((d, i) => [d, keys[i] ?? null])),
        ...numbers,
      }));
      return ok({ siteUrl: site.id, startDate: a.startDate, endDate: a.endDate, count: rows.length, rows, ...(body.metadata ? { metadata: body.metadata } : {}) });
    },
  );

  tool(
    'gsc_url_inspection',
    {
      title: 'Inspect a page in Google',
      description:
        "What Google knows about one page of the site: verdict, coverageState, lastCrawlTime, robots and indexing state, Google's and the page's own canonical address, sitemaps, rich results. This is the last crawled version, not a live test.",
      inputSchema: { ...base, url: pageUrlArg },
      annotations: READ,
    },
    async (a) => {
      const site = siteFor(a);
      const { indexStatusResult: i = {}, richResultsResult: rich, inspectionResultLink } = await inspect(ctx, site, a.url);
      return ok({
        siteUrl: site.id,
        url: a.url,
        ...i,
        richResults: (rich?.detectedItems ?? []).map((r: any) => ({
          type: str(r.richResultType),
          issues: (r.items ?? []).flatMap((x: any) => (x.issues ?? []).map((p: any) => `${p.severity}: ${p.issueMessage}`)),
        })),
        link: str(inspectionResultLink),
      });
    },
  );

  tool(
    'gsc_get_indexing_status',
    {
      title: 'Check whether pages are in Google',
      description: 'For up to 10 pages of the site at once: verdict (PASS = in Google), coverageState, lastCrawlTime. Google allows 2,000 checks per site and day.',
      inputSchema: { ...base, urls: z.array(pageUrlArg).min(1).max(10) },
      annotations: READ,
    },
    async (a) => {
      const site = siteFor(a);
      const pages = await Promise.all(
        [...new Set(a.urls)].map(async (url) => {
          try {
            const i = (await inspect(ctx, site, url)).indexStatusResult ?? {};
            return { url, verdict: str(i.verdict), coverageState: str(i.coverageState), lastCrawlTime: str(i.lastCrawlTime) };
          } catch (err) {
            // An address outside the property concerns only that address.
            if (err instanceof ApiError && err.kind === 'rejected') return { url, error: err.message };
            throw err;
          }
        }),
      );
      return ok({ siteUrl: site.id, pages });
    },
  );

  tool(
    'gsc_list_sitemaps',
    {
      title: 'List sitemaps',
      description: 'Sitemaps submitted for the site: sitemapUrl, lastSubmitted, lastDownloaded, isPending, errors, warnings, submitted pages per type.',
      inputSchema: base,
      annotations: READ,
    },
    async (a) => {
      const site = siteFor(a);
      const body = await new Session(ctx, site).get(`${SITES}/${enc(site.id)}/sitemaps`);
      const sitemaps = (body.sitemap ?? []).map(toSitemap);
      return ok({ siteUrl: site.id, count: sitemaps.length, sitemaps });
    },
  );

  tool(
    'gsc_get_sitemap',
    { title: 'Get a sitemap', description: 'Status of one submitted sitemap.', inputSchema: { ...base, sitemapUrl: pageUrlArg }, annotations: READ },
    async (a) => {
      const site = siteFor(a);
      return ok({ siteUrl: site.id, sitemap: toSitemap(await new Session(ctx, site).get(`${SITES}/${enc(site.id)}/sitemaps/${enc(a.sitemapUrl)}`)) });
    },
  );

  tool(
    'gsc_submit_sitemap',
    {
      title: 'Submit a sitemap',
      description: 'Tells Google about a sitemap of the site, or asks it to read one again. Requires confirm: true.',
      inputSchema: { ...base, sitemapUrl: pageUrlArg, confirm: confirmArg },
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const site = siteFor(a);
      requireConfirm(a.confirm, 'Submitting a sitemap', 'changes the Search Console account. Show the user the address');
      await new Session(ctx, site).call({ method: 'PUT', url: `${SITES}/${enc(site.id)}/sitemaps/${enc(a.sitemapUrl)}` });
      audit(site, 'submit_sitemap', { sitemapUrl: a.sitemapUrl });
      return ok({ submitted: true, sitemapUrl: a.sitemapUrl });
    },
  );

  tool(
    'gsc_delete_sitemap',
    {
      title: 'Remove a sitemap',
      description: 'Takes a sitemap off the Search Console list. The file on the website and the pages in Google stay. Owners only; requires confirm: true.',
      inputSchema: { ...base, sitemapUrl: pageUrlArg, confirm: confirmArg },
      annotations: DESTRUCTIVE,
    },
    async (a) => {
      const site = siteFor(a);
      requireOwner(site.workspaceId, 'Removing a sitemap');
      requireConfirm(a.confirm, 'Removing a sitemap', 'changes the Search Console account. Show the user the address');
      await new Session(ctx, site).call({ method: 'DELETE', url: `${SITES}/${enc(site.id)}/sitemaps/${enc(a.sitemapUrl)}` });
      audit(site, 'delete_sitemap', { sitemapUrl: a.sitemapUrl });
      return ok({ deleted: true, sitemapUrl: a.sitemapUrl });
    },
  );

  tool(
    'gsc_request_indexing',
    {
      title: 'Tell Google that a page changed',
      description:
        'Sends one address to Google\'s Indexing API. Google supports this ONLY for pages with a job posting or a livestream (JobPosting or BroadcastEvent markup) and may ignore or block other uses: for normal pages submit the sitemap, or let the user press "Request indexing" in Search Console. The login must be an owner of the site. Requires confirm: true.',
      inputSchema: { ...base, url: pageUrlArg, removed: z.boolean().optional().describe('true when the page is gone.'), hasJobOrLivestream: z.boolean().describe('Whether the page has that markup. Check first; never guess.'), confirm: confirmArg },
      annotations: WRITE,
    },
    async (a) => {
      const site = siteFor(a);
      if (!a.hasJobOrLivestream) {
        throw new ToolError('not_supported', 'Google takes only pages with a job posting or livestream here. Submit the sitemap (gsc_submit_sitemap), or ask the user to press "Request indexing" for this address in Search Console.');
      }
      requireConfirm(a.confirm, 'Requesting indexing', 'sends the address to Google. Show it to the user');
      const { body } = await new Session(ctx, site).call({
        method: 'POST',
        url: 'https://indexing.googleapis.com/v3/urlNotifications:publish',
        json: { url: a.url, type: a.removed ? 'URL_DELETED' : 'URL_UPDATED' },
      });
      audit(site, 'request_indexing', { url: a.url, removed: a.removed === true });
      const m = body.urlNotificationMetadata ?? {};
      return ok({ requested: true, url: a.url, notifiedTime: str((a.removed ? m.latestRemove : m.latestUpdate)?.notifyTime) });
    },
  );
}

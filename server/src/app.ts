import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MCP_SCOPE } from './config.js';
import type { AppContext } from './context.js';
import { createMcpServer } from './mcp/tools.js';
import { canonicalResource, REGISTRATIONS_PER_HOUR, TernOAuthProvider } from './oauth/provider.js';
import { PlanExecutor, Scheduler } from './plans/executor.js';
import { PlanService } from './plans/service.js';
import { languageMiddleware, tr } from './web/i18n/index.js';
import { menuMiddleware } from './web/page.js';
import { sessionMiddleware } from './web/session.js';
import { webRouter } from './web/routes.js';

export interface TernApp {
  app: express.Express;
  plans: PlanService;
  executor: PlanExecutor;
  scheduler: Scheduler;
  oauth: TernOAuthProvider;
}

const CSP = [
  "default-src 'none'",
  "img-src 'self' data: https:",
  "media-src 'self'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function createApp(ctx: AppContext): TernApp {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', ctx.cfg.trustProxy);

  const plans = new PlanService(ctx);
  const executor = new PlanExecutor(ctx, plans);
  const scheduler = new Scheduler(ctx, executor);
  const oauth = new TernOAuthProvider(ctx);
  const mcpUrl = new URL(ctx.cfg.mcpUrl);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // same-origin, not no-referrer: under no-referrer browsers send `Origin: null` on same-origin form
    // posts, which the CSRF origin check rejects. same-origin still never leaks URLs to other sites.
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  // Public media downloads (Meta and Google fetch these) and signed upload targets. No cookies, no body parsers.
  app.get('/m/:mediaId/:exp/:sig/:name', ctx.media.handleGet);
  app.get('/m/:mediaId/:exp/:sig/1080/:name', (req, res, next) => {
    ctx.media.handleGet1080(req, res).catch(next);
  });
  app.put('/uploads/:mediaId/:part', (req, res, next) => {
    ctx.media.handlePut(req, res).catch(next);
  });

  // OAuth 2.1 authorization server + protected resource metadata for the MCP endpoint.
  app.use(
    mcpAuthRouter({
      provider: oauth,
      issuerUrl: new URL(ctx.cfg.publicBaseUrl),
      resourceServerUrl: mcpUrl,
      scopesSupported: [MCP_SCOPE],
      resourceName: 'Tern',
      // A client secret alone grants nothing (it still needs a user's code or refresh token), and an
      // expiring secret would silently break refresh for long-lived clients after 30 days.
      clientRegistrationOptions: { clientSecretExpirySeconds: 0, rateLimit: { max: REGISTRATIONS_PER_HOUR } },
      // The library allows 50 requests per address in 15 minutes, which all customers of an AI service would share. The provider
      // limits each connection instead. /authorize is opened by people themselves, so its limit stays.
      tokenOptions: { rateLimit: false },
      revocationOptions: { rateLimit: false },
    }),
  );

  // MCP endpoint (Streamable HTTP, stateless: a fresh server per request, bound to the token's user).
  const bearer = requireBearerAuth({
    verifier: oauth,
    requiredScopes: [MCP_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: new URL(canonicalResource(ctx.cfg.mcpUrl)),
  });
  const mcpCors = cors({ exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'], maxAge: 600 });
  app.options('/mcp', mcpCors);
  app.post('/mcp', mcpCors, bearer, express.json({ limit: '2mb' }), async (req: Request, res: Response) => {
    const auth = req.auth!;
    const extra = (auth.extra ?? {}) as { userId?: string; workspaceId?: string; allWorkspaces?: boolean };
    const server = createMcpServer(
      { ctx, plans, executor },
      {
        userId: String(extra.userId),
        workspaceId: String(extra.workspaceId),
        allWorkspaces: extra.allWorkspaces === true,
        clientId: auth.clientId,
      },
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      ctx.log.error('mcp request failed', { err: String(err) });
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', mcpCors, methodNotAllowed);
  app.delete('/mcp', mcpCors, methodNotAllowed);

  // Web app (HTML). Security headers for pages.
  app.use((req, res, next) => {
    if (!req.path.startsWith('/.well-known')) res.setHeader('Content-Security-Policy', CSP);
    next();
  });
  app.use(languageMiddleware);
  app.use(sessionMiddleware(ctx));
  app.use(menuMiddleware(ctx));
  for (const e of ctx.extensions.list) {
    if (!e.web) continue;
    const router = express.Router();
    e.web(router, { ctx, plans, oauth });
    app.use(router);
  }
  app.use(webRouter(ctx, { plans, oauth }));

  app.use((_req, res) => {
    res.status(404).type('text/plain').send(tr(res).t.error.notFound);
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    ctx.log.error('unhandled error', { err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    if (!res.headersSent) res.status(500).type('text/plain').send(tr(res).t.error.crashed);
  });

  return { app, plans, executor, scheduler, oauth };
}

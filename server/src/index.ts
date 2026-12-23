import fs from 'node:fs';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createContext } from './context.js';
import { isPrivateUrl } from './media/store.js';
import { configuredProviders } from './networks/index.js';
import { usesKeys } from './networks/types.js';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
const cfg = loadConfig();
const ctx = createContext(cfg);
const { app, scheduler } = createApp(ctx);

if (!cfg.meta.appId || !cfg.meta.appSecret) {
  ctx.log.warn('META_APP_ID / META_APP_SECRET are not set: Instagram and Facebook cannot be connected until they are.');
}
ctx.log.info('networks and services set up', { names: configuredProviders(cfg).filter((id) => !usesKeys(id)).join(', ') || 'none' });
if (isPrivateUrl(cfg.mediaPublicBaseUrl)) {
  ctx.log.warn(
    `MEDIA_PUBLIC_BASE_URL (${cfg.mediaPublicBaseUrl}) is not reachable from the internet: reading works, but publishing on Instagram and Facebook, and photos on Google Business Profile, will be refused, because these networks load media from there. Use a public HTTPS URL to publish.`,
  );
}

const server = app.listen(cfg.port, cfg.host, (err?: Error) => {
  if (err) {
    // Express also calls back when listening fails. Stop before the scheduler starts: if the port is taken because Tern
    // is already running, starting it here would mark that instance's publish jobs as interrupted.
    ctx.log.error('cannot listen', { host: cfg.host, port: cfg.port, err: err.message });
    ctx.db.close();
    process.exit(1);
  }
  ctx.log.info('tern listening', { host: cfg.host, port: cfg.port, publicBaseUrl: cfg.publicBaseUrl, mcpUrl: cfg.mcpUrl });
  scheduler.start();
});
// Large uploads can take a while; keep sockets open for slow links.
server.requestTimeout = 30 * 60_000;
server.headersTimeout = 65_000;

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  ctx.log.info('shutting down', { signal });
  server.close();
  await scheduler.stop();
  ctx.db.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

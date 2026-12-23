import type { Kit } from '../mcp/kit.js';
import { isConfigured } from '../networks/index.js';
import { listNetworkConnections } from '../networks/store.js';
import { SERVICES, type ServiceId } from '../networks/types.js';
import { registerChatGptAdsTools } from './chatgpt-ads.js';
import { registerAnalyticsTools } from './ga4.js';
import { registerGitHubTools } from './github.js';
import { registerGoogleAdsTools } from './google-ads.js';
import { registerSearchConsoleTools } from './gsc.js';
import { registerTagManagerTools } from './gtm.js';
import { registerLinkedInAdsTools } from './linkedin-ads.js';
import { registerAdLibraryTools, registerMetaAdsTools } from './meta-ads.js';
import { registerSheetsTools } from './sheets.js';
import { registerShopifyTools } from './shopify.js';
import { registerVercelTools } from './vercel.js';
import { registerWebTools } from './web.js';
import { registerWordPressTools } from './wordpress.js';
import { registerXAdsTools } from './x-ads.js';

const TOOLS: Record<ServiceId, (kit: Kit) => void> = {
  ga4: registerAnalyticsTools,
  gsc: registerSearchConsoleTools,
  gtm: registerTagManagerTools,
  sheets: registerSheetsTools,
  meta_ads: registerMetaAdsTools,
  google_ads: registerGoogleAdsTools,
  linkedin_ads: registerLinkedInAdsTools,
  x_ads: registerXAdsTools,
  chatgpt_ads: registerChatGptAdsTools,
  wordpress: registerWordPressTools,
  shopify: registerShopifyTools,
  github: registerGitHubTools,
  vercel: registerVercelTools,
};

/**
 * The tools of the services that one of the caller's workspaces has connected. All of them together are well over a hundred,
 * and an AI app picks the right one more reliably from a list that only has what works.
 */
export function registerServices(kit: Kit): void {
  const { cfg, db } = kit.ctx;
  const connected = new Set(kit.workspaces().flatMap((w) => listNetworkConnections(db, w.id).map((c) => c.network)));
  for (const s of SERVICES) if (connected.has(s) && isConfigured(cfg, s)) TOOLS[s](kit);
  if (isConfigured(cfg, 'meta_ig')) registerAdLibraryTools(kit);
  registerWebTools(kit);
}

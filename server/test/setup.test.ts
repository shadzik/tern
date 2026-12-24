/** What the server's admin is told to set up for each network and service. */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { addressesOf, configuredProviders, isConfigured } from '../src/networks/index.js';
import { guideTo, missingSettings, settingsOf, type PageLogin } from '../src/networks/setup.js';
import { PROVIDERS, usesKeys } from '../src/networks/types.js';
import { startTern } from './support.js';

const BASE = { PUBLIC_BASE_URL: 'https://tern.example.test', ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), DATA_DIR: '/nowhere' };
const LOGINS = PROVIDERS.filter((id): id is PageLogin => !usesKeys(id));
const KEYS = PROVIDERS.filter(usesKeys);
/** What stands in .env when these lines are in it. */
const env = (lines: readonly string[]) => Object.fromEntries(lines.map((line) => [line.split('=')[0]!, line.split('=')[1] ?? 'something']));
const docs = (file: string) => fs.readFileSync(path.resolve(import.meta.dirname, '../..', file), 'utf8');

describe('what a network needs in .env', () => {
  it('is everything at first, and nothing once it is there', () => {
    const empty = loadConfig(BASE);
    expect(configuredProviders(empty)).toEqual(KEYS);
    for (const id of LOGINS) {
      const lines = settingsOf(id);
      expect([id, missingSettings(empty, id)]).toEqual([id, lines]);
      const cfg = loadConfig({ ...BASE, ...env(lines) });
      expect([id, missingSettings(cfg, id), isConfigured(cfg, id)]).toEqual([id, [], true]);
      // With the keys alone, only the switch is missing.
      if (lines.length > 2) expect([id, missingSettings(loadConfig({ ...BASE, ...env(lines.slice(0, 2)) }), id)]).toEqual([id, [lines[2]]]);
    }
    for (const id of KEYS) expect([id, missingSettings(empty, id)]).toEqual([id, []]);
    expect(missingSettings(loadConfig({ ...BASE, META_APP_ID: '1' }), 'meta_ads')).toEqual(['META_APP_SECRET', 'META_ADS=true']);
  });

  it('keeps the services of Google that are there already', () => {
    const google = { ...BASE, ...env(settingsOf('youtube')) };
    const cfg = loadConfig({ ...google, GOOGLE_SERVICES: 'google_sheets, google_analytics' });
    expect(missingSettings(cfg, 'gsc')).toEqual(['GOOGLE_SERVICES=google_analytics,google_sheets,search_console']);
    expect(missingSettings(cfg, 'gbp')).toEqual(['GOOGLE_BUSINESS_PROFILE=true']);
    // Whoever follows this for one service after the other ends up with all of them.
    let line = '';
    const services = ['ga4', 'gsc', 'gtm', 'sheets', 'google_ads'] as const;
    for (const id of services) line = missingSettings(loadConfig({ ...google, GOOGLE_SERVICES: line.split('=')[1] ?? '' }), id)[0]!;
    const all = loadConfig({ ...google, GOOGLE_SERVICES: line.split('=')[1]! });
    expect(services.filter((id) => !isConfigured(all, id))).toEqual([]);
  });

  it('is what the example and the guides say', () => {
    const example = docs('server/.env.example');
    for (const file of ['docs/connections.md', 'docs/connections.de.md']) {
      const guide = docs(file);
      const lang = file.includes('.de.') ? 'de' : 'en';
      // As GitHub makes them.
      const chapters = [...guide.matchAll(/^## (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^\p{L}\p{N} -]/gu, '').replaceAll(' ', '-'));
      const table = guide.slice(0, guide.indexOf('\n## '));
      for (const id of LOGINS) {
        const [address, chapter] = guideTo(id, lang).split('#');
        expect(address).toBe(`https://github.com/shadzik/tern/blob/main/${file}`);
        expect(chapters, id).toContain(chapter);
        for (const line of settingsOf(id)) {
          const name = line.split('=')[0]!;
          expect([id, name, example.includes(`${name}=`), table.includes(name) || guide.includes(name)]).toEqual([id, name, true, true]);
        }
        const { url } = addressesOf(loadConfig(BASE), id)[0]!;
        expect(table, id).toContain(url.replace(BASE.PUBLIC_BASE_URL, ''));
      }
    }
    expect(guideTo('threads', 'pl')).toBe(guideTo('threads', 'en'));
  });

  it('names addresses that are there', async () => {
    const t = await startTern();
    const addresses = addressesOf(t.ctx.cfg, 'threads');
    expect(addresses).toEqual([
      { what: 'redirect', url: `${t.base}/connect/threads/callback` },
      { what: 'deauthorize', url: `${t.base}/connect/threads/deauthorize` },
      { what: 'delete', url: `${t.base}/connect/threads/delete` },
    ]);
    for (const { what, url } of addresses) expect([what, (await fetch(url, { method: what === 'redirect' ? 'GET' : 'POST', redirect: 'manual' })).status]).not.toEqual([what, 404]);
    for (const id of LOGINS) if (id !== 'threads') expect([id, addressesOf(t.ctx.cfg, id).map((a) => a.what)]).toEqual([id, ['redirect']]);
  });
});

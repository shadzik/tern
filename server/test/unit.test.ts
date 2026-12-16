import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Keyring, hashPassword, verifyPassword } from '../src/crypto.js';
import { isPrivateUrl, sniffMime } from '../src/media/store.js';
import { dateWindows, durationFromMediaUrl, toUnixSeconds } from '../src/meta/instagram.js';
import { normalizeProductType, splitMetrics } from '../src/meta/metrics.js';
import { captionProblems } from '../src/meta/publish.js';
import { redirectUriAllowed } from '../src/oauth/provider.js';
import { formatInZone, isValidTimeZone, parseDateTimeInZone, tzOffsetMs } from '../src/time.js';
import { safeNext } from '../src/web/session.js';
import { esc, html } from '../src/web/html.js';

describe('time zones', () => {
  it('reads local wall time in the given zone', () => {
    expect(new Date(parseDateTimeInZone('2026-12-20T09:00:00', 'America/Chicago')).toISOString()).toBe('2026-12-20T15:00:00.000Z');
    expect(new Date(parseDateTimeInZone('2026-07-01T09:00', 'Europe/Warsaw')).toISOString()).toBe('2026-07-01T07:00:00.000Z');
    expect(new Date(parseDateTimeInZone('2026-12-20 09:00', 'UTC')).toISOString()).toBe('2026-12-20T09:00:00.000Z');
  });

  it('respects an explicit offset over the zone', () => {
    expect(new Date(parseDateTimeInZone('2026-12-20T09:00:00-06:00', 'Asia/Tokyo')).toISOString()).toBe('2026-12-20T15:00:00.000Z');
    expect(new Date(parseDateTimeInZone('2026-12-20T09:00:00Z', 'Asia/Tokyo')).toISOString()).toBe('2026-12-20T09:00:00.000Z');
  });

  it('handles DST transitions', () => {
    // Spring forward: 2026-03-08 02:30 does not exist in New York; it resolves to a real instant an hour apart.
    const gap = parseDateTimeInZone('2026-03-08T02:30', 'America/New_York');
    expect([Date.parse('2026-03-08T06:30:00Z'), Date.parse('2026-03-08T07:30:00Z')]).toContain(gap);
    // After the change the offset is -4h.
    expect(new Date(parseDateTimeInZone('2026-03-08T09:00', 'America/New_York')).toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(tzOffsetMs(Date.parse('2026-01-15T12:00:00Z'), 'America/New_York')).toBe(-5 * 3600_000);
  });

  it('formats with the zone offset and round-trips', () => {
    const t = Date.parse('2026-12-20T15:00:00Z');
    expect(formatInZone(t, 'America/Chicago')).toBe('2026-12-20T09:00:00-06:00');
    expect(formatInZone(t, 'Asia/Kolkata')).toBe('2026-12-20T20:30:00+05:30');
    expect(parseDateTimeInZone(formatInZone(t, 'Europe/London'), 'UTC')).toBe(t);
  });

  it('validates zones and rejects garbage', () => {
    expect(isValidTimeZone('Europe/London')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(() => parseDateTimeInZone('tomorrow 9am', 'UTC')).toThrow(RangeError);
  });
});

describe('instagram helpers', () => {
  it('reads reel duration from the efg parameter', () => {
    const efg = Buffer.from(JSON.stringify({ duration_s: 27.4, x: 1 })).toString('base64url');
    expect(durationFromMediaUrl(`https://cdn.example/v.mp4?efg=${efg}&a=1`)).toBe(27.4);
    expect(durationFromMediaUrl('https://cdn.example/v.mp4?efg=!!!')).toBeNull();
    expect(durationFromMediaUrl(null)).toBeNull();
  });

  it('splits windows of at most 30 days with an exclusive end', () => {
    expect(dateWindows('2026-01-01', '2026-01-10')).toEqual([['2026-01-01', '2026-01-10']]);
    const w = dateWindows('2026-01-01', '2026-03-02');
    expect(w).toEqual([
      ['2026-01-01', '2026-01-31'],
      ['2026-01-31', '2026-03-02'],
    ]);
  });

  it('parses dates to unix seconds', () => {
    expect(toUnixSeconds('2026-01-01', 'x')).toBe(Date.parse('2026-01-01T00:00:00Z') / 1000);
    expect(() => toUnixSeconds('soon', 'x')).toThrow(RangeError);
  });

  it('filters metrics by media product type', () => {
    const feed = splitMetrics(['views', 'ig_reels_avg_watch_time', 'reach', 'made_up'], 'FEED');
    expect(feed.send).toEqual(['views', 'reach']);
    expect(feed.skipped.map((s) => s.metric)).toEqual(['ig_reels_avg_watch_time', 'made_up']);
    expect(splitMetrics(['ig_reels_avg_watch_time', 'reels_skip_rate'], 'REELS').send).toHaveLength(2);
    expect(splitMetrics(['saved'], 'STORY').send).toEqual([]);
    expect(normalizeProductType(undefined, 'VIDEO')).toBe('REELS');
    expect(normalizeProductType('FEED', 'VIDEO')).toBe('FEED');
  });

  it('checks caption limits', () => {
    expect(captionProblems('hello #a #b')).toEqual([]);
    expect(captionProblems('x'.repeat(2201))[0]).toMatch(/2,200/);
    expect(captionProblems(Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' '))[0]).toMatch(/31 hashtags; Instagram allows 30/);
    expect(captionProblems(Array.from({ length: 21 }, (_, i) => `@u${i}`).join(' '))[0]).toMatch(/21 @-mentions; Instagram allows 20/);
    // Emoji count as one character each.
    expect(captionProblems('🌷'.repeat(2200))).toEqual([]);
  });
});

describe('crypto', () => {
  it('encrypts and authenticates', () => {
    const k = new Keyring(crypto.randomBytes(32));
    const c = k.encrypt('secret-token');
    expect(c).not.toContain('secret-token');
    expect(k.decrypt(c)).toBe('secret-token');
    const tampered = c.slice(0, -2) + (c.endsWith('A') ? 'BB' : 'AA');
    expect(() => k.decrypt(tampered)).toThrow();
    expect(() => new Keyring(crypto.randomBytes(32)).decrypt(c)).toThrow();
  });

  it('signs and verifies', () => {
    const k = new Keyring(crypto.randomBytes(32));
    const sig = k.sign(k.mediaSigningKey, 'med_1.123');
    expect(k.verify(k.mediaSigningKey, 'med_1.123', sig)).toBe(true);
    expect(k.verify(k.mediaSigningKey, 'med_1.124', sig)).toBe(false);
    expect(k.verify(k.uploadSigningKey, 'med_1.123', sig)).toBe(false);
  });

  it('hashes passwords', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });
});

describe('url and input safety', () => {
  it('detects private hosts', () => {
    for (const u of ['http://localhost:8787', 'http://127.0.0.1', 'http://10.1.2.3', 'http://192.168.0.5', 'http://172.20.0.1', 'http://[::1]:80', 'http://box.local'])
      expect(isPrivateUrl(u)).toBe(true);
    for (const u of ['https://tern.example.com', 'https://8.8.8.8', 'http://172.32.0.1']) expect(isPrivateUrl(u)).toBe(false);
  });

  it('allows only safe OAuth redirect URIs', () => {
    expect(redirectUriAllowed('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(redirectUriAllowed('http://localhost:33418/callback')).toBe(true);
    expect(redirectUriAllowed('http://127.0.0.1:5000/cb')).toBe(true);
    expect(redirectUriAllowed('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe(true);
    expect(redirectUriAllowed('http://evil.example/cb')).toBe(false);
    expect(redirectUriAllowed('javascript:alert(1)')).toBe(false);
    expect(redirectUriAllowed('https://x.example/cb#frag')).toBe(false);
  });

  it('keeps post-login redirects on this site', () => {
    expect(safeNext('/app/plans/1')).toBe('/app/plans/1');
    expect(safeNext('//evil.example')).toBe('/app');
    expect(safeNext('/\\evil.example')).toBe('/app');
    expect(safeNext('https://evil.example')).toBe('/app');
  });

  it('escapes HTML', () => {
    expect(esc('<script>"x"&\'')).toBe('&lt;script&gt;&quot;x&quot;&amp;&#39;');
    expect(html`<p>${'<b>'}</p>`.value).toBe('<p>&lt;b&gt;</p>');
  });

  it('sniffs file types', () => {
    expect(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffMime(Buffer.from('89504e470d0a1a0a0000', 'hex'))).toBe('image/png');
    expect(sniffMime(Buffer.from('0000001c6674797069736f6d', 'hex'))).toBe('video/mp4');
    expect(sniffMime(Buffer.from('00000014667479707174202000', 'hex'))).toBe('video/quicktime');
    expect(sniffMime(Buffer.from('hello world!'))).toBeNull();
  });
});

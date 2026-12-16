export function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

/** Offset of `tz` from UTC at instant `utcMs`, in milliseconds (e.g. -6h for America/Chicago in winter). */
export function tzOffsetMs(utcMs: number, tz: string): number {
  const parts: Record<string, string> = {};
  for (const p of dtf(tz).formatToParts(new Date(utcMs))) parts[p.type] = p.value;
  const asUtc = Date.UTC(
    Number(parts['year']),
    Number(parts['month']) - 1,
    Number(parts['day']),
    Number(parts['hour']),
    Number(parts['minute']),
    Number(parts['second']),
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

const OFFSET_RE = /(Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

/**
 * Parses a publish time. With an offset (`2026-12-20T09:00:00-06:00` or `...Z`) the instant is exact.
 * Without one (`2026-12-20T09:00`), it is read as wall-clock time in `tz`.
 */
export function parseDateTimeInZone(input: string, tz: string): number {
  const s = input.trim();
  if (OFFSET_RE.test(s)) {
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) throw new RangeError(`Not a valid ISO 8601 date-time: ${input}`);
    return ms;
  }
  const m = LOCAL_RE.exec(s);
  if (!m) throw new RangeError(`Not a valid ISO 8601 date-time: ${input}`);
  const [, y, mo, d, h, mi, se] = m;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se ?? 0));
  let t = wall - tzOffsetMs(wall, tz);
  const off2 = tzOffsetMs(t, tz);
  if (wall - off2 !== t) t = wall - off2;
  return t;
}

/** Formats an instant as ISO 8601 with the zone's offset, e.g. 2026-12-20T09:00:00-06:00. */
export function formatInZone(utcMs: number, tz: string): string {
  const off = tzOffsetMs(utcMs, tz);
  const local = new Date(Math.floor(utcMs / 1000) * 1000 + off).toISOString().slice(0, 19);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off) / 60000;
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${local}${sign}${hh}:${mm}`;
}

export function humanInZone(utcMs: number, tz: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date(utcMs)) + ` (${tz})`;
}

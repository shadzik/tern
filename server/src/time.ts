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

const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/** `Z` or `+02:00` in milliseconds; undefined when no place on Earth uses such an offset. */
function parseOffset(s: string): number | undefined {
  if (s.toUpperCase() === 'Z') return 0;
  const minutes = Number(s.slice(1, 3)) * 60 + Number(s.slice(-2));
  if (Number(s.slice(-2)) > 59 || minutes > 14 * 60) return undefined;
  return (s.startsWith('-') ? -1 : 1) * minutes * 60_000;
}

/**
 * Parses a publish time. With an offset (`2026-12-20T09:00:00-06:00` or `...Z`) the instant is exact.
 * Without one (`2026-12-20T09:00`), it is read as wall-clock time in `tz`.
 * Other formats are refused, and so are dates that don't exist: JavaScript would turn 30 February into 2 March.
 */
export function parseDateTimeInZone(input: string, tz: string): number {
  const m = DATE_TIME_RE.exec(input.trim());
  if (!m) throw new RangeError(`Not a valid ISO 8601 date-time: ${input} (use 2026-12-20T09:00, optionally with an offset such as +01:00)`);
  const [, y, mo, d, h, mi, se = '00', offset] = m;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se));
  if (new Date(wall).toISOString().slice(0, 19) !== `${y}-${mo}-${d}T${h}:${mi}:${se}`) {
    throw new RangeError(`This date or time does not exist: ${input}`);
  }
  if (offset) {
    const off = parseOffset(offset);
    if (off === undefined) throw new RangeError(`Not a valid UTC offset: ${input}`);
    return wall - off;
  }
  let t = wall - tzOffsetMs(wall, tz);
  const off2 = tzOffsetMs(t, tz);
  if (wall - off2 !== t) t = wall - off2;
  return t;
}

/** `date` (YYYY-MM-DD) and that many days more, or fewer. */
export const plusDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The start of the day after `date` (YYYY-MM-DD) in `tz`, so that a range can include that whole day. */
export function endOfDayInZone(date: string, tz: string): number {
  const start = `${date}T00:00`;
  parseDateTimeInZone(start, 'UTC'); // refuses dates that don't exist
  return parseDateTimeInZone(`${plusDays(date, 1)}T00:00`, tz);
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

export function humanInZone(utcMs: number, tz: string, locale = 'en-US'): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date(utcMs)) + ` (${tz})`;
}

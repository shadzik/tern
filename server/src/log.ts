type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, extra?: Record<string, unknown>): void;
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

// Never log values under these keys.
const SECRET_KEYS = /token|secret|password|authorization|cookie|code_verifier|^sig$|signature/i;

function scrub(extra: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!extra) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) out[k] = SECRET_KEYS.test(k) ? '[redacted]' : v;
  return out;
}

/** Passes on every error to `heard`, without the secrets, after it is logged. */
export const withErrors = (log: Logger, heard: (msg: string, extra: Record<string, unknown>) => void): Logger => ({
  debug: (m, e) => log.debug(m, e),
  info: (m, e) => log.info(m, e),
  warn: (m, e) => log.warn(m, e),
  error: (m, e) => {
    log.error(m, e);
    heard(m, scrub(e) ?? {});
  },
});

export function createLogger(level: Level): Logger {
  const emit = (l: Level, msg: string, extra?: Record<string, unknown>) => {
    if (ORDER[l] < ORDER[level]) return;
    const line = JSON.stringify({ t: new Date().toISOString(), level: l, msg, ...scrub(extra) });
    (l === 'error' || l === 'warn' ? process.stderr : process.stdout).write(line + '\n');
  };
  return {
    debug: (m, e) => emit('debug', m, e),
    info: (m, e) => emit('info', m, e),
    warn: (m, e) => emit('warn', m, e),
    error: (m, e) => emit('error', m, e),
  };
}

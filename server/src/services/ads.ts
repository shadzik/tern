import { z } from 'zod';
import type { Kit } from '../mcp/kit.js';
import { ToolError } from '../mcp/util.js';
import type { Channel } from '../networks/types.js';

/** Rules that all ad services share: only owners change anything, everything new starts switched off, and money takes a clear yes. */

export const PAUSED = 'It is created switched off, so it spends nothing until somebody turns it on. Owners only.';
export const CHANGES = 'Owners only. Switching off needs no confirm; every other change requires confirm: true after the user saw old and new values.';
export const nameArg = z.string().min(3).max(250);
/** The upper end leaves room for currencies such as the Indonesian rupiah. */
export const amountArg = (what: string) => z.number().positive().max(1_000_000_000).describe(`${what}, in the currency of the ad account, e.g. 20 or 12.5.`);

/** Division for rates that a service doesn't calculate itself. Null without a base. */
export const rate = (part: number | null, whole: number | null, digits = 4): number | null => (whole ? Number(((part ?? 0) / whole).toFixed(digits)) : null);

/**
 * Whether this caller may make this change. Without a yes, the answer has the present and the new values, so the user can be told both.
 * `off` is a change that does nothing but switch something off: an owner must be able to stop spending at once.
 */
export function permitChange(
  kit: Kit,
  account: Channel,
  o: { what: string; confirm: boolean | undefined; off: boolean; current: Record<string, unknown>; change: Record<string, unknown> },
): void {
  kit.requireOwner(account.workspaceId, o.what);
  if (o.off) return;
  try {
    kit.requireConfirm(o.confirm, o.what, 'can change what the ads cost. Show the user the exact change with the old and new values');
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    throw new ToolError(err.code, err.message, { current: o.current, change: o.change, currency: account.data['currency'] });
  }
}

import { z } from 'zod';
import type { AppContext } from '../context.js';
import { READ, WRITE, confirmArg, rowLimitArg, workspaceIdArg } from '../mcp/args.js';
import type { Kit } from '../mcp/kit.js';
import { ok } from '../mcp/util.js';
import { num, str } from '../meta/instagram.js';
import { Session } from '../networks/session.js';
import type { Discovered } from '../networks/types.js';
import { googleUser } from './common.js';

const API = 'https://sheets.googleapis.com/v4/spreadsheets';

/** Google gives no list of spreadsheets here, so the account itself is what is connected. */
export async function discoverSheets(ctx: AppContext, token: string): Promise<Discovered> {
  const account = await googleUser(ctx, 'sheets', token);
  return { account, channels: account.id ? [{ id: account.id, name: account.name }] : [] };
}

const spreadsheetArg = z
  .string()
  .max(500)
  .transform((v, c) => {
    const id = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(v)?.[1] ?? v.trim();
    if (!/^[A-Za-z0-9_-]{20,}$/.test(id)) c.addIssue({ code: 'custom', message: 'must be the address of a Google spreadsheet, or its id' });
    return id;
  })
  .describe('The address of the spreadsheet, or its id.');
const rangeArg = z.string().min(1).max(200).describe('A tab name, or cells such as "Leads!A1:F200". Put tab names with spaces in single quotes.');

export function registerSheetsTools({ ctx, tool, channelFor, requireConfirm, audit }: Kit): void {
  const base = {
    workspaceId: workspaceIdArg,
    googleAccountId: z.string().optional().describe('From tern_list_connections. Only needed when several Google accounts are connected.'),
    spreadsheet: spreadsheetArg,
  };
  const sessionFor = (a: { workspaceId?: string; googleAccountId?: string }) => new Session(ctx, channelFor(a.workspaceId, 'sheets', a.googleAccountId));

  tool(
    'sheets_list_tabs',
    {
      title: 'List the tabs of a spreadsheet',
      description: 'Title of a Google spreadsheet and its tabs: name, rows, columns. The connected Google account must be allowed to open it.',
      inputSchema: base,
      annotations: READ,
    },
    async (a) => {
      const s = await sessionFor(a).get(`${API}/${a.spreadsheet}`, { fields: 'properties(title,timeZone),spreadsheetUrl,sheets.properties(title,hidden,gridProperties(rowCount,columnCount))' });
      return ok({
        spreadsheetId: a.spreadsheet,
        title: str(s.properties?.title),
        timeZone: str(s.properties?.timeZone),
        url: str(s.spreadsheetUrl),
        tabs: (s.sheets ?? []).map(({ properties: p }: any) => ({
          name: str(p?.title),
          rows: num(p?.gridProperties?.rowCount),
          columns: num(p?.gridProperties?.columnCount),
          ...(p?.hidden ? { hidden: true } : {}),
        })),
      });
    },
  );

  tool(
    'sheets_read',
    {
      title: 'Read cells of a spreadsheet',
      description: 'The values of a tab or a range of a Google spreadsheet as rows, the way people see them. Empty cells at the end of a row are left out. hasMore: true means that rowLimit cut the answer.',
      inputSchema: { ...base, range: rangeArg, rowLimit: rowLimitArg(5000, 500) },
      annotations: READ,
    },
    async (a) => {
      const body = await sessionFor(a).get(`${API}/${a.spreadsheet}/values/${encodeURIComponent(a.range)}`, { majorDimension: 'ROWS' });
      const all: unknown[][] = body.values ?? [];
      const rows = all.slice(0, a.rowLimit ?? 500);
      return ok({ spreadsheetId: a.spreadsheet, range: str(body.range), count: rows.length, rows, ...(all.length > rows.length ? { hasMore: true, totalRows: all.length } : {}) });
    },
  );

  tool(
    'sheets_append_rows',
    {
      title: 'Add rows to a spreadsheet',
      description:
        'Adds rows below the table in a tab; nothing is overwritten. Values go in exactly as given. asTyped: true lets Google read dates and formulas as if a person typed them: use it only for values that you or the user wrote, never for text from comments, reviews or web pages. Requires confirm: true after the user saw the rows and the tab.',
      inputSchema: {
        ...base,
        range: rangeArg,
        rows: z.array(z.array(z.union([z.string().max(50_000), z.number(), z.boolean(), z.null()])).min(1).max(100)).min(1).max(500),
        asTyped: z.boolean().optional(),
        confirm: confirmArg,
      },
      annotations: WRITE,
    },
    async (a) => {
      const session = sessionFor(a);
      requireConfirm(a.confirm, 'Adding rows to a spreadsheet', 'changes a file that others may use. Show the user the rows and the tab');
      const { body } = await session.call({
        method: 'POST',
        url: `${API}/${a.spreadsheet}/values/${encodeURIComponent(a.range)}:append`,
        query: { valueInputOption: a.asTyped ? 'USER_ENTERED' : 'RAW', insertDataOption: 'INSERT_ROWS' },
        json: { majorDimension: 'ROWS', values: a.rows },
        publishes: true,
      });
      audit(session.channel, 'append_rows', { spreadsheetId: a.spreadsheet, range: str(body.updates?.updatedRange), rows: a.rows.length });
      return ok({ added: a.rows.length, spreadsheetId: a.spreadsheet, range: str(body.updates?.updatedRange) });
    },
  );
}

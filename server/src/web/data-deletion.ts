import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { randomToken } from '../crypto.js';
import { loginFailed } from '../networks/session.js';
import { toConnection } from '../networks/store.js';
import type { Connection } from '../networks/types.js';
import { forgetThreads } from '../networks/withdraw.js';
import { html } from './html.js';
import { tr } from './i18n/index.js';
import { form, page } from './page.js';

/** Whom a request signed by Meta is about. Undefined if this app's secret didn't sign it. */
export function signedUser(request: unknown, secret: string): string | undefined {
  const [, signature, payload] = (typeof request === 'string' && /^([\w-]+)=*\.([\w-]+)=*$/.exec(request)) || [];
  if (!signature || !payload || !secret) return undefined;
  const sent = Buffer.from(signature, 'base64url');
  const right = createHmac('sha256', secret).update(payload).digest();
  if (sent.length !== right.length || !timingSafeEqual(sent, right)) return undefined;
  // Read as text: JavaScript would round such a long number.
  return /"user_id"\s*:\s*"?(\d+)"?\s*[,}]/.exec(Buffer.from(payload, 'base64url').toString())?.[1];
}

/** What Threads calls when somebody removes Tern there, and when they want their data deleted. Both addresses go into the app's settings. */
export function dataDeletionPages(r: Router, ctx: AppContext): void {
  const { db } = ctx;
  const loginsOf = (user: string): Connection[] => db.all("SELECT * FROM connections WHERE network = 'threads' AND external_id = ?", user).map(toConnection);

  const user = (req: Request, res: Response): string | undefined => {
    const id = signedUser(req.body?.signed_request, ctx.cfg.threads.clientSecret);
    if (!id) res.status(400).type('text/plain').send('This request is not signed by Threads.');
    return id;
  };

  r.post('/connect/threads/deauthorize', form, (req, res) => {
    const id = user(req, res);
    if (!id) return;
    for (const c of loginsOf(id)) if (c.status === 'connected') loginFailed(ctx, c, 'the login was revoked or has ended');
    res.json({ success: true });
  });

  r.post('/connect/threads/delete', form, (req, res) => {
    const id = user(req, res);
    if (!id) return;
    const code = randomToken(12);
    forgetThreads(db, id);
    ctx.log.info('Threads data deleted on request', { code });
    res.json({ url: `${ctx.cfg.publicBaseUrl}/data-deletion?code=${encodeURIComponent(code)}`, confirmation_code: code });
  });

  r.get('/data-deletion', (req, res) => {
    const { deletion: t } = tr(res).t;
    const code = typeof req.query['code'] === 'string' && /^[\w-]{8,40}$/.test(req.query['code']) ? req.query['code'] : undefined;
    page(
      res,
      t.title,
      html`<h1>${t.title}</h1><div class="card"><p>${t.text}</p><p>${t.stays}</p>${code ? html`<p class="small muted">${t.code} <code>${code}</code></p>` : ''}</div>`,
      200,
      undefined,
      'page',
    );
  });
}

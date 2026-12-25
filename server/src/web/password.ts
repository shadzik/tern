import type { Router } from 'express';
import type { AppContext } from '../context.js';
import { passkeysOf, siteOf } from '../passkeys.js';
import { getUserByEmail, setUserPassword } from '../repo.js';
import { html } from './html.js';
import { tr } from './i18n/index.js';
import { errorPage, form, ownFormsOnly, page } from './page.js';
import { LoginLimiter, keepNext, networkOf, safeNext, takeNext } from './session.js';
import { signIn } from './two-factor.js';

type Res = Parameters<typeof page>[0];
interface Account {
  id: string;
  email: string;
  passwordHash: string;
}

const HOUR = 3600_000;

/**
 * Links for choosing a new password. Nothing is stored for them: they are signed together with the current password's
 * hash, so a link stops working as soon as the password changes, no matter how.
 */
export function resetLinks(ctx: AppContext) {
  const sign = (claim: string, a: Account) => ctx.keys.sign(ctx.keys.passwordResetKey, `${claim}.${a.email}.${a.passwordHash}`);
  return {
    tokenFor(a: Account): string {
      const claim = `${a.id}.${Date.now() + HOUR}`;
      return `${claim}.${sign(claim, a)}`;
    },
    accountOf(token: unknown): Account | undefined {
      const [id, until, signature, ...more] = typeof token === 'string' ? token.split('.') : [];
      if (!id || !signature || more.length > 0 || !(Number(until) > Date.now())) return undefined;
      const a = ctx.db.get<Account>('SELECT id, email, password_hash AS passwordHash FROM users WHERE id = ?', id);
      return a && ctx.keys.verify(ctx.keys.passwordResetKey, `${id}.${until}.${a.email}.${a.passwordHash}`, signature) ? a : undefined;
    },
  };
}

/** "Forgot your password?", for servers that can send emails. */
export function passwordPages(r: Router, ctx: AppContext): void {
  const { mail } = ctx;
  if (!mail) return;
  const links = resetLinks(ctx);
  // Only people with an account get an email, so there is no limit for all together: it would let one visitor stop everyone.
  const byNetwork = new LoginLimiter(10, HOUR);
  const byEmail = new LoginLimiter(3, HOUR);
  const own = ownFormsOnly(ctx);

  const texts = (res: Res) => tr(res).t.password;
  const problemBox = (problem: string | undefined) => (problem ? html`<p class="flash error" role="alert">${problem}</p>` : '');

  // ---------- Asking for a link ----------
  const askPage = (res: Res, next: string, email = '', problem?: string, status = 200) => {
    const t = texts(res);
    const { signIn } = tr(res).t;
    page(
      res,
      t.title,
      html`<h1>${t.title}</h1><p class="muted">${t.intro}</p>${problemBox(problem)}
      <form method="post" action="/password"><input type="hidden" name="next" value="${next}">
        <label for="email">${signIn.email}</label><input id="email" type="email" name="email" value="${email}" autocomplete="username" maxlength="254" required>
        <button type="submit">${t.send}</button></form>
      <p class="muted small"><a href="/login?next=${encodeURIComponent(next)}">${t.back}</a></p>`,
      status,
      undefined,
      'signin',
    );
  };

  r.get('/password', (req, res) => askPage(res, safeNext(req.query['next'])));

  r.post('/password', form, own, (req, res) => {
    const t = texts(res);
    const { lang } = tr(res);
    const next = safeNext(req.body?.next);
    const email = String(req.body?.email ?? '').trim().toLowerCase().slice(0, 254);
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) return askPage(res, next, email, t.badEmail, 422);
    if (!byNetwork.allow(networkOf(`${req.ip}`)) || !byEmail.allow(email)) return askPage(res, next, email, t.tooMany, 429);

    keepNext(ctx, res, next);
    const again = (label: string) => html`<a href="/password?next=${encodeURIComponent(next)}">${label}</a>`;
    page(
      res,
      t.sentTitle,
      html`<h1>${t.sentTitle}</h1><p>${t.sent(html`<strong style="overflow-wrap:anywhere">${email}</strong>`)}</p><p class="muted small">${t.sentHelp(again)}</p>`,
      200,
      undefined,
      'signin',
    );

    // The answer is out by now. It is the same with and without an account, and so is the time it took.
    const account = getUserByEmail(ctx.db, email);
    if (!account) return;
    const { subject, paragraphs, button, after } = t.mail;
    const href = `${ctx.cfg.publicBaseUrl}/password/new?token=${links.tokenFor(account)}`;
    mail.send(account.email, { lang, subject, paragraphs, button: { label: button, href }, after }).catch((err: unknown) => {
      ctx.log.error('password email not sent', { userId: account.id, err: String(err) });
    });
  });

  // ---------- Opening the link ----------
  const oldLink = (res: Res) => {
    const t = texts(res);
    errorPage(res, 410, t.oldLinkTitle, t.oldLink, { href: '/password', label: t.newLink });
  };

  const newPage = (res: Res, token: string, { id, email }: Account, problem?: string) => {
    const t = texts(res);
    page(
      res,
      t.newTitle,
      html`<h1>${t.newTitle}</h1>${problemBox(problem)}
      <form method="post" action="/password/new?token=${encodeURIComponent(token)}">
        <label for="email">${tr(res).t.signIn.email}</label><input id="email" type="email" value="${email}" autocomplete="username" readonly style="background:none;border-style:dashed">
        <label for="password">${t.newPassword}</label><input id="password" type="password" name="password" autocomplete="new-password" minlength="10" maxlength="200" aria-describedby="password-help" required>
        <p id="password-help" class="muted small">${t.help}</p>
        <p class="small">${t.effect}</p>${passkeysOf(ctx.db, id).some((p) => p.domain === siteOf(ctx.cfg)?.rpId) ? html`<p class="small">${tr(res).t.passkeys.afterReset}</p>` : ''}
        <button type="submit">${t.save}</button></form>`,
      problem ? 422 : 200,
      undefined,
      'signin',
    );
  };

  r.get('/password/new', (req, res) => {
    const { token } = req.query;
    const account = links.accountOf(token);
    if (!account) return oldLink(res);
    newPage(res, String(token), account);
  });

  /** What was saved in the last seconds, by link: after a double click, the second one must not end on an error. */
  const saved = new Map<string, Promise<string>>();

  r.post('/password/new', form, own, async (req, res) => {
    const token = String(req.query['token'] ?? '');
    let saving = saved.get(token);
    if (!saving) {
      const account = links.accountOf(token);
      if (!account) return oldLink(res);
      const t = texts(res);
      const password = String(req.body?.password ?? '');
      const problem = password.length < 10 ? t.short : password.length > 200 ? t.long : undefined;
      if (problem) return newPage(res, token, account, problem);
      saving = setUserPassword(ctx.db, account.id, password).then(() => {
        ctx.db.audit(null, account.id, 'web.password_reset', { ip: req.ip });
        return account.id;
      });
      saved.set(token, saving);
      const forget = () => saved.delete(token);
      saving.then(() => setTimeout(forget, 10_000).unref(), forget);
    }
    // The link only proves that somebody reads the emails, so whoever uses a second factor still has to enter a code.
    signIn(ctx, res, await saving, takeNext(ctx, req, res));
  });
}

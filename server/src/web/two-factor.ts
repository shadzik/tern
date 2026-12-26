import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { sha256Hex, verifyPassword } from '../crypto.js';
import { base32, newBackupCodes, offeredSecret, setupLink, turnOffTwoFactor, turnOnTwoFactor, twoFactorOf, useCode } from '../two-factor.js';
import { parseCookies } from './cookies.js';
import { html, type Raw } from './html.js';
import { tr, type Texts } from './i18n/index.js';
import { csrfField, errorPage, form, ownFormsOnly, page } from './page.js';
import { qrPicture } from './qr.js';
import { LoginLimiter, cookieOptions, createSession, currentSession, hostCookie, justNow, requireCsrf, requireLogin, safeNext } from './session.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** How long somebody has for the code after entering the password. */
const PATIENCE_MS = 10 * MINUTE;

export type Person = { id: string; email: string; passwordHash: string };
type Problem = keyof Texts['twoFactor']['problem'];
const STATUS: Record<Problem, number> = { password: 401, code: 401, setupCode: 422, tooMany: 429, tooManyCodes: 429 };

const personById = (ctx: AppContext, id: string) => ctx.db.get<Person>('SELECT id, email, password_hash AS passwordHash FROM users WHERE id = ?', id);

// ---------- Between the password and the code ----------
// Nothing is stored about it. The cookie is signed together with the password's hash, so it ends with the password.
const cookie = (ctx: AppContext) => hostCookie(ctx, 'tern_second_step');
const claimed = (claim: string, p: Person) => `${claim}.${p.passwordHash}`;

function rememberPassword(ctx: AppContext, res: Response, p: Person): void {
  const claim = `${p.id}.${Date.now() + PATIENCE_MS}`;
  res.cookie(cookie(ctx), `${claim}.${ctx.keys.sign(ctx.keys.secondStepKey, claimed(claim, p))}`, { ...cookieOptions(ctx), maxAge: PATIENCE_MS });
}

/** Who has entered the right password in this browser in the last minutes. */
function passwordGivenBy(ctx: AppContext, req: Request): Person | undefined {
  const [id, until, signature, ...more] = (parseCookies(req.headers.cookie)[cookie(ctx)] ?? '').split('.');
  if (!id || !until || !signature || more.length > 0 || !(Number(until) > Date.now())) return undefined;
  const p = personById(ctx, id);
  return p && ctx.keys.verify(ctx.keys.secondStepKey, claimed(`${id}.${until}`, p), signature) ? p : undefined;
}

/**
 * Goes on once somebody has given the right password, or proved in another way that they may choose one: signs them in, or
 * asks for a code first if they use one. Sends the answer, and says whether they are signed in now.
 */
export function signIn(ctx: AppContext, res: Response, userId: string, next: string): boolean {
  const p = personById(ctx, userId);
  if (p && twoFactorOf(ctx.db, userId)) {
    rememberPassword(ctx, res, p);
    res.redirect(303, `/login/code?next=${encodeURIComponent(safeNext(next))}`);
    return false;
  }
  createSession(ctx, res, userId);
  res.redirect(303, safeNext(next));
  return true;
}

/** For other pages that change how somebody signs in, and therefore ask who they are again. */
export interface Confirmation {
  /** The fields that `check` reads. */
  fields: (res: Response, withCode: boolean) => Raw;
  /** Who this is, or why it stays unclear. With `withCode`, whoever uses the two-factor login has to enter a code too. */
  check: (req: Request, res: Response, withCode: boolean) => Promise<Person | { problem: string; status: number }>;
}

export function twoFactorPages(r: Router, ctx: AppContext): Confirmation {
  const { db } = ctx;
  const csrf = requireCsrf(ctx);
  const own = ownFormsOnly(ctx);
  const problemBox = (res: Response, problem: Problem | undefined) => (problem ? html`<p class="flash error" role="alert">${tr(res).t.twoFactor.problem[problem]}</p>` : '');
  /** These pages show secrets, or lead to them. */
  const unstored = (res: Response) => res.set('Cache-Control', 'no-store');

  // Three of a million codes are right at any time. With these limits, somebody who has the password needs years to hit one,
  // and the owner of the account hears about it. A new password gives everyone a fresh start, so nobody stays locked out.
  const wrongSoon = new LoginLimiter(5, 15 * MINUTE);
  const wrongPerDay = new LoginLimiter(20, DAY);
  const warned = new LoginLimiter(1, DAY);

  const tell = (res: Response, p: Person, what: 'on' | 'off' | 'guessed' | 'backup') => {
    const { t, lang, number } = tr(res);
    const { subject, text } = t.twoFactor.mail[what];
    const paragraphs = [typeof text === 'function' ? text(number(twoFactorOf(db, p.id)?.backupCodes ?? 0)) : text];
    const more = what === 'guessed' ? { button: { label: t.password.mail.button, href: `${ctx.cfg.publicBaseUrl}/password` } } : { after: [t.twoFactor.mail.notYou(ctx.extensions.contacts.support)] };
    ctx.mail?.send(p.email, { lang, subject, paragraphs, ...more }).catch((err: unknown) => ctx.log.error('email about the two-factor login not sent', { userId: p.id, err: String(err) }));
  };

  /** Checks a code within the limits, and uses it up. */
  const tryCode = (res: Response, p: Person, code: string): 'app' | 'backup' | { problem: Problem } => {
    if (!wrongSoon.allow(p.passwordHash) || !wrongPerDay.allow(p.passwordHash)) {
      if (warned.allow(p.passwordHash)) {
        ctx.log.warn('too many wrong codes after the right password', { userId: p.id });
        tell(res, p, 'guessed');
      }
      return { problem: 'tooManyCodes' };
    }
    const kind = useCode(ctx, p.id, code);
    if (!kind) return { problem: 'code' };
    wrongSoon.reset(p.passwordHash);
    wrongPerDay.release(p.passwordHash);
    return kind;
  };

  // ---------- Signing in: the code ----------
  const codePage = (res: Response, next: string, backup: boolean, problem?: Problem) => {
    const { t: all } = tr(res);
    const t = all.twoFactor.signIn;
    const { support } = ctx.extensions.contacts;
    const other = `/login/code?${backup ? '' : 'with=backup&'}next=${encodeURIComponent(next)}`;
    unstored(res);
    page(
      res,
      t.title,
      html`<h1>${t.title}</h1><p class="muted">${backup ? t.backupIntro : t.intro}</p>${problemBox(res, problem)}
      <form method="post" action="/login/code${backup ? '?with=backup' : ''}"><input type="hidden" name="next" value="${next}">
        <label for="code">${backup ? t.backupCode : t.code}</label>${backup
          ? html`<input id="code" type="text" name="code" class="code" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="40" autofocus required>`
          : html`<input id="code" type="text" name="code" class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" autofocus required>`}
        <button type="submit">${all.signIn.title}</button></form>
      <p class="small"><a href="${other}">${backup ? t.useApp : t.useBackup}</a></p>
      ${backup ? html`<p class="muted small">${t.nothingLeft(support ? html`<a href="mailto:${support}">${support}</a>` : undefined)}</p>` : ''}
      <p class="muted small"><a href="/login?next=${encodeURIComponent(next)}">${t.back}</a></p>`,
      problem ? STATUS[problem] : 200,
      undefined,
      'signin',
    );
  };

  r.get('/login/code', (req, res) => {
    const next = safeNext(req.query['next']);
    if (currentSession(res)) return res.redirect(303, next);
    if (!passwordGivenBy(ctx, req)) return res.redirect(303, `/login?next=${encodeURIComponent(next)}`);
    codePage(res, next, req.query['with'] === 'backup');
  });

  const signedIn = justNow<string>();

  r.post('/login/code', form, own, (req, res) => {
    const next = safeNext(req.body?.next);
    const code = String(req.body?.code ?? '').slice(0, 40);
    const key = sha256Hex(`${parseCookies(req.headers.cookie)[cookie(ctx)]} ${code}`);
    const p = passwordGivenBy(ctx, req);
    if (p && signedIn.get(key) !== p.id) {
      // Turned off in the meantime: then the password is enough, but it has to be entered again.
      if (!twoFactorOf(db, p.id)) return res.redirect(303, `/login?next=${encodeURIComponent(next)}`);
      const kind = tryCode(res, p, code);
      if (typeof kind === 'object') return codePage(res, next, req.query['with'] === 'backup', kind.problem);
      signedIn.keep(key, p.id);
      db.audit(null, p.id, 'web.login', { ip: req.ip, code: kind });
      if (kind === 'backup') tell(res, p, 'backup');
    }
    if (!p) {
      if (currentSession(res)) return res.redirect(303, next);
      const { t } = tr(res);
      return errorPage(res, 410, t.twoFactor.signIn.lateTitle, t.twoFactor.signIn.late, { href: `/login?next=${encodeURIComponent(next)}`, label: t.signIn.title });
    }
    res.clearCookie(cookie(ctx), cookieOptions(ctx));
    createSession(ctx, res, p.id);
    res.redirect(303, next);
  });

  // ---------- The account's own page ----------
  const crumb = (res: Response) => html`<p class="crumb"><a href="/account">${tr(res).t.account.title}</a></p>`;
  const passwordField = (res: Response, email: string) =>
    html`<input type="email" value="${email}" autocomplete="username" hidden readonly><label for="password">${tr(res).t.account.password}</label><input id="password" type="password" name="password" autocomplete="current-password" maxlength="200" required>`;

  const setupPage = (res: Response, problem?: Problem) => {
    const s = currentSession(res)!;
    const t = tr(res).t.twoFactor;
    const secret = offeredSecret(ctx, s.idHash);
    const link = setupLink(secret, s.user.email, s.user.id);
    unstored(res);
    page(
      res,
      t.title,
      html`<div style="max-width:680px">${crumb(res)}<h1>${t.title}</h1>${problemBox(res, problem)}<p>${t.text}</p>
      <h2>${t.scan}</h2><div class="card scan"><div>${qrPicture(link, t.picture)}</div><div><p>${t.scanText}</p>
        <p><a class="btn secondary slim" href="${link}">${t.sameDevice}</a></p>
        <details><summary>${t.cannotScan}</summary><p style="margin-top:8px">${t.typeKey}</p><p class="mono">${base32(secret).match(/.{4}/g)!.join(' ')}</p></details></div></div>
      <h2>${t.confirm}</h2><div class="card"><form method="post" action="/account/two-factor/on">${csrfField(s)}
        <label for="code" style="margin-top:0">${t.signIn.code}</label><input id="code" type="text" name="code" class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required>
        ${passwordField(res, s.user.email)}
        <p class="small muted" style="margin-top:12px">${t.onEffect}</p>
        <div class="row"><button type="submit">${t.turnOn}</button><a href="/account">${tr(res).t.account.cancel}</a></div></form></div></div>`,
      problem ? STATUS[problem] : 200,
    );
  };

  const managePage = (res: Response, problem?: Problem) => {
    const s = currentSession(res)!;
    const { t: all, day, number } = tr(res);
    const t = all.twoFactor;
    const now = twoFactorOf(db, s.user.id)!;
    page(
      res,
      t.title,
      html`<div style="max-width:680px">${crumb(res)}<h1>${t.title}</h1>${problemBox(res, problem)}
      <div class="card"><dl class="times"><dt>${t.status}</dt><dd><span class="pill ok">${t.isOn}</span></dd><dt>${all.account.since}</dt><dd>${day(now.since)}</dd>
        <dt>${t.codesLeft}</dt><dd>${now.backupCodes <= 3 ? html`<span class="pill warn">${number(now.backupCodes)}</span>` : number(now.backupCodes)}</dd></dl></div>
      <h2>${t.change}</h2><div class="card"><p>${t.changeText}</p><form method="post" action="/account/two-factor/change">${csrfField(s)}
        <label for="code">${t.anyCode}</label><input id="code" type="text" name="code" class="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="40" required>
        ${passwordField(res, s.user.email)}
        <div class="row" style="margin-top:20px"><button type="submit" name="do" value="codes">${t.newCodes}</button><button class="danger" type="submit" name="do" value="off">${t.turnOff}</button></div></form></div></div>`,
      problem ? STATUS[problem] : 200,
    );
  };

  const codesPage = (res: Response, codes: string[], first: boolean) => {
    const t = tr(res).t.twoFactor;
    const file = `Tern, ${currentSession(res)!.user.email}\r\n${ctx.cfg.publicBaseUrl}\r\n\r\n${codes.join('\r\n')}\r\n`;
    unstored(res);
    page(
      res,
      t.codesTitle,
      html`<div style="max-width:680px"><h1>${t.codesTitle}</h1><p>${t.codesText}</p>
      <div class="card"><ol class="codes">${codes.map((c) => html`<li>${c}</li>`)}</ol></div><p><strong>${t.codesOnce}</strong></p>
      <div class="row"><a class="btn" download="tern-backup-codes.txt" href="data:text/plain;charset=utf-8,${encodeURIComponent(file)}">${t.download}</a><a class="btn secondary" href="/account">${t.saved}</a></div></div>`,
      200,
      { kind: 'info', text: first ? t.nowOn : t.replaced },
      'once',
    );
  };

  const ownPage = (res: Response, problem?: Problem) => (twoFactorOf(db, currentSession(res)!.user.id) ? managePage(res, problem) : setupPage(res, problem));
  r.get('/account/two-factor', requireLogin, (_req, res) => ownPage(res));

  // The password is asked for again: nobody at someone else's desk may lock them out or take the protection away.
  const passwords = new LoginLimiter(10);
  const byPassword = async (req: Request, res: Response): Promise<Person | Problem> => {
    const p = personById(ctx, currentSession(res)!.user.id)!;
    if (!passwords.allow(p.id)) return 'tooMany';
    if (!(await verifyPassword(String(req.body?.password ?? ''), p.passwordHash))) return 'password';
    passwords.reset(p.id);
    return p;
  };
  /** Undefined after an answer that says why not. */
  const confirmed = async (req: Request, res: Response): Promise<Person | undefined> => {
    const p = await byPassword(req, res);
    return typeof p === 'string' ? void ownPage(res, p) : p;
  };

  const shown = justNow<{ codes: string[]; first: boolean }>();
  const formKey = (req: Request, res: Response) => sha256Hex(JSON.stringify([currentSession(res)!.idHash, req.path, req.body?.do, req.body?.code]));
  const isOff = (res: Response) => res.redirect(303, '/account?msg=two_factor_off');

  r.post('/account/two-factor/on', form, requireLogin, csrf, async (req, res) => {
    const key = formKey(req, res);
    const p = await confirmed(req, res);
    if (!p) return;
    const before = shown.get(key);
    if (before) return codesPage(res, before.codes, before.first);
    if (twoFactorOf(db, p.id)) return res.redirect(303, '/account/two-factor');
    const codes = turnOnTwoFactor(ctx, p.id, currentSession(res)!.idHash, String(req.body?.code ?? ''));
    if (!codes) return setupPage(res, 'setupCode');
    shown.keep(key, { codes, first: true });
    db.audit(null, p.id, 'account.two_factor_on', { ip: req.ip });
    codesPage(res, codes, true);
    tell(res, p, 'on');
  });

  r.post('/account/two-factor/change', form, requireLogin, csrf, async (req, res) => {
    const key = formKey(req, res);
    const p = await confirmed(req, res);
    if (!p) return;
    const before = shown.get(key);
    if (before) return codesPage(res, before.codes, before.first);
    if (!twoFactorOf(db, p.id)) return isOff(res);
    const kind = tryCode(res, p, String(req.body?.code ?? '').slice(0, 40));
    if (typeof kind === 'object') return managePage(res, kind.problem);
    if (req.body?.do === 'off') {
      turnOffTwoFactor(db, p.id);
      db.audit(null, p.id, 'account.two_factor_off', { ip: req.ip });
      isOff(res);
      return tell(res, p, 'off');
    }
    const codes = newBackupCodes(ctx, p.id);
    shown.keep(key, { codes, first: false });
    db.audit(null, p.id, 'account.backup_codes', { ip: req.ip });
    codesPage(res, codes, false);
  });

  // After a double click, the code of the first one still counts.
  const entered = justNow<true>();
  return {
    fields(res, withCode) {
      const { user } = currentSession(res)!;
      const code = html`<label for="code">${tr(res).t.twoFactor.anyCode}</label><input id="code" type="text" name="code" class="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="40" required>`;
      return html`${withCode && twoFactorOf(db, user.id) ? code : ''}${passwordField(res, user.email)}`;
    },
    async check(req, res, withCode) {
      const failed = (problem: Problem) => ({ problem: tr(res).t.twoFactor.problem[problem], status: STATUS[problem] });
      const p = await byPassword(req, res);
      if (typeof p === 'string') return failed(p);
      if (!withCode || !twoFactorOf(db, p.id)) return p;
      const code = String(req.body?.code ?? '').slice(0, 40);
      const key = sha256Hex(`${currentSession(res)!.idHash} ${code}`);
      if (entered.get(key)) return p;
      const kind = tryCode(res, p, code);
      if (typeof kind === 'object') return failed(kind.problem);
      entered.keep(key, true);
      return p;
    },
  };
}

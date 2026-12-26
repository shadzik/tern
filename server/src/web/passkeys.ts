import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { sha256Hex } from '../crypto.js';
import { MAX_PASSKEYS, MAX_PASSKEY_NAME, findPasskey, keeperOf, passkeyUsed, passkeysOf, removePasskey, savePasskey, siteOf } from '../passkeys.js';
import { cleanName } from '../repo.js';
import { ALGORITHMS, ChallengeError, Challenges, PasskeyError, checkNewPasskey, checkPasskey } from '../webauthn.js';
import { html, type Raw } from './html.js';
import { tr } from './i18n/index.js';
import { csrfField, errorPage, flashFrom, form, ownFormsOnly, page } from './page.js';
import { PASSKEY_SCRIPT } from './passkey-script.js';
import { LoginLimiter, createSession, currentSession, justNow, networkOf, requireCsrf, requireLogin, safeNext } from './session.js';
import type { Confirmation } from './two-factor.js';

const MINUTE = 60_000;
/** How long the browser may take. The challenge lives longer, because the page is open for a while before. */
const TIMEOUT_MS = 5 * MINUTE;
const SIGN_IN_MS = 15 * MINUTE;
const CREATE_MS = 10 * MINUTE;
const SIGN_IN = 'sign-in';

/** Lets the script for passkeys run on this page and nothing else, and gives what goes into the page's head. */
function withScript(res: Response): Raw {
  res.set('Content-Security-Policy', `${String(res.getHeader('Content-Security-Policy'))}; script-src 'self'; connect-src 'self'`);
  // What the page asks the browser is only good once and for a while.
  res.set('Cache-Control', 'no-store');
  return html`<script src="/passkeys.js" defer></script>`;
}

/** The form that the script fills in. */
const passkeyForm = (kind: 'get' | 'create', action: string, options: object, content: Raw) =>
  html`<form method="post" action="${action}" data-passkey="${kind}" data-options="${JSON.stringify(options)}"${kind === 'get' ? html` hidden` : ''}><input type="hidden" name="credential">${content}</form>`;
const line = (what: string, text: string, isError = true) => html`<p class="${isError ? 'flash error' : 'muted small'}" role="${isError ? 'alert' : 'status'}" data-say="${what}" style="margin-bottom:18px" hidden>${text}</p>`;

/** What the script sent: base64url everywhere. Undefined if something is missing or odd. */
function readAnswer<K extends string>(sent: unknown, names: readonly K[]): ({ id: string } & Record<K, Buffer>) | undefined {
  let fields: Record<string, unknown>;
  try {
    fields = JSON.parse(String(sent)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const isText = (v: unknown): v is string => typeof v === 'string' && /^[\w-]+$/.test(v);
  if (!isText(fields?.['id']) || !names.every((n) => isText(fields[n]))) return undefined;
  return { id: fields['id'], ...(Object.fromEntries(names.map((n) => [n, Buffer.from(fields[n] as string, 'base64url')])) as Record<K, Buffer>) };
}

export interface Passkeys {
  /** The button on the sign-in page, and what belongs into the head for it. */
  offer: (res: Response, next: string) => { button: Raw; head: Raw };
  pages: (r: Router, o: { confirmation: Confirmation; signInPage: (res: Response, next: string, problem: string, status: number) => void }) => void;
}

/** Everything about passkeys on the website. Undefined if browsers offer none at Tern's address. */
export function passkeysFor(ctx: AppContext): Passkeys | undefined {
  const found = siteOf(ctx.cfg);
  if (!found) return undefined;
  const site = found;
  const { db } = ctx;
  const challenges = new Challenges();

  const offer: Passkeys['offer'] = (res, next) => {
    const t = tr(res).t.passkeys.signIn;
    const options = { challenge: challenges.issue(SIGN_IN, SIGN_IN_MS), rpId: site.rpId, userVerification: 'required', timeout: TIMEOUT_MS };
    const content = html`<input type="hidden" name="next" value="${next}"><button class="secondary" type="submit">${t.button}</button>${line('failed', t.failed, false)}`;
    return { button: passkeyForm('get', '/login/passkey', options, content), head: withScript(res) };
  };

  const pages: Passkeys['pages'] = (r, { confirmation, signInPage }) => {
    const csrf = requireCsrf(ctx);
    const own = ownFormsOnly(ctx);

    r.get('/passkeys.js', (_req, res) => void res.set('Cache-Control', 'no-cache').type('text/javascript').send(PASSKEY_SCRIPT));

    // ---------- Signing in ----------
    // Nobody can guess a passkey. The limit only keeps one visitor from keeping the server busy.
    const attempts = new LoginLimiter(30);

    r.get('/login/passkey', (req, res) => res.redirect(303, `/login?next=${encodeURIComponent(safeNext(req.query['next']))}`));
    r.get('/login/passkey/challenge', (_req, res) => void res.set('Cache-Control', 'no-store').json({ challenge: challenges.issue(SIGN_IN, SIGN_IN_MS) }));

    r.post('/login/passkey', form, own, (req, res) => {
      const next = safeNext(req.body?.next);
      const { t } = tr(res);
      const visitor = networkOf(`${req.ip}`);
      if (!attempts.allow(visitor)) return signInPage(res, next, t.signIn.tooMany, 429);
      const answer = readAnswer(req.body?.credential, ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle']);
      const known = answer && findPasskey(db, answer.id);
      // The device also says whose passkey it is. That has to be the same person.
      if (!answer || !known || answer.userHandle.toString('utf8') !== known.userId) return signInPage(res, next, t.passkeys.signIn.unknown, 401);
      let counter: number;
      try {
        counter = checkPasskey(answer, known, site, (challenge) => challenges.use(challenge, SIGN_IN));
      } catch (err) {
        if (!(err instanceof PasskeyError)) throw err;
        // The browser may send the same form twice, for example when the connection breaks off.
        if (err instanceof ChallengeError) return currentSession(res) ? res.redirect(303, next) : signInPage(res, next, t.passkeys.signIn.late, 410);
        ctx.log.warn('passkey refused', { userId: known.userId, passkey: known.id, reason: err.message });
        return signInPage(res, next, t.passkeys.signIn.refused, 401);
      }
      attempts.release(visitor);
      passkeyUsed(db, known.id, counter);
      db.audit(null, known.userId, 'web.login', { ip: req.ip, passkey: known.id });
      // The device has checked face, finger or PIN, so this is both steps at once: no code on top.
      createSession(ctx, res, known.userId, known.id);
      res.redirect(303, next);
    });

    // ---------- The account's own page ----------
    const texts = (res: Response) => tr(res).t.passkeys;
    const crumb = (res: Response, all = false) => html`<p class="crumb"><a href="${all ? '/account/passkeys' : '/account'}">${all ? texts(res).title : tr(res).t.account.title}</a></p>`;
    const problemBox = (problem: string | undefined) => (problem ? html`<p class="flash error" role="alert">${problem}</p>` : '');
    const tell = (res: Response, to: string, what: 'added' | 'removed', name: string) => {
      const { t, lang } = tr(res);
      const { subject, text } = t.passkeys.mail[what];
      const button = { label: t.passkeys.mail.button, href: `${ctx.cfg.publicBaseUrl}/account/passkeys` };
      ctx.mail?.send(to, { lang, subject, paragraphs: [text(name)], button, after: [t.twoFactor.mail.notYou(ctx.extensions.contacts.support)] }).catch((err: unknown) => ctx.log.error('email about a passkey not sent', { err: String(err) }));
    };

    const listPage = (req: Request, res: Response, problem?: string, status = 200) => {
      const s = currentSession(res)!;
      const { t: all, day } = tr(res);
      const t = all.passkeys;
      const list = passkeysOf(db, s.user.id);
      const rows = list.map(
        (p) => html`<tr><td><strong>${p.name}</strong><br><span class="small muted">${t.added(day(p.since))} ${p.usedAt ? t.used(day(p.usedAt)) : t.unused}${p.domain === site.rpId ? '' : html`<br>${t.elsewhere(p.domain)}`}</span></td>
          <td class="fit"><a class="btn secondary slim" href="/account/passkeys/${p.id}/remove" aria-label="${t.removeName(p.name)}">${t.remove}</a></td></tr>`,
      );
      const add = html`<form method="post" action="/account/passkeys/new">${csrfField(s)}
        <label for="name" style="margin-top:0">${t.name}</label><input id="name" type="text" name="name" value="${String(req.body?.name ?? '').slice(0, 200)}" maxlength="${MAX_PASSKEY_NAME}" aria-describedby="name-help"><p id="name-help" class="small muted help">${t.nameHelp}</p>
        ${confirmation.fields(res, true)}<button type="submit" style="margin-top:20px">${t.next}</button></form>`;
      page(
        res,
        t.title,
        html`<div style="max-width:680px">${crumb(res)}<h1>${t.title}</h1>${problemBox(problem)}<p>${t.text}</p><p>${t.also}</p>
        ${list.length > 0 ? html`<h2>${t.yours}</h2><div class="card"><table>${rows}</table></div>` : ''}
        <h2>${t.add}</h2><div class="card">${list.length >= MAX_PASSKEYS ? html`<p>${t.full(MAX_PASSKEYS)}</p>` : add}</div></div>`,
        status,
        problem ? undefined : flashFrom(req, res),
      );
    };
    r.get('/account/passkeys', requireLogin, (req, res) => listPage(req, res));

    // Whoever adds a passkey gets in with it from then on, so this asks for everything that signing in takes. After that,
    // the challenge is the proof: only this step hands one out, for this session.
    const purpose = (res: Response) => `create ${currentSession(res)!.idHash}`;

    r.post('/account/passkeys/new', form, requireLogin, csrf, async (req, res) => {
      const { user } = currentSession(res)!;
      const list = passkeysOf(db, user.id);
      if (list.length >= MAX_PASSKEYS) return res.redirect(303, '/account/passkeys');
      const p = await confirmation.check(req, res, true);
      if ('problem' in p) return listPage(req, res, p.problem, p.status);
      const t = texts(res).create;
      const options = {
        challenge: challenges.issue(purpose(res), CREATE_MS),
        rp: { id: site.rpId, name: 'Tern' },
        user: { id: Buffer.from(user.id).toString('base64url'), name: user.email, displayName: user.name || user.email },
        pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: list.filter((k) => k.domain === site.rpId).map((k) => ({ type: 'public-key', id: k.credentialId })),
        attestation: 'none',
        timeout: TIMEOUT_MS,
      };
      const content = html`${csrfField(currentSession(res)!)}<input type="hidden" name="name" value="${nameIn(req)}">
        <p>${t.text}</p><noscript><p class="flash error">${t.noScript}</p></noscript>${line('unsupported', t.unsupported)}${line('late', t.late)}${line('exists', t.exists)}${line('failed', t.failed)}
        <div class="row"><button type="submit" hidden>${t.button}</button><a href="/account/passkeys">${tr(res).t.account.cancel}</a></div>`;
      const head = withScript(res);
      page(res, t.title, html`<div style="max-width:680px">${crumb(res, true)}<h1>${t.title}</h1><div class="card">${passkeyForm('create', '/account/passkeys/add', options, content)}</div></div>`, 200, undefined, undefined, { head });
    });
    const nameIn = (req: Request) => [...cleanName(req.body?.name)].slice(0, MAX_PASSKEY_NAME).join('').trim();

    const added = justNow<true>();
    r.post('/account/passkeys/add', form, requireLogin, csrf, (req, res) => {
      const { user, idHash } = currentSession(res)!;
      const t = texts(res);
      const done = () => res.redirect(303, '/account/passkeys?msg=passkey_added');
      const back = { href: '/account/passkeys', label: t.back };
      const key = sha256Hex(`${idHash} ${String(req.body?.credential)}`);
      if (added.get(key)) return done();
      const answer = readAnswer(req.body?.credential, ['clientDataJSON', 'attestationObject']);
      if (!answer) return errorPage(res, 422, t.problem.title, t.problem.refused, back);
      try {
        const made = checkNewPasskey(answer, site, (challenge) => challenges.use(challenge, purpose(res)));
        const name = nameIn(req) || keeperOf(made.aaguid) || t.unnamed;
        const id = savePasskey(db, user.id, site.rpId, name, made);
        if (!id) return errorPage(res, 409, t.problem.title, t.create.exists, back);
        added.keep(key, true);
        db.audit(null, user.id, 'account.passkey_added', { ip: req.ip, passkey: id });
        done();
        tell(res, user.email, 'added', name);
      } catch (err) {
        if (!(err instanceof PasskeyError)) throw err;
        if (err instanceof ChallengeError) return errorPage(res, 410, t.problem.lateTitle, t.problem.late, back);
        ctx.log.warn('new passkey refused', { userId: user.id, reason: err.message });
        errorPage(res, 422, t.problem.title, t.problem.refused, back);
      }
    });

    // ---------- Removing one ----------
    const removePage = (res: Response, id: string, problem?: string, status = 200) => {
      const s = currentSession(res)!;
      const p = passkeysOf(db, s.user.id).find((k) => k.id === id);
      if (!p) return res.redirect(303, '/account/passkeys');
      const t = texts(res).removal;
      page(
        res,
        t.title,
        html`<div style="max-width:680px">${crumb(res, true)}<h1>${t.title}</h1>${problemBox(problem)}
        <div class="card"><p><strong>${p.name}</strong></p><p>${t.text}</p><p>${t.device}</p>
          <form method="post" action="/account/passkeys/${p.id}/remove">${csrfField(s)}${confirmation.fields(res, false)}
            <div class="row" style="margin-top:20px"><button class="danger" type="submit">${texts(res).remove}</button><a href="/account/passkeys">${tr(res).t.account.cancel}</a></div></form></div></div>`,
        status,
      );
    };
    r.get('/account/passkeys/:id/remove', requireLogin, (req, res) => void removePage(res, String(req.params['id'])));

    r.post('/account/passkeys/:id/remove', form, requireLogin, csrf, async (req, res) => {
      const { user, idHash } = currentSession(res)!;
      const id = String(req.params['id']);
      const checked = await confirmation.check(req, res, false);
      if ('problem' in checked) return void removePage(res, id, checked.problem, checked.status);
      const p = passkeysOf(db, user.id).find((k) => k.id === id);
      if (p) {
        removePasskey(db, user.id, id, idHash);
        db.audit(null, user.id, 'account.passkey_removed', { ip: req.ip, passkey: id });
        tell(res, user.email, 'removed', p.name);
      }
      res.redirect(303, '/account/passkeys?msg=passkey_removed');
    });
  };

  return { offer, pages };
}

import nodemailer, { type Transporter } from 'nodemailer';
import type { Config } from './config.js';
import { COLORS } from './web/brand.js';
import { html, raw } from './web/html.js';
import type { Lang } from './web/i18n/index.js';

/** What an email says. The text and the HTML version are both made from this, so they can't differ. */
export interface Letter {
  lang: Lang;
  subject: string;
  paragraphs: string[];
  /** A list below the paragraphs. Each entry can have a small table of numbers, and one link. */
  items?: Array<{ title: string; text: string; rows?: Array<{ label: string; value: string; note: string }>; link?: { before: string; label: string; href: string | null } }>;
  /** Paragraphs below the list. */
  closing?: string[];
  /** The one thing to do, below the paragraphs. */
  button?: { label: string; href: string };
  /** Small print below the button. */
  after?: string[];
  /** Text files, such as a contract that somebody has to be able to keep. */
  attachments?: Array<{ name: string; type: string; content: string }>;
  /** Where the reader can stop emails of this kind without signing in. Mail programs show a button of their own for it. */
  stop?: { label: string; href: string };
}

export interface Mailer {
  /** Resolves once the mail server has taken the email, and fails if it did not. That can take minutes, so don't let anyone wait for it. */
  send(to: string, letter: Letter): Promise<void>;
}

export function letterText(letter: Letter, home: string): string {
  const button = letter.button ? [`${letter.button.label}:\n${letter.button.href}`] : [];
  const items = (letter.items ?? []).map((i) => {
    const rows = (i.rows ?? []).map((r) => `${r.label}: ${r.value}${r.note ? ` (${r.note})` : ''}`);
    const link = i.link ? [`${i.link.before} ${i.link.label}`, ...(i.link.href ? [i.link.href] : [])] : [];
    return [`- ${i.title}`, ...[...(i.text ? [i.text] : []), ...rows, ...link].map((line) => `  ${line}`)].join('\n');
  });
  return [...letter.paragraphs, ...items, ...(letter.closing ?? []), ...button, ...(letter.after ?? []), ...(letter.stop ? [`${letter.stop.label}:\n${letter.stop.href}`] : []), `Tern\n${home}`].join('\n\n') + '\n';
}

export function letterHtml(letter: Letter, home: string): string {
  const { ink, sea } = COLORS;
  const p = (text: string, style: string) => html`<p style="margin:0 0 16px;${style}">${text}</p>`;
  const { button } = letter;
  const cell = 'padding:5px 0;border-top:1px solid #d6e0e7;vertical-align:top;';
  // Mail programs drop style sheets and SVG, so every style stands on its element and the logo is a PNG.
  return html`${raw('<!doctype html>')}<html lang="${letter.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${letter.subject}</title></head>
<body style="margin:0;padding:24px 12px;background:#eef3f6;color:${ink};font:16px/1.55 'Avenir Next','Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto"><tr><td style="padding:32px 28px 16px;background:#fff;border:1px solid #d6e0e7;border-radius:12px">
<img src="${home}/icon.png" width="44" height="44" alt="Tern" style="display:block;border:0;margin:0 0 22px">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${letter.subject}</h1>
${letter.paragraphs.map((text) => p(text, ''))}
${(letter.items ?? []).map(
  (i) => html`<div style="margin:0 0 10px;padding:12px 14px;background:#eef3f6;border-radius:8px"><strong>${i.title}</strong>${i.text ? html`<br><span style="font-size:14px;color:#53646f">${i.text}</span>` : ''}${
    i.rows?.length
      ? html`<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px;font-size:15px;line-height:1.4">${i.rows.map(
          (r) => html`<tr><th scope="row" style="${cell}text-align:left;font-weight:400">${r.label}</th><td style="${cell}text-align:right;font-weight:600">${r.value}</td><td style="${cell}width:84px;padding-left:8px;text-align:right;font-size:13px;color:#53646f">${r.note}</td></tr>`,
        )}</table>`
      : ''
  }${i.link ? html`<div style="margin-top:10px;font-size:14px;line-height:1.45">${i.link.before} ${i.link.href ? html`<a href="${i.link.href}" style="color:${sea}">${i.link.label}</a>` : i.link.label}</div>` : ''}</div>`,
)}
${letter.closing ? html`<div style="height:8px"></div>${letter.closing.map((text) => p(text, ''))}` : ''}
${button ? html`<p style="margin:26px 0"><a href="${button.href}" style="display:inline-block;padding:12px 22px;background:${sea};color:#fff;border-radius:8px;font-weight:600;text-decoration:none">${button.label}</a></p>` : ''}
${(letter.after ?? []).map((text) => p(text, 'font-size:14px;color:#53646f'))}
${letter.stop ? html`<p style="margin:0 0 16px;font-size:14px"><a href="${letter.stop.href}" style="color:#53646f">${letter.stop.label}</a></p>` : ''}
${button ? html`<p style="margin:0 0 16px;font-size:13px;color:#53646f;word-break:break-all">${button.href}</p>` : ''}
</td></tr><tr><td style="padding:16px 28px;font-size:13px"><a href="${home}" style="color:#53646f">Tern</a></td></tr></table></body></html>`.toString();
}

const isLocal = (host: string): boolean => /^(localhost|127(\.\d+){3}|::1)$/i.test(host);

/** What the mail standard (RFC 5321) asks for: some servers check an email for spam or viruses before they answer. */
const PATIENCE_MS = 10 * 60_000;

/** How to reach the mail server. Passwords and emails only ever travel encrypted, except to a server on this machine. */
export function smtpOptions(m: NonNullable<Config['mail']>, patienceMs = PATIENCE_MS) {
  const local = isLocal(m.host);
  const secure = m.port === 465;
  return {
    host: m.host,
    port: m.port,
    secure,
    requireTLS: !secure && !local,
    // A mail server on this machine often has a certificate for its public name, or one it made itself.
    ...(local ? { tls: { rejectUnauthorized: false } } : {}),
    ...(m.user ? { auth: { user: m.user, pass: m.password } } : {}),
    // Together, for the connection, the greeting and the encryption.
    connectionTimeout: 60_000,
    greetingTimeout: 60_000,
    socketTimeout: patienceMs,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

/** Undefined if no mail server is set up. Without `replyTo`, replies go to the sender. */
export function createMailer(cfg: Config, { patienceMs = PATIENCE_MS, replyTo }: { patienceMs?: number; replyTo?: string | undefined } = {}): Mailer | undefined {
  const { mail } = cfg;
  if (!mail) return undefined;
  const transport: Transporter = nodemailer.createTransport(smtpOptions(mail, patienceMs));
  const explain = (err: unknown): never => {
    if (!(err instanceof Error) || err.message !== 'Timeout') throw err;
    throw new Error(`The mail server took the connection but then did not answer for ${Math.round(patienceMs / 60_000)} minutes. Its own log may say why.`, { cause: err });
  };
  return {
    async send(to, letter) {
      await transport.sendMail({
        from: mail.from,
        ...(replyTo ? { replyTo: { name: '', address: replyTo } } : {}),
        // As an object, so that nothing in it is read as a second address.
        to: { name: '', address: to },
        subject: letter.subject,
        text: letterText(letter, cfg.publicBaseUrl),
        html: letterHtml(letter, cfg.publicBaseUrl),
        attachments: (letter.attachments ?? []).map(({ name, type, content }) => ({ filename: name, contentType: `${type}; charset=utf-8`, content })),
        // Keeps out-of-office replies away.
        headers: { 'Auto-Submitted': 'auto-generated', ...(letter.stop ? { 'List-Unsubscribe': `<${letter.stop.href}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {}) },
      }).catch(explain);
    },
  };
}

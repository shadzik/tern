/** Sending emails, against a small mail server that speaks SMTP. */
import crypto from 'node:crypto';
import net, { type AddressInfo } from 'node:net';
import nodemailer from 'nodemailer';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createMailer, letterHtml, letterText, smtpOptions, type Letter } from '../src/mail.js';
import { cleanups, startTern, tmpDir } from './support.js';

const settings = (env: Record<string, string>) =>
  loadConfig({ PUBLIC_BASE_URL: 'https://tern.example.test', ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), DATA_DIR: tmpDir(), ...env });

const LETTER: Letter = {
  lang: 'pl',
  subject: 'Potwierdź swój adres <e-mail>',
  paragraphs: ['Pierwszy & "drugi"', 'Zażółć gęślą jaźń.'],
  button: { label: 'Załóż konto', href: 'https://tern.example.test/signup/confirm?token=a&x=1' },
  after: ['Drobny druk.'],
};

/** Takes emails like a mail server. `refuse` turns recipients down, `silent` never answers once it has an email. */
async function mailServer(o: { refuse?: boolean; silent?: boolean } = {}) {
  const seen = { commands: [] as string[], messages: [] as string[] };
  const server = net.createServer((socket) => {
    let data: string[] | undefined;
    let rest = '';
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const lines = (rest + chunk.toString('utf8')).split('\r\n');
      rest = lines.pop()!;
      for (const line of lines) {
        if (data) {
          if (line !== '.') {
            data.push(line.replace(/^\.\./, '.'));
            continue;
          }
          seen.messages.push(data.join('\r\n'));
          data = undefined;
          if (!o.silent) say('250 queued');
          continue;
        }
        seen.commands.push(line);
        if (/^EHLO/i.test(line)) say('250-stand-in\r\n250 AUTH PLAIN LOGIN');
        else if (/^STARTTLS/i.test(line)) say('502 not here');
        else if (/^AUTH/i.test(line)) say('235 ok');
        else if (/^RCPT/i.test(line)) say(o.refuse ? '550 no such person' : '250 ok');
        else if (/^DATA/i.test(line)) {
          data = [];
          say('354 go on');
        } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else say('250 ok');
      }
    });
    say('220 stand-in');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return { ...seen, port: String((server.address() as AddressInfo).port) };
}

/** The parts of a received email as text, by content type. */
function read(message: string) {
  const [head, ...rest] = message.split('\r\n\r\n');
  const boundary = /boundary="?([^"\r\n;]+)/.exec(head!)![1]!;
  const parts: Record<string, string> = {};
  for (const part of rest.join('\r\n\r\n').split(`--${boundary}`).slice(1, -1)) {
    const [h, ...b] = part.split('\r\n\r\n');
    const body = b.join('\r\n\r\n');
    const text = /base64/i.test(h!)
      ? Buffer.from(body, 'base64')
      : Buffer.from(body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x: string) => String.fromCharCode(parseInt(x, 16))), 'latin1');
    parts[/Content-Type: ([\w/]+)/i.exec(h!)![1]!] = text.toString('utf8').replace(/\r\n/g, '\n');
  }
  const header = (name: string) => new RegExp(`^${name}: ((?:.*)(?:\\r\\n[ \\t].*)*)`, 'im').exec(head!)?.[1]?.replace(/\r\n[ \t]+/g, ' ');
  const subject = header('Subject')!
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?UTF-8\?([BQ])\?([^?]*)\?=/gi, (_, kind: string, v: string) =>
      (kind.toUpperCase() === 'B' ? Buffer.from(v, 'base64') : Buffer.from(v.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/g, (_m, x: string) => String.fromCharCode(parseInt(x, 16))), 'latin1')).toString('latin1'),
    );
  return { header, subject: Buffer.from(subject, 'latin1').toString('utf8'), parts };
}

describe('settings', () => {
  it('stay off without a server and refuse half of what is needed', () => {
    expect(settings({}).mail).toBeNull();
    expect(createMailer(settings({ SMTP_USER: 'left', MAIL_FROM: 'over' }))).toBeUndefined();
    const base = { SMTP_HOST: 'mail.example.test' };
    for (const from of ['', 'nobody', 'a@example.test, b@example.test', '<>', 'Tern <a b@example.test>', 'x <a@example.test> y']) {
      expect(() => settings({ ...base, MAIL_FROM: from }), from).toThrow('needs a sender in MAIL_FROM');
    }
    expect(() => settings({ ...base, MAIL_FROM: 'a@example.test', SMTP_USER: 'u' })).toThrow('Set both SMTP_USER and SMTP_PASSWORD');
  });

  it('take the sender with and without a name', () => {
    const from = (MAIL_FROM: string) => settings({ SMTP_HOST: 'h', MAIL_FROM }).mail!.from;
    expect(from('tern@example.test')).toEqual({ name: '', address: 'tern@example.test' });
    expect(from('Tern <tern@example.test>')).toEqual({ name: 'Tern', address: 'tern@example.test' });
    expect(from('"Tern, by us" <tern@example.test>')).toEqual({ name: 'Tern, by us', address: 'tern@example.test' });
    expect(from('<tern@example.test>')).toEqual({ name: '', address: 'tern@example.test' });
  });

  it('insist on encryption, except on this machine', () => {
    const options = (SMTP_HOST: string, SMTP_PORT?: string) => {
      const o = smtpOptions(settings({ SMTP_HOST, MAIL_FROM: 'a@example.test', ...(SMTP_PORT ? { SMTP_PORT } : {}) }).mail!);
      return [o.port, o.secure, o.requireTLS, o.tls?.rejectUnauthorized];
    };
    expect(options('mail.example.test')).toEqual([587, false, true, undefined]);
    expect(options('mail.example.test', '25')).toEqual([25, false, true, undefined]);
    expect(options('mail.example.test', '465')).toEqual([465, true, false, undefined]);
    expect(options('localhost.example.test')).toEqual([587, false, true, undefined]);
    expect(options('localhost', '25')).toEqual([25, false, false, false]);
  });
});

describe('a letter', () => {
  it('says the same as text and as HTML, and nothing in it can become markup', () => {
    const text = letterText(LETTER, 'https://tern.example.test');
    expect(text).toBe(
      'Pierwszy & "drugi"\n\nZażółć gęślą jaźń.\n\nZałóż konto:\nhttps://tern.example.test/signup/confirm?token=a&x=1\n\nDrobny druk.\n\nTern\nhttps://tern.example.test\n',
    );
    const body = letterHtml(LETTER, 'https://tern.example.test');
    expect(body).toMatch(/^<!doctype html><html lang="pl">/);
    expect(body).toContain('Potwierdź swój adres &lt;e-mail&gt;</h1>');
    expect(body).toContain('href="https://tern.example.test/signup/confirm?token=a&amp;x=1"');
    expect(body).toContain('Pierwszy &amp; &quot;drugi&quot;');
  });
});

describe('sending', () => {
  it('delivers a letter with name, umlauts and link intact', async () => {
    const server = await mailServer();
    const mailer = createMailer(settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, SMTP_USER: 'user', SMTP_PASSWORD: 'p#ss wörd', MAIL_FROM: 'Tern <tern@example.test>' }))!;
    await mailer.send('someone@example.test', LETTER);
    expect(server.commands.filter((c) => /^(MAIL|RCPT)/.test(c)).map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual(['MAIL FROM:<tern@example.test>', 'RCPT TO:<someone@example.test>']);
    const auth = server.commands.find((c) => c.startsWith('AUTH PLAIN'))!;
    expect(Buffer.from(auth.split(' ')[2]!, 'base64').toString()).toBe('\0user\0p#ss wörd');
    const mail = read(server.messages[0]!);
    expect(mail.header('From')).toBe('Tern <tern@example.test>');
    expect(mail.header('To')).toBe('someone@example.test');
    expect(mail.header('Auto-Submitted')).toBe('auto-generated');
    expect(mail.subject).toBe(LETTER.subject);
    expect(mail.parts['text/plain']!.trim()).toBe(letterText(LETTER, 'https://tern.example.test').trim());
    expect(mail.parts['text/html']!.trim()).toBe(letterHtml(LETTER, 'https://tern.example.test').trim());
  });

  it('tells mail programs how to stop an email that comes again and again', async () => {
    const server = await mailServer();
    const mailer = createMailer(settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, MAIL_FROM: 'a@example.test' }))!;
    const stop = `https://tern.example.test/emails/report/off?user=usr_abcdefgh&key=${'k'.repeat(43)}`;
    await mailer.send('someone@example.test', { ...LETTER, stop: { label: 'Stop', href: stop } });
    await mailer.send('someone@example.test', LETTER);
    const [with_, without] = server.messages.map((m) => m.split('\r\n\r\n')[0]!.replace(/\r\n[ \t]+/g, ' '));
    expect(with_).toContain(`\r\nList-Unsubscribe: <${stop}>\r\n`);
    expect(with_).toContain('\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(without).not.toContain('List-Unsubscribe');
  });

  it('sends replies to another address, if there is one', async () => {
    const server = await mailServer();
    const env = settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, MAIL_FROM: 'Tern <tern@example.test>' });
    await createMailer(env, { replyTo: 'help@example.test' })!.send('someone@example.test', LETTER);
    await createMailer(env)!.send('someone@example.test', LETTER);
    expect(server.messages.map((m) => [read(m).header('From'), read(m).header('Reply-To')])).toEqual([['Tern <tern@example.test>', 'help@example.test'], ['Tern <tern@example.test>', undefined]]);
  });

  it('sends replies to where an extension offers help', async () => {
    const server = await mailServer();
    const env = { SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, MAIL_FROM: 'tern@example.test' };
    // The first one that names an address for something is asked.
    const extensions = [{ name: 'reports', contacts: { abuse: 'abuse@example.test' } }, { name: 'desk', contacts: { support: 'help@example.test', abuse: 'other@example.test' } }];
    const t = await startTern({ env, extensions });
    expect(t.ctx.extensions.contacts).toEqual({ support: 'help@example.test', abuse: 'abuse@example.test' });
    await t.ctx.mail!.send('someone@example.test', LETTER);
    await (await startTern({ env })).ctx.mail!.send('someone@example.test', LETTER);
    expect(server.messages.map((m) => read(m).header('Reply-To'))).toEqual(['help@example.test', undefined]);
  });

  it('brings text files along', async () => {
    const server = await mailServer();
    const mailer = createMailer(settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, MAIL_FROM: 'a@example.test' }))!;
    await mailer.send('someone@example.test', { ...LETTER, attachments: [{ name: 'Umowa.html', type: 'text/html', content: '<p>Zażółć</p>' }] });
    const [head, body] = server.messages[0]!.split('Content-Disposition: attachment; filename=Umowa.html');
    expect(head).toMatch(/Content-Type: text\/html; charset=utf-8; name=Umowa\.html\r\n(?:Content-Transfer-Encoding: base64\r\n)?$/);
    expect(Buffer.from(body!.split('\r\n\r\n')[1]!.split('--')[0]!, 'base64').toString()).toBe('<p>Zażółć</p>');
    // The letter itself is still there.
    expect(head).toContain('multipart/alternative');
  });

  it('fails if the server refuses the address or cannot be reached', async () => {
    const env = (port: string) => settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: port, MAIL_FROM: 'a@example.test' });
    await expect(createMailer(env((await mailServer({ refuse: true })).port))!.send('x@example.test', LETTER)).rejects.toThrow('550');
    await expect(createMailer(env('1'))!.send('x@example.test', LETTER)).rejects.toThrow('ECONNREFUSED');
  });

  it('waits as long as the mail standard asks for, and then says what happened', async () => {
    const server = await mailServer({ silent: true });
    const env = settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, MAIL_FROM: 'a@example.test' });
    expect(smtpOptions(env.mail!).socketTimeout).toBe(600_000);
    const failure = await createMailer(env, { patienceMs: 200 })!.send('x@example.test', LETTER).catch((err: Error) => err.message);
    expect(failure).toMatch(/^The mail server took the connection but then did not answer for \d+ minutes/);
    expect(server.messages).toHaveLength(1);
  });

  it('never writes to a second address', async () => {
    const server = await mailServer();
    const mailer = createMailer(settings({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, MAIL_FROM: 'a@example.test' }))!;
    for (const to of ['x@example.test, y@example.test', 'x@example.test\r\nBcc: y@example.test', 'X <x@example.test>, y@example.test']) {
      await mailer.send(to, LETTER).catch(() => undefined);
    }
    expect(server.commands.filter((c) => /^RCPT.*<y@/.test(c))).toEqual([]);
    expect(server.messages.filter((m) => /^bcc:/im.test(m))).toEqual([]);
  });

  it('gives neither password nor email to a server that offers no encryption', async () => {
    const server = await mailServer();
    const options = smtpOptions(settings({ SMTP_HOST: 'mail.example.test', SMTP_USER: 'u', SMTP_PASSWORD: 'p', MAIL_FROM: 'a@example.test' }).mail!);
    const transport = nodemailer.createTransport({ ...options, host: '127.0.0.1', port: Number(server.port) });
    await expect(transport.sendMail({ from: 'a@example.test', to: 'b@example.test', text: 'x' })).rejects.toThrow();
    expect(server.commands.filter((c) => /^(AUTH|MAIL|DATA)/i.test(c))).toEqual([]);
  });

  it('is not there unless a server is set up', async () => {
    expect((await startTern()).ctx.mail).toBeUndefined();
    expect((await startTern({ env: { SMTP_HOST: 'mail.example.test', MAIL_FROM: 'a@example.test' } })).ctx.mail).toBeDefined();
  });
});

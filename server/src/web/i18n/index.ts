import type { NextFunction, Request, Response } from 'express';
import { humanInZone } from '../../time.js';
import { parseCookies } from '../cookies.js';
import { de } from './de.js';
import { en, type Texts } from './en.js';
import { pl } from './pl.js';

export type { Texts } from './en.js';

/** The languages of the web app, each under its own name. The first one is used when the browser asks for none of them. */
export const LANGUAGES = { en: 'English', de: 'Deutsch', pl: 'Polski' } as const;
export type Lang = keyof typeof LANGUAGES;
const CODES = Object.keys(LANGUAGES) as Lang[];
export const isLang = (v: unknown): v is Lang => CODES.includes(v as Lang);

const META_ERROR =
  /^Meta API error(?: (\d+))?: ([^]*?)\.( The Meta connection must be reconnected\.| The connection is missing a permission \(instagram_content_publish\)\.| Meta rate limit reached; try later\.)?$/;

/** Texts of one language, and dates, numbers and stored problems written the way it does. */
export class Translation {
  constructor(
    readonly lang: Lang,
    readonly t: Texts,
    private readonly locale: string,
  ) {}

  readonly when = (utcMs: number, timeZone: string): string => humanInZone(utcMs, timeZone, this.locale);
  readonly day = (utcMs: number): string => new Intl.DateTimeFormat(this.locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(utcMs);
  readonly number = (n: number): string => n.toLocaleString(this.locale);

  /** A problem from the database, in this language if Tern wrote it. Meta's own words stay as Meta sent them. */
  readonly problem = (text: string): string => {
    const s = this.t.stored;
    if (!s) return text;
    let m: RegExpExecArray | null;
    if (/^This post was not published: Tern could not start it/.test(text)) return s.missed;
    if (/^The server stopped while this was publishing/.test(text)) return s.interrupted;
    if ((m = META_ERROR.exec(text))) {
      const hint = m[3]?.includes('must') ? s.hintReconnect : m[3]?.includes('missing') ? s.hintPermission : m[3] ? s.hintLater : '';
      return `${s.metaError(m[1], m[2]!)} ${hint}`.trim();
    }
    if ((m = /^Instagram could not process the media \(([^]*?)\)\. Check the file/.exec(text))) return s.badFile(m[1]!);
    if ((m = /^Instagram did not say whether the media was ready within (\d+) s \(([^]*)\)\. Nothing/.exec(text))) return s.noAnswer(m[1]!, m[2]!);
    if ((m = /^Instagram was still processing the media after (\d+) s\./.exec(text))) return s.stillProcessing(m[1]!);
    if ((m = /^The publish request did not complete \(([^]*)\)\. Instagram shows the container/.exec(text))) return s.uncertain(m[1]!);
    if ((m = /^This account has used its Instagram publishing limit \((\d+)\/(\d+) /.exec(text))) return s.limit(m[1]!, m[2]!);
    if (/^(This Instagram account|Instagram account \S+) is (no longer connected|not connected to this workspace)\.$/.test(text)) return s.accountGone;
    if ((m = /^The Meta connection for @(\S+) needs to be reconnected \(([^]*)\)\.$/.exec(text))) return s.needsReconnect(m[1]!, m[2]!);
    if ((m = /\bmedia (\S+) is (?:not in this workspace's library|not ready|uploading|failed)\b/i.exec(text))) return s.mediaGone(m[1]!);
    return text;
  };
}

const TRANSLATIONS: Record<Lang, Translation> = {
  en: new Translation('en', en, 'en-US'),
  de: new Translation('de', de, 'de-DE'),
  pl: new Translation('pl', pl, 'pl-PL'),
};

export const translation = (lang: Lang): Translation => TRANSLATIONS[lang];

export const LANG_COOKIE = 'tern_lang';

/** Picks the page language: the visitor's own choice first, then what the browser asks for. */
export function languageMiddleware(req: Request, res: Response, next: NextFunction): void {
  const chosen = parseCookies(req.headers.cookie)[LANG_COOKIE];
  const asked = req.acceptsLanguages(CODES);
  res.locals['translation'] = translation(isLang(chosen) ? chosen : isLang(asked) ? asked : CODES[0]!);
  next();
}

export function tr(res: Response): Translation {
  return (res.locals['translation'] as Translation | undefined) ?? TRANSLATIONS.en;
}

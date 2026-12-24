import type { NextFunction, Request, Response } from 'express';
import { CHOICE_GONE, DRAFT_BUSY, DRAFT_READY, TIKTOK_BUSY, TIKTOK_REASONS, type TikTokReason } from '../../networks/tiktok-text.js';
import { LABELS, PROVIDERS } from '../../networks/types.js';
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
  /^Meta API error(?: (\d+))?: ([^]*?)\.( The Meta connection must be reconnected\.| The connection is missing a permission \((?:\w+)\)\.| Meta rate limit reached; try later\.)?$/;

const HINTS: Array<[string, keyof NonNullable<Texts['stored']>['hint']]> = [
  ["does not accept the app's client id and secret", 'app'],
  ['login must be reconnected', 'login'],
  ['X charges for API calls', 'credits'],
  ['connection may lack a permission', 'permission'],
  ['limit reached; try later', 'limit'],
  ['must be set to private', 'tiktokPrivate'],
  ['a domain that the server admin has confirmed', 'tiktokDomain'],
  ['Five drafts are already waiting', 'tiktokDrafts'],
  ['takes no more posts from apps for this account today', 'tiktokToday'],
  ['does not let this account post', 'tiktokBanned'],
  ['lets no more people post through the app', 'tiktokPeople'],
  ['app on the phone is too old', 'tiktokApp'],
];
const API_ERROR = new RegExp(
  `^(${PROVIDERS.map((n) => LABELS[n]).join('|')}) error(?: ([^:]+))?: ([^]*?)\\.( [^.:]*(?:${HINTS.map(([words]) => words).join('|')})(?:[^.]|\\.(?=\\S))*\\.(?: Check them in the server's settings\\.)?)?$`,
);
const ADVICE: Array<[string, keyof NonNullable<Texts['stored']>['advice']]> = [
  ['A reel needs 9:16', 'reel'],
  ['It takes MP4 or MOV', 'xVideo'],
  ['It takes JPEG and PNG', 'threads'],
  ['It is in YouTube Studio but not visible', 'hidden'],
  ['It is in YouTube Studio but not playable', 'unplayable'],
  ['Nothing was published', 'nothing'],
];

/** Texts of one language, and dates, numbers and stored problems written the way it does. */
export class Translation {
  constructor(
    readonly lang: Lang,
    readonly t: Texts,
    private readonly locale: string,
  ) {}

  readonly when = (utcMs: number, timeZone: string): string => humanInZone(utcMs, timeZone, this.locale);
  readonly day = (utcMs: number): string => new Intl.DateTimeFormat(this.locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(utcMs);
  /** Parts of a date, such as "December 2026" or "9:00 AM", with a capital letter at the start in every language. */
  readonly date = (utcMs: number, parts: Intl.DateTimeFormatOptions, timeZone = 'UTC'): string => {
    const s = new Intl.DateTimeFormat(this.locale, { ...parts, timeZone }).format(utcMs);
    return s.charAt(0).toLocaleUpperCase(this.locale) + s.slice(1);
  };
  readonly number = (n: number): string => n.toLocaleString(this.locale);
  /** Two plain dates as one range, such as "December 14 – 20, 2026". */
  readonly days = (from: string, to: string): string => new Intl.DateTimeFormat(this.locale, { dateStyle: 'long', timeZone: 'UTC' }).formatRange(Date.parse(from), Date.parse(to));
  /** How much more or less than before, such as "+12%". */
  readonly change = (now: number, before: number): string =>
    new Intl.NumberFormat(this.locale, { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 0 }).format((now - before) / before);
  /** The size of files, such as "1.4 GB". */
  readonly size = (bytes: number): string => {
    const [unit, by] = bytes < 1e6 ? ['kilobyte', 1e3] : bytes < 1e9 ? ['megabyte', 1e6] : ['gigabyte', 1e9];
    return new Intl.NumberFormat(this.locale, { style: 'unit', unit, maximumFractionDigits: unit === 'gigabyte' ? 1 : 0 }).format(bytes === 0 ? 0 : Math.max(bytes / by, 1));
  };

  /** A problem from the database, in this language if Tern wrote it. Meta's own words stay as Meta sent them. */
  readonly problem = (text: string): string => {
    const s = this.t.stored;
    if (!s) return text;
    const name = (label: string): string => this.networkName(label);
    let m: RegExpExecArray | null;
    if (/^This post was not published: Tern could not start it/.test(text)) return s.missed;
    if (/^This post may be out already: Tern went back to a backup/.test(text)) return s.restored;
    if (/^The server stopped while this was publishing/.test(text)) return s.interrupted;
    if ((m = META_ERROR.exec(text))) {
      const hint = m[3]?.includes('must') ? s.hintReconnect : m[3]?.includes('missing') ? s.hintPermission(/\((\w+)\)/.exec(m[3])![1]!) : m[3] ? s.hintLater : '';
      return `${s.metaError(m[1], m[2]!)} ${hint}`.trim();
    }
    if ((m = /^Instagram could not process the media \(([^]*?)\)\. Check the file against what Instagram takes as a story/.exec(text))) return s.badStory(m[1]!);
    if ((m = /^Instagram could not process the media \(([^]*?)\)\. Check the file/.exec(text))) return s.badFile(m[1]!);
    if ((m = /^Instagram did not say whether the media was ready within (\d+) s \(([^]*)\)\. Nothing/.exec(text))) return s.noAnswer(m[1]!, m[2]!);
    if ((m = /^Instagram was still processing the media after (\d+) s\./.exec(text))) return s.stillProcessing(m[1]!);
    if ((m = /^The publish request did not complete \(([^]*)\)\. Instagram shows the container/.exec(text))) return s.uncertain(m[1]!);
    if ((m = /^This account has used its Instagram publishing limit \((\d+)\/(\d+) /.exec(text))) return s.limit(m[1]!, m[2]!);
    if (/^(This Instagram account|Instagram account \S+) is (no longer connected|not connected to this workspace)\.$/.test(text)) return s.accountGone;
    if ((m = /^The Meta connection for @(\S+) needs to be reconnected \(([^]*)\)\.$/.exec(text))) return s.needsReconnect(m[1]!, m[2]!);
    if ((m = API_ERROR.exec(text))) {
      const hint = HINTS.find(([words]) => m![4]?.includes(words))?.[1];
      return `${s.apiError(name(m[1]!), m[2], m[3]!)} ${hint ? s.hint[hint] : ''}`.trim();
    }
    if (/^the login (?:was revoked or )?has ended$/.test(text)) return s.loginEnded;
    if ((m = /^The (.+?) login needs to be reconnected \(([^]*)\)\.$/.exec(text))) return s.loginNeeded(name(m[1]!), this.problem(m[2]!));
    if ((m = /^This (.+) account is no longer connected\.$/.exec(text))) return s.otherAccountGone(name(m[1]!));
    if ((m = /^(.+?)(?:: \S+)? is not connected to this workspace(?: yet)?\.$/.exec(text))) return s.otherAccountGone(name(m[1]!));
    if ((m = /^The publish request did not complete \(([^]*)\)\. The post may be on (.+?) all the same:/.exec(text))) return s.otherUncertain(m[2]!, m[1]!);
    if ((m = /^(\w+) could not process the (photo|video|post) \(([^]*)\)\.(?: ([^]*))?$/.exec(text))) {
      const [, network, file, why, more = ''] = m;
      const advice = ADVICE.find(([words]) => more.startsWith(words))?.[1];
      return `${s.refused(network!, s.file[file as 'photo' | 'video' | 'post'], why === 'no reason given' ? s.noReason : why!)} ${advice ? s.advice[advice] : more}`.trim();
    }
    if ((m = /^(\w+) was still processing the \w+ after (\d+) s\. Nothing/.exec(text))) return s.tooSlow(m[1]!, m[2]!);
    if ((m = /^(\w+) gave no usable upload address\./.exec(text))) return s.noUpload(m[1]!);
    if ((m = /^The upload to (YouTube|TikTok) broke off \(([^]*)\)\. Nothing/.exec(text))) return s.uploadBroke(m[1]!, m[2]!);
    if ((m = /^TikTok did not take the post: ([^]*)\. Nothing was published\.$/.exec(text))) {
      const code = Object.entries(TIKTOK_REASONS).find(([, words]) => words === m![1])?.[0] as TikTokReason | undefined;
      return s.tiktokRefused(code ? s.tiktokReason[code] : m[1] === 'it gave no reason' ? s.noReason : m[1]!);
    }
    if ((m = /^The video is (\d+) s long; TikTok lets this account post up to (\d+) s\./.exec(text))) return s.tiktokTooLong(m[1]!, m[2]!);
    if (text === CHOICE_GONE) return s.tiktokChoice;
    if (text === TIKTOK_BUSY) return s.note.tiktokBusy;
    if (text === DRAFT_BUSY) return s.note.draftBusy;
    if (text === DRAFT_READY) return s.note.draftReady;
    if (text.startsWith('Google rejected the post:')) return s.againstPolicy;
    if (text.startsWith('Facebook accepted the video and is still processing it:')) return s.note.facebookBusy;
    if ((m = /^The video is out, but (Facebook|YouTube) did not take the (?:cover|thumbnail) \(([^]*)\)\. Set it/.exec(text))) {
      return m[1] === 'Facebook' ? s.note.cover(m[2]!) : s.note.thumbnail(m[2]!);
    }
    if ((m = /^(X|LinkedIn|Threads|TikTok) (?:accepted|took) the post but did not say its id\./.exec(text))) return s.note.noId(m[1]!);
    if ((m = /^YouTube set the video to "(\w+)" instead of "(\w+)"\./.exec(text))) return s.note.privacy(this.visibility(m[1]!), this.visibility(m[2]!));
    if (text.startsWith('YouTube has the video and is still processing it.')) return s.note.youtubeBusy;
    if (text === 'The video is no longer on YouTube.') return s.note.videoGone;
    if (text === 'the channel no longer exists or belongs to another Google account') return s.channelGone;
    if (text.startsWith('Google has the post and is still checking it:')) return s.note.googleChecks;
    if ((m = /\bmedia (\S+) is (?:not in this workspace's library|not ready|uploading|failed)\b/i.exec(text))) return s.mediaGone(m[1]!);
    return text;
  };

  /** A network's name in this language, from the English one that stored texts use. */
  private networkName(label: string): string {
    const id = PROVIDERS.find((n) => LABELS[n] === label);
    return id ? this.t.network[id] : label;
  }

  private visibility(value: string): string {
    return this.t.post.privacy[value as keyof Texts['post']['privacy']] ?? value;
  }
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

/** Shows this page in a certain language, whatever the visitor has chosen, for example because its address says so. */
export function speak(res: Response, lang: Lang): void {
  // People who are signed in have chosen their language, and reading one page in another one doesn't change that.
  res.locals['switched'] = tr(res).lang !== lang && !res.locals['session'];
  res.locals['translation'] = translation(lang);
}

/** The address of another page of this website for a link. After `speak`, it takes the language along for visitors. */
export function sameLanguage(res: Response, href: string): string {
  return res.locals['switched'] && href.startsWith('/') ? `/language/${tr(res).lang}?next=${encodeURIComponent(href)}` : href;
}

export function tr(res: Response): Translation {
  return (res.locals['translation'] as Translation | undefined) ?? TRANSLATIONS.en;
}

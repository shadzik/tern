export const X_POST = 280;
export const X_LONG_POST = 25_000;

/** Accounts with a paid subscription can write longer posts. X answers "None" for the others. */
export const hasLongPosts = (subscription: unknown): boolean => typeof subscription === 'string' && subscription !== '' && subscription.toLowerCase() !== 'none';

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;
const URL_COST = 23;
const FULL_URL = /https?:\/\/[^\s]+/gi;
/** Addresses without http:// that X still turns into links, such as example.com/shop. */
const BARE_URL = /(?<![\p{L}\p{N}@._/-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/giu;

/** Latin letters and common punctuation count once, everything else (emoji, Chinese, Japanese ...) twice. */
const single = (cp: number) => cp <= 4351 || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247);

function weigh(text: string): number {
  let n = 0;
  for (const { segment } of graphemes.segment(text)) {
    // © and ® are drawings to Unicode but plain characters to X.
    if (EMOJI.test(segment) && !(segment.length === 1 && single(segment.charCodeAt(0)))) n += 2;
    else for (const ch of segment) n += single(ch.codePointAt(0)!) ? 1 : 2;
  }
  return n;
}

/**
 * Whether a post has a link. An address without https:// only counts with `bare`: whether X makes a link of it depends on the
 * ending, so "Node.js" is counted then too.
 */
export const hasLink = (text: string, bare = true): boolean => text.search(FULL_URL) >= 0 || (bare && text.search(BARE_URL) >= 0);

/** The length of a post the way X counts it. */
export function xLength(text: string): number {
  let extra = 0;
  const rest = text
    .normalize('NFC')
    .replace(FULL_URL, () => {
      extra += URL_COST;
      return '';
    })
    // Whether X makes a link of these depends on the ending. Counting the smaller number never refuses a post that fits.
    .replace(BARE_URL, (url) => {
      extra += Math.min(URL_COST, weigh(url));
      return '';
    });
  return weigh(rest) + extra;
}

/** How Threads counts a text: every emoji by the bytes it takes in UTF-8, everything else as one character. */
export const THREADS_POST = 500;
export const THREADS_LINKS = 5;

const PICTURES = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;
const segments = new Intl.Segmenter('en', { granularity: 'grapheme' });

export function threadsLength(text: string): number {
  let n = 0;
  for (const { segment } of segments.segment(text)) n += PICTURES.test(segment) ? Buffer.byteLength(segment) : [...segment].length;
  return n;
}

/** The different links in a post. Threads refuses more than five, and counts the link card if its address isn't in the text. */
export function threadsLinks(text: string | undefined, link: string | undefined): number {
  const found = (text ?? '').match(/\b(?:https?:\/\/|www\.)[^\s<>"]+/gi) ?? [];
  const same = (u: string) => u.replace(/^https?:\/\//i, '').replace(/[).,;:!?'\]]+$|\/$/g, '').toLowerCase();
  return new Set([...found, ...(link ? [link] : [])].map(same)).size;
}

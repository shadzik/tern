/** Turns web pages into text that can be read: no markup, one line per paragraph. */

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', bull: '•', middot: '·',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', deg: '°', times: '×', frac12: '½', shy: '', zwnj: '', zwj: '',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à',
  aacute: 'á', acirc: 'â', ccedil: 'ç', ntilde: 'ñ', oacute: 'ó', Oacute: 'Ó', iacute: 'í', uacute: 'ú', oslash: 'ø', aring: 'å', aelig: 'æ',
};

export const decodeEntities = (s: string): string =>
  s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,7}));/g, (all, dec, hex, name) => {
    if (name) return Object.hasOwn(NAMED, name) ? NAMED[name]! : all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });

/** Elements whose content nobody reads as text. */
const SKIPPED = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'select', 'nav', 'textarea']);
const BLOCKS = new Set(
  'address article aside blockquote br dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main ol p pre section summary table tbody tfoot thead title tr ul'.split(' '),
);

/** Where the tag that starts at `from` ends. A ">" inside quotes doesn't count. */
function tagEnd(html: string, from: number): number {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const c = html[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '>') return i;
    else if ((c === '"' || c === "'") && html[i - 1] === '=') quote = c;
  }
  return html.length;
}

const attribute = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
};

export function readHtml(html: string): { title: string | null; description: string | null; text: string } {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let title: string | null = null;
  let description: string | null = null;
  // One pass from left to right, so even a broken page takes no longer than its length.
  for (let i = 0; i < html.length; ) {
    const open = html.indexOf('<', i);
    if (open < 0) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, open));
    if (lower.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const name = /^<\/?([a-z][a-z0-9-]*)/.exec(lower.slice(open, open + 40))?.[1];
    if (!name && !/^<[!?]/.test(html.slice(open, open + 2))) {
      out.push('<');
      i = open + 1;
      continue;
    }
    const end = tagEnd(html, open + 1);
    i = end + 1;
    if (!name) continue;
    const opening = html[open + 1] !== '/';
    if (opening && SKIPPED.has(name) && html[end - 1] !== '/') {
      const close = lower.indexOf(`</${name}`, i);
      i = close < 0 ? html.length : tagEnd(html, close) + 1;
    } else if (opening && name === 'title' && title === null) {
      const close = lower.indexOf('</title', i);
      title = tidy(decodeEntities(html.slice(i, close < 0 ? i : close))) || null;
      if (close > 0) i = tagEnd(html, close) + 1;
    } else if (opening && name === 'meta' && description === null) {
      const tag = html.slice(open, end);
      if (/^(og:)?description$/i.test(attribute(tag, 'name') ?? attribute(tag, 'property') ?? '')) {
        description = tidy(decodeEntities(attribute(tag, 'content') ?? '')) || null;
      }
    }
    if (BLOCKS.has(name)) out.push(name === 'li' && opening ? '\n- ' : '\n');
    else if (name === 'td' || name === 'th') out.push(' ');
  }
  return { title, description, text: tidy(decodeEntities(out.join(''))) };
}

const tidy = (s: string): string =>
  s
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line && line !== '-')
    .join('\n');

/** A short piece of HTML, such as a title or a comment, as text. */
export const plainHtml = (v: unknown): string => (typeof v === 'string' ? readHtml(v).text : '');

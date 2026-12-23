/** A form with files that is not what a browser sends. */
export class MultipartError extends Error {}

/** One field of a form. `filename` is undefined for a plain field, and empty if the visitor chose no file. */
export interface Part {
  name: string;
  filename: string | undefined;
  /** Its content, once. What is not read is skipped. */
  data: AsyncGenerator<Buffer, void>;
}

/** More than any browser writes above a field. */
const MAX_HEAD = 16 * 1024;
const LINE = Buffer.from('\r\n');
const HEAD_END = Buffer.from('\r\n\r\n');

/** What separates the fields, from the Content-Type header. Undefined if this is not a form with files. */
export function boundaryOf(contentType: string | undefined): string | undefined {
  const m = /^multipart\/form-data\s*;(?:.*;)?\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))\s*(?:;|$)/i.exec(contentType ?? '');
  return m?.[1] ?? m?.[2];
}

/** Browsers write these three characters differently inside of quotes. */
const unquote = (s: string): string => s.replace(/%(22|0D|0A)/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/**
 * The fields of a form with files, in the order in which they arrive. Files can be bigger than the memory, so everything is
 * passed on in pieces. Only take the next part after the one before. Whoever stops early can still answer: the source stays open.
 */
export async function* multipart(source: AsyncIterable<Buffer>, boundary: string): AsyncGenerator<Part, void> {
  const mark = Buffer.from(`\r\n--${boundary}`);
  const chunks = source[Symbol.asyncIterator]();
  // The first boundary has no line break before it.
  let rest: Buffer = LINE;
  const more = async (): Promise<void> => {
    const next = await chunks.next();
    if (next.done) throw new MultipartError('the form ends too early');
    rest = Buffer.concat([rest, next.value]);
  };
  async function* upToMark(): AsyncGenerator<Buffer, void> {
    for (;;) {
      const at = rest.indexOf(mark);
      if (at >= 0) {
        const last = rest.subarray(0, at);
        rest = rest.subarray(at + mark.length);
        if (last.length > 0) yield last;
        return;
      }
      // The end of what is here may be the beginning of the mark.
      const sure = rest.length - mark.length + 1;
      if (sure > 0) {
        const piece = rest.subarray(0, sure);
        rest = rest.subarray(sure);
        yield piece;
      }
      await more();
    }
  }
  const skip = async (): Promise<void> => {
    for await (const _ of upToMark());
  };

  await skip();
  for (;;) {
    while (rest.length < 2) await more();
    if (rest.toString('latin1', 0, 2) === '--') return;
    if (!rest.subarray(0, 2).equals(LINE)) throw new MultipartError('no line break after a boundary');
    let end: number;
    while ((end = rest.indexOf(HEAD_END)) < 0) {
      if (rest.length > MAX_HEAD) throw new MultipartError('a field without an end of its header');
      await more();
    }
    const head = rest.toString('utf8', 0, end);
    rest = rest.subarray(end + HEAD_END.length);
    const about = /^content-disposition:\s*form-data\s*;(.*)$/im.exec(head)?.[1] ?? '';
    const value = (key: string): string | undefined => {
      const m = new RegExp(`(?:^|;)\\s*${key}="([^"]*)"`, 'i').exec(about);
      return m ? unquote(m[1]!) : undefined;
    };
    let isRead = false;
    async function* content(): AsyncGenerator<Buffer, void> {
      yield* upToMark();
      isRead = true;
    }
    const data = content();
    yield { name: value('name') ?? '', filename: value('filename'), data };
    if (!isRead) {
      // Whoever stopped in the middle must not read on later.
      await data.return();
      await skip();
    }
  }
}

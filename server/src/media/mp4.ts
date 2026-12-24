import fs from 'node:fs';

/** What the header of an MP4 or MOV file says. `width` and `height` are as people see the video, after turning it. */
export interface VideoFacts {
  seconds: number;
  width: number | null;
  height: number | null;
}

/** Boxes in a header come by the dozen. More than this means a broken file, or one that is made to waste time. */
const MAX_BOXES = 2000;

/**
 * Reads length and size from the header of a video, without any other program. Undefined when the file does not say:
 * nothing may depend on having an answer, because the networks look at the file themselves.
 */
export function videoFacts(file: string): VideoFacts | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    return readFacts(fd, fs.fstatSync(fd).size);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readFacts(fd: number, size: number): VideoFacts | undefined {
  let budget = MAX_BOXES;
  const read = (at: number, length: number): Buffer => {
    const buf = Buffer.alloc(length);
    if (fs.readSync(fd, buf, 0, length, at) < length) throw new RangeError('the file ends too early');
    return buf;
  };
  function* boxes(from: number, to: number): Generator<{ type: string; from: number; to: number }> {
    for (let at = from; at + 8 <= to; ) {
      if (--budget < 0) throw new RangeError('too many boxes');
      const head = read(at, 8);
      let start = at + 8;
      let length = head.readUInt32BE(0);
      if (length === 1) {
        length = Number(read(start, 8).readBigUInt64BE(0));
        start += 8;
      } else if (length === 0) length = to - at;
      if (length < start - at || at + length > to) throw new RangeError('a box has an impossible size');
      yield { type: head.toString('latin1', 4, 8), from: start, to: at + length };
      at += length;
    }
  }

  for (const moov of boxes(0, size)) {
    if (moov.type !== 'moov') continue;
    let seconds: number | undefined;
    let picture: { width: number; height: number } | undefined;
    for (const box of boxes(moov.from, moov.to)) {
      if (box.type === 'mvhd') {
        const long = read(box.from, 1)[0] === 1;
        const b = read(box.from, long ? 32 : 20);
        const scale = b.readUInt32BE(long ? 20 : 12);
        const duration = long ? Number(b.readBigUInt64BE(24)) : b.readUInt32BE(16);
        // All ones means "not known", and videos in fragments say 0 here.
        const known = duration > 0 && (long ? duration < 2 ** 53 : duration !== 0xffffffff);
        if (scale > 0 && known) seconds = duration / scale;
      }
      if (box.type === 'trak' && !picture) {
        for (const part of boxes(box.from, box.to)) {
          if (part.type !== 'tkhd') continue;
          // The box ends with a matrix of nine numbers, then the width and the height, each in 1/65536.
          const b = read(part.to - 44, 44);
          const [width, height] = [b.readUInt32BE(36) / 65536, b.readUInt32BE(40) / 65536];
          const turned = b.readInt32BE(0) === 0 && b.readInt32BE(16) === 0;
          if (width > 0 && height > 0) picture = turned ? { width: height, height: width } : { width, height };
        }
      }
    }
    if (seconds === undefined) return undefined;
    return { seconds, width: picture ? Math.round(picture.width) : null, height: picture ? Math.round(picture.height) : null };
  }
  return undefined;
}

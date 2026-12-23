import { crc32 } from 'node:zlib';

export interface ZipEntry {
  /** With slashes for folders. */
  name: string;
  size: number;
  /** Is called twice: the checksum goes in front of the content. */
  read(): Iterable<Buffer> | AsyncIterable<Buffer>;
}

const MAX_16 = 0xffff;
const MAX_32 = 0xffffffff;
const UTF8_NAMES = 0x0800;

/** Where everything goes. It only depends on names and sizes, so the size of the whole file is known before it is made. */
function arrange(entries: readonly ZipEntry[]) {
  const offsets: number[] = [];
  let start = 0;
  let directory = 0;
  for (const e of entries) {
    if (e.size >= MAX_32) throw new Error(`Too big for a ZIP file: ${e.name}`);
    const name = Buffer.byteLength(e.name);
    offsets.push(start);
    directory += 46 + name + (start >= MAX_32 ? 12 : 0);
    start += 30 + name + e.size;
  }
  // Beyond 4 GB or 65,534 files, the end of the file needs the newer "ZIP64" records.
  const big = start >= MAX_32 || directory >= MAX_32 || entries.length >= MAX_16;
  return { offsets, start, directory, big, size: start + directory + (big ? 76 : 0) + 22 };
}

export const zipSize = (entries: readonly ZipEntry[]): number => arrange(entries).size;

/** A ZIP file, piece by piece. Nothing is compressed: photos and videos already are. */
export async function* zip(entries: readonly ZipEntry[], date = new Date()): AsyncGenerator<Buffer> {
  const { offsets, start, directory, big } = arrange(entries);
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const records: Buffer[] = [];

  for (const [i, e] of entries.entries()) {
    const name = Buffer.from(e.name);
    const offset = offsets[i]!;
    const far = offset >= MAX_32;
    let crc = 0;
    for await (const chunk of e.read()) crc = crc32(chunk, crc);

    /** What both the header of the file and its record in the directory say, from "version needed" to "extra length". */
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(far ? 45 : 20, 0);
    facts.writeUInt16LE(UTF8_NAMES, 2);
    facts.writeUInt16LE(time, 6);
    facts.writeUInt16LE(day, 8);
    facts.writeUInt32LE(crc, 10);
    facts.writeUInt32LE(e.size, 14);
    facts.writeUInt32LE(e.size, 18);
    facts.writeUInt16LE(name.length, 22);
    yield Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), facts, name]);

    let sent = 0;
    let check = 0;
    for await (const chunk of e.read()) {
      sent += chunk.length;
      check = crc32(chunk, check);
      yield chunk;
    }
    if (sent !== e.size || check !== crc) throw new Error(`Changed while it was packed: ${e.name}`);

    const record = Buffer.alloc(46 + name.length + (far ? 12 : 0));
    record.write('PK\x01\x02', 0, 'latin1');
    record.writeUInt16LE((3 << 8) | 45, 4); // made on Unix, so that the permissions below count
    facts.copy(record, 6);
    record.writeUInt16LE(far ? 12 : 0, 30);
    record.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    record.writeUInt32LE(Math.min(offset, MAX_32), 42);
    name.copy(record, 46);
    if (far) {
      record.writeUInt16LE(1, 46 + name.length);
      record.writeUInt16LE(8, 48 + name.length);
      record.writeBigUInt64LE(BigInt(offset), 50 + name.length);
    }
    records.push(record);
  }
  yield* records;

  if (big) {
    const end = Buffer.alloc(76);
    end.write('PK\x06\x06', 0, 'latin1');
    end.writeBigUInt64LE(44n, 4);
    end.writeUInt16LE((3 << 8) | 45, 12);
    end.writeUInt16LE(45, 14);
    end.writeBigUInt64LE(BigInt(entries.length), 24);
    end.writeBigUInt64LE(BigInt(entries.length), 32);
    end.writeBigUInt64LE(BigInt(directory), 40);
    end.writeBigUInt64LE(BigInt(start), 48);
    end.write('PK\x06\x07', 56, 'latin1');
    end.writeBigUInt64LE(BigInt(start + directory), 64);
    end.writeUInt32LE(1, 72);
    yield end;
  }
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(Math.min(entries.length, MAX_16), 8);
  end.writeUInt16LE(Math.min(entries.length, MAX_16), 10);
  end.writeUInt32LE(Math.min(directory, MAX_32), 12);
  end.writeUInt32LE(Math.min(start, MAX_32), 16);
  yield end;
}

import { html, raw, type Raw } from './html.js';

// QR codes as in ISO/IEC 18004: bytes only, error correction level M, versions 1 to 15 (up to 412 bytes).
const EC_BYTES = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10];

const alignments = (version: number) => (version === 1 ? 0 : Math.floor(version / 7) + 2);

/** How many bytes fit into the squares that the fixed patterns leave free. */
function allBytes(version: number): number {
  const n = alignments(version);
  const fixed = n === 0 ? 0 : (25 * n - 10) * n - 55 + (version >= 7 ? 36 : 0);
  return Math.floor(((16 * version + 128) * version + 64 - fixed) / 8);
}

/** Multiplies in the field of 256 elements that the error correction counts in. */
function times(a: number, b: number): number {
  let r = 0;
  for (let i = 7; i >= 0; i--) r = (r << 1) ^ ((r >>> 7) * 0x11d) ^ (((b >>> i) & 1) * a);
  return r;
}

/** The bytes from which a reader restores what it can't see, Reed-Solomon. */
function correction(data: number[], length: number): number[] {
  const divisor = [...Array<number>(length - 1).fill(0), 1];
  for (let i = 0, root = 1; i < length; i++, root = times(root, 2)) {
    for (let j = 0; j < length; j++) divisor[j] = times(divisor[j]!, root) ^ (divisor[j + 1] ?? 0);
  }
  const rest = Array<number>(length).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift()!;
    rest.push(0);
    divisor.forEach((d, i) => (rest[i]! ^= times(d, factor)));
  }
  return rest;
}

function codewords(text: Buffer, version: number): number[] {
  const ec = EC_BYTES[version - 1]!;
  const blocks = BLOCKS[version - 1]!;
  const total = allBytes(version);
  const room = total - ec * blocks;

  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(4, 4);
  put(text.length, version < 10 ? 8 : 16);
  for (const byte of text) put(byte, 8);
  put(0, Math.min(4, room * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < room * 8; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = Array.from({ length: room }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((n, b) => n * 2 + b, 0));

  // The later blocks are one byte longer if the bytes can't be shared out evenly.
  const short = blocks - (total % blocks);
  const shortLength = Math.floor(total / blocks) - ec;
  let from = 0;
  const parts = Array.from({ length: blocks }, (_, i) => data.slice(from, (from += shortLength + (i < short ? 0 : 1))));
  const checks = parts.map((p) => correction(p, ec));
  const woven = (list: number[][]) => Array.from({ length: Math.max(...list.map((p) => p.length)) }, (_, i) => list.flatMap((p) => (i < p.length ? [p[i]!] : []))).flat();
  return [...woven(parts), ...woven(checks)];
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** How hard a pattern is to read: long runs, plain squares, what looks like a corner, and too much of one color. */
function penalty(dark: boolean[][]): number {
  const size = dark.length;
  let points = 0;
  const lines = [...dark, ...dark.map((_, x) => dark.map((row) => row[x]!))].map((line) => line.map((d) => (d ? '1' : '0')).join(''));
  for (const line of lines) {
    for (const [run] of line.matchAll(/0{5,}|1{5,}/g)) points += run.length - 2;
    for (const _ of line.matchAll(/(?=00001011101|10111010000)/g)) points += 40;
  }
  for (let y = 1; y < size; y++) {
    for (let x = 1; x < size; x++) {
      const d = dark[y]![x];
      if (d === dark[y - 1]![x] && d === dark[y]![x - 1] && d === dark[y - 1]![x - 1]) points += 3;
    }
  }
  const share = dark.flat().filter(Boolean).length / (size * size);
  return points + Math.floor(Math.abs(share * 100 - 50) / 5) * 10;
}

/** The squares of the QR code for a text, row by row; true is dark. */
export function qrSquares(text: string): boolean[][] {
  const bytes = Buffer.from(text, 'utf8');
  const version = EC_BYTES.findIndex((ec, i) => bytes.length + (i < 9 ? 2 : 3) <= allBytes(i + 1) - ec * BLOCKS[i]!) + 1;
  if (version === 0) throw new Error(`Too long for a QR code: ${bytes.length} bytes`);
  const size = version * 4 + 17;
  const dark = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    dark[y]![x] = on;
    fixed[y]![x] = true;
  };
  /** Rings around a point, as in the corners. */
  const rings = (cx: number, cy: number, radius: number, isDark: (distance: number) => boolean) => {
    for (let y = -radius; y <= radius; y++) for (let x = -radius; x <= radius; x++) set(cx + x, cy + y, isDark(Math.max(Math.abs(x), Math.abs(y))));
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) rings(x, y, 4, (d) => d !== 2 && d !== 4);
  const count = alignments(version);
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const places = count === 0 ? [] : [6, ...Array.from({ length: count - 1 }, (_, i) => size - 7 - i * step).reverse()];
  for (const x of places) {
    for (const y of places) if (!((x === 6 && (y === 6 || y === size - 7)) || (y === 6 && x === size - 7))) rings(x, y, 2, (d) => d !== 1);
  }
  /** The mask, twice, so that a reader can undo it. */
  const writeMask = (mask: number) => {
    let rest = mask;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const on = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i < 15; i++) {
      if (i < 6) set(8, i, on(i));
      else if (i < 8) set(8, i + 1, on(i));
      else if (i === 8) set(7, 8, on(i));
      else set(14 - i, 8, on(i));
      if (i < 8) set(size - 1 - i, 8, on(i));
      else set(8, size - 15 + i, on(i));
    }
    set(8, size - 8, true);
  };
  writeMask(0);
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, ((bits >>> i) & 1) === 1);
      set(b, a, ((bits >>> i) & 1) === 1);
    }
  }

  // The content winds up and down in columns of two, from the bottom right corner.
  const content = codewords(bytes, version);
  let next = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const up = ((right + 1) & 2) === 0;
    for (let i = 0; i < size; i++) {
      const y = up ? size - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (fixed[y]![x]) continue;
        dark[y]![x] = (((content[next >>> 3] ?? 0) >>> (7 - (next & 7))) & 1) === 1;
        next++;
      }
    }
  }

  const flip = (mask: number) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) dark[y]![x] = !dark[y]![x];
  };
  const scores = MASKS.map((_, mask) => {
    flip(mask);
    writeMask(mask);
    const score = penalty(dark);
    flip(mask);
    return score;
  });
  const best = scores.indexOf(Math.min(...scores));
  flip(best);
  writeMask(best);
  return dark;
}

/** The QR code as a picture, with the white border that readers need. */
export function qrPicture(text: string, label: string, width = 208): Raw {
  const rows = qrSquares(text);
  const all = rows.length + 8;
  const path = rows.flatMap((row, y) => [...row.map((d) => (d ? '1' : '0')).join('').matchAll(/1+/g)].map((m) => `M${m.index + 4} ${y + 4}h${m[0].length}v1h-${m[0].length}z`)).join('');
  return html`<svg role="img" aria-label="${label}" width="${width}" height="${width}" viewBox="0 0 ${all} ${all}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${all}v${all}H0z"/><path fill="#000" d="${raw(path)}"/></svg>`;
}

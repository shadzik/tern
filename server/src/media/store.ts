import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import sharp from 'sharp';
import type { Config } from '../config.js';
import { newId, type Keyring } from '../crypto.js';
import type { Db } from '../db.js';
import type { Logger } from '../log.js';
import { downloadPublicFile } from './download.js';

export const MEDIA_LIMITS = {
  /** Largest image accepted before conversion. Instagram itself takes JPEGs up to 8 MB. */
  imageMaxBytes: 30 * 1024 * 1024,
  /** For the library. What a network takes is checked when a post is planned. */
  videoMaxBytes: 1024 * 1024 * 1024,
  /** Instagram Reels: up to 300 MB. */
  instagramVideoMaxBytes: 300 * 1024 * 1024,
  /** Instagram Stories: up to 100 MB. */
  instagramStoryMaxBytes: 100 * 1024 * 1024,
  singlePutMaxBytes: 32 * 1024 * 1024,
  partSize: 16 * 1024 * 1024,
  instagramImageMaxBytes: 8 * 1024 * 1024,
  instagramMaxWidth: 1440,
  instagramMinWidth: 320,
  uploadUrlTtlSeconds: 6 * 3600,
  viewUrlTtlSeconds: 3600,
  publishUrlTtlSeconds: 24 * 3600,
};

const ALLOWED_TYPES: Record<string, 'image' | 'video'> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'video/mp4': 'video',
  'video/quicktime': 'video',
};

export class MediaError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}

export interface MediaRecord {
  id: string;
  workspaceId: string;
  filename: string;
  declaredMime: string;
  mimeType: string | null;
  kind: 'image' | 'video';
  declaredSize: number;
  byteSize: number | null;
  sha256: string | null;
  width: number | null;
  height: number | null;
  convertedFrom: string | null;
  purposes: string[];
  status: 'uploading' | 'ready' | 'failed';
  error: string | null;
  partSize: number;
  partCount: number;
  createdBy: string | null;
  createdAt: number;
  completedAt: number | null;
  /** The AI that made this picture for Tern. Null for files that somebody uploaded, no matter how those were made. */
  aiModel: string | null;
  /** An owner wants it to stay, also after the posts with it have gone out. */
  keep: boolean;
}

function toRecord(r: any): MediaRecord {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    filename: r.filename,
    declaredMime: r.declared_mime,
    mimeType: r.mime_type,
    kind: r.kind,
    declaredSize: r.declared_size,
    byteSize: r.byte_size,
    sha256: r.sha256,
    width: r.width,
    height: r.height,
    convertedFrom: r.converted_from,
    purposes: JSON.parse(r.purposes || '[]'),
    status: r.status,
    error: r.error,
    partSize: r.part_size,
    partCount: r.part_count,
    createdBy: r.created_by,
    createdAt: r.created_at,
    completedAt: r.completed_at,
    aiModel: r.ai_model,
    keep: r.keep === 1,
  };
}

function extFor(mime: string): string {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'video/mp4':
      return 'mp4';
    case 'video/quicktime':
      return 'mov';
    default:
      return 'bin';
  }
}

/** Where the file of a finished upload is, relative to the media folder. */
export function mediaFile(mediaId: string, mime: string): string {
  if (!/^med_[A-Za-z0-9_-]+$/.test(mediaId)) throw new MediaError('invalid_media_id', 'Invalid media id');
  return path.join(mediaId, `file.${extFor(mime)}`);
}

export function sniffMime(head: Buffer): string | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') {
    const brand = head.toString('latin1', 8, 12);
    // iPhone photos (HEIC), AVIF images and audio files are built the same way.
    if (/^(?:he[a-z0-9]{2}|mif\d|msf\d|avi[fs]|M4[ABP] )$/.test(brand)) return null;
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

/** True when a URL's host cannot be reached by Meta's servers (loopback, private, link-local, .local). */
export function isPrivateUrl(raw: string): boolean {
  const host = new URL(raw).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return (
      a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (net.isIPv6(host)) {
    return host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80');
  }
  return false;
}

function safeFilename(name: string): string {
  // Without their accents, so that Röstung.jpg becomes Rostung.jpg and not R-stung.jpg. Three letters have no accent to remove.
  const plain = name.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/ß/g, 'ss').replace(/ł/g, 'l').replace(/Ł/g, 'L');
  const base = path.basename(plain).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return (base || 'file').slice(0, 120);
}

export interface UploadInstructions {
  mediaId: string;
  method: 'PUT';
  expiresAt: string;
  /** Single upload: PUT the whole file here. */
  uploadUrl?: string;
  /** Multipart upload: PUT each byte range to its URL, keep each response's ETag, then call media_complete with parts. */
  multipart?: {
    partSize: number;
    parts: Array<{ partNumber: number; url: string; byteStart: number; byteEnd: number; size: number }>;
  };
  next: string;
}

/** A file that is about to be added to the library. */
export interface NewFile {
  workspaceId: string;
  userId: string;
  bytes: number;
}

/** Room for a picture that is being made. How big it gets is only known once it is there. */
const IMAGE_BYTES = 2 * 1024 * 1024;

export class MediaStore {
  private readonly root: string;
  /** For files that are still arriving and whose size is not known yet. */
  private readonly incoming: string;
  /** When this server started. */
  private readonly since = Date.now();
  /** Completions in progress by media id, so that a repeated call joins the first instead of racing it. */
  private readonly completing = new Map<string, Promise<{ record: MediaRecord; warnings: string[] }>>();
  /** Workspaces whose files are being downloaded as a whole, and how many times. */
  private readonly held = new Map<string, number>();

  constructor(
    private readonly cfg: Config,
    private readonly db: Db,
    private readonly keys: Keyring,
    private readonly log: Logger,
    private readonly download: typeof downloadPublicFile = downloadPublicFile,
    /** Throws if this file must not be added. */
    readonly check: (file: NewFile) => void = () => {},
  ) {
    this.root = path.join(cfg.dataDir, 'media');
    this.incoming = path.join(this.root, '.incoming');
    fs.mkdirSync(this.root, { recursive: true });
  }

  private dirFor(mediaId: string): string {
    if (!/^med_[A-Za-z0-9_-]+$/.test(mediaId)) throw new MediaError('invalid_media_id', 'Invalid media id');
    return path.join(this.root, mediaId);
  }

  filePath(rec: MediaRecord): string {
    return path.join(this.root, mediaFile(rec.id, rec.mimeType ?? rec.declaredMime));
  }

  /** Tern deletes no files of these workspaces by itself until the returned function is called. */
  hold(workspaceIds: readonly string[]): () => void {
    const add = (n: number) => {
      for (const id of workspaceIds) {
        const now = (this.held.get(id) ?? 0) + n;
        if (now > 0) this.held.set(id, now);
        else this.held.delete(id);
      }
    };
    add(1);
    return () => add(-1);
  }

  isHeld(workspaceId: string): boolean {
    return this.held.has(workspaceId);
  }

  get(workspaceId: string, mediaId: string): MediaRecord | undefined {
    const r = this.db.get('SELECT * FROM media WHERE id = ? AND workspace_id = ?', mediaId, workspaceId);
    return r ? toRecord(r) : undefined;
  }

  private getAny(mediaId: string): MediaRecord | undefined {
    const r = this.db.get('SELECT * FROM media WHERE id = ?', mediaId);
    return r ? toRecord(r) : undefined;
  }

  list(workspaceId: string, kind: 'image' | 'video' | undefined, limit: number): MediaRecord[] {
    const rows = kind
      ? this.db.all(
          "SELECT * FROM media WHERE workspace_id = ? AND status = 'ready' AND kind = ? ORDER BY created_at DESC LIMIT ?",
          workspaceId,
          kind,
          limit,
        )
      : this.db.all(
          "SELECT * FROM media WHERE workspace_id = ? AND status = 'ready' ORDER BY created_at DESC LIMIT ?",
          workspaceId,
          limit,
        );
    return rows.map(toRecord);
  }

  createUpload(input: {
    workspaceId: string;
    userId: string;
    filename: string;
    mimeType: string;
    byteSize: number;
    purposes: string[];
  }): UploadInstructions {
    const mime = input.mimeType.trim().toLowerCase();
    const kind = ALLOWED_TYPES[mime];
    if (!kind) {
      throw new MediaError(
        'unsupported_type',
        `Unsupported mimeType ${input.mimeType}. Use image/jpeg, image/png, image/webp, video/mp4 or video/quicktime.`,
      );
    }
    const max = kind === 'image' ? MEDIA_LIMITS.imageMaxBytes : MEDIA_LIMITS.videoMaxBytes;
    if (!Number.isInteger(input.byteSize) || input.byteSize <= 0) throw new MediaError('invalid_size', 'byteSize must be a positive integer');
    if (input.byteSize > max) {
      throw new MediaError('too_large', `File is ${input.byteSize} bytes; the limit for ${kind}s is ${max} bytes.`);
    }
    this.check({ workspaceId: input.workspaceId, userId: input.userId, bytes: input.byteSize });
    const multipart = input.byteSize > MEDIA_LIMITS.singlePutMaxBytes;
    const partSize = multipart ? MEDIA_LIMITS.partSize : input.byteSize;
    const partCount = multipart ? Math.ceil(input.byteSize / partSize) : 1;
    const id = this.reserve({ ...input, mimeType: mime, partSize, partCount });
    const exp = Math.floor(Date.now() / 1000) + MEDIA_LIMITS.uploadUrlTtlSeconds;
    const urlFor = (part: number) => {
      const sig = this.keys.sign(this.keys.uploadSigningKey, `${id}.${part}.${exp}`);
      return `${this.cfg.publicBaseUrl}/uploads/${id}/${part}?exp=${exp}&sig=${sig}`;
    };
    const out: UploadInstructions = {
      mediaId: id,
      method: 'PUT',
      expiresAt: new Date(exp * 1000).toISOString(),
      next: multipart
        ? 'PUT each part (exact byte range, raw body), keep the ETag response header of each, then call media_complete with mediaId and parts [{partNumber, etag}].'
        : 'PUT the raw file bytes to uploadUrl (for example: curl -T <file> "<uploadUrl>"), then call media_complete with mediaId.',
    };
    if (multipart) {
      out.multipart = {
        partSize,
        parts: Array.from({ length: partCount }, (_, i) => {
          const byteStart = i * partSize;
          const size = Math.min(partSize, input.byteSize - byteStart);
          return { partNumber: i + 1, url: urlFor(i + 1), byteStart, byteEnd: byteStart + size - 1, size };
        }),
      };
    } else {
      out.uploadUrl = urlFor(1);
    }
    return out;
  }

  private reserve(o: { workspaceId: string; userId: string; filename: string; mimeType: string; byteSize: number; purposes: string[]; partSize: number; partCount: number }): string {
    const id = newId('med');
    this.db.run(
      `INSERT INTO media (id, workspace_id, filename, declared_mime, kind, declared_size, purposes, status, part_size, part_count, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?, ?)`,
      id,
      o.workspaceId,
      safeFilename(o.filename),
      o.mimeType,
      ALLOWED_TYPES[o.mimeType]!,
      o.byteSize,
      JSON.stringify(o.purposes),
      o.partSize,
      o.partCount,
      o.userId,
      Date.now(),
    );
    fs.mkdirSync(path.join(this.dirFor(id), 'parts'), { recursive: true });
    return id;
  }

  /**
   * Adds a file that arrives piece by piece, such as one from a form. Reads it to its end even if it is refused, so that
   * whatever follows it can be read. `mayAdd` is asked once the file is here, which can be minutes later.
   */
  async receive(o: { workspaceId: string; userId: string; filename: string; mayAdd: () => boolean }, data: AsyncIterable<Buffer>): Promise<MediaRecord> {
    await fsp.mkdir(this.incoming, { recursive: true });
    const tmp = path.join(this.incoming, crypto.randomBytes(12).toString('hex'));
    const file = await fsp.open(tmp, 'wx');
    try {
      let head: Buffer = Buffer.alloc(0);
      let byteSize = 0;
      let mimeType: string | null = null;
      let refused: MediaError | undefined;
      try {
        for await (const piece of data) {
          byteSize += piece.length;
          if (refused) continue;
          if (head.length < 16) {
            head = Buffer.concat([head, piece.subarray(0, 16 - head.length)]);
            mimeType = sniffMime(head);
            if (head.length === 16 && !mimeType) refused = new MediaError('unsupported_type', 'This is not a JPEG, PNG, WebP, MP4 or MOV file.');
          }
          const isImage = mimeType !== null && ALLOWED_TYPES[mimeType] === 'image';
          if (byteSize > (isImage ? MEDIA_LIMITS.imageMaxBytes : MEDIA_LIMITS.videoMaxBytes)) refused = new MediaError('too_large', 'The file is too large.');
          if (!refused) await file.appendFile(piece);
        }
      } finally {
        await file.close();
      }
      if (refused) throw refused;
      if (!mimeType) throw new MediaError('unsupported_type', 'This is not a JPEG, PNG, WebP, MP4 or MOV file.');
      if (!o.mayAdd()) throw new MediaError('not_found', 'The workspace is gone, or this person has left it.');
      this.check({ workspaceId: o.workspaceId, userId: o.userId, bytes: byteSize });
      const id = this.reserve({ ...o, mimeType, byteSize, purposes: ['publish'], partSize: byteSize, partCount: 1 });
      await fsp.rename(tmp, path.join(this.dirFor(id), 'parts', '1'));
      return (await this.complete(o.workspaceId, id, undefined)).record;
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }

  /** Express handler for PUT /uploads/:mediaId/:part. Authenticated by the signed URL alone. */
  handlePut = async (req: Request, res: Response): Promise<void> => {
    const mediaId = String(req.params['mediaId'] ?? '');
    const part = Number(req.params['part']);
    const exp = Number(req.query['exp']);
    const sig = String(req.query['sig'] ?? '');
    const fail = (status: number, error: string, message: string) => {
      res.status(status).json({ ok: false, error, message });
    };
    if (!Number.isInteger(part) || !Number.isInteger(exp) || !this.keys.verify(this.keys.uploadSigningKey, `${mediaId}.${part}.${exp}`, sig)) {
      return fail(403, 'invalid_signature', 'Upload URL is invalid.');
    }
    if (exp * 1000 < Date.now()) return fail(403, 'expired', 'Upload URL has expired; call media_create_upload again.');
    const rec = this.getAny(mediaId);
    if (!rec) return fail(404, 'not_found', 'Unknown media id.');
    if (rec.status !== 'uploading') return fail(409, 'not_uploading', `Media is ${rec.status}; it no longer accepts uploads.`);
    if (part < 1 || part > rec.partCount) return fail(400, 'invalid_part', `Part must be between 1 and ${rec.partCount}.`);
    const expected = part < rec.partCount ? rec.partSize : rec.declaredSize - rec.partSize * (rec.partCount - 1);
    const declaredLen = req.headers['content-length'];
    if (declaredLen !== undefined && Number(declaredLen) !== expected) {
      return fail(400, 'size_mismatch', `This part must be exactly ${expected} bytes (Content-Length was ${declaredLen}).`);
    }
    const partsDir = path.join(this.dirFor(mediaId), 'parts');
    await fsp.mkdir(partsDir, { recursive: true });
    const tmp = path.join(partsDir, `${part}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    const md5 = crypto.createHash('md5');
    let received = 0;
    let tooBig = false;
    try {
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          received += chunk.length;
          if (received > expected) {
            tooBig = true;
            cb(new Error('too_large'));
            return;
          }
          md5.update(chunk);
          cb(null, chunk);
        },
      });
      await pipeline(req, counter, fs.createWriteStream(tmp));
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      if (tooBig) return fail(413, 'size_mismatch', `This part must be exactly ${expected} bytes.`);
      this.log.warn('upload stream failed', { mediaId, part, err: String(err) });
      if (!res.headersSent) fail(400, 'upload_failed', 'Upload was interrupted; PUT the part again.');
      return;
    }
    if (received !== expected) {
      await fsp.rm(tmp, { force: true });
      return fail(400, 'size_mismatch', `Received ${received} bytes; this part must be exactly ${expected} bytes.`);
    }
    const etag = md5.digest('hex');
    await fsp.rename(tmp, path.join(partsDir, String(part)));
    res.setHeader('ETag', `"${etag}"`);
    res.status(200).json({ ok: true, partNumber: part, etag, size: received });
  };

  async complete(
    workspaceId: string,
    mediaId: string,
    parts: Array<{ partNumber: number; etag: string }> | undefined,
  ): Promise<{ record: MediaRecord; warnings: string[] }> {
    const rec = this.get(workspaceId, mediaId);
    if (!rec) throw new MediaError('not_found', `No media ${mediaId} in this workspace.`);
    if (rec.aiModel && rec.status === 'uploading') throw new MediaError('creating', 'This picture is still being made, and nobody has to upload it. Look at it with media_get.');
    let running = this.completing.get(mediaId);
    if (!running) {
      running = this.finishUpload(rec, parts).finally(() => this.completing.delete(mediaId));
      this.completing.set(mediaId, running);
    }
    return running;
  }

  private async finishUpload(
    rec: MediaRecord,
    parts: Array<{ partNumber: number; etag: string }> | undefined,
  ): Promise<{ record: MediaRecord; warnings: string[] }> {
    const mediaId = rec.id;
    if (rec.status === 'ready') return { record: rec, warnings: [] };
    if (rec.status === 'failed') throw new MediaError('failed', `Media ${mediaId} failed earlier: ${rec.error}. Upload it again.`);

    const dir = this.dirFor(mediaId);
    const partsDir = path.join(dir, 'parts');
    const md5Of = async (file: string) => {
      const h = crypto.createHash('md5');
      await pipeline(fs.createReadStream(file), h);
      return h.digest('hex');
    };
    for (let i = 1; i <= rec.partCount; i++) {
      if (!fs.existsSync(path.join(partsDir, String(i)))) {
        throw new MediaError('incomplete', `Part ${i} of ${rec.partCount} has not been uploaded yet.`);
      }
    }
    if (parts) {
      if (parts.length !== rec.partCount) {
        throw new MediaError('parts_mismatch', `Expected ${rec.partCount} parts, got ${parts.length}.`);
      }
      for (const p of parts) {
        if (!Number.isInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > rec.partCount) {
          throw new MediaError('parts_mismatch', `Invalid partNumber ${p.partNumber}.`);
        }
        const actual = await md5Of(path.join(partsDir, String(p.partNumber)));
        if (actual !== p.etag.replace(/"/g, '').trim().toLowerCase()) {
          throw new MediaError('etag_mismatch', `Part ${p.partNumber} ETag does not match the uploaded bytes; upload it again.`);
        }
      }
    }

    const original = path.join(dir, 'original');
    const out = fs.createWriteStream(original);
    for (let i = 1; i <= rec.partCount; i++) {
      await pipeline(fs.createReadStream(path.join(partsDir, String(i))), out, { end: false });
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    const size = (await fsp.stat(original)).size;
    const warnings: string[] = [];
    try {
      if (size !== rec.declaredSize) throw new MediaError('size_mismatch', `Uploaded ${size} bytes but byteSize was ${rec.declaredSize}.`);
      const fh = await fsp.open(original, 'r');
      const head = Buffer.alloc(16);
      await fh.read(head, 0, 16, 0);
      await fh.close();
      const sniffed = sniffMime(head);
      if (!sniffed) throw new MediaError('unrecognized_file', 'File content is not a JPEG, PNG, WebP, MP4 or MOV.');
      if (ALLOWED_TYPES[sniffed] !== rec.kind) {
        throw new MediaError('type_mismatch', `File content is ${sniffed}, but it was declared as ${rec.declaredMime}.`);
      }

      let finalMime = sniffed;
      let convertedFrom: string | null = null;
      let width: number | null = null;
      let height: number | null = null;

      if (rec.kind === 'image') {
        const meta = await sharp(original).metadata();
        const orientation = meta.orientation ?? 1;
        width = meta.width ?? null;
        height = meta.height ?? null;
        if (orientation >= 5) [width, height] = [height, width];
        const needsConvert =
          sniffed !== 'image/jpeg' ||
          (width ?? 0) > MEDIA_LIMITS.instagramMaxWidth ||
          size > MEDIA_LIMITS.instagramImageMaxBytes ||
          orientation !== 1 ||
          (meta.space !== undefined && meta.space !== 'srgb' && meta.space !== 'b-w');
        if (needsConvert) {
          let quality = 90;
          let buf: Buffer;
          for (;;) {
            buf = await sharp(original)
              .rotate()
              .resize({ width: MEDIA_LIMITS.instagramMaxWidth, withoutEnlargement: true })
              .flatten({ background: '#ffffff' })
              .toColorspace('srgb')
              .jpeg({ quality, mozjpeg: true })
              .toBuffer();
            if (buf.length <= MEDIA_LIMITS.instagramImageMaxBytes || quality <= 60) break;
            quality -= 10;
          }
          const m2 = await sharp(buf).metadata();
          width = m2.width ?? null;
          height = m2.height ?? null;
          await fsp.writeFile(path.join(dir, 'file.jpg'), buf);
          convertedFrom = sniffed;
          finalMime = 'image/jpeg';
          const why = sniffed !== 'image/jpeg' ? `${sniffed} → JPEG (Instagram accepts JPEG only)` : 'resized/normalized for Instagram';
          warnings.push(`Converted: ${why}.`);
        } else {
          await fsp.rename(original, path.join(dir, 'file.jpg'));
        }
        if (width && width < MEDIA_LIMITS.instagramMinWidth) {
          warnings.push(`Image is ${width}px wide; Instagram needs at least ${MEDIA_LIMITS.instagramMinWidth}px.`);
        }
        if (width && height) {
          const ratio = width / height;
          if (ratio < 0.8 - 1e-3 || ratio > 1.91 + 1e-3) {
            warnings.push(
              `Aspect ratio ${ratio.toFixed(3)} is outside Instagram's feed range 4:5 to 1.91:1; it can be used as a Reel cover but not as a feed image.`,
            );
          }
        }
      } else {
        await fsp.rename(original, path.join(dir, `file.${extFor(sniffed)}`));
      }

      const finalPath = path.join(dir, `file.${extFor(finalMime)}`);
      const hash = crypto.createHash('sha256');
      await pipeline(fs.createReadStream(finalPath), hash);
      const finalSize = (await fsp.stat(finalPath)).size;
      this.db.run(
        `UPDATE media SET status = 'ready', mime_type = ?, byte_size = ?, sha256 = ?, width = ?, height = ?,
           converted_from = ?, completed_at = ?, error = NULL WHERE id = ?`,
        finalMime,
        finalSize,
        hash.digest('hex'),
        width,
        height,
        convertedFrom,
        Date.now(),
        mediaId,
      );
      await fsp.rm(partsDir, { recursive: true, force: true });
      await fsp.rm(original, { force: true });
      return { record: this.get(rec.workspaceId, mediaId)!, warnings };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.db.run("UPDATE media SET status = 'failed', error = ? WHERE id = ?", message, mediaId);
      await fsp.rm(dir, { recursive: true, force: true });
      if (err instanceof MediaError) throw err;
      throw new MediaError('processing_failed', `Could not process the file: ${message}`);
    }
  }

  /** Copies an image from a public https address into the library, converted like an upload. */
  async importImage(workspaceId: string, userId: string, url: string): Promise<MediaRecord> {
    // Meta will download the copy from this server, so say now, not at publish time, if it can't.
    this.requirePublicBaseUrl();
    let bytes: Buffer;
    try {
      bytes = await this.download(url, { maxBytes: MEDIA_LIMITS.imageMaxBytes });
    } catch (err) {
      throw new MediaError('download_failed', `Could not copy the image at ${url}: ${err instanceof Error ? err.message : String(err)}.`);
    }
    const mimeType = sniffMime(bytes.subarray(0, 16));
    if (!mimeType || ALLOWED_TYPES[mimeType] !== 'image') {
      throw new MediaError('unsupported_type', `The file at ${url} is not a JPEG, PNG or WebP image.`);
    }
    const filename = path.posix.basename(new URL(url).pathname) || 'image';
    const { mediaId } = this.createUpload({ workspaceId, userId, filename, mimeType, byteSize: bytes.length, purposes: ['publish'] });
    await fsp.writeFile(path.join(this.dirFor(mediaId), 'parts', '1'), bytes);
    return (await this.complete(workspaceId, mediaId, undefined)).record;
  }

  /** Keeps a place for a picture that an AI is about to make. */
  reserveImage(o: { workspaceId: string; userId: string; filename: string; model: string }): string {
    this.check({ workspaceId: o.workspaceId, userId: o.userId, bytes: IMAGE_BYTES });
    const id = this.reserve({ ...o, mimeType: 'image/jpeg', byteSize: IMAGE_BYTES, purposes: ['publish'], partSize: IMAGE_BYTES, partCount: 1 });
    this.db.run('UPDATE media SET ai_model = ? WHERE id = ?', o.model, id);
    return id;
  }

  /** Puts the picture in its place. What is already good for the networks stays exactly as it came, with the marks of the AI in it. */
  async saveImage(workspaceId: string, mediaId: string, bytes: Buffer): Promise<void> {
    this.db.run('UPDATE media SET declared_size = ?, part_size = ? WHERE id = ?', bytes.length, bytes.length, mediaId);
    const rec = this.get(workspaceId, mediaId);
    if (!rec) throw new MediaError('not_found', 'The workspace is gone.');
    await fsp.writeFile(path.join(this.dirFor(mediaId), 'parts', '1'), bytes);
    await this.finishUpload(rec, undefined);
  }

  /** There will be no picture. */
  async giveUpImage(mediaId: string, why: string): Promise<void> {
    if (this.getAny(mediaId)?.status === 'ready') return;
    this.db.run("UPDATE media SET status = 'failed', error = ? WHERE id = ?", why, mediaId);
    await fsp.rm(this.dirFor(mediaId), { recursive: true, force: true });
  }

  /** Pictures from before this server started: nobody is working on them any more. */
  async giveUpImages(why: string): Promise<void> {
    const left = this.db.all<{ id: string }>("SELECT id FROM media WHERE ai_model IS NOT NULL AND status = 'uploading' AND created_at < ?", this.since);
    await Promise.all(left.map(({ id }) => this.giveUpImage(id, why)));
  }

  /** Deletes a library item. Only for files that no plan refers to. */
  async discard(mediaId: string): Promise<void> {
    this.db.run('DELETE FROM media WHERE id = ?', mediaId);
    await fsp.rm(this.dirFor(mediaId), { recursive: true, force: true });
  }

  /** The name that the file had when it was uploaded, with the ending of what it is now. */
  fileName(rec: MediaRecord): string {
    return `${safeFilename(rec.filename).replace(/\.[^.]*$/, '')}.${extFor(rec.mimeType ?? rec.declaredMime)}`;
  }

  signedUrl(rec: MediaRecord, ttlSeconds: number, base: string = this.cfg.publicBaseUrl): string {
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = this.keys.sign(this.keys.mediaSigningKey, `${rec.id}.${exp}`);
    return `${base}/m/${rec.id}/${exp}/${sig}/${encodeURIComponent(this.fileName(rec))}`;
  }

  private requirePublicBaseUrl(): void {
    if (!this.cfg.allowPrivateMediaUrls && isPrivateUrl(this.cfg.mediaPublicBaseUrl)) {
      throw new MediaError(
        'public_url_required',
        `The network downloads media from ${this.cfg.mediaPublicBaseUrl}, which is not reachable from the internet. ` +
          'Set MEDIA_PUBLIC_BASE_URL (or PUBLIC_BASE_URL) to a public HTTPS address, for example a tunnel or your deployed domain.',
      );
    }
  }

  /** A URL Meta's servers can download, valid long enough for container processing. */
  publishUrl(rec: MediaRecord): string {
    this.requirePublicBaseUrl();
    return this.signedUrl(rec, MEDIA_LIMITS.publishUrlTtlSeconds, this.cfg.mediaPublicBaseUrl);
  }

  /** The same for a network that takes pictures up to 1080p: a bigger one is made smaller when it is fetched. */
  publishUrl1080(rec: MediaRecord): string {
    const { width, height } = rec;
    if (!width || !height || (Math.min(width, height) <= 1080 && Math.max(width, height) <= 1920)) return this.publishUrl(rec);
    this.requirePublicBaseUrl();
    const exp = Math.floor(Date.now() / 1000) + MEDIA_LIMITS.publishUrlTtlSeconds;
    const sig = this.keys.sign(this.keys.mediaSigningKey, `${rec.id}.${exp}.1080`);
    return `${this.cfg.mediaPublicBaseUrl}/m/${rec.id}/${exp}/${sig}/1080/${encodeURIComponent(this.fileName(rec))}`;
  }

  /** Express handler for GET /m/:mediaId/:exp/:sig/1080/:name. */
  handleGet1080 = async (req: Request, res: Response): Promise<void> => {
    const rec = this.publicFile(req, res, '.1080');
    if (!rec) return;
    const [width, height] = (rec.width ?? 0) > (rec.height ?? 0) ? [1920, 1080] : [1080, 1920];
    const picture = await sharp(this.filePath(rec)).resize({ width, height, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90, mozjpeg: true }).toBuffer();
    res.set({ 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' }).type('image/jpeg').send(picture);
  };

  /** The file that a signed link leads to. Undefined if the link is not good, which the visitor has then been told. */
  private publicFile(req: Request, res: Response, variant = ''): MediaRecord | undefined {
    const mediaId = String(req.params['mediaId'] ?? '');
    const exp = Number(req.params['exp']);
    const sig = String(req.params['sig'] ?? '');
    if (!Number.isInteger(exp) || !this.keys.verify(this.keys.mediaSigningKey, `${mediaId}.${exp}${variant}`, sig) || exp * 1000 < Date.now()) {
      res.status(403).type('text/plain').send('Link expired or invalid.');
      return undefined;
    }
    const rec = this.getAny(mediaId);
    if (rec?.status === 'ready') return rec;
    res.status(404).type('text/plain').send('Not found.');
    return undefined;
  }

  /** Express handler for GET /m/:mediaId/:exp/:sig/:name — public, signature-checked downloads (Meta fetches these). */
  handleGet = (req: Request, res: Response): void => {
    const rec = this.publicFile(req, res);
    if (!rec) return;
    // Relative to the media folder: with a full path, `dotfiles` would also refuse a data folder such as ~/.tern.
    res.sendFile(path.relative(this.root, this.filePath(rec)), {
      root: this.root,
      headers: {
        'Content-Type': rec.mimeType ?? 'application/octet-stream',
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      },
      dotfiles: 'deny',
    });
  };

  /**
   * Removes deleted files from the disk: these, or all that were deleted within a day. It looks at each of them again for so long
   * because an upload that was under way at that moment can still leave something behind.
   */
  async removeDeleted(ids?: readonly string[]): Promise<void> {
    const rows = ids
      ? this.db.all<{ id: string; deleted_at: number }>('SELECT id, deleted_at FROM deleted_media WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
      : this.db.all<{ id: string; deleted_at: number }>('SELECT id, deleted_at FROM deleted_media');
    for (const { id, deleted_at } of rows) {
      try {
        await fsp.rm(this.dirFor(id), { recursive: true, force: true });
        if (deleted_at < Date.now() - 24 * 3600 * 1000) this.db.run('DELETE FROM deleted_media WHERE id = ?', id);
      } catch (err) {
        this.log.error('deleted file not removed yet', { mediaId: id, err: String(err) });
      }
    }
  }

  /** A small JPEG of a picture, for an AI app that wants to see it. */
  preview(rec: MediaRecord): Promise<Buffer> {
    return this.smaller(rec, 768, 75);
  }

  /** A JPEG that is at most this many pixels wide and high, without anything that a camera wrote into the file. */
  smaller(rec: MediaRecord, side: number, quality = 90): Promise<Buffer> {
    return sharp(this.filePath(rec)).resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).jpeg({ quality }).toBuffer();
  }

  /** Removes uploads abandoned for more than a day. */
  async cleanupStale(): Promise<number> {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    // Only a server that was stopped in the middle leaves something here.
    for (const name of await fsp.readdir(this.incoming).catch(() => [])) {
      const file = path.join(this.incoming, name);
      const { mtimeMs } = await fsp.stat(file).catch(() => ({ mtimeMs: Infinity }));
      if (mtimeMs < cutoff) await fsp.rm(file, { force: true });
    }
    const stale = this.db.all<{ id: string }>("SELECT id FROM media WHERE status = 'uploading' AND created_at < ?", cutoff);
    for (const { id } of stale) {
      await fsp.rm(this.dirFor(id), { recursive: true, force: true });
      this.db.run("UPDATE media SET status = 'failed', error = 'Upload was never completed.' WHERE id = ?", id);
    }
    return stale.length;
  }
}

export function mediaView(store: MediaStore, rec: MediaRecord, withUrl: boolean): Record<string, unknown> {
  const creating = rec.aiModel !== null && rec.status === 'uploading';
  const v: Record<string, unknown> = {
    mediaId: rec.id,
    filename: rec.filename,
    kind: rec.kind,
    mimeType: rec.mimeType ?? rec.declaredMime,
    byteSize: creating ? null : (rec.byteSize ?? rec.declaredSize),
    width: rec.width,
    height: rec.height,
    sha256: rec.sha256,
    status: creating ? 'creating' : rec.status,
    convertedFrom: rec.convertedFrom,
    purposes: rec.purposes,
    createdAt: new Date(rec.createdAt).toISOString(),
    ...(rec.aiModel ? { madeWithAi: true } : {}),
    ...(rec.keep ? { keep: true } : {}),
  };
  if (rec.error) v['error'] = rec.error;
  if (withUrl && rec.status === 'ready') {
    v['url'] = store.signedUrl(rec, MEDIA_LIMITS.viewUrlTtlSeconds);
    v['urlExpiresInSeconds'] = MEDIA_LIMITS.viewUrlTtlSeconds;
  }
  return v;
}

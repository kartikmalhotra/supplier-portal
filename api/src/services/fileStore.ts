import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, openAsBlob, type ReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { badRequest } from '../errors.js';

/**
 * Supplier files on a local volume. Production swaps this for an S3-compatible store (MinIO) behind
 * the same four methods; the API stays the only component that can read it.
 *
 * Keys are built from ids and a random UUID only. Nothing a supplier types ends up in a path.
 */
export class LocalFileStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  get tmpDir(): string {
    return path.join(this.root, '_incoming');
  }

  async init(): Promise<void> {
    await mkdir(this.tmpDir, { recursive: true });
  }

  /** Checks the upload, hashes it, and moves it under its supplier's prefix. */
  async adopt(tmpPath: string, supplierId: string, rfqId: string, kind: UploadKind): Promise<{ storageKey: string; sha256: string; bytes: number }> {
    try {
      await assertMagic(tmpPath, kind);
      const sha256 = await sha256Of(tmpPath);
      const { size } = await stat(tmpPath);
      const storageKey = path.posix.join(supplierId, rfqId, randomUUID());
      const target = this.pathOf(storageKey);
      await mkdir(path.dirname(target), { recursive: true });
      await rename(tmpPath, target);
      return { storageKey, sha256, bytes: size };
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  stream(storageKey: string): ReadStream {
    return createReadStream(this.pathOf(storageKey));
  }

  /** File-backed blob: the bytes are read as they are sent, not held in memory. */
  blob(storageKey: string, type: string): Promise<Blob> {
    return openAsBlob(this.pathOf(storageKey), { type });
  }

  private pathOf(storageKey: string): string {
    const resolved = path.resolve(this.root, storageKey);
    if (!resolved.startsWith(this.root + path.sep)) throw new Error('Storage key escapes the file store');
    return resolved;
  }
}

export type UploadKind = 'xlsx';

export const UPLOAD_MIME: Record<UploadKind, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/**
 * A cheap first gate: the file must at least start like the type its name claims.
 * An .xlsx is a ZIP archive. Deep validation happens in the document service, which is built to
 * open hostile files; production adds antivirus scanning before the file is stored.
 */
async function assertMagic(file: string, kind: UploadKind): Promise<void> {
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(4);
    const { bytesRead } = await handle.read(head, 0, 4, 0);
    const isZip = bytesRead === 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05);
    if (kind === 'xlsx' && !isZip) {
      throw badRequest('FILE_NOT_A_WORKBOOK', 'This file is not an Excel workbook (.xlsx). Save it as .xlsx and upload it again.');
    }
  } finally {
    await handle.close();
  }
}

function sha256Of(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

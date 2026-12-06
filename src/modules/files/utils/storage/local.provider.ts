import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ObjectHead,
  SignDownloadInput,
  SignUploadInput,
  SignedDownload,
  SignedUpload,
  StorageArea,
  StorageHealth,
  StorageProvider,
} from './storage.provider.js';
import { StorageError } from './storage.provider.js';
import { base64ToHex, hexToBase64 } from '../checksum.js';

interface LocalObjectMeta {
  versionId: string;
  contentType: string;
  sizeBytes: number;
  checksumSha256: string;
  storageClass: 'STANDARD' | 'ARCHIVE';
  deleted: boolean;
}

export interface LocalStorageOptions {
  rootDir?: string;
  baseUrl?: string;
  signingSecret?: string;
  now?: () => Date;
}

export type LocalSignedResult =
  | {
      ok: true;
      method: 'PUT';
      key: string;
      contentType: string;
      contentLength: number;
      checksumSha256: string | null;
    }
  | {
      ok: true;
      method: 'GET';
      key: string;
      contentType: string;
      disposition: 'inline' | 'attachment';
      fileName: string;
    }
  | {
      ok: false;
      status: 400 | 403;
      code: string;
      message: string;
    };

function isNotFound(err: unknown): boolean {
  return (err as { code?: string })?.code === 'ENOENT';
}

function safeEqualHex(actual: string, expected: string): boolean {
  if (actual.length !== expected.length || !/^[0-9a-f]+$/i.test(actual)) return false;
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

/**
 * Disk-backed StorageProvider for local development (`STORAGE_PROVIDER=local`).
 * Serves scoped HMAC-signed HTTP PUT/GET URLs via Fastify routes while keeping
 * quarantine and trusted areas separated on disk.
 */
export class LocalStorageProvider implements StorageProvider {
  readonly name = 'local';
  readonly rootDir: string;
  readonly baseUrl: string;
  private readonly signingSecret: string;
  private readonly now: () => Date;

  constructor(options: LocalStorageOptions = {}) {
    this.rootDir = path.resolve(
      options.rootDir ?? path.join(os.tmpdir(), 'zaroorat-local-storage'),
    );
    this.baseUrl = (options.baseUrl ?? 'http://127.0.0.1:3000/api/v1/files/_local').replace(
      /\/$/,
      '',
    );
    this.signingSecret = options.signingSecret ?? 'local-storage-dev-signing-secret';
    this.now = options.now ?? (() => new Date());
  }

  async signUpload(input: SignUploadInput): Promise<SignedUpload> {
    this.assertValidKey(input.key, 'signUpload');
    const expiresAt = new Date(this.now().getTime() + input.ttlSeconds * 1000);
    const extras: Record<string, string> = {
      ct: input.contentType,
      len: String(input.contentLength),
      ...(input.checksumSha256 != null ? { sha256: input.checksumSha256 } : {}),
    };
    const url = this.buildSignedUrl('PUT', input.key, expiresAt, extras);
    const headers: Record<string, string> = {
      'Content-Type': input.contentType,
      ...(input.checksumSha256 != null
        ? { 'x-amz-checksum-sha256': hexToBase64(input.checksumSha256) }
        : {}),
    };
    return { method: 'PUT', url, headers, expiresAt };
  }

  async signDownload(input: SignDownloadInput): Promise<SignedDownload> {
    this.assertValidKey(input.key, 'signDownload');
    const expiresAt = new Date(this.now().getTime() + input.ttlSeconds * 1000);
    const url = this.buildSignedUrl('GET', input.key, expiresAt, {
      ct: input.contentType,
      disp: input.disposition,
      fn: input.fileName,
    });
    return { url, expiresAt };
  }

  async head(
    key: string,
    peekBytes: number,
    area: StorageArea = 'trusted',
  ): Promise<ObjectHead | null> {
    this.assertValidKey(key, 'head');
    const meta = await this.readMeta(area, key);
    if (!meta || meta.deleted) return null;

    const objectPath = this.resolveObjectPath(area, key);
    let peek = Buffer.alloc(0);
    if (peekBytes > 0 && meta.sizeBytes > 0) {
      const length = Math.min(peekBytes, meta.sizeBytes);
      const buffer = Buffer.alloc(length);
      let handle: fs.FileHandle | undefined;
      try {
        handle = await fs.open(objectPath, 'r');
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        peek = buffer.subarray(0, bytesRead);
      } catch (err) {
        if (isNotFound(err)) return null;
        throw new StorageError('head', true, err);
      } finally {
        await handle?.close();
      }
    }

    return {
      sizeBytes: meta.sizeBytes,
      contentType: meta.contentType,
      checksumSha256: meta.checksumSha256,
      peek,
      versionId: meta.versionId,
    };
  }

  async promote(key: string): Promise<void> {
    this.assertValidKey(key, 'promote');
    const meta = await this.readMeta('quarantine', key);
    if (!meta || meta.deleted) {
      throw new StorageError('promote', false, new Error(`No such object: ${key}`));
    }

    const sourcePath = this.resolveObjectPath('quarantine', key);
    const destPath = this.resolveObjectPath('trusted', key);
    try {
      const body = await fs.readFile(sourcePath);
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await this.archiveExistingVersion(key);
      await fs.writeFile(destPath, body);
      await fs.writeFile(this.metaPath(destPath), JSON.stringify({ ...meta, deleted: false }));
    } catch (err) {
      throw new StorageError('promote', false, err);
    }

    await this.removeFileAndMeta(sourcePath).catch(() => undefined);
  }

  async delete(key: string, area: StorageArea = 'trusted'): Promise<void> {
    this.assertValidKey(key, 'delete');
    if (area === 'quarantine') {
      await this.removeFileAndMeta(this.resolveObjectPath('quarantine', key));
      return;
    }

    const meta = await this.readMeta('trusted', key);
    if (!meta || meta.deleted) return;
    await this.archiveExistingVersion(key);
    const marker: LocalObjectMeta = {
      ...meta,
      versionId: randomUUID(),
      deleted: true,
    };
    const objectPath = this.resolveObjectPath('trusted', key);
    await fs.writeFile(this.metaPath(objectPath), JSON.stringify(marker));
  }

  async erase(key: string, area: StorageArea = 'trusted'): Promise<void> {
    this.assertValidKey(key, 'erase');
    const objectPath = this.resolveObjectPath(area, key);
    await this.removeFileAndMeta(objectPath);
    if (area === 'trusted') {
      const versionsDir = this.versionsDir(key);
      await fs.rm(versionsDir, { recursive: true, force: true });
    }
  }

  async archive(key: string): Promise<void> {
    this.assertValidKey(key, 'archive');
    const meta = await this.readMeta('trusted', key);
    if (!meta || meta.deleted) {
      throw new StorageError('archive', false, new Error(`No such object: ${key}`));
    }
    const objectPath = this.resolveObjectPath('trusted', key);
    await fs.writeFile(
      this.metaPath(objectPath),
      JSON.stringify({ ...meta, storageClass: 'ARCHIVE' }),
    );
  }

  async health(): Promise<StorageHealth> {
    const startedAt = this.now().getTime();
    try {
      await fs.mkdir(path.join(this.rootDir, 'quarantine'), { recursive: true });
      await fs.mkdir(path.join(this.rootDir, 'trusted'), { recursive: true });
      return {
        reachable: true,
        bucketExists: true,
        credentialsValid: true,
        latencyMs: this.now().getTime() - startedAt,
      };
    } catch {
      return {
        reachable: false,
        bucketExists: false,
        credentialsValid: true,
        latencyMs: this.now().getTime() - startedAt,
      };
    }
  }

  async putQuarantined(key: string, body: Buffer, contentType: string): Promise<string> {
    this.assertValidKey(key, 'signUpload');
    const objectPath = this.resolveObjectPath('quarantine', key);
    await fs.mkdir(path.dirname(objectPath), { recursive: true });
    const versionId = randomUUID();
    const meta: LocalObjectMeta = {
      versionId,
      contentType,
      sizeBytes: body.length,
      checksumSha256: createHash('sha256').update(body).digest('hex'),
      storageClass: 'STANDARD',
      deleted: false,
    };
    await fs.writeFile(objectPath, body);
    await fs.writeFile(this.metaPath(objectPath), JSON.stringify(meta));
    return versionId;
  }

  async getTrusted(
    key: string,
  ): Promise<{ body: Buffer; contentType: string; versionId: string } | null> {
    this.assertValidKey(key, 'head');
    const meta = await this.readMeta('trusted', key);
    if (!meta || meta.deleted) return null;
    try {
      const body = await fs.readFile(this.resolveObjectPath('trusted', key));
      return { body, contentType: meta.contentType, versionId: meta.versionId };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw new StorageError('head', true, err);
    }
  }

  verifySignedRequest(
    method: 'PUT' | 'GET',
    query: Record<string, string | undefined>,
    presented?: {
      contentType?: string;
      sizeBytes?: number;
      body?: Buffer;
      checksumHeader?: string;
    },
  ): LocalSignedResult {
    const key = query.key;
    const signedMethod = query.method;
    const expiresRaw = query.expires;
    const sig = query.sig;
    if (!key || !signedMethod || !expiresRaw || !sig) {
      return {
        ok: false,
        status: 400,
        code: 'InvalidRequest',
        message: 'Missing signature params',
      };
    }
    try {
      this.assertValidKey(key, 'head');
    } catch {
      return { ok: false, status: 400, code: 'InvalidURI', message: 'Invalid object key' };
    }

    const expiresMs = Number(expiresRaw);
    if (!Number.isFinite(expiresMs)) {
      return {
        ok: false,
        status: 400,
        code: 'InvalidRequest',
        message: 'Invalid expiry timestamp',
      };
    }

    const extras: Record<string, string> = {};
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && k !== 'key' && k !== 'method' && k !== 'expires' && k !== 'sig') {
        extras[k] = v;
      }
    }

    const expectedSig = this.signCanonical(signedMethod, key, new Date(expiresMs), extras);
    if (!safeEqualHex(sig, expectedSig)) {
      return {
        ok: false,
        status: 403,
        code: 'SignatureDoesNotMatch',
        message: 'Invalid signature',
      };
    }
    if (this.now().getTime() > expiresMs) {
      return { ok: false, status: 403, code: 'AccessDenied', message: 'Request has expired' };
    }
    if (signedMethod !== method) {
      return { ok: false, status: 403, code: 'MethodNotAllowed', message: 'Wrong HTTP method' };
    }

    if (method === 'PUT') {
      const ct = extras.ct;
      const lenRaw = extras.len;
      const len = Number(lenRaw);
      if (!ct || !Number.isFinite(len) || len < 0) {
        return { ok: false, status: 400, code: 'InvalidRequest', message: 'Missing upload bounds' };
      }
      if (presented?.contentType !== undefined) {
        const mediaType = presented.contentType.split(';')[0]?.trim().toLowerCase();
        if (mediaType !== ct.toLowerCase()) {
          return {
            ok: false,
            status: 403,
            code: 'SignatureDoesNotMatch',
            message: 'Content-Type mismatch',
          };
        }
      }
      if (presented?.sizeBytes !== undefined && presented.sizeBytes !== len) {
        return {
          ok: false,
          status: 403,
          code: 'SignatureDoesNotMatch',
          message: 'Content-Length mismatch',
        };
      }
      if (extras.sha256) {
        const expectedHex = extras.sha256.toLowerCase();
        if (presented?.checksumHeader !== undefined) {
          const headerHex = base64ToHex(presented.checksumHeader);
          if (headerHex !== expectedHex) {
            return {
              ok: false,
              status: 400,
              code: 'BadDigest',
              message: 'Checksum header mismatch',
            };
          }
        }
        if (presented?.body !== undefined) {
          const actualHex = createHash('sha256').update(presented.body).digest('hex');
          if (actualHex !== expectedHex) {
            return { ok: false, status: 400, code: 'BadDigest', message: 'Body checksum mismatch' };
          }
        }
      }
      return {
        ok: true,
        method: 'PUT',
        key,
        contentType: ct,
        contentLength: len,
        checksumSha256: extras.sha256 ?? null,
      };
    }

    const disp = extras.disp === 'attachment' ? 'attachment' : 'inline';
    return {
      ok: true,
      method: 'GET',
      key,
      contentType: extras.ct || 'application/octet-stream',
      disposition: disp,
      fileName: extras.fn || path.posix.basename(key),
    };
  }

  private assertValidKey(
    key: string,
    operation: 'signUpload' | 'signDownload' | 'head' | 'promote' | 'delete' | 'erase' | 'archive',
  ): void {
    const cleaned = key.replace(/\\/g, '/');
    if (
      !cleaned ||
      cleaned.includes('\0') ||
      cleaned.startsWith('/') ||
      /^[a-zA-Z]:/.test(cleaned)
    ) {
      throw new StorageError(operation, false, new Error('Invalid storage key'));
    }
    const parts = cleaned.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) {
      throw new StorageError(operation, false, new Error('Invalid storage key'));
    }
  }

  private resolveObjectPath(area: StorageArea, key: string): string {
    const areaDir = path.resolve(this.rootDir, area);
    const resolved = path.resolve(areaDir, ...key.split('/'));
    if (!resolved.startsWith(areaDir + path.sep)) {
      throw new StorageError('head', false, new Error('Path traversal rejected'));
    }
    return resolved;
  }

  private versionsDir(key: string): string {
    const base = path.resolve(this.rootDir, 'trusted', '.versions');
    const resolved = path.resolve(base, ...key.split('/'));
    if (!resolved.startsWith(base + path.sep)) {
      throw new StorageError('erase', false, new Error('Path traversal rejected'));
    }
    return resolved;
  }

  private metaPath(objectPath: string): string {
    return `${objectPath}.meta.json`;
  }

  private async readMeta(area: StorageArea, key: string): Promise<LocalObjectMeta | null> {
    const objectPath = this.resolveObjectPath(area, key);
    try {
      const raw = await fs.readFile(this.metaPath(objectPath), 'utf8');
      return JSON.parse(raw) as LocalObjectMeta;
    } catch (err) {
      if (isNotFound(err)) return null;
      throw new StorageError('head', true, err);
    }
  }

  private async archiveExistingVersion(key: string): Promise<void> {
    const current = await this.readMeta('trusted', key);
    if (!current || current.deleted) return;
    const currentPath = this.resolveObjectPath('trusted', key);
    const verDir = this.versionsDir(key);
    await fs.mkdir(verDir, { recursive: true });
    await fs.copyFile(currentPath, path.join(verDir, current.versionId)).catch(() => undefined);
  }

  private async removeFileAndMeta(objectPath: string): Promise<void> {
    await Promise.all([
      fs.rm(objectPath, { force: true }),
      fs.rm(this.metaPath(objectPath), { force: true }),
    ]);
  }

  private buildSignedUrl(
    method: 'PUT' | 'GET',
    key: string,
    expiresAt: Date,
    extras: Record<string, string>,
  ): string {
    const url = new URL(`${this.baseUrl}/object`);
    url.searchParams.set('method', method);
    url.searchParams.set('key', key);
    url.searchParams.set('expires', String(expiresAt.getTime()));
    for (const [name, value] of Object.entries(extras)) {
      url.searchParams.set(name, value);
    }
    url.searchParams.set('sig', this.signCanonical(method, key, expiresAt, extras));
    return url.toString();
  }

  private signCanonical(
    method: string,
    key: string,
    expiresAt: Date,
    extras: Record<string, string>,
  ): string {
    const canonical = [
      method,
      key,
      String(expiresAt.getTime()),
      ...Object.entries(extras)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, value]) => `${name}=${value}`),
    ].join('\n');
    return createHmac('sha256', this.signingSecret).update(canonical).digest('hex');
  }
}

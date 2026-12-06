import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';

import { LocalStorageProvider } from '../../../src/modules/files/utils/storage/local.provider.js';
import { registerLocalObjectRoutes } from '../../../src/modules/files/routes/local-object.routes.js';
import { createStorageProvider } from '../../../src/modules/files/config/storage.config.js';
import type { StorageConfig } from '../../../src/modules/files/config/storage.config.js';
import { StorageError } from '../../../src/modules/files/utils/storage/storage.provider.js';
import { png } from '../../helpers/image-fixtures.js';

function baseConfig(overrides: Partial<StorageConfig> = {}): StorageConfig {
  return {
    provider: 'local',
    bucket: null,
    quarantineBucket: null,
    scanner: 'disabled',
    region: 'ap-south-1',
    endpoint: null,
    forcePathStyle: false,
    credentials: null,
    serverSideEncryption: 'AES256',
    kmsKeyId: null,
    uploadUrlTtlSeconds: 900,
    peekBytes: 512,
    imagePeekBytes: 131072,
    requestTimeoutMs: 5000,
    maxRetries: 2,
    ...overrides,
  };
}

describe('LocalStorageProvider & HTTP local object routes', () => {
  const KEY = 'dd/2026/11/a1b2c3d4e5f67890abcdef1234567890.png';
  let rootDir: string;
  let now: Date;
  let provider: LocalStorageProvider;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zaroorat-local-provider-'));
    now = new Date('2026-11-26T10:00:00.000Z');
    provider = new LocalStorageProvider({
      rootDir,
      baseUrl: 'http://127.0.0.1:3000/api/v1/files/_local',
      signingSecret: 'test-local-signing-secret',
      now: () => now,
    });
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('factory selects LocalStorageProvider when provider=local outside deployed envs', () => {
    const created = createStorageProvider(
      baseConfig({
        localRootDir: rootDir,
        localBaseUrl: 'http://127.0.0.1:3000/api/v1/files/_local',
        localSigningSecret: 'secret',
      }),
    );
    assert.ok(created instanceof LocalStorageProvider);
    assert.equal(created.name, 'local');
  });

  it('completes HTTP PUT -> quarantine head -> promote -> HTTP GET lifecycle', async () => {
    const app = Fastify();
    // Mirror auth.plugin.ts denyByDefault so signed URL routes must declare config.public=true.
    app.addHook('onRequest', async (request, reply) => {
      if (request.routeOptions.config?.public === true) return;
      return reply.code(401).send({ error: { code: 'TOKEN_INVALID' } });
    });
    await app.register(async (scope) => registerLocalObjectRoutes(scope, provider), {
      prefix: '/api/v1/files/_local',
    });

    const imageBytes = png({ width: 64, height: 64 });
    const checksumSha256 = createHash('sha256').update(imageBytes).digest('hex');

    const signedPut = await provider.signUpload({
      key: KEY,
      contentType: 'image/png',
      contentLength: imageBytes.length,
      ttlSeconds: 900,
      checksumSha256,
    });
    assert.equal(signedPut.method, 'PUT');

    const putPath = new URL(signedPut.url);
    const putResponse = await app.inject({
      method: 'PUT',
      url: `${putPath.pathname}${putPath.search}`,
      headers: signedPut.headers,
      payload: imageBytes,
    });
    assert.equal(putResponse.statusCode, 200);

    // Quarantined, not yet readable from trusted
    assert.equal(await provider.head(KEY, 512, 'trusted'), null);
    const qHead = await provider.head(KEY, 512, 'quarantine');
    assert.equal(qHead?.sizeBytes, imageBytes.length);
    assert.equal(qHead?.checksumSha256, checksumSha256);

    await provider.promote(KEY);
    assert.equal(await provider.head(KEY, 512, 'quarantine'), null);
    assert.equal((await provider.head(KEY, 512, 'trusted'))?.sizeBytes, imageBytes.length);

    const signedGet = await provider.signDownload({
      key: KEY,
      ttlSeconds: 300,
      contentType: 'image/png',
      disposition: 'inline',
      fileName: 'license.png',
    });
    const getPath = new URL(signedGet.url);
    const getResponse = await app.inject({
      method: 'GET',
      url: `${getPath.pathname}${getPath.search}`,
    });
    assert.equal(getResponse.statusCode, 200);
    assert.equal(getResponse.headers['content-type'], 'image/png');
    assert.equal(getResponse.headers['content-disposition'], 'inline; filename="license.png"');
    assert.deepEqual(getResponse.rawPayload, imageBytes);

    await app.close();
  });

  it('rejects expired, tampered, wrong-content-type, and wrong-size PUTs with 403 XML', async () => {
    const app = Fastify();
    await app.register(async (scope) => registerLocalObjectRoutes(scope, provider), {
      prefix: '/api/v1/files/_local',
    });

    const imageBytes = png({ width: 32, height: 32 });
    const signedPut = await provider.signUpload({
      key: KEY,
      contentType: 'image/png',
      contentLength: imageBytes.length,
      ttlSeconds: 60,
    });
    const url = new URL(signedPut.url);

    // Wrong content-type
    const badType = await app.inject({
      method: 'PUT',
      url: `${url.pathname}${url.search}`,
      headers: { 'content-type': 'image/jpeg' },
      payload: imageBytes,
    });
    assert.equal(badType.statusCode, 403);
    assert.match(badType.body, /<Code>SignatureDoesNotMatch<\/Code>/);

    // Wrong content length
    const badLen = await app.inject({
      method: 'PUT',
      url: `${url.pathname}${url.search}`,
      headers: { 'content-type': 'image/png' },
      payload: imageBytes.subarray(0, imageBytes.length - 1),
    });
    assert.equal(badLen.statusCode, 403);
    assert.match(badLen.body, /<Code>SignatureDoesNotMatch<\/Code>/);

    // Tampered query
    const tampered = new URL(signedPut.url);
    tampered.searchParams.set('len', '10');
    const badSig = await app.inject({
      method: 'PUT',
      url: `${tampered.pathname}${tampered.search}`,
      headers: { 'content-type': 'image/png' },
      payload: imageBytes.subarray(0, 10),
    });
    assert.equal(badSig.statusCode, 403);

    // Expired
    now = new Date('2026-11-26T10:02:00.000Z');
    const expired = await app.inject({
      method: 'PUT',
      url: `${url.pathname}${url.search}`,
      headers: { 'content-type': 'image/png' },
      payload: imageBytes,
    });
    assert.equal(expired.statusCode, 403);
    assert.match(expired.body, /<Code>AccessDenied<\/Code>/);

    await app.close();
  });

  it('implements delete, erase, archive, health, and rejects path traversal', async () => {
    const body = Buffer.from('pdf-bytes');
    await provider.putQuarantined(KEY, body, 'application/pdf');
    await provider.promote(KEY);

    await provider.archive(KEY);
    assert.equal((await provider.head(KEY, 64))?.sizeBytes, body.length);

    await provider.delete(KEY, 'trusted');
    assert.equal(await provider.head(KEY, 64), null);

    await provider.erase(KEY, 'trusted');
    assert.equal(await provider.head(KEY, 64), null);

    const health = await provider.health();
    assert.equal(health.reachable, true);
    assert.equal(health.bucketExists, true);

    await assert.rejects(() => provider.head('../etc/passwd', 64), StorageError);
  });

  it('logs nothing at all — FILE-INV-2 applies inside the provider', async () => {
    const source = await fs.readFile('src/modules/files/utils/storage/local.provider.ts', 'utf8');
    assert.equal(source.includes('logger'), false);
    assert.equal(source.includes('console.'), false);
  });
});

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LocalStorageProvider } from '../utils/storage/local.provider.js';

const LOCAL_UPLOAD_BODY_LIMIT_BYTES = 55 * 1024 * 1024;

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function sendS3XmlError(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply
    .code(status)
    .type('application/xml')
    .send(`<Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error>`);
}

function sanitizeDispositionFileName(fileName: string): string {
  return fileName.replace(/["\\\r\n]/g, '_');
}

function queryRecord(query: unknown): Record<string, string | undefined> {
  if (!query || typeof query !== 'object') return {};
  const result: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    if (typeof v === 'string') result[k] = v;
  }
  return result;
}

/**
 * Serves signed local PUT (quarantine) and GET (trusted) endpoints when
 * `STORAGE_PROVIDER=local`. Registered inside its own Fastify plugin scope so
 * the wildcard binary body parser does not affect API JSON routes.
 */
export async function registerLocalObjectRoutes(
  app: FastifyInstance,
  provider: LocalStorageProvider,
): Promise<void> {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    '*',
    { parseAs: 'buffer', bodyLimit: LOCAL_UPLOAD_BODY_LIMIT_BYTES },
    (_request, payload: Buffer, done) => {
      done(null, payload);
    },
  );

  app.put(
    '/object',
    { config: { public: true } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from((request.body as Uint8Array | undefined) ?? []);
      const checksumHeader =
        typeof request.headers['x-amz-checksum-sha256'] === 'string'
          ? request.headers['x-amz-checksum-sha256']
          : undefined;
      const verdict = provider.verifySignedRequest('PUT', queryRecord(request.query), {
        ...(typeof request.headers['content-type'] === 'string'
          ? { contentType: request.headers['content-type'] }
          : {}),
        sizeBytes: body.length,
        body,
        ...(checksumHeader !== undefined ? { checksumHeader } : {}),
      });

      if (!verdict.ok) {
        return sendS3XmlError(reply, verdict.status, verdict.code, verdict.message);
      }
      if (verdict.method !== 'PUT') {
        return sendS3XmlError(reply, 403, 'MethodNotAllowed', 'Expected PUT');
      }

      await provider.putQuarantined(verdict.key, body, verdict.contentType);
      return reply.code(200).send();
    },
  );

  app.get(
    '/object',
    { config: { public: true } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const verdict = provider.verifySignedRequest('GET', queryRecord(request.query));
      if (!verdict.ok) {
        return sendS3XmlError(reply, verdict.status, verdict.code, verdict.message);
      }
      if (verdict.method !== 'GET') {
        return sendS3XmlError(reply, 403, 'MethodNotAllowed', 'Expected GET');
      }

      const stored = await provider.getTrusted(verdict.key);
      if (!stored) {
        return sendS3XmlError(reply, 404, 'NoSuchKey', 'The specified key does not exist.');
      }

      const fileName = sanitizeDispositionFileName(verdict.fileName);
      reply.removeHeader('X-Frame-Options');
      return reply
        .code(200)
        .header('Content-Type', verdict.contentType)
        .header('Content-Disposition', `${verdict.disposition}; filename="${fileName}"`)
        .send(stored.body);
    },
  );
}

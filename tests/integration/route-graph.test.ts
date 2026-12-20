import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';

import { bootApp } from './helpers/harness.js';
import { paymentConfig } from '../../src/config/payment/payment.config.js';

const SANCTIONED_PUBLIC: ReadonlyMap<string, string> = new Map([
  ['POST /api/v1/auth/otp/send', 'Pre-authentication: the caller has no token yet.'],
  ['POST /api/v1/auth/otp/verify', 'Pre-authentication: this is what mints the token.'],
  [
    'POST /api/v1/auth/token/refresh',
    'The access token is expired by definition; the refresh token is the credential.',
  ],
  [
    'POST /api/v1/auth/admin/login',
    'Pre-authentication: staff email & password is the credential. Rate limited by ' +
      'rateLimits.adminLogin, and unknown, non-staff and wrong credentials are all one ' +
      '401 INVALID_CREDENTIALS, so it does not enumerate staff accounts.',
  ],
  [
    'POST /api/v1/auth/admin/otp/send',
    'Pre-authentication: the caller has no token yet. Sends only to an existing staff ' +
      'account but answers identically either way, so it does not disclose who is staff.',
  ],
  [
    'POST /api/v1/auth/admin/otp/verify',
    'Pre-authentication: this is what mints the staff token. Never creates an account — ' +
      'a rider or customer number is refused with 401 INVALID_CREDENTIALS.',
  ],
  [
    'GET /api/v1/auth/admin/password-setup/verify',
    'Pre-authentication: verifies a newly provisioned admin invite token before the user has a password. Rate limited by rateLimits.adminLogin.',
  ],
  [
    'POST /api/v1/auth/admin/password-setup/complete',
    'Pre-authentication: sets the initial password using a one-time invite token. Rate limited by rateLimits.adminLogin.',
  ],
  [
    'POST /api/v1/payments/webhooks/razorpay',
    'A payment gateway holds no bearer token. Authenticated by HMAC over the raw body.',
  ],
  [
    'POST /api/v1/payments/webhooks/stripe',
    "A payment gateway holds no bearer token. Authenticated by Stripe's t=/v1= Stripe-Signature scheme.",
  ],
  [
    'GET /api/v1/rides/share/:token',
    'Trip-sharing link a rider sends to family, who hold no account. The bearer is the link ' +
      'itself: 24 random bytes (192-bit), per-ride, revocable, expiring after ' +
      'RIDE_SHARE_TOKEN_TTL_HOURS (default 12). Returns driver first name and rating, vehicle, ' +
      'pickup/drop and the driver position only while the ride is live (an ended ride shows ' +
      'neither); never phone numbers or rider identity. IP rate limited by ' +
      'rateLimits.rideShareView.',
  ],
  [
    'GET /api/v1/fiscal-documents/:id/download',
    'Signed PDF link handed to a browser, which holds no bearer token. The ?token= is an ' +
      'HMAC-SHA256 over {docId, actorId, exp}, bound to this document, valid 300 s, compared ' +
      'with timingSafeEqual (FiscalDocumentService.verifySignedDownloadToken).',
  ],
  [
    'GET /api/v1/app-config/brand-logo',
    'Brand logo shown on the login screen, before any token exists. IP rate limited by ' +
      'rateLimits.appConfig.',
  ],
  [
    'GET /api/v1/promotions/home',
    'Home-screen banners shown before login. Not user-specific; per-user offers are the ' +
      'authenticated /promotions/available.',
  ],
  [
    'GET /api/v1/promotions/banners',
    'Same handler as GET /api/v1/promotions/home — public promotional banners shown before login.',
  ],
  [
    'GET /api/v1/promotions/banners/images/:fileId',
    'Banner images for public promotions. Serves only an active banner image ' +
      '(PromotionService.getBannerImageReadUrl); any other file id returns 404.',
  ],
  ['GET /api/v1/vehicle-types', 'Public vehicle catalog for the pre-login fare picker.'],
  ['GET /api/v1/vehicle-types/', 'Same catalog route with a trailing slash.'],
  [
    'GET /api/v1/rentals/packages',
    'Public hourly + km rental catalog for the pre-login package picker.',
  ],
  ['GET /api/v1/rentals/packages/', 'Same rental catalog route with a trailing slash.'],
  [
    'GET /api/v1/outstation/plans',
    'Public intercity outstation catalog for the pre-login outstation picker.',
  ],
  ['GET /api/v1/outstation/plans/', 'Same outstation catalog route with a trailing slash.'],
  [
    'GET /api/v1/vehicle-types/images/:fileId',
    'Vehicle icons for the catalog. Serves only a VEHICLE_IMAGE file that a vehicle type ' +
      'references (VehicleTypeRepository.isVehicleTypeImage); any other file id is a 404.',
  ],
  ['GET /health', 'Load-balancer probe.'],
  ['GET /api/v1/health', 'Load-balancer probe (prefixed).'],
  ['GET /ready', 'Kubernetes readiness probe.'],
  ['GET /api/v1/ready', 'Kubernetes readiness probe (prefixed).'],
  ['GET /metrics', 'Prometheus scrape. Must be restricted to the monitoring network at ingress.'],
  [
    'GET /api/v1/app-config',
    'Pre-authentication presentation bundle: theme tokens, fonts, the locale list, translated ' +
      'UI strings and a feature-flag on/off map, so a client can render its login screen themed ' +
      'and localised before it holds a token. Read-only, no user data. Opted out via ' +
      '`config: { public: true }` and IP rate limited by rateLimits.appConfig. Every write ' +
      'lives under /api/v1/admin/app-config and requires settings:write. Flag KEYS are ' +
      'therefore world-readable: never encode anything sensitive in a flag name.',
  ],
  [
    'GET /api/v1/app-config/',
    'Same handler as GET /api/v1/app-config — Fastify registers the prefixed `/` route with ' +
      'and without the trailing slash.',
  ],
  [
    'GET /api/v1/app-config/locales/:code',
    'Pre-authentication locale strings for one language, for the same reason as the bundle: ' +
      'switching language on the login screen happens before a token exists. Read-only, IP ' +
      'rate limited by rateLimits.appConfig.',
  ],
]);

function isDocsRoute(url: string): boolean {
  return url === '/docs' || url.startsWith('/docs/');
}

describe('production route graph (integration)', () => {
  let app: FastifyInstance;

  before(async () => {
    app = await bootApp();
  });

  after(async () => {
    await app.close();
  });

  it('exposes exactly the sanctioned set of unauthenticated routes', async () => {
    const table = collectRoutes(app);
    assert.ok(table.length > 25, `expected the full route table, found ${table.length}`);

    const reachable: string[] = [];

    for (const { method, url } of table) {
      if (isDocsRoute(url)) continue;
      if (method === 'HEAD' || method === 'OPTIONS') continue;

      const response = await app.inject({
        method: method as 'GET',
        url: concreteUrl(url),
        ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
      });

      if (!isAuthGateRejection(response)) reachable.push(`${method} ${url}`);
    }

    const sanctioned = [...SANCTIONED_PUBLIC.keys()].sort();
    const actual = [...new Set(reachable)].sort();

    const unsanctioned = actual.filter((r) => !SANCTIONED_PUBLIC.has(r));
    assert.deepEqual(
      unsanctioned,
      [],
      'These routes are reachable without a token and are not on the sanctioned list. ' +
        'Either they need authentication, or the list needs a documented entry:\n  ' +
        unsanctioned.join('\n  '),
    );

    const missing = sanctioned.filter((r) => !actual.includes(r));
    assert.deepEqual(
      missing,
      [],
      'These routes are on the sanctioned public list but did not answer as public. ' +
        'A probe that stopped working hides a regression:\n  ' +
        missing.join('\n  '),
    );
  });

  it('protects every mounted business route', async () => {
    const table = collectRoutes(app);
    const business = table.filter(
      ({ url }) =>
        (url.startsWith('/api/v1/rides') ||
          url.startsWith('/api/v1/drivers') ||
          url.startsWith('/api/v1/payments') ||
          url.startsWith('/api/v1/users') ||
          url.startsWith('/api/v1/files')) &&
        !SANCTIONED_PUBLIC.has(`${url}`),
    );

    assert.ok(business.length > 20, `expected many business routes, found ${business.length}`);

    for (const { method, url } of business) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      const key = `${method} ${url}`;
      if (SANCTIONED_PUBLIC.has(key)) continue;

      const response = await app.inject({
        method: method as 'GET',
        url: concreteUrl(url),
        ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
      });

      assert.ok(isAuthGateRejection(response), `${key} must require authentication`);
    }
  });

  it('keeps the payment webhook public but signature-protected', async () => {
    const url = '/api/v1/payments/webhooks/stripe';
    const body = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment_intent.succeeded',
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'pi_unknown' } },
    });

    const unsigned = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    assert.ok(!isAuthGateRejection(unsigned), 'a gateway carries no bearer token');

    assert.equal(unsigned.json().error.code, 'WEBHOOK_SIGNATURE_INVALID');

    const badSignature = await app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', 'stripe-signature': 'deadbeef' },
      payload: body,
    });
    assert.equal(badSignature.json().error.code, 'WEBHOOK_SIGNATURE_INVALID');

    // Real Stripe-Signature scheme: t=<seconds>,v1=<hmac of "t.body"> — not a
    // bare hex HMAC over the raw body.
    const secret = paymentConfig.stripeWebhookSecret ?? paymentConfig.webhookSecret;
    const timestamp = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
    const signed = await app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': `t=${timestamp},v1=${v1}`,
      },
      payload: body,
    });
    assert.equal(signed.statusCode, 200, signed.payload);
  });
});

function collectRoutes(app: FastifyInstance): { method: string; url: string }[] {
  const out: { method: string; url: string }[] = [];
  const prefixAtDepth: string[] = [];

  for (const raw of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') continue;

    // Tree glyphs are emitted in 4-character groups, one per level.
    const glyphs = /^[│├└─\s]*/.exec(line)?.[0] ?? '';
    const depth = Math.floor(glyphs.length / 4);
    const text = line.slice(glyphs.length);

    const match = /^(\S*)\s*(?:\(([^)]+)\))?$/.exec(text.trim());
    if (!match) continue;
    const [, segment, methods] = match;

    prefixAtDepth[depth] = (depth === 0 ? '' : (prefixAtDepth[depth - 1] ?? '')) + (segment ?? '');
    prefixAtDepth.length = depth + 1;

    if (!methods) continue;
    const url = prefixAtDepth[depth] ?? '';
    for (const method of methods.split(',')) {
      out.push({ method: method.trim(), url });
    }
  }
  return out;
}

/**
 * Whether a response is the deny-by-default gate turning the caller away.
 *
 * Keyed on the error **code**, not the status. A webhook with no signature also
 * answers 401 — but that is signature verification refusing, which is the
 * route's own credential check, not proof that the route requires a token.
 * Treating every 401 as "authenticated" would report the webhook as protected
 * by the gate and hide the day it actually stopped being public.
 */
function isAuthGateRejection(response: { statusCode: number; payload: string }): boolean {
  if (response.statusCode !== 401) return false;
  try {
    return (
      (JSON.parse(response.payload) as { error?: { code?: string } }).error?.code ===
      'TOKEN_INVALID'
    );
  } catch {
    return false;
  }
}

function concreteUrl(url: string): string {
  return url.replace(/:[A-Za-z0-9_]+/g, () => randomUUID());
}

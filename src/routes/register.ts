import { FastifyInstance } from 'fastify';
import { healthRoute } from './health/health.route.js';
import { readyRoute } from './health/ready.route.js';
import { metricsRoute } from './health/metrics.route.js';
import { registerAuthRoutes } from '@modules/auth/http';
import { registerUserRoutes } from '@modules/users/routes';
import { registerFileRoutes } from '@modules/files/routes';
import { rideRoutes } from '@modules/rides/routes';
import { ratingRoutes } from '@modules/rating/routes/rating.routes.js';
import { driverRoutes } from '@modules/drivers/routes';
import { vehicleRoutes, vehicleTypeRoutes } from '@modules/vehicles/routes';
import { paymentRoutes, ridePaymentRoutes } from '@modules/payments/routes';
import { subscriptionRoutes } from '@modules/subscriptions/routes';
import { referralRoutes } from '@modules/referrals/routes/referral.routes.js';
import { adminRoutes } from '@modules/admin';
import { dashboardRoutes } from '@modules/admin/dashboard/index.js';
import { mapsRoutes } from '@modules/location/routes/maps.routes.js';
import { appConfigRoutes } from '@modules/app-config';
import { supportRoutes } from '@modules/support';
import { notificationInboxRoutes } from '@modules/notifications';
import { promotionRoutes } from '@modules/promotions/routes/promotion.routes.js';
import {
  fiscalDocumentDownloadRoutes,
  outstationCatalogRoutes,
  rentalCatalogRoutes,
  rideFiscalDocumentRoutes,
} from '@modules/pricing';

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(healthRoute, { prefix: '/api/v1' });
  await app.register(healthRoute);
  await app.register(readyRoute, { prefix: '/api/v1' });
  await app.register(readyRoute);
  await app.register(metricsRoute);
  await app.register(registerAuthRoutes, { prefix: '/api/v1/auth' });
  await app.register(registerUserRoutes, { prefix: '/api/v1/users' });
  await app.register(registerFileRoutes, { prefix: '/api/v1/files' });
  await app.register(rideRoutes, { prefix: '/api/v1/rides' });
  await app.register(ratingRoutes, { prefix: '/api/v1/rides' });
  await app.register(ridePaymentRoutes, { prefix: '/api/v1/rides' });
  await app.register(rideFiscalDocumentRoutes, { prefix: '/api/v1/rides' });
  await app.register(fiscalDocumentDownloadRoutes, { prefix: '/api/v1/fiscal-documents' });
  await app.register(driverRoutes, { prefix: '/api/v1/drivers' });
  await app.register(vehicleRoutes, { prefix: '/api/v1/vehicles' });
  await app.register(vehicleTypeRoutes, { prefix: '/api/v1/vehicle-types' });
  await app.register(paymentRoutes, { prefix: '/api/v1/payments' });
  await app.register(subscriptionRoutes, { prefix: '/api/v1/subscriptions' });
  await app.register(referralRoutes, { prefix: '/api/v1/referrals' });
  await app.register(mapsRoutes, { prefix: '/api/v1/maps' });
  await app.register(appConfigRoutes, { prefix: '/api/v1/app-config' });
  await app.register(supportRoutes, { prefix: '/api/v1/support' });
  await app.register(notificationInboxRoutes, { prefix: '/api/v1/notifications' });
  await app.register(promotionRoutes, { prefix: '/api/v1/promotions' });
  await app.register(rentalCatalogRoutes, { prefix: '/api/v1/rentals' });
  await app.register(outstationCatalogRoutes, { prefix: '/api/v1/outstation' });
  // Admin routes declare domain-scoped bare paths (`/drivers/:id/verify`,
  // `/payments/payouts`, `/surge-zones`). Mounted at `/api/v1` those would
  // collide with the real drivers/vehicles/payments modules above and expose
  // staff-only actions on the public domain prefixes. The `/admin` segment is
  // what keeps them distinct — and is the path every admin test asserts.
  await app.register(adminRoutes, { prefix: '/api/v1/admin' });
  await app.register(dashboardRoutes, { prefix: '/api/v1/dashboard' });
}

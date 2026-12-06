import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { container } from '@core/di';
import { errorEnvelope, isCodedError } from '@core/errors/envelope.js';
import { AdminSurgeController } from './surge/surge.controller.js';
import { AdminFareController } from './fare/fare.controller.js';
import { AdminCancellationController } from './cancellation/cancellation.controller.js';
import { AdminServiceZoneController } from './service-zone/service-zone.controller.js';
import { AdminInvoiceController } from './invoice/invoice.controller.js';
import { AdminPricingSimulateController } from './simulate/simulate.controller.js';
import { AdminPricingGovernanceController } from './governance/governance.controller.js';
import { AdminFiscalDocumentController } from './fiscal/fiscal.controller.js';
import { AdminRentalController } from './rentals/rentals.controller.js';
import { AdminOutstationController } from './outstation/outstation.controller.js';

const uuidParams = {
  type: 'object',
  required: ['id'],
  properties: {
    id: {
      type: 'string',
      pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
    },
  },
} as const;

function handlePricingError(err: unknown, request: FastifyRequest, reply: FastifyReply): void {
  if (err instanceof ZodError) {
    reply.status(400).send(
      errorEnvelope('VALIDATION', 'Request validation failed', request.id, {
        details: err.issues,
      }),
    );
    return;
  }
  if (isCodedError(err) && (err.statusCode < 500 || err.statusCode === 503)) {
    reply.status(err.statusCode).send(errorEnvelope(err.code, err.message, request.id));
    return;
  }
  request.log.error({ err }, '[admin-pricing] unhandled error');
  reply
    .status(500)
    .send(errorEnvelope('INTERNAL', 'An unexpected pricing admin error occurred', request.id));
}

export async function adminSurgeRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.setErrorHandler(handlePricingError);

  const adminSurgeController = container.resolve<AdminSurgeController>('adminSurgeController');
  const adminFareController = container.resolve<AdminFareController>('adminFareController');
  const adminCancellationController = container.resolve<AdminCancellationController>(
    'adminCancellationController',
  );
  const adminServiceZoneController = container.resolve<AdminServiceZoneController>(
    'adminServiceZoneController',
  );
  const adminInvoiceController =
    container.resolve<AdminInvoiceController>('adminInvoiceController');
  const adminPricingSimulateController = container.resolve<AdminPricingSimulateController>(
    'adminPricingSimulateController',
  );
  const adminPricingGovernanceController = container.resolve<AdminPricingGovernanceController>(
    'adminPricingGovernanceController',
  );
  const adminFiscalDocumentController = container.resolve<AdminFiscalDocumentController>(
    'adminFiscalDocumentController',
  );
  const adminRentalController = container.resolve<AdminRentalController>('adminRentalController');
  const adminOutstationController = container.resolve<AdminOutstationController>(
    'adminOutstationController',
  );
  const canRead = { preHandler: fastify.authorize({ permissions: ['pricing:read'] }) };
  const canWrite = { preHandler: fastify.authorize({ permissions: ['pricing:write'] }) };
  const canFinanceExecute = {
    preHandler: fastify.authorize({ permissions: ['finance:execute'] }),
  };

  // Pricing Control Center live summary (Phase 4 / Rev 5 §3.3 — zero mocks)
  fastify.get('/pricing/summary', canRead, (req, reply) =>
    adminPricingGovernanceController.getPricingSummary(req, reply),
  );
  fastify.get('/pricing/reconciliation', canRead, (req, reply) =>
    adminPricingGovernanceController.runDailyReconciliation(req, reply),
  );
  fastify.post('/pricing/reconciliation/sweep-reservations', canFinanceExecute, (req, reply) =>
    adminPricingGovernanceController.sweepStaleReservations(req, reply),
  );

  // Pricing live simulator (Phase 1.8)
  fastify.post('/pricing/simulate', canRead, (req, reply) =>
    adminPricingSimulateController.simulate(req, reply),
  );

  // Service zones (for fare rule scoping)
  fastify.get('/service-zones', canRead, (req, reply) =>
    adminServiceZoneController.list(req, reply),
  );

  // Fare rules
  fastify.get('/fare-rules', canRead, (req, reply) => adminFareController.list(req, reply));
  // Static paths before `/fare-rules/:id`. Both are read-only (pricing:read).
  fastify.get('/fare-rules/platform-defaults', canRead, (req, reply) =>
    adminFareController.platformDefaults(req, reply),
  );
  fastify.post('/fare-rules/preview', canRead, (req, reply) =>
    adminFareController.preview(req, reply),
  );
  fastify.get('/fare-rules/:id/versions', canRead, (req, reply) =>
    adminFareController.listVersions(req, reply),
  );
  fastify.get('/fare-rules/:id', canRead, (req, reply) => adminFareController.getById(req, reply));
  fastify.post('/fare-rules', canWrite, (req, reply) => adminFareController.create(req, reply));
  fastify.patch('/fare-rules/:id', canWrite, (req, reply) =>
    adminFareController.update(req, reply),
  );
  fastify.post('/fare-rules/:id/activate', canWrite, (req, reply) =>
    adminFareController.activate(req, reply),
  );
  fastify.post('/fare-rules/:id/deactivate', canWrite, (req, reply) =>
    adminFareController.deactivate(req, reply),
  );
  fastify.delete('/fare-rules/:id', canWrite, (req, reply) =>
    adminFareController.remove(req, reply),
  );

  // Cancellation policies
  fastify.get('/cancellation-policies', canRead, (req, reply) =>
    adminCancellationController.list(req, reply),
  );
  // Static path before `/cancellation-policies/:id`. Read-only simulator (pricing:read).
  fastify.post('/cancellation-policies/evaluate', canRead, (req, reply) =>
    adminCancellationController.evaluate(req, reply),
  );
  fastify.get('/cancellation-policies/:id/versions', canRead, (req, reply) =>
    adminCancellationController.listVersions(req, reply),
  );
  fastify.get('/cancellation-policies/:id', canRead, (req, reply) =>
    adminCancellationController.getById(req, reply),
  );
  fastify.post('/cancellation-policies', canWrite, (req, reply) =>
    adminCancellationController.create(req, reply),
  );
  fastify.patch('/cancellation-policies/:id', canWrite, (req, reply) =>
    adminCancellationController.update(req, reply),
  );
  fastify.post('/cancellation-policies/:id/activate', canWrite, (req, reply) =>
    adminCancellationController.activate(req, reply),
  );
  fastify.post('/cancellation-policies/:id/deactivate', canWrite, (req, reply) =>
    adminCancellationController.deactivate(req, reply),
  );
  fastify.delete('/cancellation-policies/:id', canWrite, (req, reply) =>
    adminCancellationController.remove(req, reply),
  );

  // Surge Zones
  fastify.post('/surge-zones', {
    ...canWrite,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Create a new Surge Zone',
    },
    handler: adminSurgeController.createSurgeZone.bind(adminSurgeController),
  });

  fastify.get('/surge-zones', {
    ...canRead,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'List Surge Zones',
    },
    handler: adminSurgeController.listSurgeZones.bind(adminSurgeController),
  });

  fastify.get('/surge-zones/:id', {
    ...canRead,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Get Surge Zone by ID',
      params: uuidParams,
    },
    handler: adminSurgeController.getSurgeZone.bind(adminSurgeController),
  });

  fastify.patch('/surge-zones/:id', {
    ...canWrite,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Update Surge Zone',
      params: uuidParams,
    },
    handler: adminSurgeController.updateSurgeZone.bind(adminSurgeController),
  });

  fastify.delete('/surge-zones/:id', {
    ...canWrite,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Deactivate Surge Zone',
      params: uuidParams,
    },
    handler: adminSurgeController.deleteSurgeZone.bind(adminSurgeController),
  });

  // Surge Windows
  fastify.post('/surge-windows', {
    ...canWrite,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Create a new Surge Window',
    },
    handler: adminSurgeController.createSurgeWindow.bind(adminSurgeController),
  });

  fastify.get('/surge-windows', {
    ...canRead,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'List Surge Windows',
    },
    handler: adminSurgeController.listSurgeWindows.bind(adminSurgeController),
  });

  fastify.get('/surge-windows/:id/versions', {
    ...canRead,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'List revision history for a Surge Window',
      params: uuidParams,
    },
    handler: adminSurgeController.listSurgeWindowVersions.bind(adminSurgeController),
  });

  fastify.get('/surge-windows/:id', {
    ...canRead,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Get Surge Window by ID',
      params: uuidParams,
    },
    handler: adminSurgeController.getSurgeWindow.bind(adminSurgeController),
  });

  fastify.patch('/surge-windows/:id', {
    ...canWrite,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Update Surge Window',
      params: uuidParams,
    },
    handler: adminSurgeController.updateSurgeWindow.bind(adminSurgeController),
  });

  fastify.delete('/surge-windows/:id', {
    ...canWrite,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Deactivate Surge Window',
      params: uuidParams,
    },
    handler: adminSurgeController.deleteSurgeWindow.bind(adminSurgeController),
  });

  fastify.patch('/surge-settings/:cityCode', {
    ...canWrite,
    schema: {
      tags: ['Admin', 'Surge'],
      summary: 'Set the surge cap for a city',
    },
    handler: adminSurgeController.updateCitySurgeSettings.bind(adminSurgeController),
  });

  // Billing invoices
  fastify.get('/invoices', canRead, (req, reply) =>
    adminInvoiceController.listInvoices(req, reply),
  );
  fastify.get('/invoices/:id', canRead, (req, reply) =>
    adminInvoiceController.getInvoiceById(req, reply),
  );

  // Invoice templates
  fastify.get('/invoice-templates', canRead, (req, reply) =>
    adminInvoiceController.listTemplates(req, reply),
  );
  fastify.post('/invoice-templates', canWrite, (req, reply) =>
    adminInvoiceController.createTemplate(req, reply),
  );
  fastify.patch('/invoice-templates/:id', canWrite, (req, reply) =>
    adminInvoiceController.updateTemplate(req, reply),
  );
  fastify.delete('/invoice-templates/:id', canWrite, (req, reply) =>
    adminInvoiceController.deleteTemplate(req, reply),
  );
  fastify.post('/invoice-templates/:id/set-default', canWrite, (req, reply) =>
    adminInvoiceController.setDefaultTemplate(req, reply),
  );

  // Phase 4 (Rev 5 §3.1): Three Independent Operational Configurations (NEW_RIDES_ONLY · Per-Scope)
  fastify.get('/commission-configurations', canRead, (req, reply) =>
    adminPricingGovernanceController.listCommissionConfigs(req, reply),
  );
  fastify.post('/commission-configurations', canWrite, (req, reply) =>
    adminPricingGovernanceController.createCommissionConfig(req, reply),
  );
  fastify.post('/commission-configurations/:id/approve', canWrite, (req, reply) =>
    adminPricingGovernanceController.approveCommissionConfig(req, reply),
  );
  fastify.post(
    '/commission-configurations/:id/scopes/:scopeId/deactivate',
    canWrite,
    (req, reply) => adminPricingGovernanceController.deactivateCommissionScope(req, reply),
  );
  fastify.delete('/commission-configurations/:id', canWrite, (req, reply) =>
    adminPricingGovernanceController.deleteCommissionConfig(req, reply),
  );
  fastify.post('/commission-configurations/:id/activate', canWrite, (req, reply) =>
    adminPricingGovernanceController.activateCommissionConfig(req, reply),
  );

  fastify.get('/tax-configurations', canRead, (req, reply) =>
    adminPricingGovernanceController.listTaxConfigs(req, reply),
  );
  fastify.post('/tax-configurations', canWrite, (req, reply) =>
    adminPricingGovernanceController.createTaxConfig(req, reply),
  );
  fastify.post('/tax-configurations/:id/approve', canWrite, (req, reply) =>
    adminPricingGovernanceController.approveTaxConfig(req, reply),
  );

  fastify.get('/gst-recovery-configurations', canRead, (req, reply) =>
    adminPricingGovernanceController.listGstRecoveryConfigs(req, reply),
  );
  fastify.post('/gst-recovery-configurations', canWrite, (req, reply) =>
    adminPricingGovernanceController.createGstRecoveryConfig(req, reply),
  );
  fastify.post('/gst-recovery-configurations/:id/approve', canWrite, (req, reply) =>
    adminPricingGovernanceController.approveGstRecoveryConfig(req, reply),
  );

  // Phase 4 (Rev 5 §3.2): Multi-Entity & Multi-State Legal Jurisdiction
  fastify.get('/legal-entities', canRead, (req, reply) =>
    adminPricingGovernanceController.listLegalEntities(req, reply),
  );
  fastify.post('/legal-entities', canWrite, (req, reply) =>
    adminPricingGovernanceController.createLegalEntity(req, reply),
  );
  fastify.patch('/legal-entities/:id', canWrite, (req, reply) =>
    adminPricingGovernanceController.updateLegalEntity(req, reply),
  );
  fastify.post('/legal-entities/:id/gst-registrations', canWrite, (req, reply) =>
    adminPricingGovernanceController.createGstRegistration(req, reply),
  );
  fastify.get('/city-supply-registrations', canRead, (req, reply) =>
    adminPricingGovernanceController.listCitySupplyRegistrations(req, reply),
  );
  fastify.post('/city-supply-registrations', canWrite, (req, reply) =>
    adminPricingGovernanceController.createCitySupplyRegistration(req, reply),
  );

  // Phase 4 (Rev 5 §3.4 / R5-6): Settlement Failures Worklist & Atomic Recovery
  fastify.get('/settlement-failures', canRead, (req, reply) =>
    adminPricingGovernanceController.listSettlementFailures(req, reply),
  );
  fastify.post('/settlement-failures/:id/recover', canFinanceExecute, (req, reply) =>
    adminPricingGovernanceController.recoverSettlementFailure(req, reply),
  );
  fastify.post('/settlement-failures/:id/waive', canFinanceExecute, (req, reply) =>
    adminPricingGovernanceController.waiveSettlementFailure(req, reply),
  );

  // Phase 6 (M-09): Immutable Fiscal Documents, Gapless Series, Persisted Templates & Audited CSV Export
  fastify.post('/fiscal-documents/preview-sample-pdf', canRead, (req, reply) =>
    adminFiscalDocumentController.previewSamplePdf(req, reply),
  );
  fastify.get('/fiscal-documents/export.csv', canRead, (req, reply) =>
    adminFiscalDocumentController.exportCsv(req, reply),
  );
  fastify.get('/fiscal-documents', canRead, (req, reply) =>
    adminFiscalDocumentController.listDocuments(req, reply),
  );
  fastify.get('/fiscal-documents/:id', canRead, (req, reply) =>
    adminFiscalDocumentController.getDocumentById(req, reply),
  );
  fastify.post('/fiscal-documents/:id/download-url', canRead, (req, reply) =>
    adminFiscalDocumentController.createSignedDownloadUrl(req, reply),
  );
  fastify.get('/fiscal-documents/:id/pdf', canRead, (req, reply) =>
    adminFiscalDocumentController.streamPdf(req, reply),
  );
  fastify.post('/fiscal-documents/:id/void', canFinanceExecute, (req, reply) =>
    adminFiscalDocumentController.voidDocument(req, reply),
  );

  fastify.get('/document-series', canRead, (req, reply) =>
    adminFiscalDocumentController.listDocumentSeries(req, reply),
  );
  fastify.post('/document-series', canWrite, (req, reply) =>
    adminFiscalDocumentController.createDocumentSeries(req, reply),
  );
  fastify.post(
    '/document-series/:id/deactivate',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminFiscalDocumentController.deactivateDocumentSeries(req, reply),
  );
  fastify.delete(
    '/document-series/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminFiscalDocumentController.deleteDocumentSeries(req, reply),
  );

  fastify.get('/compliance-templates', canRead, (req, reply) =>
    adminFiscalDocumentController.listComplianceTemplates(req, reply),
  );
  fastify.post('/compliance-templates', canWrite, (req, reply) =>
    adminFiscalDocumentController.createComplianceTemplate(req, reply),
  );
  fastify.post('/compliance-templates/:id/approve-preview', canWrite, (req, reply) =>
    adminFiscalDocumentController.approveComplianceTemplatePreview(req, reply),
  );
  fastify.post('/compliance-templates/:id/activate', canWrite, (req, reply) =>
    adminFiscalDocumentController.activateComplianceTemplate(req, reply),
  );
  fastify.post(
    '/compliance-templates/:id/deactivate',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminFiscalDocumentController.deactivateComplianceTemplate(req, reply),
  );
  fastify.delete(
    '/compliance-templates/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminFiscalDocumentController.deleteComplianceTemplate(req, reply),
  );

  // Phase 2 (Rentals): Hourly + Km packages & per-vehicle rental fare cards
  fastify.get('/rentals/packages', canRead, (req, reply) =>
    adminRentalController.listPackages(req, reply),
  );
  fastify.post('/rentals/packages', canWrite, (req, reply) =>
    adminRentalController.createPackage(req, reply),
  );
  fastify.patch(
    '/rentals/packages/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminRentalController.updatePackage(req, reply),
  );
  fastify.delete(
    '/rentals/packages/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminRentalController.deletePackage(req, reply),
  );

  fastify.get('/rentals/fares', canRead, (req, reply) =>
    adminRentalController.listFares(req, reply),
  );
  fastify.post('/rentals/fares', canWrite, (req, reply) =>
    adminRentalController.createFare(req, reply),
  );
  fastify.patch(
    '/rentals/fares/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminRentalController.updateFare(req, reply),
  );
  fastify.delete(
    '/rentals/fares/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminRentalController.deleteFare(req, reply),
  );

  // Phase 3 (Outstation): Intercity rate plans
  fastify.get('/outstation/plans', canRead, (req, reply) =>
    adminOutstationController.listPlans(req, reply),
  );
  fastify.post('/outstation/plans', canWrite, (req, reply) =>
    adminOutstationController.createPlan(req, reply),
  );
  fastify.patch(
    '/outstation/plans/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminOutstationController.updatePlan(req, reply),
  );
  fastify.delete(
    '/outstation/plans/:id',
    { ...canWrite, schema: { params: uuidParams } },
    (req, reply) => adminOutstationController.deletePlan(req, reply),
  );
}

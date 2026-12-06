import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import {
  PricingGovernanceError,
  FiscalDocumentService,
} from '../../../src/modules/pricing/index.js';
import { AdminFiscalDocumentService } from '../../../src/modules/admin/pricing-management/fiscal/fiscal.service.js';
import { adminSurgeRoutes } from '../../../src/modules/admin/pricing-management/pricing-management.routes.js';
import { container } from '../../../src/core/di.js';
import type { DatabaseService } from '@core/database';

interface MockSeries {
  id: string;
  gstRegistrationId: string;
  documentType: string;
  financialYear: string;
  prefix: string;
  lastSequence: bigint;
  isActive: boolean;
  createdBy: string;
  createdAt: Date;
  gstRegistration: {
    gstin: string;
    stateCode: string;
    stateName: string;
    legalEntity: { legalEntityName: string };
  };
}

interface MockTemplate {
  id: string;
  familyId: string;
  version: number;
  documentType: string;
  name: string;
  fileName: string;
  mimeType: string;
  content: string;
  versionNote: string | null;
  effectiveFrom: Date;
  previewApproved: boolean;
  previewApprovedBy: string | null;
  previewApprovedAt: Date | null;
  isActive: boolean;
  createdBy: string;
  createdAt: Date;
}

interface MockFiscalDoc {
  id: string;
  documentNumber: string;
  seriesId: string;
  sequenceNumber: bigint;
  documentType: string;
  status: string;
  rideId: string | null;
  recipientUserId: string | null;
  recipientType: string;
  recipientName: string;
  legalEntityId: string;
  gstRegistrationId: string;
  supplierLegalName: string;
  supplierGstin: string;
  supplierStateCode: string;
  placeOfSupplyStateCode: string;
  isInterState: boolean;
  sacCode: string | null;
  currency: string;
  taxableValue: string;
  nonTaxableValue: string;
  cgstRatePct: string;
  sgstRatePct: string;
  igstRatePct: string;
  cgstAmount: string;
  sgstAmount: string;
  igstAmount: string;
  totalTaxAmount: string;
  totalAmount: string;
  lineItemsJson: unknown[];
  snapshotRefsJson: Record<string, unknown>;
  templateId: string | null;
  contentSha256: string;
  issuedAt: Date;
  voidedAt: Date | null;
  voidReason: string | null;
  voidedBy: string | null;
}

const actor = {
  actorId: '00000000-0000-0000-0000-000000000001',
  ipAddress: '127.0.0.1',
  userAgent: 'unit-test',
};

describe('AdminFiscalDocumentService workflows & RBAC (PRC-02, PRC-03, PRC-04)', () => {
  let seriesStore: Map<string, MockSeries>;
  let templateStore: Map<string, MockTemplate>;
  let docStore: Map<string, MockFiscalDoc>;
  let auditLogs: Array<{ action: string; entityType: string; entityId?: string; summary: string }>;
  let service: AdminFiscalDocumentService;

  beforeEach(() => {
    seriesStore = new Map();
    templateStore = new Map();
    docStore = new Map();
    auditLogs = [];

    const tx = {
      $executeRaw: async () => 1,
      adminActivityLog: {
        create: async ({
          data,
        }: {
          data: { action: string; entityType: string; entityId?: string; summary: string };
        }) => {
          auditLogs.push(data);
          return data;
        },
      },
      documentSeries: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          const row = seriesStore.get(where.id);
          return row ? { ...row } : null;
        },
        update: async ({ where, data }: { where: { id: string }; data: { isActive: boolean } }) => {
          const row = seriesStore.get(where.id)!;
          row.isActive = data.isActive;
          return { ...row };
        },
        delete: async ({ where }: { where: { id: string } }) => {
          const row = seriesStore.get(where.id)!;
          seriesStore.delete(where.id);
          return row;
        },
      },
      complianceTemplate: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          templateStore.get(where.id) ?? null,
        update: async ({ where, data }: { where: { id: string }; data: Partial<MockTemplate> }) => {
          const row = templateStore.get(where.id)!;
          Object.assign(row, data);
          return row;
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { documentType: string; isActive: boolean; NOT: { id: string } };
          data: Partial<MockTemplate>;
        }) => {
          for (const row of templateStore.values()) {
            if (
              row.documentType === where.documentType &&
              row.isActive === where.isActive &&
              row.id !== where.NOT.id
            ) {
              Object.assign(row, data);
            }
          }
          return { count: 1 };
        },
        delete: async ({ where }: { where: { id: string } }) => {
          const row = templateStore.get(where.id)!;
          templateStore.delete(where.id);
          return row;
        },
      },
      fiscalDocument: {
        findUnique: async ({ where }: { where: { id: string } }) => docStore.get(where.id) ?? null,
        update: async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<MockFiscalDoc>;
        }) => {
          const row = docStore.get(where.id)!;
          Object.assign(row, data);
          return row;
        },
        count: async ({
          where,
        }: {
          where: { seriesId?: string; templateId?: string };
        }): Promise<number> => {
          let total = 0;
          for (const doc of docStore.values()) {
            if (where.seriesId && doc.seriesId === where.seriesId) total++;
            if (where.templateId && doc.templateId === where.templateId) total++;
          }
          return total;
        },
      },
    };

    const dbMock = {
      client: tx,
      transactionManager: {
        execute: async <T>(fn: (t: typeof tx) => Promise<T>): Promise<T> => fn(tx),
      },
    } as unknown as DatabaseService;

    const fiscalDomain = new FiscalDocumentService(dbMock, {
      isOn: async () => true,
      isEnabledReadOnly: async () => true,
    });
    service = new AdminFiscalDocumentService(dbMock, fiscalDomain);
  });

  function seedSeries(id: string, opts?: Partial<MockSeries>): MockSeries {
    const row: MockSeries = {
      id,
      gstRegistrationId: 'reg-1',
      documentType: 'PASSENGER_TAX_INVOICE',
      financialYear: '2026-27',
      prefix: 'ZRT-JK-INV-2627-',
      lastSequence: 0n,
      isActive: true,
      createdBy: actor.actorId,
      createdAt: new Date(),
      gstRegistration: {
        gstin: '01AAACZ1234A1Z5',
        stateCode: '01',
        stateName: 'Jammu and Kashmir',
        legalEntity: { legalEntityName: 'Zaroorat Mobility Pvt Ltd' },
      },
      ...opts,
    };
    seriesStore.set(id, row);
    return row;
  }

  function seedTemplate(id: string, opts?: Partial<MockTemplate>): MockTemplate {
    const row: MockTemplate = {
      id,
      familyId: 'fam-1',
      version: 1,
      documentType: 'PASSENGER_TAX_INVOICE',
      name: 'Standard Tax Invoice',
      fileName: 'invoice.html',
      mimeType: 'text/html',
      content: '<h1>{{invoice_number}}</h1>',
      versionNote: null,
      effectiveFrom: new Date(),
      previewApproved: false,
      previewApprovedBy: null,
      previewApprovedAt: null,
      isActive: false,
      createdBy: actor.actorId,
      createdAt: new Date(),
      ...opts,
    };
    templateStore.set(id, row);
    return row;
  }

  function seedDoc(id: string, opts?: Partial<MockFiscalDoc>): MockFiscalDoc {
    const row: MockFiscalDoc = {
      id,
      documentNumber: 'ZRT-JK-INV-2627-000001',
      seriesId: 'ser-1',
      sequenceNumber: 1n,
      documentType: 'PASSENGER_TAX_INVOICE',
      status: 'ISSUED',
      rideId: 'ride-1',
      recipientUserId: 'user-1',
      recipientType: 'RIDER',
      recipientName: 'Test Rider',
      legalEntityId: 'le-1',
      gstRegistrationId: 'reg-1',
      supplierLegalName: 'Zaroorat Mobility Pvt Ltd',
      supplierGstin: '01AAACZ1234A1Z5',
      supplierStateCode: '01',
      placeOfSupplyStateCode: '01',
      isInterState: false,
      sacCode: '996411',
      currency: 'INR',
      taxableValue: '100',
      nonTaxableValue: '0',
      cgstRatePct: '2.5',
      sgstRatePct: '2.5',
      igstRatePct: '0',
      cgstAmount: '2.5',
      sgstAmount: '2.5',
      igstAmount: '0',
      totalTaxAmount: '5',
      totalAmount: '105',
      lineItemsJson: [],
      snapshotRefsJson: {},
      templateId: null,
      contentSha256: 'abc123',
      issuedAt: new Date(),
      voidedAt: null,
      voidReason: null,
      voidedBy: null,
      ...opts,
    };
    docStore.set(id, row);
    return row;
  }

  it('PRC-02: blocks activation before preview approval, supports approval -> activation -> deactivation, and handles concurrent approvals idempotently', async () => {
    seedTemplate('tpl-1', { previewApproved: false, isActive: false });
    seedTemplate('tpl-old', { previewApproved: true, isActive: true, version: 0 });

    await assert.rejects(
      () => service.activateComplianceTemplate('tpl-1', actor),
      (err: unknown) =>
        err instanceof PricingGovernanceError &&
        err.code === 'TEMPLATE_PREVIEW_NOT_APPROVED' &&
        err.statusCode === 409,
    );

    const [a1, a2] = await Promise.all([
      service.approveComplianceTemplatePreview('tpl-1', actor),
      service.approveComplianceTemplatePreview('tpl-1', actor),
    ]);
    assert.equal(a1.previewApproved, true);
    assert.equal(a2.previewApproved, true);
    assert.equal(
      auditLogs.filter((l) => l.action === 'APPROVE' && l.entityType === 'compliance_template')
        .length,
      1,
    );

    const activated = await service.activateComplianceTemplate('tpl-1', actor);
    assert.equal(activated.isActive, true);
    assert.equal(templateStore.get('tpl-old')?.isActive, false);

    const deactivated = await service.deactivateComplianceTemplate('tpl-1', actor);
    assert.equal(deactivated.isActive, false);
    assert.ok(
      auditLogs.some((l) => l.action === 'UPDATE' && l.summary.includes('Deactivated compliance')),
    );
  });

  it('PRC-02: voids issued fiscal document once and prevents duplicate void under concurrency', async () => {
    seedDoc('doc-1', { status: 'ISSUED' });

    const voided = await service.voidDocument(
      'doc-1',
      { reason: 'Corrected trip billing adjustment' },
      actor,
    );
    assert.equal(voided.status, 'VOIDED');
    assert.equal(voided.voidReason, 'Corrected trip billing adjustment');

    await assert.rejects(
      () => service.voidDocument('doc-1', { reason: 'Retry void attempt' }, actor),
      (err: unknown) =>
        err instanceof PricingGovernanceError &&
        err.code === 'FISCAL_DOCUMENT_ALREADY_VOIDED' &&
        err.statusCode === 409,
    );
  });

  it('PRC-03: deletes unused document series cleanly, blocks used series deletion with 409, and retires used series safely', async () => {
    seedSeries('ser-unused', { lastSequence: 0n });
    const delResult = await service.deleteDocumentSeries('ser-unused', actor);
    assert.deepEqual(delResult, { id: 'ser-unused', deleted: true });
    assert.equal(seriesStore.has('ser-unused'), false);
    assert.ok(auditLogs.some((l) => l.action === 'DELETE' && l.entityType === 'document_series'));

    seedSeries('ser-used', { lastSequence: 2n, isActive: true });
    seedDoc('doc-linked', { seriesId: 'ser-used' });

    await assert.rejects(
      () => service.deleteDocumentSeries('ser-used', actor),
      (err: unknown) =>
        err instanceof PricingGovernanceError &&
        err.code === 'DOCUMENT_SERIES_IN_USE' &&
        err.statusCode === 409,
    );
    assert.equal(seriesStore.has('ser-used'), true);

    const retired = await service.deactivateDocumentSeries('ser-used', actor);
    assert.equal(retired.isActive, false);
    assert.equal(retired.lastSequence, 2);
    assert.ok(docStore.has('doc-linked'));
    assert.ok(
      auditLogs.some(
        (l) =>
          l.action === 'UPDATE' &&
          l.entityType === 'document_series' &&
          l.summary.includes('Retired/deactivated'),
      ),
    );
  });

  it('PRC-04: protects active or document-linked compliance templates from unsafe delete and deletes unused inactive templates', async () => {
    seedTemplate('tpl-active', { previewApproved: true, isActive: true });
    await assert.rejects(
      () => service.deleteComplianceTemplate('tpl-active', actor),
      (err: unknown) =>
        err instanceof PricingGovernanceError &&
        err.code === 'COMPLIANCE_TEMPLATE_ACTIVE' &&
        err.statusCode === 409,
    );

    seedTemplate('tpl-used', { previewApproved: true, isActive: false });
    seedDoc('doc-tpl', { templateId: 'tpl-used' });
    await assert.rejects(
      () => service.deleteComplianceTemplate('tpl-used', actor),
      (err: unknown) =>
        err instanceof PricingGovernanceError &&
        err.code === 'COMPLIANCE_TEMPLATE_IN_USE' &&
        err.statusCode === 409,
    );

    seedTemplate('tpl-unused', { previewApproved: false, isActive: false });
    const deleted = await service.deleteComplianceTemplate('tpl-unused', actor);
    assert.deepEqual(deleted, { id: 'tpl-unused', deleted: true });
    assert.equal(templateStore.has('tpl-unused'), false);
    assert.ok(
      auditLogs.some((l) => l.action === 'DELETE' && l.entityType === 'compliance_template'),
    );
  });

  it('PRC-03 & PRC-04: enforces pricing:write and finance:execute RBAC on routes', async () => {
    const app = Fastify();
    const recordedPerms: Array<{ method: string; url: string; perms: string[] }> = [];
    let currentPerms: string[] = [];

    app.decorate('authorize', ((opts?: { permissions?: string[] }) => {
      return async (
        req: { method: string; routeOptions?: { url?: string } },
        reply: { status: (c: number) => { send: (b: unknown) => void } },
      ) => {
        const required = opts?.permissions ?? [];
        recordedPerms.push({
          method: req.method,
          url: req.routeOptions?.url ?? '',
          perms: required,
        });
        if (!required.every((p) => currentPerms.includes(p))) {
          reply.status(403).send({ error: { code: 'FORBIDDEN' } });
          return reply;
        }
      };
    }) as never);

    const stubController = new Proxy(
      {},
      {
        get: () => async (_req: unknown, reply: { send: (b: unknown) => void }) => {
          reply.send({ ok: true });
        },
      },
    );

    const resolveSpy = container.resolve;
    (container as unknown as { resolve: (name: string) => unknown }).resolve = (name: string) => {
      if (name === 'adminFiscalDocumentController') {
        return {
          listDocuments: async (_r: unknown, rep: { send: (b: unknown) => void }) => rep.send({}),
          getDocumentById: async (_r: unknown, rep: { send: (b: unknown) => void }) => rep.send({}),
          createSignedDownloadUrl: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({}),
          streamPdf: async (_r: unknown, rep: { send: (b: unknown) => void }) => rep.send({}),
          previewSamplePdf: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({}),
          exportCsv: async (_r: unknown, rep: { send: (b: unknown) => void }) => rep.send({}),
          voidDocument: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({ ok: true }),
          listDocumentSeries: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({}),
          createDocumentSeries: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({}),
          deactivateDocumentSeries: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({ ok: true }),
          deleteDocumentSeries: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({ ok: true }),
          listComplianceTemplates: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({}),
          createComplianceTemplate: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({}),
          approveComplianceTemplatePreview: async (
            _r: unknown,
            rep: { send: (b: unknown) => void },
          ) => rep.send({ ok: true }),
          activateComplianceTemplate: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({ ok: true }),
          deactivateComplianceTemplate: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({ ok: true }),
          deleteComplianceTemplate: async (_r: unknown, rep: { send: (b: unknown) => void }) =>
            rep.send({ ok: true }),
        };
      }
      return stubController;
    };

    try {
      await app.register(adminSurgeRoutes);
      const id = '11111111-1111-4111-8111-111111111111';

      currentPerms = ['pricing:read'];
      for (const req of [
        { method: 'DELETE' as const, url: `/document-series/${id}` },
        { method: 'POST' as const, url: `/document-series/${id}/deactivate` },
        { method: 'DELETE' as const, url: `/compliance-templates/${id}` },
        { method: 'POST' as const, url: `/compliance-templates/${id}/deactivate` },
        { method: 'POST' as const, url: `/fiscal-documents/${id}/void` },
      ]) {
        const res = await app.inject(req);
        assert.equal(res.statusCode, 403, `${req.method} ${req.url} must reject read-only admin`);
      }

      currentPerms = ['pricing:write'];
      const delSeriesOk = await app.inject({ method: 'DELETE', url: `/document-series/${id}` });
      assert.equal(delSeriesOk.statusCode, 200);
      const delTplOk = await app.inject({ method: 'DELETE', url: `/compliance-templates/${id}` });
      assert.equal(delTplOk.statusCode, 200);
      const voidForbiddenWithoutFinance = await app.inject({
        method: 'POST',
        url: `/fiscal-documents/${id}/void`,
      });
      assert.equal(voidForbiddenWithoutFinance.statusCode, 403);
    } finally {
      (container as unknown as { resolve: typeof resolveSpy }).resolve = resolveSpy;
      await app.close();
    }
  });
});

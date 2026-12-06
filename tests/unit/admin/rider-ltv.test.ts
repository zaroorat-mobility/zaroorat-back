import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateCustomerRideLtv,
  emptyCustomerLtv,
  normalizeCustomerLtvRow,
  resolveCustomerLtvDateBounds,
} from '../../../src/modules/admin/rider-management/rider-ltv.calculator.js';
import {
  listDeletionRequestsQuerySchema,
  listRidersQuerySchema,
  riderDetailQuerySchema,
  riderOverviewQuerySchema,
} from '../../../src/modules/admin/rider-management/rider.schemas.js';

describe('CUST-01: Customer LTV calculator, date bounds, and schemas', () => {
  it('computes totalGmv, commission, and separated gst matching dashboard financial rules', () => {
    const ltv = aggregateCustomerRideLtv([
      {
        // Normal commission ride with TAX_PAYABLE ledger entry (ignores duplicate fare.taxAmount)
        totalFare: 500,
        taxAmount: 25,
        ledgerEntries: [
          { account: 'PLATFORM_COMMISSION', direction: 'CREDIT', amount: 50 },
          { account: 'TAX_PAYABLE', direction: 'CREDIT', amount: 25 },
          { account: 'PLATFORM_FEE', direction: 'CREDIT', amount: 10 },
        ],
      },
      {
        // Ride with unposted GST in ride_fares.tax_amount and a commission adjustment debit
        totalFare: 300,
        taxAmount: 15,
        ledgerEntries: [
          { account: 'PLATFORM_COMMISSION', direction: 'CREDIT', amount: 40 },
          { account: 'PLATFORM_COMMISSION', direction: 'DEBIT', amount: 5 },
        ],
      },
      {
        // Grandfathered subscription ride: customer still paid fare directly (GMV), 0 commission & 0 GST
        totalFare: 200,
        taxAmount: 0,
        ledgerEntries: [],
      },
    ]);

    assert.equal(ltv.totalGmv, 1000);
    assert.equal(ltv.commission, 85);
    assert.equal(ltv.gst, 40);
    assert.equal(ltv.completedRides, 3);
    assert.equal(ltv.currency, 'INR');
    assert.equal(ltv.reportingTimeZone, 'Asia/Kolkata');
  });

  it('returns zero totals when customer has no completed rides or missing SQL row', () => {
    assert.deepEqual(aggregateCustomerRideLtv([]), {
      totalGmv: 0,
      commission: 0,
      gst: 0,
      completedRides: 0,
      currency: 'INR',
      reportingTimeZone: 'Asia/Kolkata',
    });
    assert.deepEqual(
      normalizeCustomerLtvRow(undefined, { startDate: '2026-10-01', endDate: '2026-10-31' }),
      emptyCustomerLtv({ startDate: '2026-10-01', endDate: '2026-10-31' }),
    );
  });

  it('resolves Asia/Kolkata date bounds for full, single-day, open-ended, and empty ranges', () => {
    const empty = resolveCustomerLtvDateBounds({});
    assert.equal(empty.start, undefined);
    assert.equal(empty.endExclusive, undefined);

    const full = resolveCustomerLtvDateBounds({
      startDate: '2026-11-01',
      endDate: '2026-11-10',
    });
    assert.equal(full.start?.toISOString(), new Date('2026-11-01T00:00:00+05:30').toISOString());
    assert.equal(
      full.endExclusive?.toISOString(),
      new Date('2026-11-11T00:00:00+05:30').toISOString(),
    );

    const onlyStart = resolveCustomerLtvDateBounds({ startDate: '2026-11-05' });
    assert.equal(
      onlyStart.start?.toISOString(),
      new Date('2026-11-05T00:00:00+05:30').toISOString(),
    );
    assert.equal(onlyStart.endExclusive, undefined);

    const onlyEnd = resolveCustomerLtvDateBounds({ endDate: '2026-11-05' });
    assert.equal(onlyEnd.start, undefined);
    assert.equal(
      onlyEnd.endExclusive?.toISOString(),
      new Date('2026-11-06T00:00:00+05:30').toISOString(),
    );
  });

  it('validates rider list and detail date query schemas cleanly', () => {
    const okDetail = riderDetailQuerySchema.parse({
      startDate: '2026-10-01',
      endDate: '2026-10-31',
    });
    assert.equal(okDetail.startDate, '2026-10-01');
    assert.equal(okDetail.endDate, '2026-10-31');

    assert.throws(
      () =>
        riderDetailQuerySchema.parse({
          startDate: '2026-10-15',
          endDate: '2026-10-01',
        }),
      /startDate must not be after endDate/,
    );

    assert.throws(() => listRidersQuerySchema.parse({ startDate: '10-01-2026' }), /YYYY-MM-DD/);

    assert.throws(
      () =>
        listRidersQuerySchema.parse({
          joinedFrom: '2026-11-20',
          joinedTo: '2026-11-01',
        }),
      /joinedFrom must not be after joinedTo/,
    );
  });

  it('validates overview date range and deletion-requests query schemas cleanly', () => {
    const overviewOk = riderOverviewQuerySchema.parse({
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
    assert.equal(overviewOk.startDate, '2026-11-01');
    assert.equal(overviewOk.endDate, '2026-11-30');

    assert.throws(
      () =>
        riderOverviewQuerySchema.parse({
          startDate: '2026-11-25',
          endDate: '2026-11-01',
        }),
      /startDate must not be after endDate/,
    );

    const deletionOk = listDeletionRequestsQuerySchema.parse({
      page: '2',
      limit: '25',
      search: 'Aamina',
      status: 'ERASED',
    });
    assert.equal(deletionOk.page, 2);
    assert.equal(deletionOk.limit, 25);
    assert.equal(deletionOk.search, 'Aamina');
    assert.equal(deletionOk.status, 'ERASED');

    assert.throws(
      () => listDeletionRequestsQuerySchema.parse({ status: 'UNKNOWN' }),
      /Invalid enum value|Invalid option/,
    );

    const withActivity = listRidersQuerySchema.parse({ activity: 'with_trips' });
    assert.equal(withActivity.activity, 'with_trips');
    assert.throws(
      () => listRidersQuerySchema.parse({ activity: 'fake_activity' }),
      /Invalid enum value|Invalid option/,
    );
  });
});

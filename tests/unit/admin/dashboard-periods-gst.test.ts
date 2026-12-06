import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  istDateKey,
  resolvePeriodWindows,
} from '../../../src/modules/admin/dashboard/dashboard.periods.js';
import {
  calculateFinancials,
  calculatePercentageChange,
} from '../../../src/modules/admin/dashboard/financial.calculator.js';

describe('DASH-03 / DASH-04 / DASH-07: Period Windows & Commission + GST Calculator', () => {
  it('resolves default IST day boundaries when no range is passed', () => {
    const now = new Date('2026-11-15T06:00:00.000Z'); // 11:30 AM IST on 2026-11-15
    const w = resolvePeriodWindows(now);
    assert.equal(w.isCustomRange, false);
    assert.equal(w.daysCount, 1);
    assert.equal(istDateKey(w.currentStart), '2026-11-15');
    assert.equal(w.currentEnd.getTime(), now.getTime());
    assert.equal(w.previousEnd.getTime() < w.currentStart.getTime(), true);
  });

  it('builds a symmetric multi-day comparison window when custom IST dates are selected', () => {
    const now = new Date('2026-11-15T10:00:00.000Z');
    const w = resolvePeriodWindows(now, '2026-11-05', '2026-11-10');
    assert.equal(w.isCustomRange, true);
    assert.equal(w.daysCount, 6);
    assert.equal(w.previousEnd.getTime(), w.currentStart.getTime());
    assert.equal(
      w.currentEnd.getTime() - w.currentStart.getTime(),
      w.previousEnd.getTime() - w.previousStart.getTime(),
    );
  });

  it('excludes subscriptions and platform fees and adds separated GST to commission total', () => {
    const current = calculateFinancials({
      grossRideValue: 1000,
      rideCommission: 180,
      gstAmount: 32.4,
    });
    const previous = calculateFinancials({
      grossRideValue: 800,
      rideCommission: 150,
      gstAmount: 27,
    });

    assert.equal(current.rideCommission, 180);
    assert.equal(current.gstAmount, 32.4);
    assert.equal(current.commissionWithGst, 212.4);
    assert.equal(current.platformRevenue, 212.4);
    assert.equal(current.driverRideCollections, 820);
    assert.equal(calculatePercentageChange(current.platformRevenue, previous.platformRevenue), 20);
    assert.equal('subscriptionRevenue' in current, false);
    assert.equal('platformFees' in current, false);
  });
});

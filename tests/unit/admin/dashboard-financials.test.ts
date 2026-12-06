import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateFinancials,
  calculatePercentageChange,
} from '../../../src/modules/admin/dashboard/financial.calculator.js';
import {
  formatIstDate,
  formatIstWeekday,
} from '../../../src/modules/admin/dashboard/dashboard.service.js';

describe('Operations Dashboard Financial Formulas (Unit Tests)', () => {
  it('1. Canonical Example: Gross ₹100k, Commission ₹10k, GST ₹1,800', () => {
    const result = calculateFinancials({
      grossRideValue: 100000,
      rideCommission: 10000,
      gstAmount: 1800,
    });

    assert.equal(
      result.platformRevenue,
      11800,
      'Platform Revenue must be Commission (₹10k) + GST (₹1,800) = ₹11,800',
    );
    assert.equal(result.commissionWithGst, 11800);
    assert.equal(result.rideCommission, 10000);
    assert.equal(result.gstAmount, 1800);
    assert.equal(
      result.driverRideCollections,
      90000,
      'Driver Ride Collections must be Gross (₹100k) - Commission (₹10k) = ₹90,000',
    );
    assert.equal(result.grossRideValue, 100000);
    assert.equal(result.rideDeductions, 10000);
  });

  it('2. Zero Rides: No rides completed yields zero revenue and zero collections', () => {
    const result = calculateFinancials({
      grossRideValue: 0,
      rideCommission: 0,
      gstAmount: 0,
    });

    assert.equal(result.platformRevenue, 0);
    assert.equal(result.grossRideValue, 0);
    assert.equal(result.driverRideCollections, 0);
    assert.equal(result.rideDeductions, 0);
  });

  it('3. Commission Only (Zero GST): Calculates commission and driver collections cleanly', () => {
    const result = calculateFinancials({
      grossRideValue: 50000,
      rideCommission: 5000,
      gstAmount: 0,
    });

    assert.equal(result.platformRevenue, 5000);
    assert.equal(result.gstAmount, 0);
    assert.equal(result.driverRideCollections, 45000);
    assert.equal(result.grossRideValue, 50000);
  });

  it('4. Multiple Ledger Entries: Aggregates commission, GST, and completed trip fares', () => {
    const commissions = [200, 150, 350].reduce((a, b) => a + b, 0);
    const gstTotal = [90, 60, 175].reduce((a, b) => a + b, 0);
    const fares = [1800, 1200, 3500].reduce((a, b) => a + b, 0);

    const result = calculateFinancials({
      grossRideValue: fares, // 6500
      rideCommission: commissions, // 700
      gstAmount: gstTotal, // 325
    });

    assert.equal(
      result.platformRevenue,
      700 + 325,
      'Platform revenue = Commission (700) + GST (325)',
    );
    assert.equal(result.rideDeductions, 700, 'Ride deductions = Commission (700)');
    assert.equal(result.driverRideCollections, 6500 - 700, 'Driver ride collections = 5800');
  });

  it('6. Timezone Boundary: Evaluates Asia/Kolkata date cutoffs correctly around midnight', () => {
    // 11:59 PM IST on 2026-09-26 is 18:29 UTC on 2026-09-26
    const lateNightIst = new Date('2026-09-26T18:29:00.000Z');
    // 12:01 AM IST on 2026-09-27 is 18:31 UTC on 2026-09-26
    const earlyMorningIst = new Date('2026-09-26T18:31:00.000Z');

    assert.equal(formatIstDate(lateNightIst), '2026-09-26', '11:59 PM IST belongs to 2026-09-26');
    assert.equal(
      formatIstDate(earlyMorningIst),
      '2026-09-27',
      '12:01 AM IST belongs to 2026-09-27',
    );
    assert.equal(formatIstWeekday(lateNightIst), 'Sat');
    assert.equal(formatIstWeekday(earlyMorningIst), 'Sun');
  });

  it('7. Percentage Change: Accurately calculates positive, negative, and zero comparisons', () => {
    // Standard growth: 2841 vs 2401 -> +18.3%
    assert.equal(calculatePercentageChange(2841, 2401), 18.3);

    // Standard decrease: 32 vs 42 -> -23.8%
    assert.equal(calculatePercentageChange(32, 42), -23.8);

    // No change
    assert.equal(calculatePercentageChange(100, 100), 0);

    // Zero previous: no baseline, so no percentage (never an invented +100 %)
    assert.equal(calculatePercentageChange(50, 0), null);

    // Zero both: still no baseline
    assert.equal(calculatePercentageChange(0, 0), null);
  });
});

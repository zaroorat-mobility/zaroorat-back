import { REPORTING_TIME_ZONE, resolvePeriodWindows } from '../dashboard/dashboard.periods.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CustomerLtvDateRange {
  startDate?: string | undefined;
  endDate?: string | undefined;
}

export interface CustomerLtvDto {
  totalGmv: number;
  commission: number;
  gst: number;
  completedRides: number;
  currency: 'INR';
  reportingTimeZone: typeof REPORTING_TIME_ZONE;
  startDate?: string;
  endDate?: string;
}

export interface CustomerLtvRawRow {
  customer_id: string;
  completed_rides: number | bigint;
  total_gmv: unknown;
  commission: unknown;
  gst: unknown;
}

export interface CustomerLtvBounds {
  start?: Date;
  endExclusive?: Date;
}

const round2 = (value: number): number => Math.round((Number(value) || 0) * 100) / 100;

/**
 * Resolves inclusive IST calendar date bounds (`YYYY-MM-DD`) into `[start, endExclusive)`.
 * When both `startDate` and `endDate` are provided, boundaries match `resolvePeriodWindows`.
 * Supports open-ended single-bound filters (only `startDate` or only `endDate`).
 */
export function resolveCustomerLtvDateBounds(range?: CustomerLtvDateRange): CustomerLtvBounds {
  const startDate = range?.startDate;
  const endDate = range?.endDate;

  if (!startDate && !endDate) {
    return {};
  }

  if (startDate && endDate) {
    const windows = resolvePeriodWindows(new Date(), startDate, endDate);
    return {
      start: windows.currentStart,
      endExclusive: windows.bucketEnd,
    };
  }

  if (startDate) {
    return {
      start: new Date(`${startDate}T00:00:00+05:30`),
    };
  }

  const endMidnight = new Date(`${endDate}T00:00:00+05:30`);
  return {
    endExclusive: new Date(endMidnight.getTime() + DAY_MS),
  };
}

export function emptyCustomerLtv(range?: CustomerLtvDateRange): CustomerLtvDto {
  return {
    totalGmv: 0,
    commission: 0,
    gst: 0,
    completedRides: 0,
    currency: 'INR',
    reportingTimeZone: REPORTING_TIME_ZONE,
    ...(range?.startDate ? { startDate: range.startDate } : {}),
    ...(range?.endDate ? { endDate: range.endDate } : {}),
  };
}

export function normalizeCustomerLtvRow(
  row: CustomerLtvRawRow | undefined,
  range?: CustomerLtvDateRange,
): CustomerLtvDto {
  if (!row) return emptyCustomerLtv(range);
  return {
    totalGmv: round2(Number(row.total_gmv ?? 0)),
    commission: round2(Number(row.commission ?? 0)),
    gst: round2(Number(row.gst ?? 0)),
    completedRides: Number(row.completed_rides ?? 0),
    currency: 'INR',
    reportingTimeZone: REPORTING_TIME_ZONE,
    ...(range?.startDate ? { startDate: range.startDate } : {}),
    ...(range?.endDate ? { endDate: range.endDate } : {}),
  };
}

/**
 * Pure aggregator for unit verification of Zaroorat's per-ride customer financials.
 * Mirrors the SQL aggregation used by `AdminRiderService.computeCustomerLtvMap` and `AdminDashboardService`:
 * - `totalGmv`: `ride_fares.total_fare` (gross trip value paid directly to drivers)
 * - `commission`: signed net `PLATFORM_COMMISSION` ledger entries for the ride (`CREDIT - DEBIT`)
 * - `gst`: signed net `TAX_PAYABLE` ledger entries if posted, otherwise `ride_fares.tax_amount`
 */
export function aggregateCustomerRideLtv(
  rides: Array<{
    totalFare: number;
    taxAmount?: number | null;
    ledgerEntries?: Array<{ account: string; direction: 'CREDIT' | 'DEBIT'; amount: number }>;
  }>,
  range?: CustomerLtvDateRange,
): CustomerLtvDto {
  let totalGmv = 0;
  let commission = 0;
  let gst = 0;

  for (const ride of rides) {
    totalGmv += Number(ride.totalFare) || 0;
    const entries = ride.ledgerEntries ?? [];
    let hasTaxLedger = false;

    for (const entry of entries) {
      const signed = (entry.direction === 'CREDIT' ? 1 : -1) * (Number(entry.amount) || 0);
      if (entry.account === 'PLATFORM_COMMISSION') {
        commission += signed;
      } else if (entry.account === 'TAX_PAYABLE') {
        hasTaxLedger = true;
        gst += signed;
      }
    }

    if (!hasTaxLedger) {
      gst += Number(ride.taxAmount ?? 0) || 0;
    }
  }

  return {
    totalGmv: round2(totalGmv),
    commission: round2(commission),
    gst: round2(gst),
    completedRides: rides.length,
    currency: 'INR',
    reportingTimeZone: REPORTING_TIME_ZONE,
    ...(range?.startDate ? { startDate: range.startDate } : {}),
    ...(range?.endDate ? { endDate: range.endDate } : {}),
  };
}

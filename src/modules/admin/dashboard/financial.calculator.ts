/**
 * Financial Calculation Formulas for Zaroorat Operations Dashboard
 *
 * Implements the financial logic adhering to Zaroorat's direct-driver
 * payment architecture where customers pay fares directly to drivers.
 *
 * Subscriptions and Platform Fees are excluded from Dashboard totals/charts
 * (historical records remain preserved in DB/Financial Operations).
 * Ride Commission and GST (from tax configuration & ride/ledger records) are
 * tracked separately and summed accurately into the total.
 */

export interface FinancialInput {
  /** Total sum of completed trip fares (RideFare.totalFare) */
  grossRideValue: number;
  /** Net platform commission earned from ride transactions (CREDIT − DEBIT on PLATFORM_COMMISSION) */
  rideCommission: number;
  /** Recognized GST amount (TAX_PAYABLE / ride_fares.tax_amount) */
  gstAmount?: number;
}

export interface FinancialResult {
  /**
   * Total Platform Revenue (Commission + GST)
   */
  platformRevenue: number;
  /** Recognized ride commission component */
  rideCommission: number;
  /** Recognized GST amount shown separately after commission */
  gstAmount: number;
  /** Combined Commission + GST total */
  commissionWithGst: number;
  /**
   * Gross Ride Value: Total value of rides completed
   * (paid directly by customers to drivers via Cash / UPI)
   */
  grossRideValue: number;
  /**
   * Driver Ride Collections: Net ride money kept by drivers
   * = grossRideValue - rideCommission
   */
  driverRideCollections: number;
  /** Total ride commission deductions attributable to rides */
  rideDeductions: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Calculates the core dashboard financial metrics given gross ride value,
 * ride commission, and GST components. Signs are preserved; non-numeric input counts as 0.
 */
export function calculateFinancials(input: FinancialInput): FinancialResult {
  const grossRideValue = Number(input.grossRideValue) || 0;
  const rideCommission = Number(input.rideCommission) || 0;
  const gstAmount = Number(input.gstAmount) || 0;

  const commissionWithGst = round2(rideCommission + gstAmount);
  const platformRevenue = commissionWithGst;
  const rideDeductions = round2(rideCommission);
  const driverRideCollections = round2(grossRideValue - rideDeductions);

  return {
    platformRevenue,
    rideCommission: round2(rideCommission),
    gstAmount: round2(gstAmount),
    commissionWithGst,
    grossRideValue: round2(grossRideValue),
    driverRideCollections,
    rideDeductions,
  };
}

/**
 * Percentage change from `previous` to `current`, rounded to 1 decimal place.
 *
 * Returns null when `previous` is 0: a change relative to nothing has no defined
 * percentage, and reporting +100 % (or 0 %) would invent a comparison.
 */
export function calculatePercentageChange(current: number, previous: number): number | null {
  const curr = Number(current) || 0;
  const prev = Number(previous) || 0;

  if (prev === 0) return null;

  const change = ((curr - prev) / Math.abs(prev)) * 100;
  return Math.round(change * 10) / 10;
}

/**
 * Reporting periods for the operations dashboard.
 *
 * Business dates are Asia/Kolkata days. IST has a fixed +05:30 offset and no
 * daylight saving, so "24 hours ago" is always the same wall-clock time on the
 * previous IST day.
 */

export const REPORTING_TIME_ZONE = 'Asia/Kolkata';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ComparisonWindows {
  /** IST midnight at the start of today */
  todayStart: Date;
  /** IST midnight at the start of tomorrow */
  tomorrowStart: Date;
  /** IST midnight at the start of yesterday */
  yesterdayStart: Date;
  /** The instant being reported: today's window is [todayStart, now) */
  now: Date;
  /**
   * Yesterday at the same IST time of day as `now`. The comparison window is
   * [yesterdayStart, sameTimeYesterday), the same elapsed length as today's,
   * so a partial day is never compared with a complete one.
   */
  sameTimeYesterday: Date;
}

/** IST calendar date (YYYY-MM-DD) of an instant. */
export function istDateKey(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: REPORTING_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export function comparisonWindows(now: Date): ComparisonWindows {
  const todayStart = new Date(`${istDateKey(now)}T00:00:00+05:30`);
  return {
    todayStart,
    tomorrowStart: new Date(todayStart.getTime() + DAY_MS),
    yesterdayStart: new Date(todayStart.getTime() - DAY_MS),
    now,
    sameTimeYesterday: new Date(now.getTime() - DAY_MS),
  };
}

export interface PeriodWindows {
  currentStart: Date;
  currentEnd: Date;
  /** End boundary for full-day buckets (endDate + 1 IST day) */
  bucketEnd: Date;
  previousStart: Date;
  previousEnd: Date;
  isCustomRange: boolean;
  daysCount: number;
  now: Date;
}

export function resolvePeriodWindows(
  now: Date,
  startDate?: string,
  endDate?: string,
): PeriodWindows {
  if (!startDate && !endDate) {
    const w = comparisonWindows(now);
    return {
      currentStart: w.todayStart,
      currentEnd: w.now,
      bucketEnd: w.tomorrowStart,
      previousStart: w.yesterdayStart,
      previousEnd: w.sameTimeYesterday,
      isCustomRange: false,
      daysCount: 1,
      now: w.now,
    };
  }

  const resolvedStart = startDate ?? endDate!;
  const resolvedEnd = endDate ?? startDate!;
  const currentStart = new Date(`${resolvedStart}T00:00:00+05:30`);
  const endMidnight = new Date(`${resolvedEnd}T00:00:00+05:30`);
  const bucketEnd = new Date(endMidnight.getTime() + DAY_MS);

  const todayKey = istDateKey(now);
  // When the selected range covers today alone, preserve partial-day comparison fairness.
  if (resolvedStart === todayKey && resolvedEnd === todayKey) {
    const w = comparisonWindows(now);
    return {
      currentStart: w.todayStart,
      currentEnd: w.now,
      bucketEnd: w.tomorrowStart,
      previousStart: w.yesterdayStart,
      previousEnd: w.sameTimeYesterday,
      isCustomRange: false,
      daysCount: 1,
      now: w.now,
    };
  }

  const currentEnd = new Date(Math.min(bucketEnd.getTime(), now.getTime()));
  const daysCount = Math.max(
    1,
    Math.round((bucketEnd.getTime() - currentStart.getTime()) / DAY_MS),
  );
  const fullSpanMs = daysCount * DAY_MS;
  const previousEnd = new Date(currentStart.getTime());
  const previousStart = new Date(previousEnd.getTime() - fullSpanMs);

  return {
    currentStart,
    currentEnd: currentEnd.getTime() < currentStart.getTime() ? currentStart : currentEnd,
    bucketEnd,
    previousStart,
    previousEnd,
    isCustomRange: true,
    daysCount,
    now,
  };
}

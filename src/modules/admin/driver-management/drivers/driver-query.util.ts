import type { Prisma } from '../../../../generated/prisma/index.js';

/**
 * Enforces that Drivers Directory queries only return approved (`VERIFIED`) fleet
 * drivers unless an explicit `narrow` predicate (e.g. Applications Queue) overrides scope.
 */
export function buildFleetDriverWhere(
  baseWhere: Record<string, unknown>,
  narrow?: Prisma.DriverWhereInput,
): Record<string, unknown> {
  const scopeFilter: Prisma.DriverWhereInput = narrow ?? { verificationStatus: 'VERIFIED' };
  return { AND: [baseWhere, scopeFilter] };
}

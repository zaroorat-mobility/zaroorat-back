export class PricingAdminError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = 'PRICING_ADMIN_ERROR', statusCode = 400) {
    super(message);
    this.name = 'PricingAdminError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class FareRuleNotFoundError extends PricingAdminError {
  constructor(message = 'Fare rule was not found') {
    super(message, 'FARE_RULE_NOT_FOUND', 404);
    this.name = 'FareRuleNotFoundError';
  }
}

export class FareRuleConflictError extends PricingAdminError {
  constructor(message: string) {
    super(message, 'FARE_RULE_CONFLICT', 409);
    this.name = 'FareRuleConflictError';
  }
}

export class FareRuleStaleError extends PricingAdminError {
  constructor(expectedVersion: number, actualVersion: number) {
    super(
      `Fare rule version mismatch: expected v${expectedVersion}, current is v${actualVersion}. Reload and retry.`,
      'FARE_RULE_STALE',
      409,
    );
    this.name = 'FareRuleStaleError';
  }
}

export class CancellationPolicyNotFoundError extends PricingAdminError {
  constructor(message = 'Cancellation policy was not found') {
    super(message, 'CANCELLATION_POLICY_NOT_FOUND', 404);
    this.name = 'CancellationPolicyNotFoundError';
  }
}

export class CancellationPolicyConflictError extends PricingAdminError {
  constructor(message: string) {
    super(message, 'CANCELLATION_POLICY_CONFLICT', 409);
    this.name = 'CancellationPolicyConflictError';
  }
}

export class CancellationPolicyStaleError extends PricingAdminError {
  constructor(expectedVersion: number, actualVersion: number) {
    super(
      `Cancellation policy version mismatch: expected v${expectedVersion}, current is v${actualVersion}. Reload and retry.`,
      'CANCELLATION_POLICY_STALE',
      409,
    );
    this.name = 'CancellationPolicyStaleError';
  }
}

export class InvoiceNotFoundError extends PricingAdminError {
  constructor(id?: string) {
    super(id ? `Invoice ${id} was not found` : 'Invoice was not found', 'INVOICE_NOT_FOUND', 404);
    this.name = 'InvoiceNotFoundError';
  }
}

export class InvoiceTemplateNotFoundError extends PricingAdminError {
  constructor(id?: string) {
    super(
      id ? `Invoice template ${id} was not found` : 'Invoice template was not found',
      'INVOICE_TEMPLATE_NOT_FOUND',
      404,
    );
    this.name = 'InvoiceTemplateNotFoundError';
  }
}

/// FR-033. `updateSurgeZone` wrote through raw `UPDATE`s that matched no rows
/// when the id did not exist, then returned `{ success: true }`. An operator
/// editing a deleted zone was told the edit had been applied.
export class SurgeZoneNotFoundError extends PricingAdminError {
  constructor(message = 'Surge zone was not found') {
    super(message, 'SURGE_ZONE_NOT_FOUND', 404);
    this.name = 'SurgeZoneNotFoundError';
  }
}

export class SurgeCityNotFoundError extends PricingAdminError {
  constructor(message = 'City was not found') {
    super(message, 'CITY_NOT_FOUND', 404);
    this.name = 'SurgeCityNotFoundError';
  }
}

export class SurgeWindowNotFoundError extends PricingAdminError {
  constructor(message = 'Surge window was not found') {
    super(message, 'SURGE_WINDOW_NOT_FOUND', 404);
    this.name = 'SurgeWindowNotFoundError';
  }
}

export class RentalPackageNotFoundError extends PricingAdminError {
  constructor(id?: string) {
    super(
      id ? `Rental package '${id}' was not found` : 'Rental package was not found',
      'RENTAL_PACKAGE_NOT_FOUND',
      404,
    );
    this.name = 'RentalPackageNotFoundError';
  }
}

export class RentalPackageConflictError extends PricingAdminError {
  constructor(message: string) {
    super(message, 'RENTAL_PACKAGE_CONFLICT', 409);
    this.name = 'RentalPackageConflictError';
  }
}

export class RentalFareNotFoundError extends PricingAdminError {
  constructor(id?: string) {
    super(
      id ? `Rental package fare '${id}' was not found` : 'Rental package fare was not found',
      'RENTAL_FARE_NOT_FOUND',
      404,
    );
    this.name = 'RentalFareNotFoundError';
  }
}

export class RentalFareConflictError extends PricingAdminError {
  constructor(message: string) {
    super(message, 'RENTAL_FARE_CONFLICT', 409);
    this.name = 'RentalFareConflictError';
  }
}

export class OutstationPlanNotFoundError extends PricingAdminError {
  constructor(id?: string) {
    super(
      id ? `Outstation rate plan '${id}' was not found` : 'Outstation rate plan was not found',
      'OUTSTATION_PLAN_NOT_FOUND',
      404,
    );
    this.name = 'OutstationPlanNotFoundError';
  }
}

export class OutstationPlanConflictError extends PricingAdminError {
  constructor(message: string) {
    super(message, 'OUTSTATION_PLAN_CONFLICT', 409);
    this.name = 'OutstationPlanConflictError';
  }
}

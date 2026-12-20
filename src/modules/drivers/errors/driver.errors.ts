export class DriverError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;
  constructor(message: string, code = 'DRIVER_ERROR', statusCode = 400, details?: unknown) {
    super(message);
    this.name = 'DriverError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}
export class DriverNotFoundError extends DriverError {
  constructor(identifier: string) {
    super(`Driver '${identifier}' was not found`, 'DRIVER_NOT_FOUND', 404);
    this.name = 'DriverNotFoundError';
  }
}
export class DriverNotVerifiedError extends DriverError {
  constructor(
    message = 'Driver verification status is not VERIFIED or required documents are missing',
    details?: unknown,
  ) {
    super(message, 'DRIVER_NOT_VERIFIED', 403, details);
    this.name = 'DriverNotVerifiedError';
  }
}
export class DriverSuspendedError extends DriverError {
  constructor(message = 'Driver account is currently suspended') {
    super(message, 'DRIVER_SUSPENDED', 403);
    this.name = 'DriverSuspendedError';
  }
}
export class InvalidDriverStatusTransitionError extends DriverError {
  constructor(fromStatus: string, toStatus: string) {
    super(
      `Cannot transition driver status from ${fromStatus} to ${toStatus}`,
      'INVALID_DRIVER_STATUS_TRANSITION',
      409,
    );
    this.name = 'InvalidDriverStatusTransitionError';
  }
}
export class MockLocationRejectedError extends DriverError {
  constructor(message = 'Mock GPS location updates are rejected for driver safety and compliance') {
    super(message, 'MOCK_LOCATION_REJECTED', 400);
    this.name = 'MockLocationRejectedError';
  }
}
export class ImplausibleLocationError extends DriverError {
  readonly reason: string;
  constructor(reason: string, detail: string) {
    super(`Location update rejected as implausible: ${detail}`, 'IMPLAUSIBLE_LOCATION', 400);
    this.name = 'ImplausibleLocationError';
    this.reason = reason;
  }
}
export class StaleDriverLocationError extends DriverError {
  constructor(message = 'This location fix is older than the one already recorded') {
    super(message, 'STALE_LOCATION', 409);
    this.name = 'StaleDriverLocationError';
  }
}
export class DriverOnTripError extends DriverError {
  constructor(message = 'Driver cannot go offline while on an active trip') {
    super(message, 'DRIVER_ON_TRIP', 409);
    this.name = 'DriverOnTripError';
  }
}
export class DocumentValidationError extends DriverError {
  constructor(message: string, details?: unknown) {
    super(message, 'DOCUMENT_VALIDATION_ERROR', 422, details);
    this.name = 'DocumentValidationError';
  }
}
export class SelfReviewForbiddenError extends DriverError {
  constructor(
    message = 'You cannot review your own driver documents or approve your own driver record',
  ) {
    super(message, 'SELF_REVIEW_FORBIDDEN', 403);
    this.name = 'SelfReviewForbiddenError';
  }
}

export class SubscriptionModelDisabledError extends DriverError {
  constructor(
    message = 'New driver subscriptions and renewals are currently disabled. Only the Commission Model is available.',
  ) {
    super(message, 'SUBSCRIPTION_MODEL_DISABLED', 403);
    this.name = 'SubscriptionModelDisabledError';
  }
}

export class InsufficientCommissionBalanceOnlineError extends DriverError {
  constructor(requiredBalance: number, availableBalance: number) {
    const reqText = Number.isInteger(requiredBalance)
      ? String(requiredBalance)
      : requiredBalance.toFixed(2);
    const availText = Number.isInteger(availableBalance)
      ? String(availableBalance)
      : availableBalance.toFixed(2);
    super(
      `Add at least ₹${reqText} to your commission wallet to go online (available: ₹${availText})`,
      'INSUFFICIENT_COMMISSION_BALANCE',
      409,
      { requiredBalance, availableBalance },
    );
    this.name = 'InsufficientCommissionBalanceOnlineError';
  }
}

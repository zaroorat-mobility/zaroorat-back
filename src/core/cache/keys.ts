export const IDEMPOTENCY_OPERATIONS = Object.freeze({
  OTP_VERIFY: 'otp-verify',
  ADMIN_OTP_VERIFY: 'admin-otp-verify',
  ADMIN_LOGIN: 'admin-login',
  TOKEN_REFRESH: 'token-refresh',
  PHONE_CHANGE_VERIFY: 'phone-change-verify',
  PAYMENT: 'payment',
  RIDE_REQUEST: 'ride-request',
  RIDE_CANCEL: 'ride-cancel',
  RIDE_COMPLETE: 'ride-complete',
} as const);
export type IdempotencyOperation =
  (typeof IDEMPOTENCY_OPERATIONS)[keyof typeof IDEMPOTENCY_OPERATIONS];
export const RedisKeys = {
  otp: (purpose: string, phone: string): string => `otp:${purpose}:${phone}`,
  otpAttempts: (purpose: string, phone: string): string => `otp:att:${purpose}:${phone}`,
  otpLock: (purpose: string, phone: string): string => `otp:lock:${purpose}:${phone}`,
  otpChallenge: (purpose: string, phone: string): string => `otp:challenge:${purpose}:${phone}`,
  loginOtpCooldown: (app: string, phone: string): string => `otp:cooldown:LOGIN:${app}:${phone}`,
  loginOtpBinding: (phone: string, id: string): string => `otp:binding:LOGIN:${phone}:${id}`,
  loginOtpDelivery: (phone: string, id: string): string => `otp:delivery:LOGIN:${phone}:${id}`,
  epoch: (userId: string): string => `auth:epoch:${userId}`,
  sidRevoked: (sid: string): string => `auth:sid:revoked:${sid}`,
  rateLimit: (scope: string, id: string): string => `ratelimit:${scope}:${id}`,
  idempotency: (operation: IdempotencyOperation, key: string): string => `idem:${operation}:${key}`,
  lock: (resource: string): string => `lock:${resource}`,
  /// Where the outbox notification reconciliation stopped. Holds a timestamp and
  /// an outbox row id only — never event payload. Dry runs keep their own.
  notificationEventReconciliationCursor: (mode: 'on' | 'dry-run'): string =>
    mode === 'on'
      ? 'notification:event-reconciliation:cursor'
      : 'notification:event-reconciliation:cursor:dry-run',
  tripDistance: (driverId: string): string => `ride:distance:${driverId}`,
  /// One-shot flag so "driver nearby" push fires at most once per ride.
  driverNearbySent: (rideId: string): string => `ride:nearby-sent:${rideId}`,
  /// Hysteresis proximity state independent of one-shot notification history.
  driverNearbyActive: (rideId: string): string => `ride:nearby-active:${rideId}`,
  arrivalFixCount: (rideId: string, target: 'pickup' | 'drop'): string =>
    `ride:arrival:fixes:${rideId}:${target}`,
  arrivalFixSpacing: (rideId: string, target: 'pickup' | 'drop'): string =>
    `ride:arrival:spacing:${rideId}:${target}`,
  arrivalLock: (rideId: string, target: 'pickup' | 'drop'): string =>
    `ride:arrival:lock:${rideId}:${target}`,
  rideEtaEpoch: (rideId: string): string => `ride:eta:epoch:${rideId}`,
  rideEtaSnapshot: (rideId: string): string => `ride:eta:snapshot:${rideId}`,
  ridePickupVerification: (rideId: string): string => `ride:pickup-verification:${rideId}`,
  rideWaitingPaidNotified: (rideId: string): string => `ride:waiting:paid-notified:${rideId}`,
} as const;
export type RedisKeys = typeof RedisKeys;

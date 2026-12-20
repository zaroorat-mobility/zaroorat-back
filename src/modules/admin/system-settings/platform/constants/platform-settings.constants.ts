import { SURGE_FEATURE_FLAG_KEY } from '@modules/pricing/constants.js';

export const PLATFORM_SETTINGS_CATEGORY = 'platform';

export const GENERAL_SETTINGS_CATEGORY = 'general';
export const RIDE_SETTINGS_CATEGORY = 'ride';
export const OTP_SETTINGS_CATEGORY = 'otp';
export const ONBOARDING_SETTINGS_CATEGORY = 'onboarding';
export const MAINTENANCE_SETTINGS_CATEGORY = 'maintenance';

export const GENERAL_SETTING_KEYS = Object.freeze({
  PLATFORM_NAME: 'general.platform_name',
  CUSTOMER_APP_NAME: 'general.customer_app_name',
  DRIVER_APP_NAME: 'general.driver_app_name',
  LOGO_URL: 'general.logo_url',
  CUSTOMER_LOGO_URL: 'general.customer_logo_url',
  DRIVER_LOGO_URL: 'general.driver_logo_url',
  HOME_RIDE_TILES: 'general.home_ride_tiles',
  SUPPORT_PHONE: 'general.support_phone',
  SUPPORT_EMAIL: 'general.support_email',
  DEFAULT_LANGUAGE: 'general.default_language',
  TIMEZONE: 'general.timezone',
  CURRENCY: 'general.currency',
} as const);

export const RIDE_SETTING_KEYS = Object.freeze({
  REQUEST_EXPIRY_MINUTES: 'ride.request_expiry_minutes',
  DISPATCH_TIMEOUT_SECONDS: 'ride.dispatch_timeout_seconds',
  DISPATCH_BATCH_SIZE: 'ride.dispatch_batch_size',
  SEARCH_RADIUS_METERS: 'ride.search_radius_meters',
  MAX_SEARCH_RADIUS_METERS: 'ride.max_search_radius_meters',
  CANCELLATION_GRACE_MINUTES: 'ride.cancellation_grace_minutes',
  DEFAULT_CANCELLATION_FEE: 'ride.default_cancellation_fee',
  PICKUP_GEOFENCE_METERS: 'ride.pickup_geofence_meters',
  DROP_GEOFENCE_METERS: 'ride.drop_geofence_meters',
  DRIVER_NEARBY_METERS: 'ride.driver_nearby_meters',
  ARRIVAL_MAX_ACCURACY_METERS: 'ride.arrival_max_accuracy_meters',
  ARRIVAL_REQUIRED_FIXES: 'ride.arrival_required_fixes',
  DISPATCH_MAX_ROUNDS: 'ride.dispatch_max_rounds',
  DISPATCH_MAX_ATTEMPTED_DRIVERS: 'ride.dispatch_max_attempted_drivers',
  COMMISSION_MIN_ONLINE_BALANCE: 'ride.commission_min_online_balance',
  SCHEDULED_MIN_LEAD_MINUTES: 'ride.scheduled_min_lead_minutes',
  SCHEDULED_MAX_ADVANCE_DAYS: 'ride.scheduled_max_advance_days',
} as const);

export const OTP_SETTING_KEYS = Object.freeze({
  ENABLED: 'otp.enabled',
  CODE_LENGTH: 'otp.code_length',
  TTL_SECONDS: 'otp.ttl_seconds',
  MAX_VERIFY_ATTEMPTS: 'otp.max_verify_attempts',
  LOCKOUT_SECONDS: 'otp.lockout_seconds',
  RESEND_INTERVAL_SECONDS: 'otp.resend_interval_seconds',
} as const);

export const ONBOARDING_SETTING_KEYS = Object.freeze({
  DRIVER_REQUIRED_DOCUMENTS: 'onboarding.driver_required_documents',
  VEHICLE_REQUIRED_DOCUMENTS: 'onboarding.vehicle_required_documents',
  DRIVER_DOC_EXPIRY_WARNING_DAYS: 'onboarding.driver_doc_expiry_warning_days',
  REQUIRE_APPROVED_DOCUMENTS: 'onboarding.require_approved_documents',
  APPLICATION_ID_PREFIX: 'onboarding.application_id_prefix',
  APPLICATION_ID_FORMAT: 'onboarding.application_id_format',
  APPLICATION_ID_SEPARATOR: 'onboarding.application_id_separator',
  APPLICATION_ID_SEQUENCE_DIGITS: 'onboarding.application_id_sequence_digits',
  APPLICATION_ID_NEXT_SEQUENCE: 'onboarding.application_id_next_sequence',
  CUSTOMER_ID_PREFIX: 'onboarding.customer_id_prefix',
  CUSTOMER_ID_FORMAT: 'onboarding.customer_id_format',
  CUSTOMER_ID_SEPARATOR: 'onboarding.customer_id_separator',
  CUSTOMER_ID_SEQUENCE_DIGITS: 'onboarding.customer_id_sequence_digits',
  CUSTOMER_ID_NEXT_SEQUENCE: 'onboarding.customer_id_next_sequence',
} as const);

export const MAINTENANCE_SETTING_KEYS = Object.freeze({
  ENABLED: 'maintenance.enabled',
  MESSAGE: 'maintenance.message',
  ALLOW_ADMIN_ACCESS: 'maintenance.allow_admin_access',
} as const);

export const FEATURE_FLAG_KEYS = Object.freeze({
  WALLET: 'wallet',
  REFERRALS: 'referrals',
  PROMO_CODES: 'promo_codes',
  SURGE: SURGE_FEATURE_FLAG_KEY,
  SCHEDULED_RIDES: 'scheduled_rides',
  DRIVER_INCENTIVES: 'driver_incentives',
} as const);

export const FEATURE_FLAG_SEED = Object.freeze([
  {
    key: FEATURE_FLAG_KEYS.WALLET,
    name: 'Wallet',
    description: 'In-app wallet payments and top-ups',
  },
  {
    key: FEATURE_FLAG_KEYS.REFERRALS,
    name: 'Referrals',
    description: 'Referral programs and rewards',
  },
  {
    key: FEATURE_FLAG_KEYS.PROMO_CODES,
    name: 'Promo Codes',
    description: 'Promotional codes and campaigns',
  },
  { key: FEATURE_FLAG_KEYS.SURGE, name: 'Surge Pricing', description: 'Dynamic surge pricing' },
  {
    key: FEATURE_FLAG_KEYS.SCHEDULED_RIDES,
    name: 'Scheduled Rides',
    description: 'Book rides in advance',
  },
  {
    key: FEATURE_FLAG_KEYS.DRIVER_INCENTIVES,
    name: 'Driver Incentives',
    description: 'Driver bonus and incentive programs',
  },
] as const);

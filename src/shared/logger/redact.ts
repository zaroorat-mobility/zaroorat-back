const SENSITIVE_FIELDS = [
  'password',
  'confirmPassword',
  'token',
  'accessToken',
  'refreshToken',
  'jwt',
  'authorization',
  'Authorization',
  'authkey',
  'authKey',
  'apiKey',
  'secret',
  'phone',
  'phoneNumber',
  'mobiles',
  'recipient',
  'destinationAddress',
  'to',
  'otp',
  'otpCode',
  // The ride-start credential, in every spelling it travels under. `plaintextOtp`
  // is here even though the field is gone from the accept path: it was absent
  // from this list for the whole time it *was* being returned to drivers, so the
  // one thing standing between a stray `logger.info({ result })` and a code in
  // the logs was that nobody happened to write one.
  'plaintextOtp',
  'pin',
  'newPin',
  'currentPin',
  'pinCode',
  'ridePin',
  // MockProvider logs this at debug in development, and `logger.ts` disables the
  // otp/phone redaction paths there — so a development log could carry the full
  // SMS body. A Ride PIN is a standing credential even on a developer's laptop.
  'devSmsBody',
  // Driver bank-account numbers, in every spelling they travel under. Only the
  // masked last four may ever reach a log or a response.
  'accountNumber',
  'accountNumberEnc',
  'accountNumberCiphertext',
  'bankAccountNumber',
  'verificationCode',
  'body',
  'variables',
  'smsBody',
  'responseData',
];
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.body.code',
  'req.body.phoneNumber',
  'res.body.accessToken',
  'res.body.refreshToken',
  ...SENSITIVE_FIELDS,
  ...SENSITIVE_FIELDS.map((field) => `*.${field}`),
];

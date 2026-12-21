# Login OTP isolation and Android SMS Retriever

The customer, driver and admin login flows have independent active challenges. The application selects SMS routing. Account creation, permissions and role assignments continue to use the server’s account and RBAC records.

## Mobile API

Send with `POST /api/v1/auth/otp/send`. Use `customer` in the Customer app and `driver` in the Driver app. Send the actual platform as `ANDROID`, `IOS` or `WEB` and keep sending the existing device ID and metadata.

```json
{
  "phoneNumber": "+919000000001",
  "userType": "driver",
  "device": { "deviceId": "installation-id", "platform": "ANDROID" }
}
```

Example HTTP 200 response. Use the timers returned by the server.

```json
{
  "challengeId": "019aa000-0000-7000-8000-000000000001",
  "expiresInSec": 300,
  "resendAvailableInSec": 60
}
```

Verify with `POST /api/v1/auth/otp/verify` and an `Idempotency-Key` header. Hold the newest challenge ID for the phone and replace it when resend returns a new one. Reuse the same idempotency key for a transport retry of the same attempt. Generate a fresh key after changing the phone, code or challenge.

```json
{
  "phoneNumber": "+919000000001",
  "code": "123456",
  "challengeId": "019aa000-0000-7000-8000-000000000001",
  "device": { "deviceId": "installation-id", "platform": "ANDROID" }
}
```

Example HTTP 200 response.

```json
{
  "accessToken": "<access token>",
  "accessTokenExpiresInSec": 900,
  "refreshToken": "<refresh token>",
  "refreshTokenExpiresInSec": 2592000,
  "user": {
    "id": "019aa000-0000-7000-8000-000000000002",
    "status": "ACTIVE",
    "roles": ["customer"],
    "isNew": false
  }
}
```

Older clients may omit `userType` and the server will use existing driver-role detection with a customer default. Older clients may verify without a challenge ID when exactly one mobile challenge is active. With both apps active they need the ID returned by send. Admin callers have their own endpoints and can verify only their admin challenge. A replay of a completed verification returns the same result only with its original key and verification payload.

The current Customer app omits `userType`. A customer logging in with a driver-role account therefore still gets the inferred Driver route until the Customer app sends `userType: "customer"`. Retriever requires an explicit mobile `userType` and `device.platform: "ANDROID"` so role inference cannot select a hash for the wrong installed app.

## Storage and delivery

Previously a phone shared one login code and a challenge key whose lifetime was the cooldown. Login verification used a database audit row to check the submitted challenge and consumed the current code by phone. An older challenge could therefore authenticate with a newer code. The worker independently selected the SMS template, with the shared database ID taking precedence over application IDs.

| Redis key                                                                          | Contents and lifetime                             |
| ---------------------------------------------------------------------------------- | ------------------------------------------------- |
| `otp:LOGIN:{app}:{phone}`                                                          | Keyed OTP digest through expiry or consumption    |
| `otp:challenge:LOGIN:{app}:{phone}`                                                | Active challenge ID through expiry or consumption |
| `otp:cooldown:LOGIN:{app}:{phone}`                                                 | Send claim with resend TTL                        |
| `otp:binding:LOGIN:{phone}:{challengeId}`                                          | Server-selected application through OTP expiry    |
| `otp:delivery:LOGIN:{phone}:{challengeId}`                                         | Worker delivery claim through OTP expiry          |
| `otp:att:LOGIN:{phone}`, `otp:lock:LOGIN:{phone}`                                  | Shared attempt window and lock                    |
| `ratelimit:otp:req:{phone}`, `ratelimit:otp:dev:{device}`, `ratelimit:otp:ip:{ip}` | Existing shared send budgets                      |

Here `app` is `customer`, `driver` or `admin`. Activation, matching, consumption and lockout use Redis Lua. Failed attempts live for the shared window, including after a successful verification in either app. The database audit row is marked verified with a conditional update before a session is issued. There is no database migration.

The queue carries the OTP as delivery data, along with the chosen template ID and unrendered approved text, application, platform and request ID. The worker claims delivery only while the challenge is active. It releases the claim for retryable Airtel failures. The claim prevents sending again after acceptance if a later audit or event operation fails. A provider timeout can still be ambiguous if the provider accepted the SMS before the response failed. An already-started provider request can finish after a resend supersedes the challenge. A worker crash after claiming and before a known provider outcome can leave delivery suppressed until the challenge expires.

## Environment and Airtel setup

Set each template ID and message together using the exact approved DLT text for that ID and environment. Keep line breaks and spaces as approved. Standard app-specific IDs take precedence over the legacy shared database ID. When an app has no dedicated ID, the fallback uses the shared ID and the generic body `Your OTP is {otp}. Do not share it with anyone.` For a custom approved shared body, set `AIRTEL_OTP_TEMPLATE_ID` together with the new `AIRTEL_OTP_MESSAGE`.

If an environment previously used a shared ID with a custom application message, configure the approved shared pair or dedicated application pairs before cutover.

Android SMS Retriever is off by default. Enable it per environment after configuring both applications.

| Variable                                  | Value                                             |
| ----------------------------------------- | ------------------------------------------------- |
| `SMS_RETRIEVER_ENABLED`                   | `false` or `true`                                 |
| `AIRTEL_CUSTOMER_ANDROID_OTP_TEMPLATE_ID` | Approved customer Android template ID             |
| `AIRTEL_CUSTOMER_ANDROID_OTP_MESSAGE`     | Exact approved customer Android text              |
| `CUSTOMER_ANDROID_SMS_APP_HASH`           | Eleven-character hash for the signed Customer app |
| `AIRTEL_DRIVER_ANDROID_OTP_TEMPLATE_ID`   | Approved driver Android template ID               |
| `AIRTEL_DRIVER_ANDROID_OTP_MESSAGE`       | Exact approved driver Android text                |
| `DRIVER_ANDROID_SMS_APP_HASH`             | Eleven-character hash for the signed Driver app   |

Use `{otp}` or `{#var#}` for the OTP and `{appHash}` or the exact approved literal hash for the app hash. Include the hash as a separate whitespace-delimited token. The final rendered Retriever message must fit in 140 UTF-8 bytes. The API reports a configuration error for the affected Android route if its enabled template is incomplete or invalid. The worker uses the queued pair across config changes, and disabling Retriever suppresses pending Retriever jobs on workers running the updated setting. iOS, web and missing-platform clients use standard templates. [Google SMS Retriever server requirements](https://developers.google.com/identity/sms-retriever/verify)

## Rollout and rollback

1. Verify that existing Customer and Driver template IDs are paired with the approved bodies before rolling out. Keep Retriever disabled for the first release.
2. Drain the old login delivery jobs and coordinate the API and worker cutover. Keep old workers from consuming new jobs and old API replicas from issuing new unscoped challenges. Pre-cutover login challenges carry no trustworthy application binding. A client still holding one must request a fresh OTP after the cutover. The new worker skips orphaned pre-cutover login jobs and accepts the existing job format for other OTP purposes.
3. Enable Retriever per environment once both apps have their approved DLT templates and signing-specific hashes. When retiring an approved template or the associated sender, allow queued jobs to drain or expire before removing it.
4. To roll back Retriever, turn the flag off and restart API and worker processes. For a binary rollback, drain or expire Phase 2 login jobs before restarting the old API and workers. Clients holding Phase 2 challenges need a fresh code. Existing rate counters and audit history carry across both versions.

## Android client work

Each mobile app still needs to start SMS Retriever before requesting the OTP, register the native listener, extract the code from its own approved text, and submit it with the current challenge ID. Keep manual entry and resend available. Validate signed builds against the hashes used in each environment, including the Google Play signing certificate where applicable. [Google SMS Retriever overview](https://developers.google.com/identity/sms-retriever/overview)

## Validation

| Check                                                                        | Result                                                          |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Targeted unit suite                                                          | 348 passed                                                      |
| Redis 8 and PostgreSQL integration                                           | 172 passed across auth, OTP, phone change and ride PIN          |
| Valkey 8.1 and PostgreSQL integration                                        | 32 passed across app isolation, admin OTP and shared OTP limits |
| TypeScript, ESLint, build, changed-file formatting and Git whitespace checks | Passed                                                          |

The tests used mock SMS and isolated test data. Each environment’s approved Airtel templates and signed Android builds still need end-to-end validation for autofill.

## Change inventory

| Area                 | Files                                                                                                                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth API and service | `src/modules/auth/controllers/auth.controller.ts`, `schemas/auth.responses.ts`, `services/auth.service.ts`, `services/otp/otp.service.ts` within the auth module                                                |
| Redis                | `src/core/cache/keys.ts`, `stores/OtpStore.ts`, `stores/IdempotencyStore.ts`                                                                                                                                    |
| Queue delivery       | `src/jobs/producers/index.ts`, `src/jobs/consumers/index.ts`, `src/modules/auth/jobs/otp-delivery.job.ts`                                                                                                       |
| SMS and logging      | `src/modules/notifications/login-otp-template.ts`, `notification.config.ts`, `notification.service.ts`, `providers/mock.provider.ts`, `src/integrations/airtel/airtel.client.ts`, `src/shared/logger/redact.ts` |
| Configuration        | `src/config/env/schema.ts`, `.env.example`, and `deploy/env/.env.{dev,staging,prod}.example`                                                                                                                    |
| Integration tests    | `tests/integration/auth-login-otp-isolation.test.ts`, `auth-admin-login.test.ts`, `auth-enumeration.test.ts`, `auth-expiry.test.ts`, `auth-security.test.ts`, `otp-hardening.test.ts`                           |
| Unit tests           | `tests/unit/auth/otp-delivery.test.ts`, `tests/unit/integrations/airtel.client.test.ts`, `tests/unit/notifications/login-otp-template.test.ts`                                                                  |

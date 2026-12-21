import { createHmac } from 'node:crypto';
import { RedisService, IDEMPOTENCY_OPERATIONS } from '@core/cache';
import { logger } from '@shared/logger/index.js';
import type { SystemSettingService } from '@modules/admin/system-settings/services/system-setting.service.js';
import { EventPublisher } from '@core/events';
import { TransactionManager } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import type { AppPlatform, User, UserDevice, UserSession } from '@core/database/types';
import type { JwtConfig } from '@config/jwt/jwt.config';
import type { SessionConfig } from '@config/session/session.config';
import { UserProfileRepository } from '@modules/users/repositories';
import { userEvent } from '@modules/users/events';
import { UserRepository } from '../repositories/user.repository';
import { RoleRepository } from '../repositories/role.repository';
import { PermissionRepository } from '../repositories/permission.repository';
import { OtpService, type SendOtpResult } from './otp/otp.service';
import { TokenService } from './token/token.service';
import { EpochService } from './token/epoch.service';
import type { TokenPair } from './token/token.service';
import { SessionService } from './session/session.service';
import { DeviceService } from './session/device.service';
import {
  AccountDeactivatedError,
  AccountSuspendedError,
  InvalidCredentialsError,
} from '../errors/auth.errors';
import { authEvent } from '../events';
import {
  AUTH_OTP_PURPOSE,
  IDEMPOTENCY_TTL_SECONDS,
  OTP_VERIFY_IDEMPOTENCY_TTL_SECONDS,
  DEFAULT_ROLE_SLUG,
  isStaffRoleSlug,
} from '../constants/auth.constants';
import { uuidV7 } from '@shared/crypto';
import { verifyPassword } from '../utils/password';
function isPhoneAlreadyTakenError(err: unknown): boolean {
  const code = (
    err as {
      code?: unknown;
    }
  )?.code;
  const target = (
    err as {
      meta?: {
        target?: unknown;
      };
    }
  )?.meta?.target;
  const targetText = Array.isArray(target) ? target.join(',') : String(target ?? '');
  if (code === 'P2002') {
    return targetText === '' || /phone|uq_users_phone_active/i.test(targetText);
  }
  return (
    /unique constraint failed/i.test((err as Error)?.message ?? '') &&
    /phone/i.test((err as Error)?.message ?? '')
  );
}
export interface DeviceContext {
  deviceId?: string | null;
  platform?: AppPlatform | null;
  fingerprint?: string | null;
  isRooted?: boolean;
  isJailbroken?: boolean;
  fcmToken?: string | null;
  appVersion?: string | null;
  osVersion?: string | null;
}
export interface SendOtpInput {
  phoneNumber: string;
  deviceId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  deviceFingerprint?: string | null;
  userType?: 'customer' | 'driver' | undefined;
  platform?: AppPlatform;
  requestId?: string;
}
export interface VerifyOtpInput {
  phoneNumber: string;
  code: string;
  challengeId?: string;
  device?: DeviceContext;
  ip?: string | null;
  userAgent?: string | null;
}
export interface AuthLoginResult extends TokenPair {
  user: {
    id: string;
    status: string;
    roles: string[];
    permissions?: string[];
    isNew: boolean;
    email?: string | null;
    phoneNumber?: string;
    name?: string | null;
  };
}
export interface AdminPasswordLoginInput {
  email: string;
  password: string;
  ip?: string | null;
  userAgent?: string | null;
}
export class AuthService {
  constructor(
    private readonly otpService: OtpService,
    private readonly userRepository: UserRepository,
    private readonly userProfileRepository: UserProfileRepository,
    private readonly roleRepository: RoleRepository,
    private readonly permissionRepository: PermissionRepository,
    private readonly deviceService: DeviceService,
    private readonly sessionService: SessionService,
    private readonly tokenService: TokenService,
    private readonly epochService: EpochService,
    private readonly redisService: RedisService,
    private readonly eventPublisher: EventPublisher,
    private readonly transactionManager: TransactionManager,
    private readonly jwtConfig: JwtConfig,
    private readonly sessionConfig: SessionConfig,
  ) {}
  async sendOtp(input: SendOtpInput): Promise<SendOtpResult> {
    let userType = input.userType;
    if (!userType) {
      try {
        const user = await this.userRepository.findActiveByPhone(input.phoneNumber);
        if (user) {
          const roles = await this.roleRepository.findActiveRoleSlugs(user.id);
          if (roles.includes('driver')) {
            userType = 'driver';
          }
        }
      } catch {
        // Fallback to customer default
      }
    }
    return this.otpService.send({
      phoneNumber: input.phoneNumber,
      purpose: AUTH_OTP_PURPOSE,
      loginApp: userType ?? 'customer',
      ...(input.userType === undefined ? { inferredLoginApp: true } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.deviceId != null ? { deviceId: input.deviceId } : {}),
      ...(input.ip != null ? { ip: input.ip } : {}),
      ...(input.userAgent != null ? { userAgent: input.userAgent } : {}),
      ...(input.deviceFingerprint != null ? { deviceFingerprint: input.deviceFingerprint } : {}),
    });
  }
  async sendAdminOtp(input: SendOtpInput): Promise<SendOtpResult> {
    const user = await this.userRepository.findActiveByPhone(input.phoneNumber);
    if (!user) return this.opaqueOtpAck();
    try {
      this.assertAuthenticatable(user);
    } catch {
      return this.opaqueOtpAck();
    }
    const roles = await this.roleRepository.findActiveRoleSlugs(user.id);
    if (!this.isStaff(roles)) return this.opaqueOtpAck();
    return this.otpService.send({
      phoneNumber: input.phoneNumber,
      purpose: AUTH_OTP_PURPOSE,
      loginApp: 'admin',
      platform: 'WEB',
      userId: user.id,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.deviceId != null ? { deviceId: input.deviceId } : {}),
      ...(input.ip != null ? { ip: input.ip } : {}),
      ...(input.userAgent != null ? { userAgent: input.userAgent } : {}),
      ...(input.deviceFingerprint != null ? { deviceFingerprint: input.deviceFingerprint } : {}),
    });
  }
  async verifyAdminOtp(input: VerifyOtpInput, idempotencyKey?: string): Promise<AuthLoginResult> {
    if (!idempotencyKey) return this.runVerifyAdminOtp(input);
    return this.redisService.idempotency.runOnce(
      IDEMPOTENCY_OPERATIONS.ADMIN_OTP_VERIFY,
      idempotencyKey,
      OTP_VERIFY_IDEMPOTENCY_TTL_SECONDS,
      () => this.runVerifyAdminOtp(input),
      undefined,
      this.otpRequestBinding(input),
    );
  }
  async loginAdminPassword(
    input: AdminPasswordLoginInput,
    idempotencyKey?: string,
  ): Promise<AuthLoginResult> {
    const run = (): Promise<AuthLoginResult> => this.runLoginAdminPassword(input);
    if (!idempotencyKey) return run();
    return this.redisService.idempotency.runOnce(
      IDEMPOTENCY_OPERATIONS.ADMIN_LOGIN,
      idempotencyKey,
      IDEMPOTENCY_TTL_SECONDS,
      run,
    );
  }
  async verifyOtp(input: VerifyOtpInput, idempotencyKey?: string): Promise<AuthLoginResult> {
    if (!idempotencyKey) return this.runVerifyOtp(input);
    return this.redisService.idempotency.runOnce(
      IDEMPOTENCY_OPERATIONS.OTP_VERIFY,
      idempotencyKey,
      OTP_VERIFY_IDEMPOTENCY_TTL_SECONDS,
      () => this.runVerifyOtp(input),
      undefined,
      this.otpRequestBinding(input),
    );
  }
  private otpRequestBinding(input: VerifyOtpInput): string {
    return createHmac('sha256', this.jwtConfig.refreshSecret)
      .update(
        JSON.stringify(['login-otp-idempotency', input.phoneNumber, input.challengeId, input.code]),
      )
      .digest('hex');
  }
  private async runVerifyOtp(input: VerifyOtpInput): Promise<AuthLoginResult> {
    await this.otpService.verify({
      phoneNumber: input.phoneNumber,
      purpose: AUTH_OTP_PURPOSE,
      loginRoute: 'mobile',
      code: input.code,
      ...(input.challengeId ? { challengeId: input.challengeId } : {}),
    });
    const outcome = await this.transactionManager.execute(async (tx) => {
      const { user, isNew } = await this.resolveAccount(input.phoneNumber, tx);
      this.assertAuthenticatable(user);
      if (await this.userProfileRepository.ensureExists(user.id, tx)) {
        await this.eventPublisher.publish(
          userEvent('user.profile.created', {
            subjectUserId: user.id,
            data: { userId: user.id },
          }),
          tx,
        );
      }
      const device = await this.deviceService.register({ userId: user.id, ...input.device }, tx);
      const roles = await this.roleRepository.findActiveRoleSlugs(user.id, undefined, tx);
      const session = await this.sessionService.createInTransaction(
        {
          userId: user.id,
          deviceId: device.id,
          loginMethod: 'otp',
          expiresAt: new Date(Date.now() + this.jwtConfig.refreshTtlSeconds * 1000),
          ...(input.ip != null ? { ipAddress: input.ip } : {}),
          ...(input.userAgent != null ? { userAgent: input.userAgent } : {}),
        },
        tx,
      );
      await this.userRepository.updateLastLoginAt(user.id, new Date(), tx);
      const pair = await this.tokenService.issuePair(
        { userId: user.id, sessionId: session.id, roles },
        tx,
      );
      await this.eventPublisher.publish(
        authEvent('auth.otp.verified', {
          subjectUserId: user.id,
          data: {
            userId: user.id,
            purpose: 'LOGIN',
            isNewAccount: isNew,
          },
        }),
        tx,
      );
      await this.eventPublisher.publish(
        authEvent('auth.login.succeeded', {
          subjectUserId: user.id,
          sessionId: session.id,
          data: {
            userId: user.id,
            sessionId: session.id,
            deviceId: device.id,
            isNewAccount: isNew,
          },
        }),
        tx,
      );
      await this.eventPublisher.publish(
        authEvent('auth.session.created', {
          aggregateId: session.id,
          subjectUserId: user.id,
          sessionId: session.id,
          data: {
            userId: user.id,
            sessionId: session.id,
            deviceId: device.id,
            expiresAt: session.expiresAt.toISOString(),
          },
        }),
        tx,
      );
      if (isNew) {
        await this.eventPublisher.publish(
          authEvent('account.role.granted', {
            subjectUserId: user.id,
            // `initialGrant` keeps the audit record but stops the epoch bump.
            //
            // The token pair above is minted inside this transaction at the
            // current epoch. The relay then delivers this event and the epoch
            // consumer bumps, so the tokens the customer was just handed were
            // already stale — a 401 on the first authenticated call after
            // signing up, racing whenever the relay happened to run.
            //
            // Bumping exists to end sessions that predate a privilege change.
            // An account created moments ago has none.
            data: { userId: user.id, roleSlug: DEFAULT_ROLE_SLUG, initialGrant: true },
          }),
          tx,
        );
      }
      return { user, isNew, roles, session, pair };
    });
    await this.sessionService.enforceCap(
      outcome.user.id,
      this.capForRoles(outcome.roles),
      outcome.session.id,
    );
    const result: AuthLoginResult = {
      ...outcome.pair,
      user: {
        id: outcome.user.id,
        status: outcome.user.status,
        roles: outcome.roles,
        isNew: outcome.isNew,
      },
    };
    return result;
  }
  async refresh(refreshToken: string, idempotencyKey?: string): Promise<TokenPair> {
    const rotate = (): Promise<TokenPair> =>
      this.tokenService.rotate(refreshToken, (userId) => this.resolveActiveRoles(userId));
    if (!idempotencyKey) return rotate();
    return this.redisService.idempotency.runOnce(
      IDEMPOTENCY_OPERATIONS.TOKEN_REFRESH,
      idempotencyKey,
      IDEMPOTENCY_TTL_SECONDS,
      rotate,
    );
  }
  /// Ends one session and stops that device receiving notifications.
  ///
  /// ## Why the cleanup lives here
  ///
  /// `AuthService` already holds both `sessionService` and `deviceService`, so it
  /// is the one place that can coordinate them without `SessionService` growing a
  /// device dependency it has no other use for (decision D-1). Session bookkeeping
  /// stays unaware of devices; orchestration stays here.
  ///
  /// ## Why the token must go
  ///
  /// Nothing cleared `fcmToken` on logout. The row stayed the user's newest
  /// deliverable device, so notifications kept arriving on a handset whose session
  /// had ended — and on a shared phone, arriving for whoever logged in next.
  ///
  /// ## Ordering, and what may fail
  ///
  /// Revocation is the security-critical step and runs unconditionally. The device
  /// id is resolved *before* it — a cheap read, isolated, and done first so this
  /// does not depend on the session row surviving revocation. Cleanup runs after
  /// and cannot fail the logout: a user who asked to be logged out is logged out,
  /// even if their device row is unreachable. A failure there is logged at error
  /// level, because a device left holding a live token is a real security residue
  /// that someone needs to see.
  async logout(sessionId: string): Promise<void> {
    const deviceId = await this.resolveSessionDevice(sessionId);

    await this.sessionService.logout(sessionId);

    if (deviceId) {
      await this.clearDevicePushToken(() => this.deviceService.clearPushTokenForDevice(deviceId), {
        sessionId,
        deviceId,
      });
    }
  }

  /// Logout-everywhere, with the same guarantees as `logout`: every session is
  /// revoked first, then every device this user holds is made undeliverable.
  /// Cleanup failure never fails the logout.
  async logoutAll(userId: string): Promise<void> {
    await this.sessionService.logoutAll(userId);

    await this.clearDevicePushToken(() => this.deviceService.clearPushTokensForUser(userId), {
      userId,
    });
  }

  /// Best-effort read. Isolated so a lookup failure cannot stand between a user
  /// and being logged out; the cost of returning null is one uncleaned token,
  /// which the invalid-token sweep and the next registration both correct.
  private async resolveSessionDevice(sessionId: string): Promise<string | null> {
    try {
      return await this.sessionService.deviceIdFor(sessionId);
    } catch (err) {
      logger.error(
        { err, sessionId },
        '[auth] could not resolve the session device during logout; push token left in place',
      );
      return null;
    }
  }

  /// Runs a token-clearing operation without letting it affect the logout.
  ///
  /// Logged at error level, not warn: the session is gone but a device may still
  /// be deliverable, and that residue does not resolve itself until the token is
  /// rotated, reported invalid by FCM, or claimed by another account.
  private async clearDevicePushToken(
    clear: () => Promise<number>,
    context: Record<string, unknown>,
  ): Promise<void> {
    try {
      const cleared = await clear();
      if (cleared > 0) {
        logger.info({ ...context, cleared }, '[auth] push token cleared on logout');
      }
    } catch (err) {
      logger.error(
        { ...context, err },
        '[auth] logout succeeded but clearing the device push token failed; ' +
          'the device may still receive notifications until its token is rotated or invalidated',
      );
    }
  }
  async listSessions(userId: string): Promise<UserSession[]> {
    return this.sessionService.listSessions(userId);
  }
  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    return this.sessionService.revokeForUser(userId, sessionId);
  }
  async listDevices(
    userId: string,
    sessionId: string,
  ): Promise<{
    devices: UserDevice[];
    currentDeviceId: string | null;
  }> {
    const [devices, currentDeviceId] = await Promise.all([
      this.deviceService.listDevices(userId),
      this.sessionService.deviceIdFor(sessionId),
    ]);
    return { devices, currentDeviceId };
  }
  async revokeDevice(userId: string, deviceId: string): Promise<number | null> {
    return this.deviceService.revokeForUser(userId, deviceId);
  }

  /// Refresh the FCM push token for the caller's current (or named) device.
  async updatePushToken(
    userId: string,
    sessionId: string,
    fcmToken: string,
    deviceId?: string,
  ): Promise<{ deviceId: string; fcmToken: string }> {
    return this.deviceService.updateFcmToken(userId, sessionId, fcmToken, deviceId);
  }

  async grantRole(
    userId: string,
    roleSlug: string,
    options: {
      grantedBy?: string | null;
      expiresAt?: Date | null;
    } = {},
  ): Promise<boolean> {
    const role = await this.roleRepository.findBySlug(roleSlug);
    if (!role) throw new Error(`Role "${roleSlug}" is not seeded`);
    const granted = await this.transactionManager.execute((tx) =>
      this.grantRoleInTransaction(userId, roleSlug, options, tx),
    );
    if (granted) await this.epochService.bump(userId);
    return granted;
  }
  async revokeRole(
    userId: string,
    roleSlug: string,
    options: {
      revokedBy?: string | null;
      reason?: string | null;
    } = {},
  ): Promise<boolean> {
    const role = await this.roleRepository.findBySlug(roleSlug);
    if (!role) throw new Error(`Role "${roleSlug}" is not seeded`);
    const revoked = await this.transactionManager.execute((tx) =>
      this.revokeRoleInTransaction(userId, roleSlug, options, tx),
    );
    if (revoked) await this.epochService.bump(userId);
    return revoked;
  }
  /// `grantRole` inside a caller's transaction, for callers that change roles as part of a
  /// larger write (staff management). The `account.role.granted` event is published in the
  /// same transaction, so `EpochInvalidationConsumer` retires stale claims durably. The
  /// caller still owns the epoch bump after commit: that is what makes it immediate.
  async grantRoleInTransaction(
    userId: string,
    roleSlug: string,
    options: {
      grantedBy?: string | null;
      expiresAt?: Date | null;
      epochAlreadyInvalidated?: boolean;
    },
    tx: TransactionClient,
  ): Promise<boolean> {
    const role = await this.roleRepository.findBySlug(roleSlug, tx);
    if (!role) throw new Error(`Role "${roleSlug}" is not seeded`);
    const active = await this.roleRepository.findActiveAssignment(userId, role.id, undefined, tx);
    if (active) return false;
    await this.roleRepository.grant(
      {
        userId,
        roleId: role.id,
        ...(options.grantedBy != null ? { grantedBy: options.grantedBy } : {}),
        ...(options.expiresAt != null ? { expiresAt: options.expiresAt } : {}),
      },
      tx,
    );
    await this.eventPublisher.publish(
      authEvent('account.role.granted', {
        subjectUserId: userId,
        data: {
          userId,
          roleSlug,
          ...(options.grantedBy != null ? { grantedBy: options.grantedBy } : {}),
          ...(options.expiresAt != null ? { expiresAt: options.expiresAt.toISOString() } : {}),
          ...(options.epochAlreadyInvalidated === true ? { epochAlreadyInvalidated: true } : {}),
        },
      }),
      tx,
    );
    return true;
  }
  /// `revokeRole` inside a caller's transaction; same contract as `grantRoleInTransaction`.
  async revokeRoleInTransaction(
    userId: string,
    roleSlug: string,
    options: {
      revokedBy?: string | null;
      reason?: string | null;
      epochAlreadyInvalidated?: boolean;
    },
    tx: TransactionClient,
  ): Promise<boolean> {
    const role = await this.roleRepository.findBySlug(roleSlug, tx);
    if (!role) throw new Error(`Role "${roleSlug}" is not seeded`);
    const count = await this.roleRepository.revoke(userId, role.id, undefined, tx);
    if (count === 0) return false;
    await this.eventPublisher.publish(
      authEvent('account.role.revoked', {
        subjectUserId: userId,
        data: {
          userId,
          roleSlug,
          ...(options.revokedBy != null ? { revokedBy: options.revokedBy } : {}),
          ...(options.reason != null ? { reason: options.reason } : {}),
          ...(options.epochAlreadyInvalidated === true ? { epochAlreadyInvalidated: true } : {}),
        },
      }),
      tx,
    );
    return true;
  }
  async activate(userId: string): Promise<void> {
    await this.transactionManager.execute(async (tx) => {
      await this.activateInTransaction(userId, tx);
      await this.eventPublisher.publish(
        authEvent('account.reactivated', {
          subjectUserId: userId,
          data: { userId, actor: 'system' },
        }),
        tx,
      );
    });
  }
  async activateInTransaction(userId: string, tx: TransactionClient): Promise<void> {
    await this.userRepository.updateStatus(userId, 'ACTIVE', tx);
  }
  async deactivateInTransaction(
    userId: string,
    tx: TransactionClient,
  ): Promise<{
    alreadyDeactivated: boolean;
    sessionsRevoked: number;
  }> {
    const user = await this.userRepository.findById(userId, tx);
    if (user?.status === 'DEACTIVATED') {
      return { alreadyDeactivated: true, sessionsRevoked: 0 };
    }
    await this.userRepository.updateStatus(userId, 'DEACTIVATED', tx);
    const sessionsRevoked = await this.sessionService.revokeAllInTransaction(
      userId,
      'deactivated',
      tx,
    );
    return { alreadyDeactivated: false, sessionsRevoked };
  }
  async suspend(userId: string): Promise<void> {
    await this.transactionManager.execute(async (tx) => {
      await this.userRepository.updateStatus(userId, 'SUSPENDED', tx);
      await this.eventPublisher.publish(
        authEvent('account.suspended', {
          subjectUserId: userId,
          data: { userId, actor: 'system' },
        }),
        tx,
      );
    });
    await this.sessionService.logoutAll(userId, 'suspension');
  }
  private async resolveAccount(
    phoneNumber: string,
    tx: TransactionClient,
  ): Promise<{
    user: User;
    isNew: boolean;
  }> {
    const existing = await this.userRepository.findActiveByPhone(phoneNumber, tx);
    if (existing) {
      let user = existing;
      if (!user.isPhoneVerified || user.status === 'UNVERIFIED') {
        await this.userRepository.markPhoneVerified(user.id, tx);
        user = await this.userRepository.updateStatus(user.id, 'ACTIVE', tx);
      }
      await this.ensureDefaultRole(user.id, tx);
      return { user, isNew: false };
    }
    try {
      const created = await this.userRepository.create(
        { phoneNumber, status: 'ACTIVE', isPhoneVerified: true },
        tx,
      );
      await this.ensureDefaultRole(created.id, tx);
      return { user: created, isNew: true };
    } catch (err) {
      if (!isPhoneAlreadyTakenError(err)) throw err;
      const winner = await this.userRepository.findActiveByPhone(phoneNumber, tx);
      if (!winner) throw err;
      await this.ensureDefaultRole(winner.id, tx);
      return { user: winner, isNew: false };
    }
  }
  private assertAuthenticatable(user: Pick<User, 'status' | 'deletedAt'>): void {
    if (user.deletedAt !== null) throw new AccountSuspendedError('This account no longer exists');
    if (user.status === 'DEACTIVATED') throw new AccountDeactivatedError();
    if (user.status !== 'ACTIVE') throw new AccountSuspendedError();
  }
  private async ensureDefaultRole(userId: string, tx: TransactionClient): Promise<void> {
    const role = await this.roleRepository.findBySlug(DEFAULT_ROLE_SLUG, tx);
    if (!role) throw new Error(`Default role "${DEFAULT_ROLE_SLUG}" is not seeded`);
    const active = await this.roleRepository.findActiveAssignment(userId, role.id, undefined, tx);
    if (!active) await this.roleRepository.grant({ userId, roleId: role.id }, tx);
  }
  private async resolveActiveRoles(userId: string): Promise<string[]> {
    const user = await this.userRepository.findById(userId);
    if (!user) throw new AccountSuspendedError();
    this.assertAuthenticatable(user);
    return this.roleRepository.findActiveRoleSlugs(userId);
  }
  private capForRoles(roles: string[]): number {
    const privileged = this.isStaff(roles);
    return privileged
      ? this.sessionConfig.privilegedMaxConcurrentSessions
      : this.sessionConfig.maxConcurrentSessions;
  }
  private isStaff(roles: string[]): boolean {
    return roles.some((role) => isStaffRoleSlug(role));
  }
  private opaqueOtpAck(): SendOtpResult {
    return {
      challengeId: uuidV7(),
      expiresInSec: 300,
      resendAvailableInSec: 60,
    };
  }
  private async runVerifyAdminOtp(input: VerifyOtpInput): Promise<AuthLoginResult> {
    await this.otpService.verify({
      phoneNumber: input.phoneNumber,
      purpose: AUTH_OTP_PURPOSE,
      loginRoute: 'admin',
      code: input.code,
      ...(input.challengeId ? { challengeId: input.challengeId } : {}),
    });
    const user = await this.userRepository.findActiveByPhone(input.phoneNumber);
    if (!user) throw new InvalidCredentialsError();
    this.assertAuthenticatable(user);
    const roles = await this.roleRepository.findActiveRoleSlugs(user.id);
    if (!this.isStaff(roles)) throw new InvalidCredentialsError();
    return this.openAdminSession({
      user,
      roles,
      loginMethod: 'admin_otp',
      ...(input.device != null ? { device: input.device } : {}),
      ...(input.ip !== undefined ? { ip: input.ip } : {}),
      ...(input.userAgent !== undefined ? { userAgent: input.userAgent } : {}),
    });
  }
  private async runLoginAdminPassword(input: AdminPasswordLoginInput): Promise<AuthLoginResult> {
    const email = input.email.trim().toLowerCase();
    const user = await this.userRepository.findActiveByEmail(email);
    const ok = verifyPassword(input.password, user?.passwordHash);
    if (!user || !ok) throw new InvalidCredentialsError();
    this.assertAuthenticatable(user);
    const roles = await this.roleRepository.findActiveRoleSlugs(user.id);
    if (!this.isStaff(roles)) throw new InvalidCredentialsError();
    return this.openAdminSession({
      user,
      roles,
      loginMethod: 'admin_password',
      device: { platform: 'WEB' },
      ...(input.ip !== undefined ? { ip: input.ip } : {}),
      ...(input.userAgent !== undefined ? { userAgent: input.userAgent } : {}),
    });
  }
  private async resolveAdminSecurityPolicy(): Promise<{
    sessionMaxConcurrent: number;
    sessionTtlSeconds: number;
  }> {
    const fallbackMax = this.sessionConfig.privilegedMaxConcurrentSessions;
    const fallbackTtl = this.jwtConfig.refreshTtlSeconds;
    try {
      const { container } = await import('@core/di.js');
      if (container && container.hasRegistration('systemSettingService')) {
        const raw = await container
          .resolve<SystemSettingService>('systemSettingService')
          .getSettingValue('security.policy');
        if (raw) {
          const parsed = JSON.parse(raw) as {
            sessionMaxConcurrent?: unknown;
            sessionTtlHours?: unknown;
          };
          const maxConc =
            typeof parsed.sessionMaxConcurrent === 'number' && parsed.sessionMaxConcurrent >= 1
              ? Math.floor(parsed.sessionMaxConcurrent)
              : fallbackMax;
          const ttlSec =
            typeof parsed.sessionTtlHours === 'number' && parsed.sessionTtlHours >= 1
              ? Math.floor(parsed.sessionTtlHours * 3600)
              : fallbackTtl;
          return { sessionMaxConcurrent: maxConc, sessionTtlSeconds: ttlSec };
        }
      }
    } catch {
      // Fallback safely to env defaults
    }
    return { sessionMaxConcurrent: fallbackMax, sessionTtlSeconds: fallbackTtl };
  }

  private async openAdminSession(input: {
    user: User;
    roles: string[];
    loginMethod: string;
    device?: DeviceContext;
    ip?: string | null;
    userAgent?: string | null;
  }): Promise<AuthLoginResult> {
    const securityPolicy = await this.resolveAdminSecurityPolicy();
    const outcome = await this.transactionManager.execute(async (tx) => {
      if (await this.userProfileRepository.ensureExists(input.user.id, tx)) {
        await this.eventPublisher.publish(
          userEvent('user.profile.created', {
            subjectUserId: input.user.id,
            data: { userId: input.user.id },
          }),
          tx,
        );
      }
      const device = await this.deviceService.register(
        { userId: input.user.id, platform: 'WEB', ...input.device },
        tx,
      );
      const session = await this.sessionService.createInTransaction(
        {
          userId: input.user.id,
          deviceId: device.id,
          loginMethod: input.loginMethod,
          expiresAt: new Date(Date.now() + securityPolicy.sessionTtlSeconds * 1000),
          ...(input.ip != null ? { ipAddress: input.ip } : {}),
          ...(input.userAgent != null ? { userAgent: input.userAgent } : {}),
        },
        tx,
      );
      await this.userRepository.updateLastLoginAt(input.user.id, new Date(), tx);
      const pair = await this.tokenService.issuePair(
        { userId: input.user.id, sessionId: session.id, roles: input.roles },
        tx,
      );
      await this.eventPublisher.publish(
        authEvent('auth.login.succeeded', {
          subjectUserId: input.user.id,
          sessionId: session.id,
          data: {
            userId: input.user.id,
            sessionId: session.id,
            deviceId: device.id,
            isNewAccount: false,
            loginMethod: input.loginMethod,
          },
        }),
        tx,
      );
      await this.eventPublisher.publish(
        authEvent('auth.session.created', {
          aggregateId: session.id,
          subjectUserId: input.user.id,
          sessionId: session.id,
          data: {
            userId: input.user.id,
            sessionId: session.id,
            deviceId: device.id,
            expiresAt: session.expiresAt.toISOString(),
          },
        }),
        tx,
      );
      await tx.adminSession.create({
        data: {
          userId: input.user.id,
          expiresAt: session.expiresAt,
          ...(input.ip != null ? { ipAddress: input.ip } : {}),
          ...(input.userAgent != null ? { userAgent: input.userAgent } : {}),
        },
      });
      const profile = await this.userProfileRepository.findByUserId(input.user.id, tx);
      const name = [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || null;
      return { session, pair, name };
    });
    await this.sessionService.enforceCap(
      input.user.id,
      this.isStaff(input.roles)
        ? securityPolicy.sessionMaxConcurrent
        : this.capForRoles(input.roles),
      outcome.session.id,
    );
    const permissions = await this.permissionRepository.findAllowedCodesForUser(input.user.id);
    return {
      ...outcome.pair,
      user: {
        id: input.user.id,
        status: input.user.status,
        roles: input.roles,
        permissions,
        isNew: false,
        email: input.user.email,
        phoneNumber: input.user.phoneNumber,
        name: outcome.name,
      },
    };
  }

  async getMe(userId: string): Promise<AuthLoginResult['user']> {
    const user = await this.userRepository.findById(userId);
    if (!user || user.deletedAt) throw new InvalidCredentialsError();
    this.assertAuthenticatable(user);
    const [roles, permissions, profile] = await Promise.all([
      this.roleRepository.findActiveRoleSlugs(user.id),
      this.permissionRepository.findAllowedCodesForUser(user.id),
      this.userProfileRepository.findByUserId(user.id),
    ]);
    const name = [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || null;
    return {
      id: user.id,
      status: user.status,
      roles,
      permissions,
      isNew: false,
      email: user.email,
      phoneNumber: user.phoneNumber,
      name,
    };
  }
}

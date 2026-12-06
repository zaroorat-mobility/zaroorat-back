import { randomBytes } from 'node:crypto';
import { container } from '@core/di';
import { DatabaseService, TransactionManager } from '@core/database';
import type { SystemSettingService } from '@modules/admin/system-settings/services/system-setting.service.js';
import type { TransactionClient } from '@core/database/TransactionManager';
import type { User, UserRoleAssignment, Role } from '@core/database/types';
import {
  END_USER_ROLE_SLUGS,
  SYSTEM_ADMIN_ROLE_SLUG,
  type StaffRoleSlug,
  isAssignableStaffRoleSlug,
  isStaffRoleSlug,
} from '@modules/auth/constants/auth.constants.js';
import { PermissionRepository } from '@modules/auth/repositories/permission.repository.js';
import { RoleRepository } from '@modules/auth/repositories/role.repository.js';
import { UserRepository } from '@modules/auth/repositories/user.repository.js';
import type { AuthService } from '@modules/auth/services/auth.service.js';
import type { SessionService } from '@modules/auth/services/session/session.service.js';
import type { EpochService } from '@modules/auth/services/token/epoch.service.js';
import { hashPassword } from '@modules/auth/utils/password.js';
import { room, type RealtimeGateway } from '@modules/realtime/index.js';
import { UserProfileRepository } from '@modules/users/repositories/user-profile.repository.js';
import { recordAdminAction, type AuditActor } from '../audit/index.js';
import type { AdminRbacService } from '../rbac-management/rbac.service.js';
import type { StaffInviteNotificationSummary, StaffInviteService } from './staff-invite.service.js';
import {
  StaffConflictError,
  StaffForbiddenError,
  StaffNotFoundError,
  StaffValidationError,
} from './staff.errors.js';
import type { CreateStaffBody, ListStaffQuery, UpdateStaffBody } from './staff.schemas.js';

type StaffUserRow = User & {
  profile: { firstName: string | null; lastName: string | null } | null;
  roleAssignments: Array<UserRoleAssignment & { role: Role }>;
};

export interface StaffUserDto {
  id: string;
  name: string;
  email: string;
  phone: string;
  role: string;
  status: 'active' | 'inactive';
  lastLogin: string | null;
  permissions: string[];
  createdAt: string;
  updatedAt: string;
}

const STAFF_PRIORITY: StaffRoleSlug[] = ['system_admin', 'admin', 'support', 'finance'];

function pickStaffRole(slugs: string[]): string | null {
  for (const role of STAFF_PRIORITY) {
    if (slugs.includes(role)) return role;
  }
  return slugs.find((slug) => isStaffRoleSlug(slug)) ?? null;
}

/// The active staff (non end-user) role slugs a staff row holds, de-duplicated.
function staffRoleSlugs(row: { roleAssignments: Array<{ role: { slug: string } }> }): string[] {
  return [
    ...new Set(row.roleAssignments.map((a) => a.role.slug).filter((slug) => isStaffRoleSlug(slug))),
  ];
}

function displayName(
  profile: { firstName: string | null; lastName: string | null } | null,
  email: string | null,
): string {
  const parts = [profile?.firstName, profile?.lastName].filter(Boolean);
  if (parts.length > 0) return parts.join(' ');
  return email ?? 'Staff user';
}

export class AdminStaffService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly userRepository: UserRepository,
    private readonly userProfileRepository: UserProfileRepository,
    private readonly roleRepository: RoleRepository,
    private readonly permissionRepository: PermissionRepository,
    private readonly transactionManager: TransactionManager,
    private readonly authService: AuthService,
    private readonly sessionService: SessionService,
    private readonly epochService: EpochService,
    private readonly staffInviteService: StaffInviteService,
    private readonly adminRbacService: AdminRbacService,
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async listAssignableRoles() {
    return this.adminRbacService.listRoles();
  }

  async list(query: ListStaffQuery): Promise<{
    data: StaffUserDto[];
    meta: { currentPage: number; totalPages: number; pageSize: number; totalCount: number };
  }> {
    const skip = (query.page - 1) * query.limit;
    const { rows, totalCount } = await this.queryStaff({
      skip,
      take: query.limit,
      ...(query.search ? { search: query.search } : {}),
    });
    const data = await Promise.all(rows.map((row) => this.toDto(row)));
    const totalPages = Math.max(1, Math.ceil(totalCount / query.limit));
    return {
      data,
      meta: {
        currentPage: query.page,
        totalPages,
        pageSize: query.limit,
        totalCount,
      },
    };
  }

  async getById(id: string): Promise<StaffUserDto> {
    const row = await this.findStaffRow(id);
    if (!row) throw new StaffNotFoundError();
    return this.toDto(row);
  }

  async create(
    input: CreateStaffBody,
    actor: AuditActor,
    portalBaseUrl?: string,
  ): Promise<StaffUserDto & { notification?: StaffInviteNotificationSummary }> {
    const emailTaken = await this.userRepository.findActiveByEmail(input.email);
    if (emailTaken) throw new StaffConflictError('That email is already in use');
    const phoneTaken = await this.userRepository.findActiveByPhone(input.phoneNumber);
    if (phoneTaken) throw new StaffConflictError('That phone number is already in use');

    if (!isAssignableStaffRoleSlug(input.role)) {
      throw new StaffForbiddenError('That role cannot be assigned to staff');
    }
    const role = await this.roleRepository.findBySlug(input.role);
    if (!role) throw new StaffConflictError(`Unknown staff role '${input.role}'`);
    if (input.password) {
      await this.assertPasswordPolicy(input.password);
    }

    // Never leave an account without a strong hash: if created via invite-link flow,
    // seal it with an unguessable internal random credential until setup-password completes.
    const rawCredential = input.password ?? randomBytes(48).toString('hex');

    const created = await this.transactionManager.execute(async (tx) => {
      const user = await this.userRepository.create(
        {
          phoneNumber: input.phoneNumber,
          email: input.email,
          passwordHash: hashPassword(rawCredential),
          status: 'ACTIVE',
          isPhoneVerified: true,
          isEmailVerified: Boolean(input.password),
        },
        tx,
      );
      await this.userProfileRepository.update(
        user.id,
        { firstName: input.firstName, lastName: input.lastName || null },
        tx,
      );
      await this.authService.grantRoleInTransaction(
        user.id,
        role.slug,
        { grantedBy: actor.actorId },
        tx,
      );
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'staff_user',
        entityId: user.id,
        summary: `Staff account created with role ${role.slug}`,
        after: {
          roles: [role.slug],
          status: 'ACTIVE',
          setupMode: input.password ? 'temporary_password' : 'invite_link',
        },
        result: 'SUCCESS',
      });
      return user.id;
    });

    const dto = await this.getById(created);
    const notification = await this.staffInviteService.sendNewAdminNotifications({
      userId: dto.id,
      fullName: dto.name,
      email: dto.email,
      phoneNumber: dto.phone,
      roleSlug: role.slug,
      roleName: role.name,
      ...(portalBaseUrl ? { portalBaseUrl } : {}),
    });

    return { ...dto, notification };
  }

  async resendInvite(
    id: string,
    actor: AuditActor,
    portalBaseUrl?: string,
  ): Promise<StaffInviteNotificationSummary> {
    const row = await this.findStaffRow(id);
    if (!row || !row.email) throw new StaffNotFoundError();
    const roleSlug = pickStaffRole(staffRoleSlugs(row)) ?? 'admin';
    const role = await this.roleRepository.findBySlug(roleSlug);

    const notification = await this.staffInviteService.sendNewAdminNotifications({
      userId: row.id,
      fullName: displayName(row.profile, row.email),
      email: row.email,
      phoneNumber: row.phoneNumber,
      roleSlug,
      roleName: role?.name ?? roleSlug,
      ...(portalBaseUrl ? { portalBaseUrl } : {}),
    });

    await this.transactionManager.execute(async (tx) => {
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'staff_user',
        entityId: row.id,
        summary: `Password setup link re-sent to ${row.email}`,
        after: {
          setupLinkIssued: notification.setupLinkIssued,
          emailSent: notification.emailSent,
          smsSent: notification.smsSent,
        },
        result: 'SUCCESS',
      });
    });

    return notification;
  }

  async update(id: string, input: UpdateStaffBody, actor: AuditActor): Promise<StaffUserDto> {
    const row = await this.findStaffRow(id);
    if (!row) throw new StaffNotFoundError();
    const previousStaffRoles = staffRoleSlugs(row);
    if (previousStaffRoles.includes(SYSTEM_ADMIN_ROLE_SLUG)) {
      const actorRoles = await this.roleRepository.findActiveRoleSlugs(actor.actorId);
      if (!actorRoles.includes(SYSTEM_ADMIN_ROLE_SLUG)) {
        throw new StaffForbiddenError('Super Admin accounts can only be modified by a Super Admin');
      }
    }

    if (input.email && input.email !== row.email) {
      const emailTaken = await this.userRepository.findActiveByEmail(input.email);
      if (emailTaken && emailTaken.id !== id) {
        throw new StaffConflictError('That email is already in use');
      }
    }

    if (input.phoneNumber && input.phoneNumber !== row.phoneNumber) {
      const phoneTaken = await this.userRepository.findActiveByPhone(input.phoneNumber);
      if (phoneTaken && phoneTaken.id !== id) {
        throw new StaffConflictError('That phone number is already in use');
      }
    }

    if (input.role && !isAssignableStaffRoleSlug(input.role)) {
      throw new StaffForbiddenError('That role cannot be assigned to staff');
    }

    const nextRole = input.role ? await this.roleRepository.findBySlug(input.role) : null;
    if (input.role && !nextRole) {
      throw new StaffConflictError(`Unknown staff role '${input.role}'`);
    }

    const roleChanges = !!nextRole && pickStaffRole(previousStaffRoles) !== nextRole.slug;
    const passwordReset = !!input.password;
    if (input.password) {
      await this.assertPasswordPolicy(input.password);
    }
    // Either change retires every access token the user holds (invalidateTokens).
    const invalidates = roleChanges || passwordReset;
    const changedFields = [
      ...(input.firstName !== undefined || input.lastName !== undefined ? ['name'] : []),
      ...(input.email !== undefined && input.email !== row.email ? ['email'] : []),
      ...(input.phoneNumber !== undefined && input.phoneNumber !== row.phoneNumber
        ? ['phoneNumber']
        : []),
      ...(passwordReset ? ['password'] : []),
      ...(roleChanges ? ['role'] : []),
    ];

    await this.transactionManager.execute(async (tx: TransactionClient) => {
      if (input.firstName !== undefined || input.lastName !== undefined) {
        await this.userProfileRepository.update(
          id,
          {
            ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
            ...(input.lastName !== undefined ? { lastName: input.lastName ?? null } : {}),
          },
          tx,
        );
      }

      if (input.email !== undefined) {
        await this.userRepository.updateEmail(id, input.email, tx);
      }

      if (input.phoneNumber !== undefined) {
        await this.userRepository.updatePhoneNumber(id, input.phoneNumber, tx);
      }

      if (input.password) {
        await (tx ?? this.databaseService.client).user.update({
          where: { id },
          data: { passwordHash: hashPassword(input.password) },
        });
      }

      if (roleChanges && nextRole) {
        // AdminStaffService invalidates the epoch atomically inside and right after
        // the transaction, so the outbox consumer skips a delayed second bump.
        for (const slug of previousStaffRoles) {
          await this.authService.revokeRoleInTransaction(
            id,
            slug,
            {
              revokedBy: actor.actorId,
              reason: 'staff_role_changed',
              epochAlreadyInvalidated: true,
            },
            tx,
          );
        }
        await this.authService.grantRoleInTransaction(
          id,
          nextRole.slug,
          { grantedBy: actor.actorId, epochAlreadyInvalidated: true },
          tx,
        );
      }

      // An administrator setting a password is a credential reset: no session opened
      // with the previous password may continue, and no refresh token may renew one.
      const sessionsRevoked = passwordReset
        ? await this.sessionService.revokeAllInTransaction(id, 'staff_password_reset', tx)
        : 0;

      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'staff_user',
        entityId: id,
        summary: roleChanges
          ? `Staff role changed from ${previousStaffRoles.join(', ') || 'none'} to ${nextRole?.slug}`
          : 'Staff account updated',
        before: { roles: previousStaffRoles },
        after: {
          roles: roleChanges && nextRole ? [nextRole.slug] : previousStaffRoles,
          changedFields,
          tokensInvalidated: invalidates,
          sessionsRevoked,
        },
        result: 'SUCCESS',
      });

      // Inside the transaction: if the revocation store cannot be written, the change aborts.
      if (invalidates) await this.invalidateTokens(id);
    });

    // After commit: retires a token refreshed between the two bumps with pre-change roles.
    if (invalidates) {
      await this.invalidateTokens(id);
      if (roleChanges && nextRole) {
        this.realtimeGateway?.emitAccessChangedToUser(id, {
          reason: 'role_changed',
          roleSlug: nextRole.slug,
        });
      }
    }
    return this.getById(id);
  }

  async remove(id: string, actor: AuditActor): Promise<void> {
    if (id === actor.actorId) {
      throw new StaffForbiddenError('You cannot remove your own admin account');
    }
    const row = await this.findStaffRow(id);
    if (!row) throw new StaffNotFoundError();
    const previousStaffRoles = staffRoleSlugs(row);
    if (previousStaffRoles.includes(SYSTEM_ADMIN_ROLE_SLUG)) {
      throw new StaffForbiddenError(
        'Super Admin accounts cannot be deleted from panel user management',
      );
    }

    await this.transactionManager.execute(async (tx: TransactionClient) => {
      for (const slug of previousStaffRoles) {
        await this.authService.revokeRoleInTransaction(
          id,
          slug,
          {
            revokedBy: actor.actorId,
            reason: 'staff_removed',
            epochAlreadyInvalidated: true,
          },
          tx,
        );
      }
      await this.userRepository.updateStatus(id, 'DEACTIVATED', tx);
      // Sessions and refresh tokens end with the account, so nothing can be renewed.
      const sessionsRevoked = await this.sessionService.revokeAllInTransaction(
        id,
        'staff_removed',
        tx,
      );
      await recordAdminAction(tx, {
        ...actor,
        action: 'DELETE',
        entityType: 'staff_user',
        entityId: id,
        summary: `Staff account removed (was ${previousStaffRoles.join(', ') || 'no staff role'})`,
        before: { roles: previousStaffRoles, status: row.status },
        after: { roles: [], status: 'DEACTIVATED', tokensInvalidated: true, sessionsRevoked },
        result: 'SUCCESS',
      });
      await this.invalidateTokens(id);
    });

    await this.invalidateTokens(id);
    this.realtimeGateway?.emitAccessChangedToUser(id, { reason: 'account_removed' });
    this.realtimeGateway?.disconnectRooms(room.user(id));
  }

  /// Retires every access token the user holds by bumping their epoch, which
  /// `authenticate` checks on every request and the socket handshake checks on connect.
  /// Callers bump twice: inside the transaction, so a revocation store that cannot be
  /// written aborts the change instead of leaving old claims valid (fail closed); and
  /// after commit, so a token refreshed between the two, whose roles were read before
  /// the change committed, is retired too.
  private async assertPasswordPolicy(password: string): Promise<void> {
    let minLen = 8;
    try {
      if (container.hasRegistration('systemSettingService')) {
        const raw = await container
          .resolve<SystemSettingService>('systemSettingService')
          .getSettingValue('security.policy');
        if (raw) {
          const parsed = JSON.parse(raw) as { passwordMinLength?: unknown };
          if (typeof parsed.passwordMinLength === 'number' && parsed.passwordMinLength >= 8) {
            minLen = Math.floor(parsed.passwordMinLength);
          }
        }
      }
    } catch {
      // Safe fallback to schema minimum 8 when DI/DB is unavailable
    }
    if (password.length < minLen) {
      throw new StaffValidationError(
        `Password must be at least ${minLen} characters per platform security policy`,
      );
    }
  }

  private async invalidateTokens(userId: string): Promise<void> {
    await this.epochService.bump(userId);
  }

  private staffWhere(search?: string) {
    const staffFilter = {
      deletedAt: null,
      roleAssignments: {
        some: {
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          role: { slug: { notIn: [...END_USER_ROLE_SLUGS] } },
        },
      },
    };
    if (!search) return staffFilter;
    return {
      AND: [
        staffFilter,
        {
          OR: [
            { email: { contains: search, mode: 'insensitive' as const } },
            { phoneNumber: { contains: search } },
            { profile: { firstName: { contains: search, mode: 'insensitive' as const } } },
            { profile: { lastName: { contains: search, mode: 'insensitive' as const } } },
          ],
        },
      ],
    };
  }

  private async queryStaff(params: {
    skip: number;
    take: number;
    search?: string;
  }): Promise<{ rows: StaffUserRow[]; totalCount: number }> {
    const where = this.staffWhere(params.search);
    const [rows, totalCount] = await Promise.all([
      this.databaseService.client.user.findMany({
        where,
        include: {
          profile: true,
          roleAssignments: { where: { revokedAt: null }, include: { role: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: params.skip,
        take: params.take,
      }) as Promise<StaffUserRow[]>,
      this.databaseService.client.user.count({ where }),
    ]);
    return { rows, totalCount };
  }

  private async findStaffRow(id: string): Promise<StaffUserRow | null> {
    const row = (await this.databaseService.client.user.findFirst({
      where: { id, ...this.staffWhere() },
      include: {
        profile: true,
        roleAssignments: { where: { revokedAt: null }, include: { role: true } },
      },
    })) as StaffUserRow | null;
    return row;
  }

  private async toDto(row: StaffUserRow): Promise<StaffUserDto> {
    const slugs = row.roleAssignments.map((assignment) => assignment.role.slug);
    const role = pickStaffRole(slugs);
    if (!role) throw new StaffNotFoundError();
    const permissions = await this.permissionRepository.findAllowedCodesForUser(row.id);
    return {
      id: row.id,
      name: displayName(row.profile, row.email),
      email: row.email ?? '',
      phone: row.phoneNumber,
      role,
      status: row.status === 'ACTIVE' ? 'active' : 'inactive',
      lastLogin: row.lastLoginAt?.toISOString() ?? null,
      permissions,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

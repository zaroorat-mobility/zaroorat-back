import {
  END_USER_ROLE_SLUGS,
  LOCKED_PERMISSION_CODES,
  SYSTEM_ADMIN_ROLE_SLUG,
  isAssignableStaffRoleSlug,
} from '@modules/auth/constants/auth.constants.js';
import { TransactionManager } from '@core/database';
import { EventPublisher } from '@core/events';
import { authEvent } from '@modules/auth/events/index.js';
import { PermissionRepository } from '@modules/auth/repositories/permission.repository.js';
import { RoleRepository } from '@modules/auth/repositories/role.repository.js';
import type { EpochService } from '@modules/auth/services/token/epoch.service.js';
import type { RealtimeGateway } from '@modules/realtime/index.js';
import { recordAdminAction, type AuditActor } from '../audit/index.js';
import { RbacConflictError, RbacForbiddenError, RbacNotFoundError } from './rbac.errors.js';
import type { CreateRoleBody } from './rbac.schemas.js';

const LOCKED = new Set<string>(LOCKED_PERMISSION_CODES);
const RETIRED_PERMISSIONS = new Set<string>(['school:read', 'carpooling:read']);
const RESERVED_ROLE_SLUGS = new Set<string>([SYSTEM_ADMIN_ROLE_SLUG, ...END_USER_ROLE_SLUGS]);

export function slugifyRoleName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

export class AdminRbacService {
  constructor(
    private readonly roleRepository: RoleRepository,
    private readonly permissionRepository: PermissionRepository,
    private readonly transactionManager: TransactionManager,
    private readonly eventPublisher: EventPublisher,
    private readonly epochService: EpochService,
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async listPermissions() {
    const rows = await this.permissionRepository.listAll();
    return rows
      .filter((row) => !RETIRED_PERMISSIONS.has(row.code))
      .map((row) => ({
        code: row.code,
        resource: row.resource,
        action: row.action,
        description: row.description,
        locked: LOCKED.has(row.code),
      }));
  }

  async listRoles() {
    const roles = await this.roleRepository.listAssignableStaffRoles([
      SYSTEM_ADMIN_ROLE_SLUG,
      ...END_USER_ROLE_SLUGS,
    ]);
    const countsByRole = await this.roleRepository.countActiveAssignmentsByRoleIds(
      roles.map((r) => r.id),
    );
    return Promise.all(roles.map((role) => this.toRoleDto(role, countsByRole.get(role.id) ?? 0)));
  }

  /// Grants take effect on the next request of every holder without any token change:
  /// `authorize` reads permissions from the database per request, and access tokens
  /// carry role slugs, never permission codes.
  async createRole(input: CreateRoleBody, actor: AuditActor) {
    const slug = slugifyRoleName(input.name);
    if (!slug) {
      throw new RbacConflictError('Role name must include letters or numbers');
    }
    if (RESERVED_ROLE_SLUGS.has(slug)) {
      throw new RbacForbiddenError(`The role '${slug}' is reserved`);
    }
    const existing = await this.roleRepository.findBySlug(slug);
    if (existing) {
      throw new RbacConflictError(`A role named '${slug}' already exists`);
    }

    const codes = input.permissionCodes ?? [];
    if (codes.length > 0) await this.assertGrantable(codes);

    const role = await this.transactionManager.execute(async (tx) => {
      const created = await this.roleRepository.create(
        {
          slug,
          name: input.name.trim(),
          description: input.description ?? null,
          isSystem: false,
        },
        tx,
      );
      if (codes.length > 0) await this.permissionRepository.replaceRoleCodes(created.id, codes, tx);
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'role',
        entityId: created.id,
        summary: `Role ${created.slug} created`,
        after: { slug: created.slug, permissionCodes: [...codes].sort() },
        result: 'SUCCESS',
      });
      return created;
    });
    return this.toRoleDto(role);
  }

  async replaceRolePermissions(slug: string, permissionCodes: string[], actor: AuditActor) {
    if (slug === SYSTEM_ADMIN_ROLE_SLUG) {
      throw new RbacForbiddenError('The system_admin role cannot be edited');
    }
    if (!isAssignableStaffRoleSlug(slug)) {
      throw new RbacForbiddenError('Only staff roles can have their grants changed');
    }
    await this.assertGrantable(permissionCodes);
    const role = await this.roleRepository.findBySlug(slug);
    if (!role) throw new RbacNotFoundError();

    await this.transactionManager.execute(async (tx) => {
      const before = await this.permissionRepository.listCodesForRole(role.id, tx);
      await this.permissionRepository.replaceRoleCodes(role.id, permissionCodes, tx);
      const after = [...new Set(permissionCodes)].sort();
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'role',
        entityId: role.id,
        summary: `Permissions of role ${role.slug} replaced`,
        before: { slug: role.slug, permissionCodes: [...before].sort() },
        after: {
          slug: role.slug,
          permissionCodes: after,
          added: after.filter((code) => !before.includes(code)),
          removed: before.filter((code) => !after.includes(code)).sort(),
        },
        result: 'SUCCESS',
      });
      // HTTP reads permissions per request, but an open socket's dashboard rooms were
      // granted at subscribe time; this is what makes the socket layer decide again.
      await this.eventPublisher.publish(
        authEvent('auth.role.permissions_changed', {
          aggregateId: role.id,
          data: { roleId: role.id, roleSlug: role.slug },
        }),
        tx,
      );
    });
    void this.realtimeGateway?.reauthorizeDashboardRooms();
    void this.realtimeGateway?.emitAccessChangedToRole(role.slug, 'permissions_changed');
    return this.toRoleDto(role, await this.roleCount(role.id));
  }

  async deleteRole(slug: string, actor: AuditActor, reassignToSlug?: string) {
    if (RESERVED_ROLE_SLUGS.has(slug) || !isAssignableStaffRoleSlug(slug)) {
      throw new RbacForbiddenError(`The role '${slug}' is protected and cannot be deleted`);
    }

    const role = await this.roleRepository.findBySlug(slug);
    if (!role) throw new RbacNotFoundError();
    if (role.isSystem) {
      throw new RbacForbiddenError(`Built-in system role '${role.slug}' cannot be deleted`);
    }

    const assignedUserIds = await this.roleRepository.listActiveAssignedUserIds(role.id);
    if (assignedUserIds.length > 0 && !reassignToSlug) {
      throw new RbacConflictError(
        `Role '${role.name}' is currently assigned to ${assignedUserIds.length} active admin user${assignedUserIds.length === 1 ? '' : 's'}. Reassign them before deleting this role.`,
        { assignedUsersCount: assignedUserIds.length, slug: role.slug },
      );
    }

    let targetRole: Awaited<ReturnType<RoleRepository['findBySlug']>> = null;
    if (reassignToSlug) {
      if (reassignToSlug === slug) {
        throw new RbacConflictError(
          'Replacement role must be different from the role being deleted',
        );
      }
      if (!isAssignableStaffRoleSlug(reassignToSlug)) {
        throw new RbacForbiddenError(`Role '${reassignToSlug}' cannot receive staff reassignments`);
      }
      targetRole = await this.roleRepository.findBySlug(reassignToSlug);
      if (!targetRole) {
        throw new RbacNotFoundError(`Replacement role '${reassignToSlug}' was not found`);
      }
    }

    await this.transactionManager.execute(async (tx) => {
      const beforePermissions = await this.permissionRepository.listCodesForRole(role.id, tx);

      for (const userId of assignedUserIds) {
        await this.roleRepository.revoke(userId, role.id, undefined, tx);
        if (targetRole) {
          const existingTarget = await this.roleRepository.findActiveAssignment(
            userId,
            targetRole.id,
            undefined,
            tx,
          );
          if (!existingTarget) {
            await this.roleRepository.grant(
              { userId, roleId: targetRole.id, grantedBy: actor.actorId },
              tx,
            );
          }
          await recordAdminAction(tx, {
            ...actor,
            action: 'UPDATE',
            entityType: 'staff_user',
            entityId: userId,
            summary: `Staff user reassigned from deleted role ${role.slug} to ${targetRole.slug}`,
            before: { role: role.slug },
            after: { role: targetRole.slug, reason: 'role_deleted' },
            result: 'SUCCESS',
          });
        }
      }

      await this.roleRepository.deleteRoleWithRelations(role.id, tx);

      await recordAdminAction(tx, {
        ...actor,
        action: 'DELETE',
        entityType: 'role',
        entityId: role.id,
        summary: targetRole
          ? `Role ${role.slug} deleted and ${assignedUserIds.length} user(s) reassigned to ${targetRole.slug}`
          : `Role ${role.slug} deleted`,
        before: {
          slug: role.slug,
          name: role.name,
          permissionCodes: [...beforePermissions].sort(),
          assignedUsersCount: assignedUserIds.length,
        },
        after: {
          deleted: true,
          reassignedToSlug: targetRole?.slug ?? null,
          reassignedUsersCount: assignedUserIds.length,
        },
        result: 'SUCCESS',
      });

      await this.eventPublisher.publish(
        authEvent('auth.role.permissions_changed', {
          aggregateId: role.id,
          data: { roleId: role.id, roleSlug: role.slug },
        }),
        tx,
      );

      for (const userId of assignedUserIds) {
        await this.epochService.bump(userId);
      }
    });

    for (const userId of assignedUserIds) {
      await this.epochService.bump(userId);
      this.realtimeGateway?.emitAccessChangedToUser(userId, {
        reason: 'role_deleted',
        ...(targetRole ? { roleSlug: targetRole.slug } : {}),
      });
    }
    void this.realtimeGateway?.reauthorizeDashboardRooms();

    return {
      deletedSlug: role.slug,
      reassignedUsersCount: assignedUserIds.length,
      reassignedToSlug: targetRole?.slug ?? null,
    };
  }

  /// Locked codes (rbac:manage, staff:write) and retired codes can never be granted, and every code must exist.
  private async assertGrantable(permissionCodes: string[]): Promise<void> {
    const lockedRequested = permissionCodes.filter(
      (code) => LOCKED.has(code) || RETIRED_PERMISSIONS.has(code),
    );
    if (lockedRequested.length > 0) {
      throw new RbacForbiddenError(
        `These permissions cannot be granted: ${lockedRequested.join(', ')}`,
      );
    }
    const catalog = await this.permissionRepository.listAll();
    const known = new Set(catalog.map((row) => row.code));
    const unknown = permissionCodes.filter((code) => !known.has(code));
    if (unknown.length > 0) {
      throw new RbacConflictError(`Unknown permission codes: ${unknown.join(', ')}`);
    }
  }

  private async roleCount(roleId: string): Promise<number> {
    const map = await this.roleRepository.countActiveAssignmentsByRoleIds([roleId]);
    return map.get(roleId) ?? 0;
  }

  private async toRoleDto(
    role: {
      slug: string;
      name: string;
      description: string | null;
      isSystem: boolean;
      id: string;
    },
    assignedUsersCount = 0,
  ) {
    const codes = await this.permissionRepository.listCodesForRole(role.id);
    return {
      slug: role.slug,
      name: role.name,
      description: role.description,
      isSystem: role.isSystem,
      editable: role.slug !== SYSTEM_ADMIN_ROLE_SLUG,
      assignedUsersCount,
      permissionCodes: codes.filter((code) => !RETIRED_PERMISSIONS.has(code)),
    };
  }
}

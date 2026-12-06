import { BaseRepository, DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import type { Role, UserRoleAssignment } from '@core/database/types';
export interface GrantRoleInput {
  userId: string;
  roleId: string;
  grantedBy?: string | null;
  expiresAt?: Date | null;
}
export class RoleRepository extends BaseRepository {
  constructor(databaseService: DatabaseService) {
    super(databaseService);
  }
  async findBySlug(slug: string, tx?: TransactionClient): Promise<Role | null> {
    return (tx ?? this.client).role.findUnique({ where: { slug } });
  }
  async listBySlugs(slugs: string[]): Promise<Role[]> {
    return this.client.role.findMany({
      where: { slug: { in: slugs } },
      orderBy: { slug: 'asc' },
    });
  }
  async listAssignableStaffRoles(excludedSlugs: string[]): Promise<Role[]> {
    return this.client.role.findMany({
      where: { slug: { notIn: excludedSlugs } },
      orderBy: { slug: 'asc' },
    });
  }
  async create(
    input: {
      slug: string;
      name: string;
      description?: string | null;
      isSystem?: boolean;
    },
    tx?: TransactionClient,
  ): Promise<Role> {
    return (tx ?? this.client).role.create({
      data: {
        slug: input.slug,
        name: input.name,
        description: input.description ?? null,
        isSystem: input.isSystem ?? false,
      },
    });
  }
  async findActiveAssignment(
    userId: string,
    roleId: string,
    now: Date = new Date(),
    tx?: TransactionClient,
  ): Promise<UserRoleAssignment | null> {
    return (tx ?? this.client).userRoleAssignment.findFirst({
      where: {
        userId,
        roleId,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
  }
  async findActiveRoleSlugs(userId: string, now?: Date, tx?: TransactionClient): Promise<string[]> {
    const asOf = now ?? new Date();
    const assignments = await (tx ?? this.client).userRoleAssignment.findMany({
      where: {
        userId,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: asOf } }],
      },
      select: { role: { select: { slug: true } } },
    });
    return assignments.map((assignment) => assignment.role.slug);
  }
  async grant(input: GrantRoleInput, tx?: TransactionClient): Promise<UserRoleAssignment> {
    return (tx ?? this.client).userRoleAssignment.create({
      data: {
        userId: input.userId,
        roleId: input.roleId,
        ...(input.grantedBy != null ? { grantedBy: input.grantedBy } : {}),
        ...(input.expiresAt != null ? { expiresAt: input.expiresAt } : {}),
      },
    });
  }
  async revoke(
    userId: string,
    roleId: string,
    revokedAt: Date = new Date(),
    tx?: TransactionClient,
  ): Promise<number> {
    return (tx ?? this.client).userRoleAssignment
      .updateMany({
        where: { userId, roleId, revokedAt: null },
        data: { revokedAt },
      })
      .then((res) => res.count);
  }
  async countActiveAssignmentsByRoleIds(
    roleIds: string[],
    now: Date = new Date(),
    tx?: TransactionClient,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (roleIds.length === 0) return counts;
    const rows = await (tx ?? this.client).userRoleAssignment.groupBy({
      by: ['roleId'],
      where: {
        roleId: { in: roleIds },
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        user: { deletedAt: null, status: 'ACTIVE' },
      },
      _count: { _all: true },
    });
    for (const row of rows) {
      counts.set(row.roleId, row._count._all);
    }
    return counts;
  }
  async listActiveAssignedUserIds(
    roleId: string,
    now: Date = new Date(),
    tx?: TransactionClient,
  ): Promise<string[]> {
    const rows = await (tx ?? this.client).userRoleAssignment.findMany({
      where: {
        roleId,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        user: { deletedAt: null },
      },
      select: { userId: true },
    });
    return [...new Set(rows.map((r) => r.userId))];
  }
  async deleteRoleWithRelations(roleId: string, tx?: TransactionClient): Promise<void> {
    const db = tx ?? this.client;
    await db.rolePermission.deleteMany({ where: { roleId } });
    await db.userRoleAssignment.deleteMany({ where: { roleId } });
    await db.role.delete({ where: { id: roleId } });
  }
}

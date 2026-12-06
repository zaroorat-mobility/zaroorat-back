import { DatabaseService } from '@core/database';
import type { TransactionClient } from '@core/database/TransactionManager';
import { Prisma } from '../../../../generated/prisma/index.js';
import { lockForAudit, recordAdminAction, type AuditActor } from '../../audit/index.js';
import {
  ReferralCodeConflictError,
  ReferralCodeNotFoundError,
  ReferralProgramNotFoundError,
  ReferralUserNotFoundError,
} from '../referral.errors.js';
import type {
  CreateCodeBody,
  ListCodeOwnersQuery,
  ListCodesQuery,
  UpdateCodeBody,
} from '../schemas.js';

export interface ReferralCodeDto {
  id: string;
  userId: string;
  userName: string | null;
  userEmail: string | null;
  userPhone: string | null;
  programId: string;
  programCode: string;
  programAudience?: 'RIDER' | 'DRIVER';
  code: string;
  usesCount: number;
  maxUses: number | null;
  isActive: boolean;
  status: 'active' | 'inactive';
  createdAt: string;
}

export interface ReferralCodeOwnerDto {
  userId: string;
  displayName: string;
  phoneNumber: string;
  email: string | null;
  codeTag: string | null;
  verificationStatus: string | null;
}

type CodeWithRelations = {
  id: string;
  userId: string;
  programId: string;
  code: string;
  usesCount: number;
  maxUses: number | null;
  isActive: boolean;
  createdAt: Date;
  user?: {
    email: string | null;
    phoneNumber: string;
    profile?: {
      firstName: string | null;
      lastName: string | null;
      referralCode?: string | null;
    } | null;
    driver?: { profile?: { fullLegalName: string | null } | null } | null;
  };
  program?: { code: string; audience?: 'RIDER' | 'DRIVER' };
};

function formatOwnerName(user?: {
  email?: string | null;
  phoneNumber?: string;
  profile?: { firstName: string | null; lastName: string | null } | null;
  driver?: { profile?: { fullLegalName: string | null } | null } | null;
}): string | null {
  if (!user) return null;
  const profileName = [user.profile?.firstName, user.profile?.lastName]
    .filter(Boolean)
    .join(' ')
    .trim();
  if (profileName) return profileName;
  const driverName = user.driver?.profile?.fullLegalName?.trim();
  if (driverName) return driverName;
  return user.email ?? user.phoneNumber ?? null;
}

const CODE_INCLUDE = {
  user: {
    select: {
      email: true,
      phoneNumber: true,
      profile: { select: { firstName: true, lastName: true, referralCode: true } },
      driver: { select: { profile: { select: { fullLegalName: true } } } },
    },
  },
  program: { select: { code: true, audience: true } },
} as const;

export class AdminReferralCodeService {
  constructor(private readonly databaseService: DatabaseService) {}

  private toDto(row: CodeWithRelations): ReferralCodeDto {
    return {
      id: row.id,
      userId: row.userId,
      userName: formatOwnerName(row.user),
      userEmail: row.user?.email ?? null,
      userPhone: row.user?.phoneNumber ?? null,
      programId: row.programId,
      programCode: row.program?.code ?? '',
      ...(row.program?.audience ? { programAudience: row.program.audience } : {}),
      code: row.code,
      usesCount: row.usesCount,
      maxUses: row.maxUses,
      isActive: row.isActive,
      status: row.isActive ? 'active' : 'inactive',
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async assertCodeAvailable(
    tx: TransactionClient,
    normalizedCode: string,
    opts: { excludeCodeId?: string; audience?: 'RIDER' | 'DRIVER'; ownerUserId?: string } = {},
  ): Promise<void> {
    const existingCode = await tx.referralCode.findFirst({
      where: {
        code: { equals: normalizedCode, mode: 'insensitive' },
        ...(opts.excludeCodeId ? { id: { not: opts.excludeCodeId } } : {}),
      },
      select: { id: true },
    });
    if (existingCode) {
      throw new ReferralCodeConflictError(`Referral code "${normalizedCode}" already exists`);
    }

    if (opts.audience === 'RIDER') {
      const profileClash = await tx.userProfile.findFirst({
        where: {
          referralCode: { equals: normalizedCode, mode: 'insensitive' },
          ...(opts.ownerUserId ? { userId: { not: opts.ownerUserId } } : {}),
        },
        select: { userId: true },
      });
      if (profileClash) {
        throw new ReferralCodeConflictError(
          `Referral code "${normalizedCode}" is already assigned to another rider profile`,
        );
      }
    }
  }

  async list(query: ListCodesQuery): Promise<{
    data: ReferralCodeDto[];
    meta: { currentPage: number; totalPages: number; pageSize: number; totalCount: number };
  }> {
    const where: Prisma.ReferralCodeWhereInput = {};
    if (query.status === 'active') where.isActive = true;
    if (query.status === 'inactive') where.isActive = false;
    if (query.programId) where.programId = query.programId;
    if (query.userId) where.userId = query.userId;
    if (query.audience) where.program = { audience: query.audience };
    if (query.search) {
      where.OR = [
        { code: { contains: query.search, mode: 'insensitive' } },
        { user: { email: { contains: query.search, mode: 'insensitive' } } },
        { user: { phoneNumber: { contains: query.search, mode: 'insensitive' } } },
      ];
    }

    const totalCount = await this.databaseService.client.referralCode.count({ where });
    const rows = await this.databaseService.client.referralCode.findMany({
      where,
      include: CODE_INCLUDE,
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    });

    return {
      data: rows.map((r) => this.toDto(r)),
      meta: {
        currentPage: query.page,
        totalPages: Math.max(1, Math.ceil(totalCount / query.limit)),
        pageSize: query.limit,
        totalCount,
      },
    };
  }

  async listOwners(query: ListCodeOwnersQuery): Promise<ReferralCodeOwnerDto[]> {
    const q = query.search?.trim();
    if (query.audience === 'DRIVER') {
      const drivers = await this.databaseService.client.driver.findMany({
        where: {
          deletedAt: null,
          user: { deletedAt: null },
          ...(q
            ? {
                OR: [
                  { driverCode: { contains: q, mode: 'insensitive' } },
                  { profile: { fullLegalName: { contains: q, mode: 'insensitive' } } },
                  { user: { phoneNumber: { contains: q, mode: 'insensitive' } } },
                  { user: { email: { contains: q, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
        include: {
          profile: { select: { fullLegalName: true } },
          user: {
            select: {
              id: true,
              phoneNumber: true,
              email: true,
              profile: { select: { firstName: true, lastName: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: query.limit,
      });

      return drivers.map((drv) => ({
        userId: drv.userId,
        displayName:
          formatOwnerName({
            email: drv.user.email,
            phoneNumber: drv.user.phoneNumber,
            profile: drv.user.profile,
            driver: { profile: drv.profile },
          }) ?? drv.user.phoneNumber,
        phoneNumber: drv.user.phoneNumber,
        email: drv.user.email,
        codeTag: drv.driverCode,
        verificationStatus: drv.verificationStatus,
      }));
    }

    const users = await this.databaseService.client.user.findMany({
      where: {
        deletedAt: null,
        ...(q
          ? {
              OR: [
                { customerCode: { contains: q, mode: 'insensitive' } },
                { phoneNumber: { contains: q, mode: 'insensitive' } },
                { email: { contains: q, mode: 'insensitive' } },
                { profile: { firstName: { contains: q, mode: 'insensitive' } } },
                { profile: { lastName: { contains: q, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      include: {
        profile: { select: { firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit,
    });

    return users.map((usr) => ({
      userId: usr.id,
      displayName: formatOwnerName(usr) ?? usr.phoneNumber,
      phoneNumber: usr.phoneNumber,
      email: usr.email,
      codeTag: usr.customerCode,
      verificationStatus: null,
    }));
  }

  async getById(id: string): Promise<ReferralCodeDto> {
    const row = await this.databaseService.client.referralCode.findUnique({
      where: { id },
      include: CODE_INCLUDE,
    });
    if (!row) throw new ReferralCodeNotFoundError();
    return this.toDto(row);
  }

  async create(body: CreateCodeBody, actor: AuditActor): Promise<ReferralCodeDto> {
    const normalizedCode = body.code.trim().toUpperCase();
    try {
      return await this.databaseService.transactionManager.execute(async (tx) => {
        const program = await tx.referralProgram.findUnique({
          where: { id: body.programId },
          select: { id: true, code: true, audience: true },
        });
        if (!program) throw new ReferralProgramNotFoundError();

        const user = await tx.user.findFirst({
          where: { id: body.userId, deletedAt: null },
          include: {
            profile: { select: { id: true, referralCode: true } },
          },
        });
        if (!user) throw new ReferralUserNotFoundError();

        const existingForUserProgram = await tx.referralCode.findUnique({
          where: { userId_programId: { userId: body.userId, programId: body.programId } },
          select: { id: true, code: true },
        });
        if (existingForUserProgram) {
          throw new ReferralCodeConflictError(
            `Selected user already has referral code "${existingForUserProgram.code}" for this program. Edit the existing code instead.`,
          );
        }

        await this.assertCodeAvailable(tx, normalizedCode, {
          audience: program.audience,
          ownerUserId: body.userId,
        });

        const row = await tx.referralCode.create({
          data: {
            userId: body.userId,
            programId: body.programId,
            code: normalizedCode,
            maxUses: body.maxUses ?? null,
            isActive: body.isActive,
          },
          include: CODE_INCLUDE,
        });

        if (program.audience === 'RIDER' && user.profile && user.profile.referralCode == null) {
          await tx.userProfile.update({
            where: { userId: body.userId },
            data: { referralCode: normalizedCode },
          });
        }

        await recordAdminAction(tx, {
          ...actor,
          action: 'CREATE',
          entityType: 'referral_code',
          entityId: row.id,
          summary: `Manual ${program.audience.toLowerCase()} referral code ${row.code} created for program ${program.code}`,
          after: {
            id: row.id,
            userId: row.userId,
            programId: row.programId,
            code: row.code,
            maxUses: row.maxUses,
            isActive: row.isActive,
          },
          result: 'SUCCESS',
        });

        return this.toDto(row);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ReferralCodeConflictError(
          `Referral code "${normalizedCode}" or user-program assignment already exists`,
        );
      }
      throw err;
    }
  }

  async update(id: string, body: UpdateCodeBody, actor: AuditActor): Promise<ReferralCodeDto> {
    try {
      return await this.databaseService.transactionManager.execute(async (tx) => {
        await lockForAudit(tx, 'referral_codes', id);
        const existing = await tx.referralCode.findUnique({
          where: { id },
          include: CODE_INCLUDE,
        });
        if (!existing) throw new ReferralCodeNotFoundError();

        let nextCode: string | undefined;
        if (body.code !== undefined) {
          nextCode = body.code.trim().toUpperCase();
          if (nextCode !== existing.code) {
            await this.assertCodeAvailable(tx, nextCode, {
              excludeCodeId: id,
              audience: existing.program?.audience,
              ownerUserId: existing.userId,
            });
          }
        }

        const row = await tx.referralCode.update({
          where: { id },
          data: {
            ...(nextCode !== undefined ? { code: nextCode } : {}),
            ...(body.maxUses !== undefined ? { maxUses: body.maxUses } : {}),
            ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
          },
          include: CODE_INCLUDE,
        });

        if (
          nextCode !== undefined &&
          nextCode !== existing.code &&
          existing.program?.audience === 'RIDER' &&
          existing.user?.profile &&
          (existing.user.profile.referralCode == null ||
            existing.user.profile.referralCode.toUpperCase() === existing.code.toUpperCase())
        ) {
          await tx.userProfile.update({
            where: { userId: existing.userId },
            data: { referralCode: nextCode },
          });
        }

        await recordAdminAction(tx, {
          ...actor,
          action: 'UPDATE',
          entityType: 'referral_code',
          entityId: id,
          summary: `Referral code ${row.code} updated`,
          before: {
            code: existing.code,
            maxUses: existing.maxUses,
            isActive: existing.isActive,
            userId: existing.userId,
            programId: existing.programId,
          },
          after: {
            code: row.code,
            maxUses: row.maxUses,
            isActive: row.isActive,
            userId: row.userId,
            programId: row.programId,
          },
          result: 'SUCCESS',
        });

        return this.toDto(row);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ReferralCodeConflictError('Referral code already exists');
      }
      throw err;
    }
  }

  async activate(id: string, actor: AuditActor): Promise<ReferralCodeDto> {
    return this.setActive(id, true, actor);
  }

  async deactivate(id: string, actor: AuditActor): Promise<ReferralCodeDto> {
    return this.setActive(id, false, actor);
  }

  /// The row carries its owner's `user` relation for the DTO; the audit names only the
  /// fields that changed and their keys, never that user record.
  private async setActive(
    id: string,
    isActive: boolean,
    actor: AuditActor,
  ): Promise<ReferralCodeDto> {
    return this.databaseService.transactionManager.execute(async (tx) => {
      await lockForAudit(tx, 'referral_codes', id);
      const existing = await tx.referralCode.findUnique({ where: { id } });
      if (!existing) throw new ReferralCodeNotFoundError();
      const row = await tx.referralCode.update({
        where: { id },
        data: { isActive },
        include: CODE_INCLUDE,
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'referral_code',
        entityId: id,
        summary: `Referral code ${row.code} ${isActive ? 'activated' : 'deactivated'}`,
        before: {
          isActive: existing.isActive,
          userId: existing.userId,
          programId: existing.programId,
        },
        after: { isActive: row.isActive, userId: row.userId, programId: row.programId },
        result: 'SUCCESS',
      });
      return this.toDto(row);
    });
  }
}

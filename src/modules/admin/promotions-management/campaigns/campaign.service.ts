import { DatabaseService } from '@core/database';
import { Prisma } from '../../../../generated/prisma/index.js';
import { lockForAudit, recordAdminAction, type AuditActor } from '../../audit/index.js';
import { generateUniqueCode } from '../shared/code.util.js';
import {
  CampaignConflictError,
  CampaignNotFoundError,
  PromotionNotFoundError,
  PromotionsAdminError,
  SegmentNotFoundError,
} from '../promotions.errors.js';
import type {
  CreateCampaignBody,
  ListCampaignsQuery,
  SetCampaignTargetsBody,
  UpdateCampaignBody,
} from '../schemas.js';

function toNum(value: { toString(): string } | number | null | undefined): number | null {
  if (value == null) return null;
  return typeof value === 'number' ? value : Number(value.toString());
}

export interface CampaignTargetDto {
  id: string;
  segmentId: string;
  segmentCode: string;
  segmentName: string;
  promotionId: string | null;
  promotionCode: string | null;
}

export interface CampaignDto {
  id: string;
  code: string;
  name: string;
  objective: string;
  status: string;
  budget: number | null;
  spent: number;
  startsAt: string | null;
  endsAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  targets: CampaignTargetDto[];
}

export class AdminCampaignService {
  constructor(private readonly databaseService: DatabaseService) {}

  private toDto(row: {
    id: string;
    code: string;
    name: string;
    objective: string;
    status: string;
    budget: { toString(): string } | null;
    spent: { toString(): string };
    startsAt: Date | null;
    endsAt: Date | null;
    createdBy: string | null;
    createdAt: Date;
    updatedAt: Date;
    targets?: Array<{
      id: string;
      segmentId: string;
      promotionId: string | null;
      segment: { code: string; name: string };
      promotion: { code: string } | null;
    }>;
  }): CampaignDto {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      objective: row.objective,
      status: row.status,
      budget: toNum(row.budget),
      spent: toNum(row.spent) ?? 0,
      startsAt: row.startsAt?.toISOString() ?? null,
      endsAt: row.endsAt?.toISOString() ?? null,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      targets: (row.targets ?? []).map((t) => ({
        id: t.id,
        segmentId: t.segmentId,
        segmentCode: t.segment.code,
        segmentName: t.segment.name,
        promotionId: t.promotionId,
        promotionCode: t.promotion?.code ?? null,
      })),
    };
  }

  private includeTargets = {
    targets: {
      include: {
        segment: true,
        promotion: true,
      },
    },
  } as const;

  async list(query: ListCampaignsQuery): Promise<{
    data: CampaignDto[];
    meta: { currentPage: number; totalPages: number; pageSize: number; totalCount: number };
  }> {
    const where: Prisma.PromoCampaignWhereInput = {};
    if (query.status !== 'all') where.status = query.status;
    if (query.search) {
      where.OR = [
        { code: { contains: query.search, mode: 'insensitive' } },
        { name: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const totalCount = await this.databaseService.client.promoCampaign.count({ where });
    const rows = await this.databaseService.client.promoCampaign.findMany({
      where,
      include: this.includeTargets,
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

  async getById(id: string): Promise<CampaignDto> {
    const row = await this.databaseService.client.promoCampaign.findUnique({
      where: { id },
      include: this.includeTargets,
    });
    if (!row) throw new CampaignNotFoundError();
    return this.toDto(row);
  }

  async create(body: CreateCampaignBody, actor: AuditActor): Promise<CampaignDto> {
    let code = body.code?.trim().toUpperCase();
    if (!code) {
      code = generateUniqueCode(body.name, 'CAMP');
    }
    const existing = await this.databaseService.client.promoCampaign.findUnique({
      where: { code },
    });
    if (existing) {
      if (body.code) {
        throw new CampaignConflictError(`Campaign code "${code}" already exists`);
      }
      code = generateUniqueCode(body.name, 'CAMP');
    }

    return this.databaseService.transactionManager.execute(async (tx) => {
      const row = await tx.promoCampaign.create({
        data: {
          code,
          name: body.name,
          objective: body.objective ?? 'ACQUISITION',
          status: body.status ?? 'DRAFT',
          budget: body.budget ?? null,
          startsAt: body.startsAt ?? null,
          endsAt: body.endsAt ?? null,
          createdBy: actor.actorId,
        },
        include: this.includeTargets,
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'promo_campaign',
        entityId: row.id,
        summary: `Campaign ${row.code} created`,
        after: row,
        result: 'SUCCESS',
      });
      return this.toDto(row);
    });
  }

  async update(id: string, body: UpdateCampaignBody, actor: AuditActor): Promise<CampaignDto> {
    return this.databaseService.transactionManager.execute(async (tx) => {
      await lockForAudit(tx, 'promo_campaigns', id);
      const existing = await tx.promoCampaign.findUnique({ where: { id } });
      if (!existing) throw new CampaignNotFoundError();

      if (body.code) {
        const code = body.code.trim().toUpperCase();
        const clash = await tx.promoCampaign.findFirst({ where: { code, id: { not: id } } });
        if (clash) throw new CampaignConflictError(`Campaign code "${code}" already exists`);
      }

      const mergedStartsAt = body.startsAt !== undefined ? body.startsAt : existing.startsAt;
      const mergedEndsAt = body.endsAt !== undefined ? body.endsAt : existing.endsAt;
      if (mergedStartsAt && mergedEndsAt && mergedEndsAt <= mergedStartsAt) {
        throw new PromotionsAdminError('endsAt must be after startsAt', 'VALIDATION', 400);
      }
      if (
        (existing.status === 'COMPLETED' || existing.status === 'CANCELLED') &&
        body.status !== undefined &&
        body.status !== existing.status
      ) {
        throw new CampaignConflictError(
          `Cannot transition a ${existing.status.toLowerCase()} campaign to ${body.status}`,
        );
      }

      const mergedBudget = body.budget !== undefined ? body.budget : toNum(existing.budget);
      const currentSpent = toNum(existing.spent) ?? 0;
      if (mergedBudget != null && mergedBudget < currentSpent) {
        throw new CampaignConflictError(
          `Campaign budget (${mergedBudget}) cannot be lower than already spent amount (${currentSpent})`,
        );
      }

      const row = await tx.promoCampaign.update({
        where: { id },
        data: {
          ...(body.code !== undefined ? { code: body.code.trim().toUpperCase() } : {}),
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.objective !== undefined ? { objective: body.objective } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.budget !== undefined ? { budget: body.budget } : {}),
          ...(body.startsAt !== undefined ? { startsAt: body.startsAt } : {}),
          ...(body.endsAt !== undefined ? { endsAt: body.endsAt } : {}),
        },
        include: this.includeTargets,
      });
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'promo_campaign',
        entityId: id,
        summary: `Campaign ${row.code} updated`,
        before: existing,
        after: row,
        result: 'SUCCESS',
      });
      return this.toDto(row);
    });
  }

  async setTargets(
    id: string,
    body: SetCampaignTargetsBody,
    actor: AuditActor,
  ): Promise<CampaignDto> {
    const seenSegments = new Set<string>();
    for (const t of body.targets) {
      if (seenSegments.has(t.segmentId)) {
        throw new CampaignConflictError('Duplicate segmentId in campaign targets');
      }
      seenSegments.add(t.segmentId);
    }

    return this.databaseService.transactionManager.execute(async (tx) => {
      await lockForAudit(tx, 'promo_campaigns', id);
      const campaign = await tx.promoCampaign.findUnique({ where: { id } });
      if (!campaign) throw new CampaignNotFoundError();

      for (const t of body.targets) {
        const segment = await tx.audienceSegment.findUnique({
          where: { id: t.segmentId },
        });
        if (!segment) throw new SegmentNotFoundError(`Segment ${t.segmentId} was not found`);
        if (t.promotionId) {
          const promo = await tx.promotion.findUnique({
            where: { id: t.promotionId },
          });
          if (!promo) throw new PromotionNotFoundError(`Promotion ${t.promotionId} was not found`);
        }
      }

      const before = await tx.campaignTarget.findMany({
        where: { campaignId: id },
        select: { segmentId: true, promotionId: true },
      });
      await tx.campaignTarget.deleteMany({ where: { campaignId: id } });
      if (body.targets.length) {
        await tx.campaignTarget.createMany({
          data: body.targets.map((t) => ({
            campaignId: id,
            segmentId: t.segmentId,
            promotionId: t.promotionId ?? null,
          })),
        });
      }
      await recordAdminAction(tx, {
        ...actor,
        action: 'UPDATE',
        entityType: 'promo_campaign',
        entityId: id,
        summary: `Campaign ${campaign.code} targets replaced`,
        before: { targets: before },
        after: {
          targets: body.targets.map((t) => ({
            segmentId: t.segmentId,
            promotionId: t.promotionId ?? null,
          })),
        },
        result: 'SUCCESS',
      });
      const updated = await tx.promoCampaign.findUniqueOrThrow({
        where: { id },
        include: this.includeTargets,
      });
      return this.toDto(updated);
    });
  }
}

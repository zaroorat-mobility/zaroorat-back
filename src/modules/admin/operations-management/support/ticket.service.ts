import { DatabaseService } from '@core/database';
import { Prisma } from '../../../../generated/prisma/index.js';
import { recordAdminAction, type AuditActor } from '../../audit/index.js';
import type { PrismaTx } from '../operations.types.js';
import {
  SupportTicketNotFoundError,
  SupportAgentNotFoundError,
  SupportCategoryNotFoundError,
  RideNotFoundError,
  OperationsConflictError,
  OperationsValidationError,
} from '../operations.errors.js';

const KNOWN_SUPPORT_CATEGORIES: Record<
  string,
  { code: string; name: string; defaultPriority: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT' }
> = {
  DRIVER_COMPLAINT: {
    code: 'DRIVER_COMPLAINT',
    name: 'Driver Behavior / Conduct',
    defaultPriority: 'HIGH',
  },
  RIDER_BEHAVIOUR: {
    code: 'RIDER_BEHAVIOUR',
    name: 'Rider Behavior / Conduct',
    defaultPriority: 'NORMAL',
  },
  SAFETY: {
    code: 'SAFETY',
    name: 'Safety & Incident Report',
    defaultPriority: 'URGENT',
  },
  SOS_RELATED: {
    code: 'SOS_RELATED',
    name: 'SOS & Emergency',
    defaultPriority: 'URGENT',
  },
  PAYMENT: {
    code: 'PAYMENT',
    name: 'Fare & Payment Dispute',
    defaultPriority: 'NORMAL',
  },
  RIDE_ISSUE: {
    code: 'RIDE_ISSUE',
    name: 'Ride & Route Issue',
    defaultPriority: 'NORMAL',
  },
  VEHICLE_CONDITION: {
    code: 'VEHICLE_CONDITION',
    name: 'Vehicle Condition',
    defaultPriority: 'NORMAL',
  },
  LOST_ITEM: {
    code: 'LOST_ITEM',
    name: 'Lost & Found Item',
    defaultPriority: 'NORMAL',
  },
  APP_ISSUE: {
    code: 'APP_ISSUE',
    name: 'Technical / App Bug',
    defaultPriority: 'LOW',
  },
  BILLING_REFUND: {
    code: 'BILLING_REFUND',
    name: 'Refund Request',
    defaultPriority: 'NORMAL',
  },
  OTHER: {
    code: 'OTHER',
    name: 'Other Support Issue',
    defaultPriority: 'NORMAL',
  },
};

const UI_CATEGORY_TO_CODE: Record<string, string> = {
  'driver behaviour': 'DRIVER_COMPLAINT',
  'driver behavior': 'DRIVER_COMPLAINT',
  'rider behaviour': 'RIDER_BEHAVIOUR',
  'rider behavior': 'RIDER_BEHAVIOUR',
  safety: 'SAFETY',
  'sos related': 'SOS_RELATED',
  payment: 'PAYMENT',
  'fare dispute': 'RIDE_ISSUE',
  'vehicle condition': 'VEHICLE_CONDITION',
  'lost item': 'LOST_ITEM',
  'app issue': 'APP_ISSUE',
  other: 'OTHER',
};

function toAuditActor(actorOrId?: string | AuditActor): Partial<AuditActor> {
  if (!actorOrId) return {};
  return typeof actorOrId === 'string' ? { actorId: actorOrId } : actorOrId;
}
import type {
  ListSupportTicketsQuery,
  CreateSupportTicketBody,
  AssignTicketBody,
  UpdateTicketStatusBody,
  AddTicketMessageBody,
  ResolveTicketBody,
} from './ticket.schemas.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function generateUniqueTicketNumber(client: {
  supportTicket: {
    findUnique: (args: {
      where: { ticketNumber: string };
      select?: { id: boolean };
    }) => Promise<{ id: string } | null>;
  };
}): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const random = Math.floor(100000 + Math.random() * 900000);
    const candidate = `TKT-${random}`;
    const exists = await client.supportTicket.findUnique({
      where: { ticketNumber: candidate },
      select: { id: true },
    });
    if (!exists) return candidate;
  }
  return `TKT-${Date.now().toString().slice(-6)}${Math.floor(100 + Math.random() * 900)}`;
}

export interface AdminSupportTicketListItemDto {
  id: string;
  ticketNumber: string;
  subject: string;
  description: string | null;
  status: string;
  priority: string;
  channel: string;
  createdAt: string;
  updatedAt: string;
  firstResponseAt: string | null;
  slaDueAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  user: {
    id: string;
    fullName: string;
    phone: string;
    avatarUrl: string | null;
  };
  category: {
    id: string;
    code: string;
    name: string;
  } | null;
  assignedAgent: {
    id: string;
    displayName: string | null;
    status: string;
  } | null;
  ride: {
    id: string;
    rideCode: string;
    status: string;
    driverName: string | null;
    driverPhone: string | null;
  } | null;
  messagesCount: number;
}

export interface AdminSupportTicketDetailDto extends AdminSupportTicketListItemDto {
  reopenedCount: number;
  messages: Array<{
    id: string;
    body: string;
    isInternal: boolean;
    authorType: string;
    authorId: string | null;
    authorName: string | null;
    attachments: Prisma.JsonValue | null;
    createdAt: string;
  }>;
  assignments: Array<{
    id: string;
    agentId: string;
    agentName: string | null;
    assignedBy: string | null;
    reason: string | null;
    status: string;
    assignedAt: string;
    releasedAt: string | null;
  }>;
}

export class AdminTicketService {
  constructor(private readonly db: DatabaseService) {}

  private get client() {
    return this.db.client;
  }

  async list(query: ListSupportTicketsQuery): Promise<{
    data: AdminSupportTicketListItemDto[];
    meta: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const page = Math.max(1, query.page);
    const limit = Math.max(1, Math.min(100, query.limit));
    const skip = (page - 1) * limit;

    const where: Prisma.SupportTicketWhereInput = {};

    if (query.status && query.status !== 'all') {
      where.status = query.status;
    }

    if (query.priority && query.priority !== 'all') {
      where.priority = query.priority;
    }

    if (query.categoryId) {
      where.categoryId = query.categoryId;
    }

    if (query.rideId) {
      where.rideId = query.rideId;
    }

    if (query.userId) {
      where.userId = query.userId;
    }

    if (query.assignedAgentId) {
      where.assignedAgentId = query.assignedAgentId;
    }

    if (query.search) {
      const s = query.search;
      where.OR = [
        { ticketNumber: { contains: s, mode: 'insensitive' } },
        { subject: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
        { user: { phoneNumber: { contains: s } } },
        { user: { profile: { firstName: { contains: s, mode: 'insensitive' } } } },
        { user: { profile: { lastName: { contains: s, mode: 'insensitive' } } } },
      ];
    }

    const [total, tickets] = await Promise.all([
      this.client.supportTicket.count({ where }),
      this.client.supportTicket.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            include: {
              profile: true,
            },
          },
          category: true,
          assignedAgent: {
            include: {
              user: {
                include: {
                  profile: true,
                },
              },
            },
          },
          ride: {
            include: {
              driver: {
                include: {
                  profile: true,
                  user: {
                    include: {
                      profile: true,
                    },
                  },
                },
              },
            },
          },
          _count: {
            select: {
              messages: true,
            },
          },
        },
      }),
    ]);

    const data: AdminSupportTicketListItemDto[] = tickets.map((t) => this.mapToListItemDto(t));

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getById(idOrNumber: string): Promise<AdminSupportTicketDetailDto> {
    const isUuid = UUID_REGEX.test(idOrNumber);
    const where = isUuid ? { id: idOrNumber } : { ticketNumber: idOrNumber };

    const ticket = await this.client.supportTicket.findFirst({
      where,
      include: {
        user: {
          include: {
            profile: true,
          },
        },
        category: true,
        assignedAgent: {
          include: {
            user: {
              include: {
                profile: true,
              },
            },
          },
        },
        ride: {
          include: {
            driver: {
              include: {
                profile: true,
                user: {
                  include: {
                    profile: true,
                  },
                },
              },
            },
          },
        },
        messages: {
          orderBy: { createdAt: 'asc' },
          include: {
            author: {
              include: {
                profile: true,
              },
            },
          },
        },
        assignments: {
          orderBy: { assignedAt: 'desc' },
          include: {
            agent: {
              include: {
                user: {
                  include: {
                    profile: true,
                  },
                },
              },
            },
          },
        },
        _count: {
          select: {
            messages: true,
          },
        },
      },
    });

    if (!ticket) {
      throw new SupportTicketNotFoundError(`Support ticket '${idOrNumber}' not found`);
    }

    return this.mapToDetailDto(ticket);
  }

  private async resolveRideReference(rideRef: string) {
    const trimmed = rideRef.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const ride = await this.client.ride.findFirst({
      where: isUuid ? { OR: [{ id: trimmed }, { rideCode: trimmed }] } : { rideCode: trimmed },
      select: {
        id: true,
        rideCode: true,
        customerId: true,
        driver: {
          select: {
            id: true,
            userId: true,
          },
        },
      },
    });
    if (!ride) {
      throw new RideNotFoundError(`Associated ride '${trimmed}' was not found`);
    }
    return ride;
  }

  private async resolveTargetUserId(
    body: CreateSupportTicketBody,
    resolvedRide: Awaited<ReturnType<AdminTicketService['resolveRideReference']>> | null,
    actorId?: string,
  ): Promise<string> {
    if (body.userId) {
      const user = await this.client.user.findUnique({
        where: { id: body.userId },
        select: { id: true },
      });
      if (!user) {
        throw new OperationsValidationError(`Referenced user '${body.userId}' was not found`);
      }
      return user.id;
    }

    if (body.driverId) {
      const driver = await this.client.driver.findUnique({
        where: { id: body.driverId },
        select: { id: true, userId: true },
      });
      if (!driver) {
        throw new OperationsValidationError(`Referenced driver '${body.driverId}' was not found`);
      }
      return driver.userId;
    }

    if (body.userPhoneNumber?.trim()) {
      const phone = body.userPhoneNumber.trim();
      const user = await this.client.user.findFirst({
        where: { phoneNumber: phone },
        select: { id: true },
      });
      if (!user) {
        throw new OperationsValidationError(
          `No customer or driver account found with phone '${phone}'`,
        );
      }
      return user.id;
    }

    if (resolvedRide) {
      if (body.raisedBy === 'driver') {
        if (!resolvedRide.driver?.userId) {
          throw new OperationsValidationError(
            `Ride '${resolvedRide.rideCode}' does not have an assigned driver`,
          );
        }
        return resolvedRide.driver.userId;
      }
      return resolvedRide.customerId;
    }

    const raisedByName = body.raisedByName?.trim();
    if (body.raisedBy === 'driver' && raisedByName) {
      const tokens = raisedByName.split(/\s+/).filter(Boolean);
      const firstToken = tokens[0] ?? raisedByName;
      const matches = await this.client.driver.findMany({
        where: {
          OR: [
            { profile: { fullLegalName: { equals: raisedByName, mode: 'insensitive' } } },
            {
              user: {
                profile: {
                  firstName: { contains: firstToken, mode: 'insensitive' },
                },
              },
            },
          ],
        },
        select: { userId: true },
        take: 3,
      });
      if (matches.length === 1) {
        return matches[0]!.userId;
      }
      if (matches.length > 1) {
        throw new OperationsValidationError(
          `Multiple drivers match '${raisedByName}'. Select the exact driver or link a valid ride/phone number.`,
        );
      }
      throw new OperationsValidationError(
        `No verified driver found matching '${raisedByName}'. Select a valid driver, enter their phone number, or link a valid ride ID.`,
      );
    }

    if (body.raisedBy === 'rider' && raisedByName) {
      const tokens = raisedByName.split(/\s+/).filter(Boolean);
      const firstToken = tokens[0] ?? raisedByName;
      const matches = await this.client.user.findMany({
        where: {
          driver: null,
          profile: {
            firstName: { contains: firstToken, mode: 'insensitive' },
            ...(tokens.length > 1
              ? { lastName: { contains: tokens.slice(1).join(' '), mode: 'insensitive' } }
              : {}),
          },
        },
        select: { id: true },
        take: 3,
      });
      if (matches.length === 1) {
        return matches[0]!.id;
      }
      if (matches.length > 1) {
        throw new OperationsValidationError(
          `Multiple customers match '${raisedByName}'. Select the exact customer or provide their phone number / ride ID.`,
        );
      }
      throw new OperationsValidationError(
        `No customer account found matching '${raisedByName}'. Select a valid customer, enter their phone number, or link a valid ride ID.`,
      );
    }

    if (actorId) {
      const actorUser = await this.client.user.findUnique({
        where: { id: actorId },
        select: { id: true },
      });
      if (actorUser) {
        return actorUser.id;
      }
    }

    throw new OperationsValidationError(
      'A valid customer, driver, phone number, or associated ride is required to create a ticket',
    );
  }

  async create(
    body: CreateSupportTicketBody,
    actorOrId?: string | AuditActor,
  ): Promise<AdminSupportTicketDetailDto> {
    const actor = toAuditActor(actorOrId);
    const resolvedRide = body.rideId?.trim() ? await this.resolveRideReference(body.rideId) : null;
    const targetUserId = await this.resolveTargetUserId(body, resolvedRide, actor.actorId);

    const priority = body.priority ?? 'NORMAL';
    const slaMinutesByPriority: Record<string, number> = {
      URGENT: 15,
      HIGH: 60,
      NORMAL: 240,
      LOW: 1440,
    };

    const ticketNumber = await generateUniqueTicketNumber(this.client);

    const created = await this.client.$transaction(async (tx: PrismaTx) => {
      if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`support_ticket_create:${targetUserId}`}))`;
      }

      const duplicate = await tx.supportTicket.findFirst({
        where: {
          userId: targetUserId,
          rideId: resolvedRide?.id ?? null,
          subject: { equals: body.subject.trim(), mode: 'insensitive' },
          status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'REOPENED'] },
          createdAt: { gte: new Date(Date.now() - 60_000) },
        },
        select: { id: true, ticketNumber: true },
      });

      if (duplicate) {
        throw new OperationsConflictError(
          `A matching active complaint (${duplicate.ticketNumber}) was just submitted. Please review it in the Complaint Queue.`,
        );
      }

      let categoryId = body.categoryId ?? null;
      let slaResolutionMins = slaMinutesByPriority[priority] ?? 240;

      if (categoryId) {
        const existingCat = await tx.supportCategory.findUnique({
          where: { id: categoryId },
          include: { slaPolicy: true },
        });
        if (!existingCat) {
          throw new SupportCategoryNotFoundError(`Support category '${categoryId}' not found`);
        }
        if (existingCat.slaPolicy?.resolutionMins) {
          slaResolutionMins = existingCat.slaPolicy.resolutionMins;
        }
      } else if (body.categoryCode?.trim()) {
        const rawCode = body.categoryCode.trim();
        const mappedCode = UI_CATEGORY_TO_CODE[rawCode.toLowerCase()] ?? rawCode.toUpperCase();
        let category = await tx.supportCategory.findFirst({
          where: {
            OR: [{ code: mappedCode }, { name: { equals: rawCode, mode: 'insensitive' } }],
          },
          include: { slaPolicy: true },
        });
        if (!category) {
          const catalogEntry = KNOWN_SUPPORT_CATEGORIES[mappedCode];
          if (catalogEntry) {
            category = await tx.supportCategory.create({
              data: {
                code: catalogEntry.code,
                name: catalogEntry.name,
                defaultPriority: catalogEntry.defaultPriority,
                isActive: true,
              },
              include: { slaPolicy: true },
            });
          } else {
            throw new SupportCategoryNotFoundError(`Support category '${rawCode}' not found`);
          }
        }
        categoryId = category.id;
        if (category.slaPolicy?.resolutionMins) {
          slaResolutionMins = category.slaPolicy.resolutionMins;
        }
      }

      const slaDueAt = new Date(Date.now() + slaResolutionMins * 60_000);

      const ticket = await tx.supportTicket.create({
        data: {
          ticketNumber,
          userId: targetUserId,
          categoryId,
          rideId: resolvedRide?.id ?? null,
          subject: body.subject.trim(),
          description: body.description?.trim() ?? null,
          priority,
          channel: body.channel ?? 'APP',
          status: 'OPEN',
          slaDueAt,
        },
      });

      if (body.description?.trim()) {
        const isAdminOrigin = body.raisedBy === 'admin';
        await tx.supportTicketMessage.create({
          data: {
            ticketId: ticket.id,
            authorType: isAdminOrigin ? 'AGENT' : 'CUSTOMER',
            authorId: isAdminOrigin ? (actor.actorId ?? targetUserId) : targetUserId,
            body: body.description.trim(),
            isInternal: false,
          },
        });
      }

      await recordAdminAction(tx, {
        ...actor,
        action: 'CREATE',
        entityType: 'support_ticket',
        entityId: ticket.id,
        summary: `Created support ticket ${ticket.ticketNumber}: ${ticket.subject}`,
        // The customer's description stays on the ticket and its first message.
        after: {
          ticketNumber: ticket.ticketNumber,
          userId: ticket.userId,
          categoryId: ticket.categoryId,
          rideId: ticket.rideId,
          priority: ticket.priority,
          channel: ticket.channel,
          status: ticket.status,
          raisedBy: body.raisedBy ?? null,
          raisedByName: body.raisedByName ?? null,
        },
      });

      return ticket;
    });

    return this.getById(created.id);
  }

  async assign(
    ticketId: string,
    body: AssignTicketBody,
    actorId?: string,
  ): Promise<AdminSupportTicketDetailDto> {
    const ticket = await this.client.supportTicket.findUnique({
      where: { id: ticketId },
    });

    if (!ticket) {
      throw new SupportTicketNotFoundError(`Support ticket '${ticketId}' not found`);
    }

    // Check if agent exists by SupportAgent ID or User ID
    let agent = await this.client.supportAgent.findUnique({
      where: { id: body.agentId },
    });

    if (!agent) {
      agent = await this.client.supportAgent.findUnique({
        where: { userId: body.agentId },
      });
    }

    if (!agent) {
      throw new SupportAgentNotFoundError(`Support agent '${body.agentId}' not found`);
    }

    await this.client.$transaction(async (tx: PrismaTx) => {
      // Release previous active assignments
      await tx.ticketAssignment.updateMany({
        where: { ticketId: ticket.id, status: 'ACTIVE' },
        data: { status: 'REASSIGNED', releasedAt: new Date() },
      });

      // Create new assignment
      await tx.ticketAssignment.create({
        data: {
          ticketId: ticket.id,
          agentId: agent.id,
          assignedBy: actorId ?? null,
          reason: body.reason ?? null,
          status: 'ACTIVE',
        },
      });

      // Update ticket
      const newStatus = ticket.status === 'OPEN' ? 'IN_PROGRESS' : ticket.status;
      await tx.supportTicket.update({
        where: { id: ticket.id },
        data: {
          assignedAgentId: agent.id,
          status: newStatus,
        },
      });

      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'support_ticket',
        entityId: ticket.id,
        summary: `Assigned support ticket ${ticket.ticketNumber} to agent ${agent.displayName || agent.id}`,
        before: { assignedAgentId: ticket.assignedAgentId, status: ticket.status },
        after: { assignedAgentId: agent.id, status: newStatus },
      });
    });

    return this.getById(ticket.id);
  }

  async updateStatus(
    ticketId: string,
    body: UpdateTicketStatusBody,
    actorId?: string,
  ): Promise<AdminSupportTicketDetailDto> {
    const ticket = await this.client.supportTicket.findUnique({
      where: { id: ticketId },
    });

    if (!ticket) {
      throw new SupportTicketNotFoundError(`Support ticket '${ticketId}' not found`);
    }

    const updateData: Prisma.SupportTicketUpdateInput = {
      status: body.status,
    };

    const now = new Date();
    if (body.status === 'RESOLVED') {
      updateData.resolvedAt = now;
    } else if (body.status === 'CLOSED') {
      updateData.closedAt = now;
      if (!ticket.resolvedAt) {
        updateData.resolvedAt = now;
      }
    } else if (
      ['RESOLVED', 'CLOSED'].includes(ticket.status) &&
      ['OPEN', 'IN_PROGRESS', 'REOPENED'].includes(body.status)
    ) {
      updateData.reopenedCount = { increment: 1 };
      updateData.resolvedAt = null;
      updateData.closedAt = null;
    }

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.supportTicket.update({
        where: { id: ticket.id },
        data: updateData,
      });

      if (body.notes) {
        await tx.supportTicketMessage.create({
          data: {
            ticketId: ticket.id,
            authorType: 'AGENT',
            authorId: actorId ?? null,
            body: `[Status Change to ${body.status}] ${body.notes}`,
            isInternal: true,
          },
        });
      }

      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'support_ticket',
        entityId: ticket.id,
        summary: `Updated status of ticket ${ticket.ticketNumber} from ${ticket.status} to ${body.status}`,
        before: { status: ticket.status },
        after: { status: body.status },
      });
    });

    return this.getById(ticket.id);
  }

  async addMessage(
    ticketId: string,
    body: AddTicketMessageBody,
    actorId?: string,
  ): Promise<AdminSupportTicketDetailDto> {
    const ticket = await this.client.supportTicket.findUnique({
      where: { id: ticketId },
    });

    if (!ticket) {
      throw new SupportTicketNotFoundError(`Support ticket '${ticketId}' not found`);
    }

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.supportTicketMessage.create({
        data: {
          ticketId: ticket.id,
          authorType: body.authorType ?? 'AGENT',
          authorId: actorId ?? null,
          body: body.body,
          isInternal: body.isInternal ?? false,
          attachments: body.attachments ?? undefined,
        },
      });

      const updateData: Prisma.SupportTicketUpdateInput = {};
      if (!ticket.firstResponseAt && body.authorType !== 'CUSTOMER') {
        updateData.firstResponseAt = new Date();
      }

      if (body.authorType === 'CUSTOMER' && ticket.status === 'WAITING_CUSTOMER') {
        updateData.status = 'IN_PROGRESS';
      } else if (
        body.authorType !== 'CUSTOMER' &&
        !body.isInternal &&
        (ticket.status === 'OPEN' ||
          ticket.status === 'IN_PROGRESS' ||
          ticket.status === 'REOPENED')
      ) {
        updateData.status = 'WAITING_CUSTOMER';
      }

      if (Object.keys(updateData).length > 0) {
        await tx.supportTicket.update({
          where: { id: ticket.id },
          data: updateData,
        });
      }

      await recordAdminAction(tx, {
        actorId,
        action: 'CREATE',
        entityType: 'support_ticket_message',
        entityId: ticket.id,
        summary: `Added ${body.isInternal ? 'internal note' : 'reply'} on ticket ${ticket.ticketNumber}`,
      });
    });

    return this.getById(ticket.id);
  }

  async resolve(
    ticketId: string,
    body: ResolveTicketBody,
    actorId?: string,
  ): Promise<AdminSupportTicketDetailDto> {
    const ticket = await this.client.supportTicket.findUnique({
      where: { id: ticketId },
    });

    if (!ticket) {
      throw new SupportTicketNotFoundError(`Support ticket '${ticketId}' not found`);
    }

    const now = new Date();
    const status = body.status || 'RESOLVED';

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.supportTicket.update({
        where: { id: ticket.id },
        data: {
          status,
          resolvedAt: now,
          ...(status === 'CLOSED' ? { closedAt: now } : {}),
        },
      });

      await tx.supportTicketMessage.create({
        data: {
          ticketId: ticket.id,
          authorType: 'AGENT',
          authorId: actorId ?? null,
          body: `[Resolution Notes]: ${body.resolutionNotes}`,
          isInternal: false,
        },
      });

      await recordAdminAction(tx, {
        actorId,
        action: 'UPDATE',
        entityType: 'support_ticket',
        entityId: ticket.id,
        summary: `Resolved ticket ${ticket.ticketNumber}. Notes: ${body.resolutionNotes}`,
        before: { status: ticket.status },
        after: { status, resolvedAt: now },
      });
    });

    return this.getById(ticket.id);
  }

  async listCategories(): Promise<
    Array<{ id: string; code: string; name: string; sortOrder: number; defaultPriority: string }>
  > {
    const categories = await this.client.supportCategory.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });

    return categories.map((c) => ({
      id: c.id,
      code: c.code,
      name: c.name,
      sortOrder: c.sortOrder,
      defaultPriority: c.defaultPriority,
    }));
  }

  async listAgents(): Promise<
    Array<{
      id: string;
      userId: string;
      displayName: string | null;
      status: string;
      activeTickets: number;
    }>
  > {
    const agents = await this.client.supportAgent.findMany({
      include: {
        user: {
          include: {
            profile: true,
          },
        },
      },
    });

    return agents.map((a) => {
      const name =
        a.displayName ||
        [a.user?.profile?.firstName, a.user?.profile?.lastName].filter(Boolean).join(' ') ||
        'Agent';
      return {
        id: a.id,
        userId: a.userId,
        displayName: name,
        status: a.status,
        activeTickets: a.activeTickets,
      };
    });
  }

  private mapToListItemDto(
    ticket: Prisma.SupportTicketGetPayload<{
      include: {
        user: { include: { profile: true } };
        category: true;
        assignedAgent: { include: { user: { include: { profile: true } } } };
        ride: {
          include: {
            driver: {
              include: {
                profile: true;
                user: { include: { profile: true } };
              };
            };
          };
        };
        _count: { select: { messages: true } };
      };
    }>,
  ): AdminSupportTicketListItemDto {
    const userName =
      [ticket.user?.profile?.firstName, ticket.user?.profile?.lastName].filter(Boolean).join(' ') ||
      'Customer';

    const agentName = ticket.assignedAgent
      ? ticket.assignedAgent.displayName ||
        [
          ticket.assignedAgent.user?.profile?.firstName,
          ticket.assignedAgent.user?.profile?.lastName,
        ]
          .filter(Boolean)
          .join(' ') ||
        'Agent'
      : null;

    const driverName = ticket.ride?.driver
      ? [ticket.ride.driver.user?.profile?.firstName, ticket.ride.driver.user?.profile?.lastName]
          .filter(Boolean)
          .join(' ') ||
        ticket.ride.driver.profile?.fullLegalName ||
        'Driver'
      : null;

    return {
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      subject: ticket.subject,
      description: ticket.description ?? null,
      status: ticket.status,
      priority: ticket.priority,
      channel: ticket.channel,
      createdAt: ticket.createdAt.toISOString(),
      updatedAt: ticket.updatedAt.toISOString(),
      firstResponseAt: ticket.firstResponseAt ? ticket.firstResponseAt.toISOString() : null,
      slaDueAt: ticket.slaDueAt ? ticket.slaDueAt.toISOString() : null,
      resolvedAt: ticket.resolvedAt ? ticket.resolvedAt.toISOString() : null,
      closedAt: ticket.closedAt ? ticket.closedAt.toISOString() : null,
      user: {
        id: ticket.userId,
        fullName: userName,
        phone: ticket.user?.phoneNumber ?? '',
        avatarUrl: ticket.user?.profile?.profileImageFileId ?? null,
      },
      category: ticket.category
        ? {
            id: ticket.category.id,
            code: ticket.category.code,
            name: ticket.category.name,
          }
        : null,
      assignedAgent: ticket.assignedAgent
        ? {
            id: ticket.assignedAgent.id,
            displayName: agentName,
            status: ticket.assignedAgent.status,
          }
        : null,
      ride: ticket.ride
        ? {
            id: ticket.ride.id,
            rideCode: ticket.ride.rideCode,
            status: ticket.ride.status,
            driverName,
            driverPhone: ticket.ride.driver?.user?.phoneNumber ?? null,
          }
        : null,
      messagesCount: ticket._count?.messages ?? 0,
    };
  }

  private mapToDetailDto(
    ticket: Prisma.SupportTicketGetPayload<{
      include: {
        user: { include: { profile: true } };
        category: true;
        assignedAgent: { include: { user: { include: { profile: true } } } };
        ride: {
          include: {
            driver: {
              include: {
                profile: true;
                user: { include: { profile: true } };
              };
            };
          };
        };
        messages: {
          include: { author: { include: { profile: true } } };
        };
        assignments: {
          include: { agent: { include: { user: { include: { profile: true } } } } };
        };
        _count: { select: { messages: true } };
      };
    }>,
  ): AdminSupportTicketDetailDto {
    const base = this.mapToListItemDto(ticket);

    const messages = (ticket.messages || []).map((m) => {
      const authorName = m.author
        ? [m.author.profile?.firstName, m.author.profile?.lastName].filter(Boolean).join(' ') ||
          m.authorType
        : m.authorType;

      return {
        id: m.id,
        body: m.body,
        isInternal: m.isInternal,
        authorType: m.authorType,
        authorId: m.authorId ?? null,
        authorName,
        attachments: m.attachments ?? null,
        createdAt: m.createdAt.toISOString(),
      };
    });

    const assignments = (ticket.assignments || []).map((a) => {
      const agentName = a.agent
        ? a.agent.displayName ||
          [a.agent.user?.profile?.firstName, a.agent.user?.profile?.lastName]
            .filter(Boolean)
            .join(' ') ||
          'Agent'
        : null;

      return {
        id: a.id,
        agentId: a.agentId,
        agentName,
        assignedBy: a.assignedBy ?? null,
        reason: a.reason ?? null,
        status: a.status,
        assignedAt: a.assignedAt.toISOString(),
        releasedAt: a.releasedAt ? a.releasedAt.toISOString() : null,
      };
    });

    return {
      ...base,
      reopenedCount: ticket.reopenedCount ?? 0,
      messages,
      assignments,
    };
  }
}

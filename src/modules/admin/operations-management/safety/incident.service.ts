import { randomInt } from 'node:crypto';
import { DatabaseService } from '@core/database';
import { incrementCounter } from '@core/metrics';
import { Prisma } from '../../../../generated/prisma/index.js';
import { recordAdminAction, type AuditActor } from '../../audit/index.js';
import type { PrismaTx } from '../operations.types.js';
import { SafetyIncidentNotFoundError, OperationsValidationError } from '../operations.errors.js';
import type {
  ListSafetyIncidentsQuery,
  CreateSafetyIncidentBody,
  AcknowledgeIncidentBody,
  ResolveIncidentBody,
  EscalateIncidentBody,
  AddIncidentNoteBody,
  AttachEvidenceBody,
} from './incident.schemas.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AdminSafetyIncidentListItemDto {
  id: string;
  incidentNumber: string;
  type: string;
  severity: string;
  status: string;
  description: string | null;
  latitude: number | null;
  longitude: number | null;
  locationAddress: string | null;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  resolutionType: string | null;
  resolutionNotes: string | null;
  evidenceFileIds: string[];
  createdAt: string;
  updatedAt: string;
  reporter: {
    id: string;
    fullName: string;
    phone: string;
    avatarUrl: string | null;
  };
  subject: {
    id: string;
    fullName: string;
    phone: string;
  } | null;
  ride: {
    id: string;
    rideCode: string;
    status: string;
    driverName: string | null;
    driverPhone: string | null;
    pickupAddress: string | null;
    dropAddress: string | null;
  } | null;
  eventsCount: number;
}

export interface AdminSafetyIncidentDetailDto extends AdminSafetyIncidentListItemDto {
  acknowledgedBy: string | null;
  resolvedBy: string | null;
  events: Array<{
    id: string;
    eventType: string;
    actorId: string | null;
    actorName: string | null;
    notes: string | null;
    metadata: Prisma.JsonValue | null;
    createdAt: string;
  }>;
}

export class AdminSafetyService {
  constructor(private readonly db: DatabaseService) {}

  private get client() {
    return this.db.client;
  }

  async list(query: ListSafetyIncidentsQuery): Promise<{
    data: AdminSafetyIncidentListItemDto[];
    meta: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const page = Math.max(1, query.page);
    const limit = Math.max(1, Math.min(100, query.limit));
    const skip = (page - 1) * limit;

    const where: Prisma.SafetyIncidentWhereInput = {};

    if (query.status && query.status !== 'all') {
      where.status = query.status;
    }

    if (query.type && query.type !== 'all') {
      where.type = query.type;
    }

    if (query.severity && query.severity !== 'all') {
      where.severity = query.severity;
    }

    if (query.rideId) {
      where.rideId = query.rideId;
    }

    if (query.reporterUserId) {
      where.reporterUserId = query.reporterUserId;
    }

    if (query.search) {
      const s = query.search;
      where.OR = [
        { incidentNumber: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
        { locationAddress: { contains: s, mode: 'insensitive' } },
        { reporterUser: { phoneNumber: { contains: s } } },
        { reporterUser: { profile: { firstName: { contains: s, mode: 'insensitive' } } } },
        { reporterUser: { profile: { lastName: { contains: s, mode: 'insensitive' } } } },
      ];
    }

    const [total, incidents] = await Promise.all([
      this.client.safetyIncident.count({ where }),
      this.client.safetyIncident.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          reporterUser: {
            include: {
              profile: true,
            },
          },
          subjectUser: {
            include: {
              profile: true,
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
              events: true,
            },
          },
        },
      }),
    ]);

    const data = incidents.map((inc) => this.mapToListItemDto(inc));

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

  async getById(idOrNumber: string): Promise<AdminSafetyIncidentDetailDto> {
    const isUuid = UUID_REGEX.test(idOrNumber);
    const where = isUuid ? { id: idOrNumber } : { incidentNumber: idOrNumber };

    const incident = await this.client.safetyIncident.findFirst({
      where,
      include: {
        reporterUser: {
          include: {
            profile: true,
          },
        },
        subjectUser: {
          include: {
            profile: true,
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
        events: {
          orderBy: { createdAt: 'asc' },
          include: {
            actor: {
              include: {
                profile: true,
              },
            },
          },
        },
        _count: {
          select: {
            events: true,
          },
        },
      },
    });

    if (!incident) {
      throw new SafetyIncidentNotFoundError(`Safety incident '${idOrNumber}' not found`);
    }

    return this.mapToDetailDto(incident);
  }

  private async resolveUniqueIncidentNumber(typePrefix: string): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = `${typePrefix}-${randomInt(100000, 1000000)}`;
      const exists = await this.client.safetyIncident.findUnique({
        where: { incidentNumber: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
    }
    return `${typePrefix}-${Date.now().toString().slice(-6)}${randomInt(100, 1000)}`;
  }

  private auditFields(actor?: string | AuditActor) {
    if (!actor) return { actorId: undefined };
    if (typeof actor === 'string') return { actorId: actor };
    return {
      actorId: actor.actorId,
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
    };
  }

  async create(
    body: CreateSafetyIncidentBody,
    actor?: string | AuditActor,
  ): Promise<AdminSafetyIncidentDetailDto> {
    let resolvedRideId: string | null = null;
    let rideCustomerId: string | undefined;

    if (body.rideId) {
      const ride = await this.client.ride.findUnique({
        where: { id: body.rideId },
        select: { id: true, customerId: true },
      });
      if (!ride) {
        throw new OperationsValidationError(`Referenced ride '${body.rideId}' was not found`);
      }
      resolvedRideId = ride.id;
      rideCustomerId = ride.customerId;
    }

    let reporterId = body.reporterUserId;
    if (reporterId) {
      const verified = await this.client.user.findUnique({
        where: { id: reporterId },
        select: { id: true },
      });
      if (!verified) {
        throw new OperationsValidationError('Specified reporterUserId does not exist');
      }
    } else if (body.reporterPhone?.trim()) {
      const phone = body.reporterPhone.trim();
      const digits = phone.replace(/\D/g, '');
      const u = await this.client.user.findFirst({
        where:
          digits.length >= 10
            ? { OR: [{ phoneNumber: phone }, { phoneNumber: { endsWith: digits.slice(-10) } }] }
            : { phoneNumber: phone },
        select: { id: true },
      });
      if (!u) {
        throw new OperationsValidationError('No user matches the provided reporterPhone');
      }
      reporterId = u.id;
    } else if (rideCustomerId) {
      reporterId = rideCustomerId;
    }

    if (!reporterId) {
      throw new OperationsValidationError(
        'A valid reporterUserId, reporterPhone, or rideId is required',
      );
    }

    const typePrefix = body.type === 'SOS' ? 'SOS' : 'INC';
    const incidentNumber = await this.resolveUniqueIncidentNumber(typePrefix);
    const auditMeta = this.auditFields(actor);

    const created = await this.client.$transaction(async (tx: PrismaTx) => {
      const inc = await tx.safetyIncident.create({
        data: {
          incidentNumber,
          type: body.type ?? 'SOS',
          severity: body.severity ?? 'HIGH',
          status: 'OPEN',
          rideId: resolvedRideId,
          reporterUserId: reporterId!,
          subjectUserId: body.subjectUserId ?? null,
          latitude: body.latitude ?? null,
          longitude: body.longitude ?? null,
          locationAddress: body.locationAddress ?? null,
          description: body.description,
          evidenceFileIds: body.evidenceFileIds ?? [],
        },
      });

      await tx.safetyIncidentEvent.create({
        data: {
          incidentId: inc.id,
          eventType: 'TRIGGERED',
          actorId: reporterId,
          notes: `Safety incident triggered: ${body.description}`,
          metadata: {
            type: inc.type,
            severity: inc.severity,
            latitude: inc.latitude,
            longitude: inc.longitude,
          },
        },
      });

      await recordAdminAction(tx, {
        ...auditMeta,
        action: 'CREATE',
        entityType: 'safety_incident',
        entityId: inc.id,
        summary: `Created safety incident ${inc.incidentNumber} (${inc.type})`,
        // The incident's classification, not its content: the reporter's location, the
        // free-text description and the evidence file ids stay on the incident row.
        after: {
          incidentNumber: inc.incidentNumber,
          type: inc.type,
          severity: inc.severity,
          status: inc.status,
          rideId: inc.rideId,
          reporterUserId: inc.reporterUserId,
          subjectUserId: inc.subjectUserId,
          evidenceCount: inc.evidenceFileIds.length,
        },
      });

      return inc;
    });

    return this.getById(created.id);
  }

  async acknowledge(
    id: string,
    body: AcknowledgeIncidentBody,
    actor?: string | AuditActor,
  ): Promise<AdminSafetyIncidentDetailDto> {
    const inc = await this.client.safetyIncident.findUnique({
      where: { id },
    });

    if (!inc) {
      throw new SafetyIncidentNotFoundError(`Safety incident '${id}' not found`);
    }

    const now = new Date();
    const auditMeta = this.auditFields(actor);

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.safetyIncident.update({
        where: { id: inc.id },
        data: {
          status: 'ACKNOWLEDGED',
          acknowledgedAt: now,
          acknowledgedBy: auditMeta.actorId ?? null,
        },
      });

      await tx.safetyIncidentEvent.create({
        data: {
          incidentId: inc.id,
          eventType: 'ACKNOWLEDGED',
          actorId: auditMeta.actorId ?? null,
          notes: body.notes ?? 'Safety incident acknowledged by operations staff.',
        },
      });

      await recordAdminAction(tx, {
        ...auditMeta,
        action: 'UPDATE',
        entityType: 'safety_incident',
        entityId: inc.id,
        summary: `Acknowledged safety incident ${inc.incidentNumber}`,
        before: { status: inc.status },
        after: { status: 'ACKNOWLEDGED', acknowledgedAt: now },
      });
    });

    if (inc.type === 'SOS') {
      incrementCounter('ride_sos_processing_total', { result: 'acknowledged' });
    }
    return this.getById(inc.id);
  }

  async resolve(
    id: string,
    body: ResolveIncidentBody,
    actor?: string | AuditActor,
  ): Promise<AdminSafetyIncidentDetailDto> {
    const inc = await this.client.safetyIncident.findUnique({
      where: { id },
    });

    if (!inc) {
      throw new SafetyIncidentNotFoundError(`Safety incident '${id}' not found`);
    }

    const now = new Date();
    const status = body.status || 'RESOLVED';
    const auditMeta = this.auditFields(actor);

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.safetyIncident.update({
        where: { id: inc.id },
        data: {
          status,
          resolvedAt: now,
          resolvedBy: auditMeta.actorId ?? null,
          resolutionType: body.resolutionType,
          resolutionNotes: body.resolutionNotes,
        },
      });

      await tx.safetyIncidentEvent.create({
        data: {
          incidentId: inc.id,
          eventType: 'RESOLVED',
          actorId: auditMeta.actorId ?? null,
          notes: `[${body.resolutionType}]: ${body.resolutionNotes}`,
          metadata: {
            resolutionType: body.resolutionType,
          },
        },
      });

      await recordAdminAction(tx, {
        ...auditMeta,
        action: 'UPDATE',
        entityType: 'safety_incident',
        entityId: inc.id,
        summary: `Resolved safety incident ${inc.incidentNumber} as ${body.resolutionType}. Notes: ${body.resolutionNotes}`,
        before: { status: inc.status },
        after: { status, resolvedAt: now, resolutionType: body.resolutionType },
      });
    });

    return this.getById(inc.id);
  }

  async escalate(
    id: string,
    body: EscalateIncidentBody,
    actor?: string | AuditActor,
  ): Promise<AdminSafetyIncidentDetailDto> {
    const inc = await this.client.safetyIncident.findUnique({
      where: { id },
    });

    if (!inc) {
      throw new SafetyIncidentNotFoundError(`Safety incident '${id}' not found`);
    }

    const auditMeta = this.auditFields(actor);

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.safetyIncident.update({
        where: { id: inc.id },
        data: {
          severity: body.severity ?? 'CRITICAL',
          status: 'INVESTIGATING',
        },
      });

      await tx.safetyIncidentEvent.create({
        data: {
          incidentId: inc.id,
          eventType: 'ESCALATED',
          actorId: auditMeta.actorId ?? null,
          notes: `Escalated to ${body.severity}: ${body.notes}`,
        },
      });

      await recordAdminAction(tx, {
        ...auditMeta,
        action: 'UPDATE',
        entityType: 'safety_incident',
        entityId: inc.id,
        summary: `Escalated safety incident ${inc.incidentNumber} to ${body.severity}`,
        before: { severity: inc.severity, status: inc.status },
        after: { severity: body.severity, status: 'INVESTIGATING' },
      });
    });

    return this.getById(inc.id);
  }

  async addNote(
    id: string,
    body: AddIncidentNoteBody,
    actor?: string | AuditActor,
  ): Promise<AdminSafetyIncidentDetailDto> {
    const inc = await this.client.safetyIncident.findUnique({
      where: { id },
    });

    if (!inc) {
      throw new SafetyIncidentNotFoundError(`Safety incident '${id}' not found`);
    }

    const auditMeta = this.auditFields(actor);

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.safetyIncidentEvent.create({
        data: {
          incidentId: inc.id,
          eventType: 'NOTE',
          actorId: auditMeta.actorId ?? null,
          notes: body.notes,
        },
      });

      await recordAdminAction(tx, {
        ...auditMeta,
        action: 'CREATE',
        entityType: 'safety_incident_event',
        entityId: inc.id,
        summary: `Added investigation note to safety incident ${inc.incidentNumber}`,
      });
    });

    return this.getById(inc.id);
  }

  async attachEvidence(
    id: string,
    body: AttachEvidenceBody,
    actor?: string | AuditActor,
  ): Promise<AdminSafetyIncidentDetailDto> {
    const inc = await this.client.safetyIncident.findUnique({
      where: { id },
    });

    if (!inc) {
      throw new SafetyIncidentNotFoundError(`Safety incident '${id}' not found`);
    }

    const updatedFileIds = Array.from(new Set([...(inc.evidenceFileIds || []), body.fileId]));
    const auditMeta = this.auditFields(actor);

    await this.client.$transaction(async (tx: PrismaTx) => {
      await tx.safetyIncident.update({
        where: { id: inc.id },
        data: {
          evidenceFileIds: updatedFileIds,
        },
      });

      await tx.safetyIncidentEvent.create({
        data: {
          incidentId: inc.id,
          eventType: 'EVIDENCE_ATTACHED',
          actorId: auditMeta.actorId ?? null,
          notes: `Attached evidence file: ${body.fileId}`,
          metadata: { fileId: body.fileId },
        },
      });

      await recordAdminAction(tx, {
        ...auditMeta,
        action: 'UPDATE',
        entityType: 'safety_incident',
        entityId: inc.id,
        summary: `Attached evidence file ${body.fileId} to incident ${inc.incidentNumber}`,
      });
    });

    return this.getById(inc.id);
  }

  private mapToListItemDto(
    inc: Prisma.SafetyIncidentGetPayload<{
      include: {
        reporterUser: { include: { profile: true } };
        subjectUser: { include: { profile: true } };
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
        _count: { select: { events: true } };
      };
    }>,
  ): AdminSafetyIncidentListItemDto {
    const reporterName =
      [inc.reporterUser?.profile?.firstName, inc.reporterUser?.profile?.lastName]
        .filter(Boolean)
        .join(' ') || 'Reporter';

    const subjectName = inc.subjectUser
      ? [inc.subjectUser.profile?.firstName, inc.subjectUser.profile?.lastName]
          .filter(Boolean)
          .join(' ') || 'Subject'
      : null;

    const driverName = inc.ride?.driver
      ? [inc.ride.driver.user?.profile?.firstName, inc.ride.driver.user?.profile?.lastName]
          .filter(Boolean)
          .join(' ') ||
        inc.ride.driver.profile?.fullLegalName ||
        'Driver'
      : null;

    return {
      id: inc.id,
      incidentNumber: inc.incidentNumber,
      type: inc.type,
      severity: inc.severity,
      status: inc.status,
      description: inc.description ?? null,
      latitude: inc.latitude ?? null,
      longitude: inc.longitude ?? null,
      locationAddress: inc.locationAddress ?? null,
      acknowledgedAt: inc.acknowledgedAt ? inc.acknowledgedAt.toISOString() : null,
      resolvedAt: inc.resolvedAt ? inc.resolvedAt.toISOString() : null,
      resolutionType: inc.resolutionType ?? null,
      resolutionNotes: inc.resolutionNotes ?? null,
      evidenceFileIds: inc.evidenceFileIds ?? [],
      createdAt: inc.createdAt.toISOString(),
      updatedAt: inc.updatedAt.toISOString(),
      reporter: {
        id: inc.reporterUserId,
        fullName: reporterName,
        phone: inc.reporterUser?.phoneNumber ?? '',
        avatarUrl: inc.reporterUser?.profile?.profileImageFileId ?? null,
      },
      subject: inc.subjectUser
        ? {
            id: inc.subjectUser.id,
            fullName: subjectName || 'Subject',
            phone: inc.subjectUser.phoneNumber ?? '',
          }
        : null,
      ride: inc.ride
        ? {
            id: inc.ride.id,
            rideCode: inc.ride.rideCode,
            status: inc.ride.status,
            driverName,
            driverPhone: inc.ride.driver?.user?.phoneNumber ?? null,
            pickupAddress: inc.ride.pickupAddress ?? null,
            dropAddress: inc.ride.dropAddress ?? null,
          }
        : null,
      eventsCount: inc._count?.events ?? 0,
    };
  }

  private mapToDetailDto(
    inc: Prisma.SafetyIncidentGetPayload<{
      include: {
        reporterUser: { include: { profile: true } };
        subjectUser: { include: { profile: true } };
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
        events: {
          include: { actor: { include: { profile: true } } };
        };
        _count: { select: { events: true } };
      };
    }>,
  ): AdminSafetyIncidentDetailDto {
    const base = this.mapToListItemDto(inc);

    const events = (inc.events || []).map((e) => {
      const actorName = e.actor
        ? [e.actor.profile?.firstName, e.actor.profile?.lastName].filter(Boolean).join(' ') ||
          'Staff'
        : 'System';

      return {
        id: e.id,
        eventType: e.eventType,
        actorId: e.actorId ?? null,
        actorName,
        notes: e.notes ?? null,
        metadata: e.metadata ?? null,
        createdAt: e.createdAt.toISOString(),
      };
    });

    return {
      ...base,
      acknowledgedBy: inc.acknowledgedBy ?? null,
      resolvedBy: inc.resolvedBy ?? null,
      events,
    };
  }
}

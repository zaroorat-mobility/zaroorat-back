import type { FastifyReply, FastifyRequest } from 'fastify';
import { auditActor } from '../audit/index.js';
import { SOCKET_EVENT, emitPublicInvalidation } from '@modules/realtime/index.js';
import { AdminPromotionService } from './promotions/promotion.service.js';
import { AdminCampaignService } from './campaigns/campaign.service.js';
import { AdminSegmentService } from './segments/segment.service.js';
import { AdminCouponService } from './coupons/coupon.service.js';
import { AdminBannerService } from './banners/banner.service.js';
import { AdminPromoReportService } from './reports/report.service.js';
import { AdminCityService } from './cities/city.service.js';
import {
  createBannerBodySchema,
  createCampaignBodySchema,
  createCouponBatchBodySchema,
  createManualCouponBodySchema,
  createPromotionBodySchema,
  createSegmentBodySchema,
  generateCouponsBodySchema,
  idParamSchema,
  listBannersQuerySchema,
  listCampaignsQuerySchema,
  listCouponBatchesQuerySchema,
  listCouponsQuerySchema,
  listPromotionsQuerySchema,
  listSegmentsQuerySchema,
  reportOverviewQuerySchema,
  setCampaignTargetsBodySchema,
  updateBannerBodySchema,
  updateCampaignBodySchema,
  updateCouponBodySchema,
  updatePromotionBodySchema,
  updateSegmentBodySchema,
} from './schemas.js';

export class AdminPromotionsController {
  constructor(
    private readonly adminPromotionService: AdminPromotionService,
    private readonly adminCampaignService: AdminCampaignService,
    private readonly adminSegmentService: AdminSegmentService,
    private readonly adminCouponService: AdminCouponService,
    private readonly adminBannerService: AdminBannerService,
    private readonly adminPromoReportService: AdminPromoReportService,
    private readonly adminCityService: AdminCityService,
  ) {}

  async listCities(_req: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.send(await this.adminCityService.listActive());
  }

  // Promotions
  async listPromotions(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listPromotionsQuerySchema.parse(req.query);
    reply.send(await this.adminPromotionService.list(query));
  }

  async getPromotion(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminPromotionService.getById(id) });
  }

  private emitPromoChange(
    scope: 'promotion' | 'banner' | 'campaign',
    action: string,
    entityId: string | null = null,
  ): void {
    emitPublicInvalidation(SOCKET_EVENT.PROMOTIONS_UPDATED, {
      scope,
      action,
      entityId,
      timestamp: Date.now(),
    });
  }

  async createPromotion(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createPromotionBodySchema.parse(req.body);
    const created = await this.adminPromotionService.create(body, auditActor(req));
    this.emitPromoChange('promotion', 'created', created?.id ?? null);
    reply.status(201).send({ data: created });
  }

  async updatePromotion(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updatePromotionBodySchema.parse(req.body ?? {});
    const updated = await this.adminPromotionService.update(id, body, auditActor(req));
    this.emitPromoChange('promotion', 'updated', id);
    reply.send({ data: updated });
  }

  async activatePromotion(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const updated = await this.adminPromotionService.activate(id, auditActor(req));
    this.emitPromoChange('promotion', 'activated', id);
    reply.send({ data: updated });
  }

  async deactivatePromotion(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const updated = await this.adminPromotionService.deactivate(id, auditActor(req));
    this.emitPromoChange('promotion', 'deactivated', id);
    reply.send({ data: updated });
  }

  // Campaigns
  async listCampaigns(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listCampaignsQuerySchema.parse(req.query);
    reply.send(await this.adminCampaignService.list(query));
  }

  async getCampaign(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminCampaignService.getById(id) });
  }

  async createCampaign(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createCampaignBodySchema.parse(req.body);
    const created = await this.adminCampaignService.create(body, auditActor(req));
    this.emitPromoChange('campaign', 'created', created?.id ?? null);
    reply.status(201).send({ data: created });
  }

  async updateCampaign(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updateCampaignBodySchema.parse(req.body ?? {});
    const updated = await this.adminCampaignService.update(id, body, auditActor(req));
    this.emitPromoChange('campaign', 'updated', id);
    reply.send({ data: updated });
  }

  async setCampaignTargets(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = setCampaignTargetsBodySchema.parse(req.body);
    const updated = await this.adminCampaignService.setTargets(id, body, auditActor(req));
    this.emitPromoChange('campaign', 'targets_updated', id);
    reply.send({ data: updated });
  }

  // Segments
  async listSegments(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listSegmentsQuerySchema.parse(req.query);
    reply.send(await this.adminSegmentService.list(query));
  }

  async getSegment(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminSegmentService.getById(id) });
  }

  async createSegment(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createSegmentBodySchema.parse(req.body);
    reply.status(201).send({ data: await this.adminSegmentService.create(body, auditActor(req)) });
  }

  async updateSegment(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updateSegmentBodySchema.parse(req.body ?? {});
    reply.send({ data: await this.adminSegmentService.update(id, body, auditActor(req)) });
  }

  async removeSegment(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    await this.adminSegmentService.remove(id, auditActor(req));
    reply.send({ success: true });
  }

  // Coupon batches / coupons
  async listCouponBatches(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listCouponBatchesQuerySchema.parse(req.query);
    reply.send(await this.adminCouponService.listBatches(query));
  }

  async getCouponBatch(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminCouponService.getBatch(id) });
  }

  async createCouponBatch(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createCouponBatchBodySchema.parse(req.body);
    reply
      .status(201)
      .send({ data: await this.adminCouponService.createBatch(body, auditActor(req)) });
  }

  async generateCoupons(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = generateCouponsBodySchema.parse(req.body);
    reply.send({ data: await this.adminCouponService.generateCoupons(id, body, auditActor(req)) });
  }

  async activateCouponBatch(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminCouponService.activateBatch(id, auditActor(req)) });
  }

  async deactivateCouponBatch(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminCouponService.deactivateBatch(id, auditActor(req)) });
  }

  async listCoupons(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listCouponsQuerySchema.parse(req.query);
    reply.send(await this.adminCouponService.listCoupons(query));
  }

  async createManualCoupon(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createManualCouponBodySchema.parse(req.body);
    reply
      .status(201)
      .send({ data: await this.adminCouponService.createManualCoupon(body, auditActor(req)) });
  }

  async updateCoupon(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updateCouponBodySchema.parse(req.body ?? {});
    reply.send({ data: await this.adminCouponService.updateCoupon(id, body, auditActor(req)) });
  }

  // Banners
  async listBanners(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = listBannersQuerySchema.parse(req.query);
    reply.send(await this.adminBannerService.list(query));
  }

  async getBanner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    reply.send({ data: await this.adminBannerService.getById(id) });
  }

  async createBanner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const body = createBannerBodySchema.parse(req.body);
    const created = await this.adminBannerService.create(body, auditActor(req));
    this.emitPromoChange('banner', 'created', created?.id ?? null);
    reply.status(201).send({ data: created });
  }

  async updateBanner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const body = updateBannerBodySchema.parse(req.body ?? {});
    const updated = await this.adminBannerService.update(id, body, auditActor(req));
    this.emitPromoChange('banner', 'updated', id);
    reply.send({ data: updated });
  }

  async activateBanner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const updated = await this.adminBannerService.activate(id, auditActor(req));
    this.emitPromoChange('banner', 'activated', id);
    reply.send({ data: updated });
  }

  async deactivateBanner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const updated = await this.adminBannerService.deactivate(id, auditActor(req));
    this.emitPromoChange('banner', 'deactivated', id);
    reply.send({ data: updated });
  }

  async removeBanner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    await this.adminBannerService.remove(id, auditActor(req));
    this.emitPromoChange('banner', 'removed', id);
    reply.send({ success: true });
  }

  // Reports
  async reportOverview(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const query = reportOverviewQuerySchema.parse(req.query);
    reply.send({ data: await this.adminPromoReportService.overview(query) });
  }

  async reportPerformance(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const { id } = idParamSchema.parse(req.params);
    const query = reportOverviewQuerySchema.parse(req.query);
    reply.send({ data: await this.adminPromoReportService.performance(id, query) });
  }
}

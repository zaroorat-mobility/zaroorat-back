import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerId } from '@core/auth';
import { PromotionService } from '../promotion.service.js';
import {
  bannerImageParamsSchema,
  listAvailablePromotionsQuerySchema,
  listHomeBannersQuerySchema,
} from '../schemas/promotion.schemas.js';

export class PromotionController {
  constructor(private readonly promotionService: PromotionService) {}

  getHomeBanners = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const query = listHomeBannersQuerySchema.parse(req.query ?? {});
    const banners = await this.promotionService.listHomeBanners(query.placement ?? 'HOME');
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return reply.send({ data: banners });
  };

  serveBannerImage = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const parsed = bannerImageParamsSchema.safeParse(req.params ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ message: 'Invalid banner image fileId' });
    }
    const asset = await this.promotionService.getBannerImageReadUrl(parsed.data.fileId);
    if (!asset) {
      return reply.status(404).send({ message: 'Banner image not found' });
    }

    reply.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=60');
    reply.header('Cross-Origin-Resource-Policy', 'cross-origin');
    reply.header('Access-Control-Allow-Origin', '*');

    if (/^https?:\/\//i.test(asset.url)) {
      try {
        const upstream = await fetch(asset.url, { signal: AbortSignal.timeout(5000) });
        if (upstream.ok) {
          const contentType = upstream.headers.get('content-type') || asset.contentType;
          const arrayBuffer = await upstream.arrayBuffer();
          reply.header('Content-Type', contentType);
          return reply.send(Buffer.from(arrayBuffer));
        }
      } catch {
        // Fallback to redirect if direct stream fails or times out
      }
    }

    return reply.redirect(asset.url);
  };

  getAvailablePromotions = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const userId = callerId(req);
    const parsed = listAvailablePromotionsQuerySchema.parse(req.query ?? {});
    const promotions = await this.promotionService.listAvailablePromotions(userId, parsed);
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return reply.send({ data: promotions });
  };
}

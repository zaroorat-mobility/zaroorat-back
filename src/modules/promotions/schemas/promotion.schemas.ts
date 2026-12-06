import { z } from 'zod';

export const listHomeBannersQuerySchema = z.object({
  placement: z.enum(['HOME', 'RIDE', 'WALLET', 'SPLASH', 'OFFERS']).optional(),
});

export const bannerImageParamsSchema = z.object({
  fileId: z.string().uuid(),
});

export const listAvailablePromotionsQuerySchema = z.object({
  cityCode: z.string().trim().optional(),
  vehicleTypeId: z.string().uuid().optional(),
  subtotal: z.coerce.number().min(0).optional(),
});

export type ListHomeBannersQuery = z.infer<typeof listHomeBannersQuerySchema>;
export type ListAvailablePromotionsQuery = z.infer<typeof listAvailablePromotionsQuerySchema>;

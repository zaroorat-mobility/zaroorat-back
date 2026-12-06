import { z } from 'zod';

export const mapProviderNameSchema = z.enum(['google']);

export const updateMapSettingsBodySchema = z.object({
  primaryProvider: mapProviderNameSchema,
  expectedVersion: z.number().int().positive().optional(),
  providers: z
    .object({
      google: z
        .object({
          enabled: z.boolean().optional(),
          apiKey: z.string().optional(),
          clientSdkKey: z.string().optional(),
          baseUrl: z.string().url().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const testProviderHealthBodySchema = z.object({
  providerName: mapProviderNameSchema,
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
});

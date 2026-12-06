import { z } from 'zod';

// Cashfree is deliberately absent: not exposed or selectable for now.
const paymentGatewayNameSchema = z.enum(['mock', 'razorpay', 'stripe']);
const paymentEnvironmentSchema = z.enum(['sandbox', 'live']);

export const updatePaymentSettingsSchema = z.object({
  defaultCurrency: z.string().length(3).optional(),
  // The ONE gateway every new subscription payment and commission-wallet
  // recharge automatically uses — a single value, not a per-purpose map, so
  // "activate both at once" cannot even be expressed.
  activeProvider: paymentGatewayNameSchema.optional(),
  providers: z
    .object({
      razorpay: z
        .object({
          enabled: z.boolean().optional(),
          environment: paymentEnvironmentSchema.optional(),
          keyId: z.string().optional(),
          keySecret: z.string().optional(),
          webhookSecret: z.string().optional(),
          previousWebhookSecret: z.string().optional(),
          previousWebhookSecretExpiresAt: z.string().datetime().nullable().optional(),
        })
        .optional(),
      stripe: z
        .object({
          enabled: z.boolean().optional(),
          environment: paymentEnvironmentSchema.optional(),
          secretKey: z.string().optional(),
          webhookSecret: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  driverPayments: z
    .object({
      // A company mailbox for Razorpay's receipts; '' clears it.
      checkoutEmail: z
        .string()
        .trim()
        .toLowerCase()
        .max(254)
        .refine((v) => v === '' || z.email().safeParse(v).success, 'Enter a valid email address')
        .optional(),
      methods: z
        .object({
          netbanking: z.boolean().optional(),
          wallet: z.boolean().optional(),
          card: z.boolean().optional(),
        })
        .optional(),
      pilotDriverIds: z.array(z.string().uuid()).optional(),
    })
    .optional(),
  expectedVersion: z.number().int().positive().optional(),
});

export const paymentIntegrationTestSchema = z.object({
  provider: paymentGatewayNameSchema.optional(),
});

export const updateSmsSettingsSchema = z.object({
  provider: z.enum(['mock', 'airtel']).optional(),
  airtelApiKey: z.string().optional(),
  airtelUsername: z.string().optional(),
  airtelPassword: z.string().optional(),
  airtelCustomerId: z.string().optional(),
  airtelSenderId: z.string().max(12).optional(),
  airtelEntityId: z.string().optional(),
  airtelOtpTemplateId: z.string().optional(),
  timeoutMs: z.number().int().min(1000).max(30_000).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

export const updatePushSettingsSchema = z.object({
  provider: z.enum(['mock', 'fcm']).optional(),
  fcmServerKey: z.string().optional(),
  expectedVersion: z.number().int().positive().optional(),
});

export const updateEmailSettingsSchema = z.object({
  provider: z.enum(['smtp', 'mock']).optional(),
  smtpHost: z.string().min(1).optional(),
  smtpPort: z.number().int().min(1).max(65_535).optional(),
  smtpUser: z.string().optional(),
  smtpPassword: z.string().optional(),
  fromAddress: z.string().email().optional(),
  expectedVersion: z.number().int().positive().optional(),
});

export const integrationTestSchema = z.object({
  testPhone: z.string().optional(),
  testEmail: z.string().email().optional(),
});

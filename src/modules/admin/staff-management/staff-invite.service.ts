import { createHmac, randomBytes } from 'node:crypto';
import type { JwtConfig } from '@config/jwt/jwt.config';
import { RedisService } from '@core/cache';
import { DatabaseService, TransactionManager } from '@core/database';
import { isStaffRoleSlug } from '@modules/auth/constants/auth.constants.js';
import { RoleRepository } from '@modules/auth/repositories/role.repository.js';
import type { SessionService } from '@modules/auth/services/session/session.service.js';
import type { EpochService } from '@modules/auth/services/token/epoch.service.js';
import { hashPassword } from '@modules/auth/utils/password.js';
import type { NotificationConfig } from '@modules/notifications/notification.config.js';
import type { NotificationService } from '@modules/notifications/notification.service.js';
import { logger } from '@shared/logger/index.js';
import { recordAdminAction } from '../audit/index.js';
import type { AdminEmailSettingsService } from '../system-settings/integrations/services/admin-email-settings.service.js';
import { StaffError } from './staff.errors.js';

const SETUP_TOKEN_TTL_SECONDS = 24 * 60 * 60;
const SETUP_REDIS_PREFIX = 'admin:password_setup:';

export interface StaffInviteNotificationSummary {
  setupLinkIssued: boolean;
  emailSent: boolean;
  emailProvider: string;
  emailMessage?: string;
  smsSent: boolean;
  smsProvider: string;
}

interface StoredSetupTokenPayload {
  userId: string;
  email: string;
  createdAt: string;
}

export function maskEmailAddress(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 1) return trimmed;
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  return `${local.slice(0, 2)}***@${domain}`;
}

function normalizeOriginUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function resolveAdminPanelBaseUrl(requestOrigin?: string): string {
  const explicit = normalizeOriginUrl(process.env.ADMIN_PANEL_URL);
  if (explicit) return explicit;

  const allowedOriginsRaw = [
    process.env.CORS_ALLOWED_ORIGINS,
    process.env.CORS_ORIGINS,
    process.env.REALTIME_CORS_ORIGINS,
  ]
    .filter(Boolean)
    .join(',');

  const parsedRequestOrigin = normalizeOriginUrl(requestOrigin);
  if (parsedRequestOrigin) {
    const tokens = allowedOriginsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.includes('*') || tokens.length === 0 || tokens.includes(parsedRequestOrigin)) {
      return parsedRequestOrigin;
    }
  }

  for (const candidate of allowedOriginsRaw.split(',')) {
    const valid = normalizeOriginUrl(candidate);
    if (valid) return valid;
  }

  return 'http://localhost:5173';
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export class StaffInviteService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly transactionManager: TransactionManager,
    private readonly redisService: RedisService,
    private readonly jwtConfig: JwtConfig,
    private readonly roleRepository: RoleRepository,
    private readonly adminEmailSettingsService: AdminEmailSettingsService,
    private readonly notificationService: NotificationService,
    private readonly notificationConfig: NotificationConfig,
    private readonly sessionService: SessionService,
    private readonly epochService: EpochService,
  ) {}

  hashSetupToken(rawToken: string): string {
    return createHmac('sha256', this.jwtConfig.refreshSecret).update(rawToken).digest('hex');
  }

  async issueSetupToken(userId: string, email: string): Promise<string> {
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = this.hashSetupToken(rawToken);
    const payload: StoredSetupTokenPayload = {
      userId,
      email,
      createdAt: new Date().toISOString(),
    };
    await this.redisService.provider.client.set(
      `${SETUP_REDIS_PREFIX}${tokenHash}`,
      JSON.stringify(payload),
      'EX',
      SETUP_TOKEN_TTL_SECONDS,
    );
    return rawToken;
  }

  async sendNewAdminNotifications(input: {
    userId: string;
    fullName: string;
    email: string;
    phoneNumber: string;
    roleSlug: string;
    roleName: string;
    portalBaseUrl?: string;
  }): Promise<StaffInviteNotificationSummary> {
    let setupUrl = '';
    let setupLinkIssued = false;

    try {
      const rawToken = await this.issueSetupToken(input.userId, input.email);
      setupUrl = `${resolveAdminPanelBaseUrl(input.portalBaseUrl)}/setup-password?token=${encodeURIComponent(rawToken)}`;
      setupLinkIssued = true;
    } catch (err) {
      logger.warn(
        { err, userId: input.userId },
        '[staff-invite] failed to issue password setup token in Redis',
      );
    }

    let emailSent = false;
    let emailProvider = 'smtp';
    let emailMessage: string | undefined;

    if (setupLinkIssued) {
      try {
        const subject = 'Set up your Zaroorat Admin Panel account';
        const body = [
          `Hello ${input.fullName},`,
          '',
          `An administrator account has been created for you on Zaroorat Admin Panel with the "${input.roleName}" role.`,
          `Account Email: ${input.email}`,
          '',
          'Use this secure one-time link (valid for 24 hours) to set your password and activate sign-in:',
          setupUrl,
          '',
          'For security, permanent passwords are never sent by email or SMS.',
        ].join('\n');

        const html = `
          <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#1e293b;">
            <div style="background:#1F2B6D;color:#fff;padding:18px 24px;border-radius:10px 10px 0 0;">
              <h2 style="margin:0;font-size:18px;">Welcome to Zaroorat Admin Panel</h2>
            </div>
            <div style="border:1px solid #e2e8f0;border-top:0;padding:22px 24px;border-radius:0 0 10px 10px;">
              <p>Hello <strong>${escapeHtml(input.fullName)}</strong>,</p>
              <p>Your staff account has been provisioned with the <strong>${escapeHtml(input.roleName)}</strong> role.</p>
              <p style="font-size:13px;color:#475569;">Sign-in Email: <strong>${escapeHtml(input.email)}</strong></p>
              <p style="margin:22px 0;">
                <a href="${escapeHtml(setupUrl)}" style="display:inline-block;background:#1F2B6D;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;">
                  Set Up Your Password
                </a>
              </p>
              <p style="font-size:12px;color:#64748b;">
                This link expires in 24 hours and can be used once. For your security, passwords are never sent via email or SMS.
              </p>
            </div>
          </div>
        `.trim();

        const emailRes = await this.adminEmailSettingsService.sendEmail({
          to: input.email,
          subject,
          body,
          html,
        });
        emailSent = emailRes.accepted;
        emailProvider = emailRes.provider;
        emailMessage = emailRes.error;
      } catch (err) {
        logger.warn({ err, userId: input.userId }, '[staff-invite] email dispatch failed');
        emailMessage = err instanceof Error ? err.message : 'Email delivery unavailable';
      }
    }

    let smsSent = false;
    const smsProvider = this.notificationConfig.smsProvider;
    const smsAllowed = smsProvider !== 'mock' || process.env.ADMIN_INVITE_SMS_ENABLED === 'true';

    if (smsAllowed && input.phoneNumber) {
      try {
        const masked = maskEmailAddress(input.email);
        const smsRes = await this.notificationService.sendSms(
          input.phoneNumber,
          `Zaroorat Admin: Your ${input.roleName} account is ready. Check email (${masked}) for the secure password setup link.`,
        );
        smsSent = smsRes.accepted;
      } catch (err) {
        logger.warn({ err, userId: input.userId }, '[staff-invite] SMS notice dispatch failed');
      }
    }

    return {
      setupLinkIssued,
      emailSent,
      emailProvider,
      ...(emailMessage ? { emailMessage } : {}),
      smsSent,
      smsProvider,
    };
  }

  async verifySetupToken(rawToken: string): Promise<{ valid: true; emailMasked: string }> {
    const trimmed = rawToken.trim();
    if (!trimmed) {
      throw new StaffError('Setup token is required', 'SETUP_TOKEN_INVALID', 400);
    }
    const key = `${SETUP_REDIS_PREFIX}${this.hashSetupToken(trimmed)}`;
    const raw = await this.redisService.provider.client.get(key);
    if (!raw) {
      throw new StaffError(
        'This password setup link is invalid or has expired.',
        'SETUP_TOKEN_INVALID',
        410,
      );
    }
    const parsed = JSON.parse(raw) as StoredSetupTokenPayload;
    return {
      valid: true,
      emailMasked: maskEmailAddress(parsed.email),
    };
  }

  async completePasswordSetup(rawToken: string, newPassword: string): Promise<{ ok: true }> {
    const trimmed = rawToken.trim();
    if (!trimmed) {
      throw new StaffError('Setup token is required', 'SETUP_TOKEN_INVALID', 400);
    }

    const key = `${SETUP_REDIS_PREFIX}${this.hashSetupToken(trimmed)}`;
    const raw = await this.redisService.provider.client.getdel(key);
    if (!raw) {
      throw new StaffError(
        'This password setup link is invalid, expired, or has already been used.',
        'SETUP_TOKEN_INVALID',
        410,
      );
    }

    const parsed = JSON.parse(raw) as StoredSetupTokenPayload;
    const user = await this.databaseService.client.user.findUnique({
      where: { id: parsed.userId },
      select: { id: true, status: true, deletedAt: true },
    });
    if (!user || user.deletedAt !== null || user.status !== 'ACTIVE') {
      throw new StaffError('Staff account is not active', 'STAFF_FORBIDDEN', 403);
    }

    const roles = await this.roleRepository.findActiveRoleSlugs(user.id);
    if (!roles.some((slug) => isStaffRoleSlug(slug))) {
      throw new StaffError('Account does not have active staff access', 'STAFF_FORBIDDEN', 403);
    }

    await this.transactionManager.execute(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash: hashPassword(newPassword),
          isEmailVerified: true,
        },
      });
      await this.sessionService.revokeAllInTransaction(user.id, 'password_setup_completed', tx);
      await recordAdminAction(tx, {
        actorId: user.id,
        action: 'UPDATE',
        entityType: 'staff_user',
        entityId: user.id,
        summary: 'Admin completed initial password setup via invite link',
        after: { passwordConfigured: true },
        result: 'SUCCESS',
      });
      await this.epochService.bump(user.id);
    });

    await this.epochService.bump(user.id);
    return { ok: true };
  }
}

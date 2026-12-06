import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PERMISSION_SEED, ROLE_PERMISSIONS } from '../../../prisma/seed/shared/roles.js';
import { AdminRbacService } from '../../../src/modules/admin/rbac-management/rbac.service.js';
import {
  RbacConflictError,
  RbacForbiddenError,
} from '../../../src/modules/admin/rbac-management/rbac.errors.js';
import {
  StaffInviteService,
  resolveAdminPanelBaseUrl,
} from '../../../src/modules/admin/staff-management/staff-invite.service.js';
import { createStaffBodySchema } from '../../../src/modules/admin/staff-management/staff.schemas.js';
import { AdminEmailSettingsService } from '../../../src/modules/admin/system-settings/integrations/services/admin-email-settings.service.js';
import { EpochInvalidationConsumer } from '../../../src/modules/auth/consumers/epoch-invalidation.consumer.js';
import { SmtpEmailProvider } from '../../../src/modules/notifications/providers/smtp.provider.js';
import { RealtimeRevocationConsumer } from '../../../src/modules/realtime/realtime-revocation.consumer.js';

describe('ACC-01..ACC-05 Backend Unit Verification', () => {
  it('ACC-04: removes obsolete school:read and carpooling:read from PERMISSION_SEED and filters/blocks them in AdminRbacService', async () => {
    const codesInSeed = PERMISSION_SEED.map((p) => p.code as string);
    assert.equal(codesInSeed.includes('school:read'), false);
    assert.equal(codesInSeed.includes('carpooling:read'), false);

    const rbac = new AdminRbacService(
      {
        listAssignableStaffRoles: async () => [
          {
            id: 'role-ops',
            slug: 'ops_lead',
            name: 'Ops Lead',
            description: 'Custom role',
            isSystem: false,
            createdAt: new Date(),
          },
        ],
        countActiveAssignmentsByRoleIds: async () => new Map([['role-ops', 2]]),
      } as never,
      {
        listAll: async () => [
          {
            id: 'p1',
            code: 'riders:read',
            resource: 'riders',
            action: 'read',
            description: 'Read riders',
            createdAt: new Date(),
          },
          {
            id: 'p2',
            code: 'school:read',
            resource: 'school',
            action: 'read',
            description: 'School mobility',
            createdAt: new Date(),
          },
        ],
        listCodesForRole: async () => ['riders:read', 'school:read'],
      } as never,
      { execute: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) } as never,
      { publish: async () => undefined } as never,
      { bump: async () => 1 } as never,
    );

    const catalog = await rbac.listPermissions();
    assert.deepEqual(
      catalog.map((p) => p.code),
      ['riders:read'],
    );

    const roles = await rbac.listRoles();
    assert.equal(roles[0]?.assignedUsersCount, 2);
    assert.deepEqual(roles[0]?.permissionCodes, ['riders:read']);

    await assert.rejects(
      rbac.replaceRolePermissions('ops_lead', ['school:read'], { actorId: 'admin-1' }),
      (err: unknown) => err instanceof RbacForbiddenError,
    );
  });

  it('ACC-05: refuses system/SuperAdmin deletion, requires reassignment when in use, and reassigns + audits cleanly', async () => {
    const auditLogs: Array<Record<string, unknown>> = [];
    const revokedCalls: Array<{ userId: string; roleId: string }> = [];
    const grantedCalls: Array<{ userId: string; roleId: string }> = [];
    const bumpedUsers: string[] = [];
    let deletedRoleId: string | null = null;

    const fakeTx = {
      adminActivityLog: {
        create: async (args: { data: Record<string, unknown> }) => {
          auditLogs.push(args.data);
          return { id: `audit-${auditLogs.length}` };
        },
      },
    };

    const rbac = new AdminRbacService(
      {
        findBySlug: async (slug: string) => {
          if (slug === 'admin') {
            return {
              id: 'role-admin',
              slug: 'admin',
              name: 'Operations Admin',
              description: null,
              isSystem: true,
              createdAt: new Date(),
            };
          }
          if (slug === 'dispatch_lead') {
            return {
              id: 'role-custom',
              slug: 'dispatch_lead',
              name: 'Dispatch Lead',
              description: 'Custom dispatch role',
              isSystem: false,
              createdAt: new Date(),
            };
          }
          if (slug === 'support') {
            return {
              id: 'role-support',
              slug: 'support',
              name: 'Customer Support',
              description: null,
              isSystem: true,
              createdAt: new Date(),
            };
          }
          return null;
        },
        listActiveAssignedUserIds: async () => ['u-1', 'u-2'],
        findActiveAssignment: async () => null,
        revoke: async (userId: string, roleId: string) => {
          revokedCalls.push({ userId, roleId });
          return 1;
        },
        grant: async (input: { userId: string; roleId: string }) => {
          grantedCalls.push({ userId: input.userId, roleId: input.roleId });
          return {};
        },
        deleteRoleWithRelations: async (roleId: string) => {
          deletedRoleId = roleId;
        },
      } as never,
      {
        listCodesForRole: async () => ['operations:read'],
      } as never,
      {
        execute: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeTx),
      } as never,
      { publish: async () => undefined } as never,
      {
        bump: async (userId: string) => {
          bumpedUsers.push(userId);
          return 1;
        },
      } as never,
    );

    // SuperAdmin and built-in roles cannot be deleted
    await assert.rejects(
      rbac.deleteRole('system_admin', { actorId: 'sa-1' }),
      (err: unknown) => err instanceof RbacForbiddenError,
    );
    await assert.rejects(
      rbac.deleteRole('admin', { actorId: 'sa-1' }),
      (err: unknown) => err instanceof RbacForbiddenError,
    );

    // Custom role in use requires replacement role
    await assert.rejects(
      rbac.deleteRole('dispatch_lead', { actorId: 'sa-1' }),
      (err: unknown) => err instanceof RbacConflictError,
    );

    // Providing replacement role reassigns all users, bumps epochs, logs audit rows, and deletes role
    const result = await rbac.deleteRole('dispatch_lead', { actorId: 'sa-1' }, 'support');
    assert.deepEqual(result, {
      deletedSlug: 'dispatch_lead',
      reassignedUsersCount: 2,
      reassignedToSlug: 'support',
    });
    assert.equal(revokedCalls.length, 2);
    assert.equal(grantedCalls.length, 2);
    assert.equal(deletedRoleId, 'role-custom');
    assert.deepEqual(bumpedUsers, ['u-1', 'u-2', 'u-1', 'u-2']);
    assert.equal(auditLogs.length, 3); // 2 staff_user reassignment audits + 1 role DELETE audit
  });

  it('ACC-01 / ACC-03: allows passwordless invite creation and sends secure setup link without ever sending passwords', async () => {
    const schemaWithInvite = createStaffBodySchema.safeParse({
      firstName: 'Saqib',
      lastName: 'Mir',
      email: 'saqib@zaroorat.test',
      phoneNumber: '+919876543210',
      role: 'support',
    });
    assert.equal(schemaWithInvite.success, true);

    const redisStore = new Map<string, string>();
    const sentEmails: Array<{ to: string; subject: string; body: string; html?: string }> = [];
    const sentSms: Array<{ to: string; body: string }> = [];
    let updatedHash = '';

    const inviteService = new StaffInviteService(
      {
        client: {
          user: {
            findUnique: async () => ({ id: 'u-new', status: 'ACTIVE', deletedAt: null }),
          },
        },
      } as never,
      {
        execute: async <T>(fn: (tx: unknown) => Promise<T>) =>
          fn({
            user: {
              update: async (args: { data: { passwordHash: string } }) => {
                updatedHash = args.data.passwordHash;
                return {};
              },
            },
            adminActivityLog: { create: async () => ({ id: 'aud-1' }) },
          }),
      } as never,
      {
        provider: {
          client: {
            set: async (k: string, v: string) => {
              redisStore.set(k, v);
              return 'OK';
            },
            get: async (k: string) => redisStore.get(k) ?? null,
            getdel: async (k: string) => {
              const val = redisStore.get(k) ?? null;
              redisStore.delete(k);
              return val;
            },
          },
        },
      } as never,
      { refreshSecret: 'unit-test-pepper-secret-1234567890' } as never,
      { findActiveRoleSlugs: async () => ['support'] } as never,
      {
        sendEmail: async (msg: { to: string; subject: string; body: string; html?: string }) => {
          sentEmails.push(msg);
          return { accepted: true, provider: 'smtp', providerRef: 'msg-1' };
        },
      } as never,
      {
        sendSms: async (to: string, body: string) => {
          sentSms.push({ to, body });
          return { accepted: true, provider: 'airtel', providerRef: 'sms-1' };
        },
      } as never,
      { smsProvider: 'airtel' } as never,
      { revokeAllInTransaction: async () => 0 } as never,
      { bump: async () => 1 } as never,
    );

    const summary = await inviteService.sendNewAdminNotifications({
      userId: 'u-new',
      fullName: 'Saqib Mir',
      email: 'saqib@zaroorat.test',
      phoneNumber: '+919876543210',
      roleSlug: 'support',
      roleName: 'Support',
    });

    assert.equal(summary.setupLinkIssued, true);
    assert.equal(summary.emailSent, true);
    assert.equal(summary.smsSent, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentSms.length, 1);

    const match = sentEmails[0]!.body.match(/\/setup-password\?token=([^\s]+)/);
    assert.ok(match && match[1], 'email should include setup-password token link');
    const rawToken = decodeURIComponent(match[1]);

    // Never include password or secret token inside SMS
    assert.equal(sentSms[0]!.body.includes(rawToken), false);
    assert.equal(sentSms[0]!.body.toLowerCase().includes('password:'), false);

    // Token stored hashed in Redis (not plaintext)
    assert.equal([...redisStore.keys()][0]!.includes(rawToken), false);

    const verified = await inviteService.verifySetupToken(rawToken);
    assert.equal(verified.valid, true);
    assert.equal(verified.emailMasked, 'sa***@zaroorat.test');

    const completed = await inviteService.completePasswordSetup(rawToken, 'NewStrong@2026');
    assert.equal(completed.ok, true);
    assert.ok(updatedHash.length > 20);

    // Second use is rejected cleanly (single-use atomic getdel)
    await assert.rejects(() => inviteService.completePasswordSetup(rawToken, 'Another@2026'));

    // Test SMTP provider respects test env short-circuit cleanly
    const prevEnv = process.env.APP_ENV;
    process.env.APP_ENV = 'test';
    try {
      const smtp = new SmtpEmailProvider({
        host: 'smtp.example.test',
        port: 587,
        fromAddress: 'no-reply@zaroorat.test',
      });
      const probe = await smtp.sendEmail({ to: 'a@b.test', subject: 'hi', body: 'test' });
      assert.equal(probe.accepted, true);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = prevEnv;
      }
    }
  });

  it('Email integration, portal base URL, finance role boundary, and realtime role-change signal', async () => {
    // Finance role seed must never grant driver document expiry or driver read permissions
    assert.equal(ROLE_PERMISSIONS.finance.includes('documents:read' as never), false);
    assert.equal(ROLE_PERMISSIONS.finance.includes('drivers:read' as never), false);

    // Portal base URL resolution honors ADMIN_PANEL_URL and CORS_ALLOWED_ORIGINS/origin
    const prevPanelUrl = process.env.ADMIN_PANEL_URL;
    const prevAllowed = process.env.CORS_ALLOWED_ORIGINS;
    try {
      delete process.env.ADMIN_PANEL_URL;
      process.env.CORS_ALLOWED_ORIGINS = 'https://dev-admin.zaroorat.com,https://dev.zaroorat.com';
      assert.equal(
        resolveAdminPanelBaseUrl('https://dev-admin.zaroorat.com'),
        'https://dev-admin.zaroorat.com',
      );
      assert.equal(
        resolveAdminPanelBaseUrl('https://evil.example.com'),
        'https://dev-admin.zaroorat.com',
      );
      process.env.ADMIN_PANEL_URL = 'https://admin.zaroorat.com/';
      assert.equal(
        resolveAdminPanelBaseUrl('https://dev-admin.zaroorat.com'),
        'https://admin.zaroorat.com',
      );
    } finally {
      if (prevPanelUrl === undefined) delete process.env.ADMIN_PANEL_URL;
      else process.env.ADMIN_PANEL_URL = prevPanelUrl;
      if (prevAllowed === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
      else process.env.CORS_ALLOWED_ORIGINS = prevAllowed;
    }

    // Mock email provider reports unconfigured and fails closed with clear message
    const prevEmailProvider = process.env.EMAIL_PROVIDER;
    const prevSmtpHost = process.env.SMTP_HOST;
    const prevEmailFrom = process.env.EMAIL_FROM;
    try {
      process.env.EMAIL_PROVIDER = 'mock';
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.EMAIL_FROM = 'no-reply@zaroorat.local';

      const emailService = new AdminEmailSettingsService(
        {
          getCategorySettings: async () => new Map(),
        } as never,
        {} as never,
        { recordProbe: async () => undefined } as never,
        {} as never,
      );
      const settings = await emailService.getEmailSettings();
      assert.equal(settings.provider, 'mock');
      assert.equal(settings.configured, false);
      const sendRes = await emailService.sendEmail({
        to: 'user@zaroorat.test',
        subject: 'Invite',
        body: 'Body',
      });
      assert.equal(sendRes.accepted, false);
      assert.match(sendRes.error ?? '', /mock/i);
    } finally {
      if (prevEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
      else process.env.EMAIL_PROVIDER = prevEmailProvider;
      if (prevSmtpHost === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = prevSmtpHost;
      if (prevEmailFrom === undefined) delete process.env.EMAIL_FROM;
      else process.env.EMAIL_FROM = prevEmailFrom;
    }

    // Role permission replacement notifies active sockets holding that role
    const notifiedRoles: string[] = [];
    const rbac = new AdminRbacService(
      {
        findBySlug: async () => ({
          id: 'r-fin',
          slug: 'finance',
          name: 'Finance',
          description: null,
          isSystem: true,
          createdAt: new Date(),
        }),
        countActiveAssignmentsByRoleIds: async () => new Map([['r-fin', 1]]),
      } as never,
      {
        listAll: async () => [
          {
            id: 'p-fin',
            code: 'finance:read',
            resource: 'finance',
            action: 'read',
            description: 'Read finance',
            createdAt: new Date(),
          },
        ],
        listCodesForRole: async () => ['finance:read'],
        replaceRoleCodes: async () => undefined,
      } as never,
      {
        execute: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({ adminActivityLog: { create: async () => ({ id: 'a1' }) } }),
      } as never,
      { publish: async () => undefined } as never,
      { bump: async () => 1 } as never,
      {
        reauthorizeDashboardRooms: async () => undefined,
        emitAccessChangedToRole: async (roleSlug: string) => {
          notifiedRoles.push(roleSlug);
        },
      } as never,
    );

    await rbac.replaceRolePermissions('finance', ['finance:read'], { actorId: 'super-1' });
    assert.deepEqual(notifiedRoles, ['finance']);
  });

  it('EpochInvalidationConsumer and RealtimeRevocationConsumer avoid duplicate epoch bumps and preserve current sockets', async () => {
    const handlers = new Map<string, (e: unknown) => Promise<void> | void>();
    const fakeBus = {
      on: (type: string, fn: (e: unknown) => Promise<void> | void) => {
        handlers.set(type, fn);
        return () => handlers.delete(type);
      },
    };
    const bumpedUsers: string[] = [];
    const epochConsumer = new EpochInvalidationConsumer(
      fakeBus as never,
      {
        bump: async (uid: string) => {
          bumpedUsers.push(uid);
          return bumpedUsers.length;
        },
      } as never,
    );
    epochConsumer.register();

    const onGranted = handlers.get('account.role.granted');
    assert.ok(onGranted);
    // Outbox event from AdminStaffService carries epochAlreadyInvalidated -> skip duplicate bump
    await onGranted({
      eventId: 'ev-1',
      type: 'account.role.granted',
      subject: { userId: 'u-staff' },
      data: { userId: 'u-staff', epochAlreadyInvalidated: true },
    });
    assert.deepEqual(bumpedUsers, []);

    // Standalone role grants without pre-invalidation still bump epoch cleanly
    await onGranted({
      eventId: 'ev-2',
      type: 'account.role.granted',
      subject: { userId: 'u-staff' },
      data: { userId: 'u-staff' },
    });
    assert.deepEqual(bumpedUsers, ['u-staff']);

    const revHandlers = new Map<string, (e: unknown) => void>();
    const staleCheckedUsers: string[] = [];
    const revocationConsumer = new RealtimeRevocationConsumer(
      {
        on: (type: string, fn: (e: unknown) => void) => {
          revHandlers.set(type, fn);
          return () => revHandlers.delete(type);
        },
      } as never,
      {
        disconnectStaleUserSockets: async (uid: string) => {
          staleCheckedUsers.push(uid);
        },
        disconnectRooms: () => {
          throw new Error('disconnectRooms must not blindly kick freshly rotated sockets');
        },
      } as never,
    );
    revocationConsumer.register();
    revHandlers.get('account.role.granted')?.({
      eventId: 'ev-3',
      type: 'account.role.granted',
      subject: { userId: 'u-staff' },
      data: { userId: 'u-staff', epochAlreadyInvalidated: true },
    });
    assert.deepEqual(staleCheckedUsers, ['u-staff']);
  });

  it('every PERMISSION_SEED code is actively enforced by backend authorize guards or file access service', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name.endsWith('.ts')) files.push(p);
      }
    };
    walk(srcRoot);

    const corpus = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const unenforced = PERMISSION_SEED.map((p) => p.code).filter(
      (code) => !corpus.includes(`'${code}'`),
    );
    assert.deepEqual(unenforced, []);
  });
});

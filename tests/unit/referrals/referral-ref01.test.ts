import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCodeBodySchema,
  createProgramBodySchema,
  updateCodeBodySchema,
  updateProgramBodySchema,
} from '../../../src/modules/admin/referral-management/schemas.js';
import { AdminReferralCodeService } from '../../../src/modules/admin/referral-management/code/code.service.js';
import { AdminReferralProgramService } from '../../../src/modules/admin/referral-management/program/program.service.js';
import {
  ReferralCodeConflictError,
  ReferralCodeForbiddenError,
} from '../../../src/modules/admin/referral-management/referral.errors.js';

const actor = {
  actorId: '01950000-0000-7000-8000-000000000001',
  ipAddress: '127.0.0.1',
  userAgent: 'unit-test',
};

describe('REF-01 Unit: Manual Referral & Reward Codes', () => {
  it('validates and normalizes manual codes in schemas', () => {
    const prog = createProgramBodySchema.parse({
      code: '  driver_bonus_26  ',
      audience: 'DRIVER',
      referrerReward: 500,
      refereeReward: 200,
      rewardWallet: 'DRIVER',
      qualifyingEvent: 'DRIVER_APPROVED',
      validFrom: '2026-12-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
    });
    assert.equal(prog.code, 'DRIVER_BONUS_26');

    // Blank program code normalizes to undefined (auto-generate fallback allowed on programs)
    const progBlank = createProgramBodySchema.parse({
      code: '   ',
      audience: 'RIDER',
      validFrom: '2026-12-01T00:00:00.000Z',
      validTo: '2027-01-01T00:00:00.000Z',
    });
    assert.equal(progBlank.code, undefined);

    // Invalid code format throws ZodError
    assert.throws(() =>
      createCodeBodySchema.parse({
        userId: '01950000-0000-7000-8000-000000000002',
        programId: '01950000-0000-7000-8000-000000000003',
        code: 'bad code!',
      }),
    );

    const parsedCode = createCodeBodySchema.parse({
      userId: '01950000-0000-7000-8000-000000000002',
      programId: '01950000-0000-7000-8000-000000000003',
      code: 'rider_vip-1',
      maxUses: 25,
    });
    assert.equal(parsedCode.code, 'RIDER_VIP-1');
    assert.equal(parsedCode.maxUses, 25);
    assert.equal(parsedCode.isActive, true);

    const patchedCode = updateCodeBodySchema.parse({ code: 'edited_99' });
    assert.equal(patchedCode.code, 'EDITED_99');

    const patchedProg = updateProgramBodySchema.parse({ code: 'prog_v2' });
    assert.equal(patchedProg.code, 'PROG_V2');
  });

  it('AdminReferralProgramService blocks non-SuperAdmin from editing existing program codes and logs SuperAdmin edits', async () => {
    const audits: Array<Record<string, unknown>> = [];
    const existingRow = {
      id: '01950000-0000-7000-8000-000000000010',
      code: 'OLD_PROG',
      name: 'Driver Bonus',
      audience: 'DRIVER',
      referrerReward: 500,
      refereeReward: 200,
      rewardType: 'WALLET',
      rewardWallet: 'DRIVER',
      qualifyingEvent: 'DRIVER_APPROVED',
      qualifyingThreshold: 1,
      maxReferralsPerUser: 10,
      qualificationWindowDays: 30,
      rewardExpiryDays: 30,
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validTo: new Date('2027-01-01T00:00:00.000Z'),
      isActive: true,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    };

    const mockTx = {
      $queryRawUnsafe: async () => [],
      referralProgram: {
        findUnique: async () => existingRow,
        findFirst: async () => null,
        findMany: async () => [],
        update: async ({ data }: { data: Record<string, unknown> }) => ({
          ...existingRow,
          ...data,
          milestones: [],
          _count: { codes: 1, referrals: 2 },
        }),
      },
      adminActivityLog: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          audits.push(data);
          return data;
        },
      },
    };

    const service = new AdminReferralProgramService({
      client: mockTx,
      transactionManager: { execute: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockTx) },
    } as never);

    await assert.rejects(
      () => service.update(existingRow.id, { code: 'NEW_PROG' }, actor, { isSuperAdmin: false }),
      ReferralCodeForbiddenError,
    );
    assert.equal(audits.length, 0);

    const updated = await service.update(existingRow.id, { code: 'NEW_PROG' }, actor, {
      isSuperAdmin: true,
    });
    assert.equal(updated.code, 'NEW_PROG');
    assert.equal(updated.referrerReward, 500);
    assert.equal(audits.length, 1);
  });

  it('AdminReferralCodeService creates manual codes, prevents duplicates, syncs rider profile, and preserves history on update', async () => {
    const audits: Array<Record<string, unknown>> = [];
    let profileUpdatedTo: string | null = null;
    const storedCode = {
      id: '01950000-0000-7000-8000-000000000020',
      userId: '01950000-0000-7000-8000-000000000002',
      programId: '01950000-0000-7000-8000-000000000003',
      code: 'MANUAL_RID1',
      usesCount: 3,
      maxUses: 10,
      isActive: true,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      user: {
        email: 'rider@zaroorat.test',
        phoneNumber: '+919876543210',
        profile: { firstName: 'Ayaan', lastName: 'Khan', referralCode: null as string | null },
        driver: null,
      },
      program: { code: 'RIDER_PROG', audience: 'RIDER' as const },
    };

    let findFirstCall = 0;
    const mockTx = {
      $queryRawUnsafe: async () => [],
      referralProgram: {
        findUnique: async () => ({
          id: storedCode.programId,
          code: 'RIDER_PROG',
          audience: 'RIDER',
        }),
      },
      user: {
        findFirst: async () => ({
          id: storedCode.userId,
          profile: { id: 'prof-1', referralCode: null },
        }),
      },
      userProfile: {
        findFirst: async () => null,
        update: async ({ data }: { data: { referralCode: string } }) => {
          profileUpdatedTo = data.referralCode;
          storedCode.user.profile.referralCode = data.referralCode;
          return data;
        },
      },
      referralCode: {
        findUnique: async ({ where }: { where: { id?: string; userId_programId?: unknown } }) => {
          if (where.userId_programId) return null;
          return storedCode;
        },
        findFirst: async () => {
          findFirstCall += 1;
          return findFirstCall === 2 ? { id: 'other-code-id' } : null;
        },
        create: async ({ data }: { data: Record<string, unknown> }) => ({
          ...storedCode,
          ...data,
        }),
        update: async ({ data }: { data: Record<string, unknown> }) => ({
          ...storedCode,
          ...data,
        }),
      },
      adminActivityLog: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          audits.push(data);
          return data;
        },
      },
    };

    const service = new AdminReferralCodeService({
      client: mockTx,
      transactionManager: { execute: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockTx) },
    } as never);

    const created = await service.create(
      {
        userId: storedCode.userId,
        programId: storedCode.programId,
        code: 'MANUAL_RID1',
        maxUses: 10,
        isActive: true,
      },
      actor,
    );
    assert.equal(created.code, 'MANUAL_RID1');
    assert.equal(profileUpdatedTo, 'MANUAL_RID1');
    assert.equal(audits.length, 1);

    // Duplicate case-insensitive code rejected with 409 conflict
    await assert.rejects(
      () =>
        service.create(
          {
            userId: storedCode.userId,
            programId: storedCode.programId,
            code: 'manual_rid1',
            isActive: true,
          },
          actor,
        ),
      ReferralCodeConflictError,
    );

    // SuperAdmin edit updates code and syncs rider profile while usesCount remains 3
    const updated = await service.update(storedCode.id, { code: 'MANUAL_RID2' }, actor);
    assert.equal(updated.code, 'MANUAL_RID2');
    assert.equal(updated.usesCount, 3);
    assert.equal(profileUpdatedTo, 'MANUAL_RID2');
    assert.equal(audits.length, 2);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { RideQueryController } from '../../../src/modules/rides/controllers/ride-query.controller.js';
import {
  CUSTOMER_HISTORY_RIDE_INCLUDE,
  toCustomerRideView,
} from '../../../src/modules/rides/presenters/ride-client.presenter.js';
import { ScheduledRideService } from '../../../src/modules/rides/services/scheduled/scheduled-ride.service.js';

describe('customer ride history presentation', () => {
  it('CUSTOMER_HISTORY_RIDE_INCLUDE keeps ride history relations while omitting heavy polyline and status event logs', () => {
    assert.equal('fare' in CUSTOMER_HISTORY_RIDE_INCLUDE, true);
    assert.equal('cancellation' in CUSTOMER_HISTORY_RIDE_INCLUDE, true);
    assert.equal('driver' in CUSTOMER_HISTORY_RIDE_INCLUDE, true);
    assert.equal('vehicle' in CUSTOMER_HISTORY_RIDE_INCLUDE, true);
    assert.equal('vehicleType' in CUSTOMER_HISTORY_RIDE_INCLUDE, true);
    assert.equal('request' in CUSTOMER_HISTORY_RIDE_INCLUDE, true);
    assert.equal('ratings' in CUSTOMER_HISTORY_RIDE_INCLUDE, true);
    assert.equal('routePlan' in CUSTOMER_HISTORY_RIDE_INCLUDE, false);
    assert.equal('statusEvents' in CUSTOMER_HISTORY_RIDE_INCLUDE, false);
  });

  it('listHistory transforms rows via toCustomerRideView, resolving vehicleType imageUrl and stripping driver economics', async () => {
    const vtFileId = '01a1bbd2-eb95-75da-b3d8-00705f731b99';
    const rows = [
      {
        id: 'ride-completed-1',
        rideCode: 'ZRT-1001',
        requestId: 'req-1',
        customerId: 'cust-1',
        driverId: 'drv-1',
        vehicleId: 'veh-1',
        vehicleTypeId: 'vt-mini',
        status: 'COMPLETED',
        paymentMethod: 'CASH',
        paymentStatus: 'PAID',
        pickupAddress: 'Civil Secretariat, Srinagar',
        dropAddress: 'Lal Chowk, Srinagar',
        actualDistanceKm: '17.50',
        actualDurationMin: 32,
        driverPaymentModel: 'COMMISSION',
        commissionAmount: '25.00',
        commissionSnapshot: { rate: 10 },
        gstRecoverySnapshot: { pct: 5 },
        fare: {
          baseFare: '40.00',
          distanceFare: '185.00',
          timeFare: '20.00',
          totalFare: '245.00',
          driverEarning: '220.00',
          platformCommission: '25.00',
          platformFee: '0.00',
        },
        vehicleType: {
          id: 'vt-mini',
          name: 'Cab Mini',
          code: 'MINI',
          icon: null,
          imageUrl: null,
          imageFileId: vtFileId,
        },
        vehicle: {
          id: 'veh-1',
          registrationNumber: 'JK01AB1234',
          color: 'White',
          make: 'Maruti',
          model: 'Celerio',
        },
        driver: {
          id: 'drv-1',
          profile: { fullLegalName: 'Aamir Khan', profilePhoto: null },
        },
        request: {
          pickupLat: '34.08',
          pickupLng: '74.79',
          dropLat: '34.07',
          dropLng: '74.80',
          quotedFare: '240.00',
          boostAmount: '0.00',
          estimatedDistanceKm: '17.20',
          estimatedDurationMin: 30,
        },
        createdAt: new Date('2026-12-13T05:00:00.000Z'),
        completedAt: new Date('2026-12-13T05:15:00.000Z'),
      },
      {
        id: 'ride-cancelled-1',
        rideCode: 'ZRT-1002',
        requestId: 'req-2',
        customerId: 'cust-1',
        driverId: 'drv-2',
        vehicleId: 'veh-2',
        vehicleTypeId: 'vt-auto',
        status: 'CANCELLED',
        paymentMethod: 'CASH',
        paymentStatus: 'PENDING',
        pickupAddress: 'Near Cafe Coffee Day',
        dropAddress: 'UB City',
        actualDistanceKm: null,
        actualDurationMin: null,
        fare: null,
        cancellation: {
          id: 'canc-1',
          cancelledBy: 'CUSTOMER',
          reasonCode: 'CHANGED_PLANS',
          reasonText: 'Changed plans',
          cancelledAtStatus: 'ACCEPTED',
          cancellationFee: '0.00',
          driverCompensation: '0.00',
          feeCharged: false,
          feeStatus: 'WAIVED',
          createdAt: new Date('2026-12-12T17:52:00.000Z'),
        },
        vehicleType: {
          id: 'vt-auto',
          name: 'Auto',
          code: 'AUTO',
          icon: null,
          imageUrl: null,
          imageFileId: vtFileId,
        },
        request: {
          pickupLat: '12.97',
          pickupLng: '77.59',
          dropLat: '12.97',
          dropLng: '77.60',
          quotedFare: '41.00',
          boostAmount: '0.00',
          estimatedDistanceKm: '1.20',
          estimatedDurationMin: 5,
        },
        createdAt: new Date('2026-12-12T17:50:00.000Z'),
        cancelledAt: new Date('2026-12-12T17:52:00.000Z'),
      },
    ];

    const controller = new RideQueryController(
      { listCustomerRides: async () => rows } as never,
      {} as never,
      {} as never,
    );

    let sentPayload: { data: Record<string, unknown>[] } | null = null;
    await controller.listHistory(
      { auth: { userId: 'cust-1', sid: 'sess-1', roles: ['customer'] } } as never,
      {
        send: (payload: { data: Record<string, unknown>[] }) => {
          sentPayload = payload;
        },
      } as never,
    );

    assert.ok(sentPayload);
    const list = (sentPayload as { data: Record<string, unknown>[] }).data;
    assert.equal(list.length, 2);

    const completed = list[0]!;
    assert.equal(completed.actualDistanceKm, 17.5);
    assert.equal(completed.actualDurationMin, 32);
    assert.equal(
      (completed.vehicleType as { imageUrl: string }).imageUrl,
      `/api/v1/vehicle-types/images/${vtFileId}`,
    );
    assert.equal('driverPaymentModel' in completed, false);
    assert.equal('commissionAmount' in completed, false);
    assert.equal('commissionSnapshot' in completed, false);
    assert.equal('gstRecoverySnapshot' in completed, false);

    const fare = completed.fare as Record<string, unknown>;
    assert.equal(fare.totalFare, 245);
    assert.equal('driverEarning' in fare, false);
    assert.equal('platformCommission' in fare, false);

    const cancelled = list[1]!;
    assert.equal(cancelled.actualDistanceKm, null);
    assert.equal(cancelled.actualDurationMin, null);
    const cancObj = cancelled.cancellation as Record<string, unknown>;
    assert.equal(cancObj.feeCharged, false);
    assert.equal('driverCompensation' in cancObj, false);
    assert.deepEqual(cancelled, toCustomerRideView(rows[1] as never));
  });

  it('ScheduledRideService.listForCustomer includes resolved vehicleType and estimated trip metrics', async () => {
    const vtFileId = '01a1bbd2-eb95-75da-b3d8-00705f731b99';
    let capturedSelect: Record<string, unknown> | null = null;
    const service = new ScheduledRideService(
      {
        client: {
          scheduledRide: {
            findMany: async (args: {
              include: { request: { select: Record<string, unknown> } };
            }) => {
              capturedSelect = args.include.request.select;
              return [
                {
                  id: 'sched-1',
                  requestId: 'req-s1',
                  status: 'SCHEDULED',
                  scheduledFor: new Date('2026-12-14T08:00:00.000Z'),
                  driverId: null,
                  rideId: null,
                  request: {
                    id: 'req-s1',
                    serviceType: 'SCHEDULED',
                    tripMode: null,
                    returnAt: null,
                    rentalPackageId: null,
                    outstationRatePlanId: null,
                    vehicleTypeId: 'vt-auto',
                    vehicleType: {
                      id: 'vt-auto',
                      name: 'Auto',
                      code: 'AUTO',
                      icon: null,
                      imageUrl: null,
                      imageFileId: vtFileId,
                    },
                    pickupAddress: 'Pickup St',
                    pickupLat: '12.97',
                    pickupLng: '77.59',
                    dropAddress: 'Drop Ave',
                    dropLat: '12.98',
                    dropLng: '77.60',
                    quotedFare: '120.00',
                    boostAmount: '0.00',
                    estimatedDistanceKm: '6.50',
                    estimatedDurationMin: 23,
                    paymentMethod: 'CASH',
                    passengerName: null,
                    passengerPhone: null,
                    pickupNotes: null,
                    stops: [],
                  },
                },
              ];
            },
          },
        },
      } as never,
      {} as never,
      {} as never,
    );

    const items = await service.listForCustomer('cust-1', { includeCancelled: true });
    assert.ok(capturedSelect && 'vehicleType' in capturedSelect);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.vehicleType?.name, 'Auto');
    assert.equal(items[0]?.vehicleType?.imageUrl, `/api/v1/vehicle-types/images/${vtFileId}`);
    assert.equal(items[0]?.estimatedDistanceKm, 6.5);
    assert.equal(items[0]?.estimatedDurationMin, 23);
  });

  it('listHistory returns pagination metadata, lifetime summary, and customerRating without breaking array data', async () => {
    let capturedOptions: Record<string, unknown> | null = null;
    const mockRepo = {
      listCustomerRidesPaginated: async (_customerId: string, options: Record<string, unknown>) => {
        capturedOptions = options;
        return {
          rides: [
            {
              id: 'ride-hist-1',
              rideCode: 'ZRT-2001',
              status: 'COMPLETED',
              paymentMethod: 'CASH',
              paymentStatus: 'PAID',
              pickupAddress: 'Pickup A',
              dropAddress: 'Drop B',
              actualDistanceKm: '8.40',
              actualDurationMin: 18,
              ratings: [{ id: 'rat-1', ratedBy: 'CUSTOMER', rating: 5 }],
              fare: { totalFare: '155.00', platformFee: '0.00' },
              vehicleType: { id: 'vt-1', name: 'Auto', code: 'AUTO' },
              request: null,
            },
          ],
          limit: 10,
          offset: 0,
          hasMore: true,
          nextOffset: 10,
        };
      },
      getCustomerHistorySummary: async () => ({
        totalTrips: 24,
        completedCount: 20,
        cancelledCount: 3,
        activeCount: 1,
        totalSpent: 4250,
        totalDistanceKm: 186.4,
      }),
    };

    const controller = new RideQueryController(mockRepo as never, {} as never, {} as never);

    type HistoryPayload = {
      data?: Array<Record<string, unknown>>;
      pagination?: Record<string, unknown>;
      summary?: Record<string, unknown>;
    };
    const sent: { payload: HistoryPayload | null } = { payload: null };
    await controller.listHistory(
      {
        auth: { userId: 'cust-1', sid: 'sess-1', roles: ['customer'] },
        query: { limit: '10', offset: '0', status: 'completed' },
      } as never,
      {
        send: (payload: Record<string, unknown>) => {
          sent.payload = payload as HistoryPayload;
        },
      } as never,
    );

    assert.deepEqual(capturedOptions, {
      limit: 10,
      offset: 0,
      status: 'completed',
    });
    assert.ok(Array.isArray(sent.payload?.data));
    assert.equal(sent.payload?.data?.length, 1);
    assert.deepEqual(sent.payload?.data?.[0]?.customerRating, {
      rated: true,
      rating: 5,
    });
    assert.deepEqual(sent.payload?.pagination, {
      limit: 10,
      offset: 0,
      hasMore: true,
      nextOffset: 10,
    });
    assert.equal(sent.payload?.summary?.totalTrips, 24);
    assert.equal(sent.payload?.summary?.totalSpent, 4250);
  });
});

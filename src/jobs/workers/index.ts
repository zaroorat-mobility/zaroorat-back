import { Worker, type Job } from 'bullmq';
import { logger } from '@shared/logger/index.js';
import type { RetentionResult, SweepResult } from '@modules/files';
import type { ErasureResult } from '@modules/users';
import type { AuthRetentionResult } from '@modules/auth';
import type {
  ReconciliationReport,
  PaymentIntentReconciliationReport,
  ProviderSweepReport,
  CollectionSweepReport,
  WriteOffReport,
} from '@modules/payments';
import type { PendingRewardSweepReport } from '@modules/referrals';
import type { NotificationReconciliationReport } from '@modules/notifications';
import type { NotificationEventReconciliationReport } from '@modules/rides';
import { container } from '../../core/di.js';
import { JOB_NAMES, createQueueConnection, type JobName, type QueueName } from '../queues/index.js';
import { JOB_SCHEDULES } from '../scheduler/index.js';
export type MaintenanceResult =
  | SweepResult
  | RetentionResult
  | ErasureResult
  | AuthRetentionResult
  | ReconciliationReport
  | PaymentIntentReconciliationReport
  | ProviderSweepReport
  | CollectionSweepReport
  | WriteOffReport
  | PendingRewardSweepReport
  | NotificationReconciliationReport
  | NotificationEventReconciliationReport
  | number;
export interface MaintenanceRunner {
  run(now: Date, data?: unknown): Promise<MaintenanceResult>;
}
export interface JobResolver {
  resolve<T>(registration: string): T;
}
export type MaintenanceJobName = Exclude<
  JobName,
  typeof JOB_NAMES.OTP_SEND | typeof JOB_NAMES.NOTIFICATION_DELIVERY
>;
export const MAINTENANCE_HANDLERS: Readonly<Record<MaintenanceJobName, string>> = Object.freeze({
  [JOB_NAMES.FILE_SWEEP]: 'fileSweeperJob',
  [JOB_NAMES.FILE_RETENTION]: 'fileRetentionJob',
  [JOB_NAMES.ACCOUNT_ERASURE]: 'accountErasureJob',
  [JOB_NAMES.AUTH_RETENTION]: 'authRetentionJob',
  [JOB_NAMES.DISPATCH_TIMEOUT]: 'dispatchTimeoutJob',
  [JOB_NAMES.REQUEST_EXPIRY]: 'requestExpiryJob',
  [JOB_NAMES.SCHEDULED_RIDE_REMINDER]: 'scheduledRideReminderJob',
  [JOB_NAMES.WAITING_PAID_NOTIFICATION]: 'waitingPaidNotificationJob',
  [JOB_NAMES.DRIVER_HEARTBEAT_TIMEOUT]: 'heartbeatTimeoutJob',
  [JOB_NAMES.DRIVER_DOC_EXPIRATION]: 'docExpirationJob',
  [JOB_NAMES.PAYMENT_RECONCILIATION]: 'reconciliationJob',
  [JOB_NAMES.PAYMENT_INTENT_RECONCILIATION]: 'paymentIntentReconciliationJob',
  [JOB_NAMES.PAYMENT_PROVIDER_SWEEP]: 'providerSweepJob',
  [JOB_NAMES.REFUND_RECONCILIATION]: 'refundReconciliationJob',
  [JOB_NAMES.PAYMENT_COLLECTION_SWEEP]: 'collectionSweepJob',
  [JOB_NAMES.PAYMENT_RECEIVABLE_WRITEOFF]: 'receivableWriteOffJob',
  [JOB_NAMES.DRIVER_SETTLEMENT]: 'settlementJob',
  [JOB_NAMES.REFERRAL_PENDING_REWARD_SWEEP]: 'referralPendingRewardSweepJob',
  [JOB_NAMES.SUBSCRIPTION_EXPIRY]: 'subscriptionExpiryJob',
  [JOB_NAMES.SUBSCRIPTION_RECONCILIATION]: 'subscriptionReconciliationJob',
  [JOB_NAMES.NOTIFICATION_RECONCILIATION]: 'notificationReconciliationJob',
  [JOB_NAMES.NOTIFICATION_EVENT_RECONCILIATION]: 'notificationEventReconciliationJob',
});
export async function runMaintenanceJob(
  name: string,
  resolver: JobResolver = container,
  now: Date = new Date(),
  data?: unknown,
): Promise<MaintenanceResult> {
  const registration = (MAINTENANCE_HANDLERS as Record<string, string | undefined>)[name];
  if (!registration) {
    throw new Error(`No handler registered for job "${name}"`);
  }
  const runner = resolver.resolve<MaintenanceRunner>(registration);
  return data !== undefined ? runner.run(now, data) : runner.run(now);
}
export function startMaintenanceWorker(name: QueueName): Worker<unknown, MaintenanceResult> {
  const worker = new Worker<unknown, MaintenanceResult>(
    name,
    (job: Job<unknown, MaintenanceResult>) =>
      runMaintenanceJob(job.name, container, new Date(), job.data),
    { connection: createQueueConnection(), concurrency: 1 },
  );
  worker.on('completed', (job, result) => {
    logger.info({ queue: name, job: job.name, jobId: job.id, result }, 'Maintenance job completed');
  });
  worker.on('failed', (job, err) => {
    logger.error({ err, queue: name, job: job?.name, jobId: job?.id }, 'Maintenance job failed');
  });
  return worker;
}
export function startMaintenanceWorkers(): Worker<unknown, MaintenanceResult>[] {
  const scheduled = [...new Set(JOB_SCHEDULES.map((schedule) => schedule.queue))];
  return scheduled.map(startMaintenanceWorker);
}

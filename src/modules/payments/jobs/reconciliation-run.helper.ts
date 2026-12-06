import type { DatabaseService } from '@core/database';

export async function startReconciliationRun(
  db: DatabaseService,
  job: string,
  startedAt: Date,
  window?: { windowStart: Date; windowEnd: Date },
): Promise<string> {
  const row = await db.client.paymentReconciliationRun.create({
    data: {
      job,
      startedAt,
      status: 'RUNNING',
      ...(window ? { windowStart: window.windowStart, windowEnd: window.windowEnd } : {}),
    },
    select: { id: true },
  });
  return row.id;
}

export async function finishReconciliationRun(
  db: DatabaseService,
  runId: string,
  result: { status: 'SUCCEEDED' | 'FAILED'; counts?: Record<string, number>; error?: unknown },
): Promise<void> {
  const errorMsg =
    result.error instanceof Error
      ? `${result.error.name}: ${result.error.message}`.slice(0, 240)
      : result.error != null
        ? String(result.error).slice(0, 240)
        : null;
  await db.client.paymentReconciliationRun.update({
    where: { id: runId },
    data: {
      status: result.status,
      finishedAt: new Date(),
      ...(result.counts !== undefined ? { counts: result.counts } : {}),
      ...(errorMsg !== null ? { error: errorMsg } : {}),
    },
  });
}

export async function findLastSucceededSweepWindowEnd(
  db: DatabaseService,
  job: string,
): Promise<Date | null> {
  const row = await db.client.paymentReconciliationRun.findFirst({
    where: { job, status: 'SUCCEEDED', windowEnd: { not: null } },
    orderBy: { finishedAt: 'desc' },
    select: { windowEnd: true },
  });
  return row?.windowEnd ?? null;
}

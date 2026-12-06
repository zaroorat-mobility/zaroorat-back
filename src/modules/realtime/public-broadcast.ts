import { container } from '@core/di';
import { uuidV7 } from '@shared/crypto';
import { logger } from '@shared/logger/index.js';
import { socketEnvelope, type SocketEventName } from './events.js';
import type { RealtimeGateway } from './realtime.gateway.js';

/**
 * Broadcasts a public config/catalog invalidation envelope through the shared
 * `realtimeGateway` when registered without throwing or breaking caller flows.
 */
export function emitPublicInvalidation(
  event: SocketEventName,
  data: Record<string, unknown>,
): void {
  try {
    if (!container.hasRegistration('realtimeGateway')) return;
    const gateway = container.resolve<RealtimeGateway>('realtimeGateway');
    gateway.emitBroadcast(socketEnvelope(uuidV7(), event, data));
  } catch (err) {
    logger.warn({ err, event }, '[realtime] Failed to emit public invalidation broadcast');
  }
}

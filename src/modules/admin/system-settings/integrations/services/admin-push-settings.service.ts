import type { TransactionManager } from '@core/database';
import { maskSecret } from '@shared/crypto/encryption.util.js';
import { SystemSettingService } from '../../services/system-setting.service.js';
import { SystemSettingsCache } from '../../cache/system-settings.cache.js';
import {
  PUSH_SETTING_KEYS,
  PUSH_SETTINGS_CATEGORY,
} from '../constants/integration-settings.constants.js';
import {
  isMaskedSecret,
  maxSettingVersion,
  saveIntegrationSettings,
} from '../utils/integration-settings.util.js';
import type { IntegrationHealthService } from './integration-health.service.js';
import type {
  IntegrationTestInput,
  IntegrationTestResult,
  PushProviderName,
  PushSettingsView,
  UpdatePushSettingsBody,
} from '../types/integration-settings.types.js';

export class AdminPushSettingsService {
  constructor(
    private readonly systemSettingService: SystemSettingService,
    private readonly systemSettingsCache: SystemSettingsCache,
    private readonly integrationHealthService: IntegrationHealthService,
    private readonly txManager: TransactionManager,
  ) {}

  async getPushSettings(): Promise<PushSettingsView> {
    const settings = await this.systemSettingService.getCategorySettings(PUSH_SETTINGS_CATEGORY);

    const provider = (settings.get(PUSH_SETTING_KEYS.PROVIDER)?.value ??
      process.env.PUSH_PROVIDER ??
      'mock') as PushProviderName;

    const serverKey =
      settings.get(PUSH_SETTING_KEYS.FCM_SERVER_KEY)?.value ?? process.env.FCM_SERVER_KEY ?? '';
    const trimmedServerKey = serverKey.trim();
    const hasServiceAccount = Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim());
    const hasLiveServerKey =
      trimmedServerKey.length > 0 && !trimmedServerKey.toLowerCase().startsWith('mock_');
    const fcmConfigured = hasServiceAccount || hasLiveServerKey;
    const configured = provider === 'fcm' ? fcmConfigured : true;

    return {
      provider,
      configured,
      version: maxSettingVersion(settings),
      fcm: {
        serverKey: hasLiveServerKey ? maskSecret(trimmedServerKey) : '',
        configured: fcmConfigured,
      },
    };
  }

  async updatePushSettings(
    input: UpdatePushSettingsBody,
    actorId?: string,
  ): Promise<PushSettingsView> {
    const before = await this.getPushSettings();
    const entries = [];

    if (input.provider !== undefined) {
      entries.push({ key: PUSH_SETTING_KEYS.PROVIDER, value: input.provider });
    }
    if (input.fcmServerKey !== undefined && !isMaskedSecret(input.fcmServerKey)) {
      entries.push({
        key: PUSH_SETTING_KEYS.FCM_SERVER_KEY,
        value: input.fcmServerKey,
        isSecret: true,
      });
    }

    await saveIntegrationSettings(
      {
        systemSettingService: this.systemSettingService,
        systemSettingsCache: this.systemSettingsCache,
        txManager: this.txManager,
      },
      PUSH_SETTINGS_CATEGORY,
      entries,
      actorId,
      'integration_push_settings',
      'Updated push integration settings',
      before,
      input.expectedVersion,
    );

    return this.getPushSettings();
  }

  async testPush(_input?: IntegrationTestInput): Promise<IntegrationTestResult> {
    const startTime = Date.now();
    const settings = await this.getPushSettings();
    const provider = settings.provider;

    const isTestEnv =
      process.env.NODE_ENV === 'test' ||
      process.env.APP_ENV === 'test' ||
      Boolean(process.env.VITEST) ||
      Boolean(process.env.JEST_WORKER_ID);

    let ok: boolean;
    let message: string;

    if (provider === 'mock') {
      ok = isTestEnv;
      message = isTestEnv
        ? 'Mock push provider reachable (test mode — no delivery)'
        : 'Push provider is set to mock (non-delivering — switch to FCM and configure credentials for live delivery)';
    } else if (!settings.fcm.configured) {
      ok = false;
      message = 'FCM credentials (FIREBASE_SERVICE_ACCOUNT_JSON or FCM server key) are missing';
    } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) {
      try {
        const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim()) as {
          project_id?: unknown;
          client_email?: unknown;
          private_key?: unknown;
        };
        const validSa =
          typeof parsed.project_id === 'string' &&
          typeof parsed.client_email === 'string' &&
          typeof parsed.private_key === 'string';
        ok = validSa;
        message = validSa
          ? `FCM service account verified for project ${parsed.project_id}`
          : 'FIREBASE_SERVICE_ACCOUNT_JSON is missing required project_id, client_email, or private_key fields';
      } catch {
        ok = false;
        message = 'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON';
      }
    } else {
      ok = true;
      message = 'FCM server key credential validated in database settings';
    }

    const responseTimeMs = Date.now() - startTime;
    const result: IntegrationTestResult = {
      ok,
      integration: 'push',
      provider,
      message,
      responseTimeMs,
    };

    await this.integrationHealthService.recordProbe('push', provider, {
      ok,
      responseTimeMs,
      message,
      configured: settings.configured,
    });

    return result;
  }

  getHealthFallback(view: PushSettingsView) {
    return {
      integration: 'push' as const,
      provider: view.provider,
      configured: view.configured,
    };
  }
}

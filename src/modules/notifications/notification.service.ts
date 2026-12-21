import type { SystemSettingService } from '@modules/admin/system-settings/services/system-setting.service.js';
import {
  SMS_SETTING_KEYS,
  SMS_SETTINGS_CATEGORY,
} from '@modules/admin/system-settings/integrations/constants/integration-settings.constants.js';
import { AirtelProvider } from '../../integrations/airtel/airtel.client.js';
import type { SmsProvider, SmsSendResult } from './providers/sms.provider';
import type { PushProvider, PushSendResult } from './providers/push.provider';
import type { NotificationConfig } from './notification.config';
import type { LoginOtpApp } from '@core/cache/stores/OtpStore.js';
import type { AppPlatform } from '@core/database/types';
import {
  renderLoginOtp,
  selectLoginOtpTemplate,
  type LoginOtpTemplate,
} from './login-otp-template';
export interface SendSmsOptions {
  templateId?: string;
  variables?: Record<string, string>;
}
export interface SendOtpOptions {
  userType?: 'customer' | 'driver' | string | undefined;
  templateId?: string | undefined;
  message?: string | undefined;
}
export class NotificationService {
  /// The push provider is resolved on first use, not injected: OTP (API and
  /// worker) builds this service, and a push misconfiguration — PUSH_PROVIDER
  /// unset in production, an unparseable Firebase credential — must fail push
  /// only, never SMS.
  constructor(
    private readonly smsProvider: SmsProvider,
    private readonly resolvePushProvider: () => PushProvider,
    private readonly notificationConfig: NotificationConfig,
  ) {}
  async sendPush(
    fcmToken: string,
    title: string,
    body: string,
    data?: Record<string, string>,
  ): Promise<PushSendResult> {
    return this.resolvePushProvider().sendPush({
      to: fcmToken,
      title,
      body,
      ...(data ? { data } : {}),
    });
  }
  private async resolveRuntimeSmsProvider(): Promise<{
    provider: SmsProvider;
    otpTemplateId?: string | undefined;
  }> {
    try {
      const { container } = await import('@core/di.js');
      if (container.hasRegistration('systemSettingService')) {
        const s = await container
          .resolve<SystemSettingService>('systemSettingService')
          .getCategorySettings(SMS_SETTINGS_CATEGORY);
        const dbProvider = s.get(SMS_SETTING_KEYS.PROVIDER)?.value?.trim().toLowerCase();
        const dbOtpTemplate = s.get(SMS_SETTING_KEYS.AIRTEL_OTP_TEMPLATE_ID)?.value?.trim();
        if (dbProvider === 'airtel') {
          const apiKey =
            s.get(SMS_SETTING_KEYS.AIRTEL_API_KEY)?.value ?? this.notificationConfig.airtel?.apiKey;
          const username =
            s.get(SMS_SETTING_KEYS.AIRTEL_USERNAME)?.value ??
            this.notificationConfig.airtel?.username;
          const password =
            s.get(SMS_SETTING_KEYS.AIRTEL_PASSWORD)?.value ??
            this.notificationConfig.airtel?.password;
          const customerId =
            s.get(SMS_SETTING_KEYS.AIRTEL_CUSTOMER_ID)?.value ??
            this.notificationConfig.airtel?.customerId;
          const senderId =
            s.get(SMS_SETTING_KEYS.AIRTEL_SENDER_ID)?.value ??
            this.notificationConfig.airtel?.senderId;
          const entityId =
            s.get(SMS_SETTING_KEYS.AIRTEL_ENTITY_ID)?.value ??
            this.notificationConfig.airtel?.entityId;
          const timeoutMs = Number(
            s.get(SMS_SETTING_KEYS.TIMEOUT_MS)?.value ??
              this.notificationConfig.airtel?.timeoutMs ??
              5000,
          );
          if ((apiKey && apiKey.trim()) || (username?.trim() && password?.trim())) {
            return {
              provider: new AirtelProvider({
                ...(apiKey ? { apiKey } : {}),
                ...(username ? { username } : {}),
                ...(password ? { password } : {}),
                ...(customerId ? { customerId } : {}),
                ...(senderId ? { senderId } : {}),
                ...(entityId ? { entityId } : {}),
                ...(this.notificationConfig.airtel?.apiUrl
                  ? { apiUrl: this.notificationConfig.airtel.apiUrl }
                  : {}),
                timeoutMs,
              }),
              otpTemplateId: dbOtpTemplate,
            };
          }
        }
        return { provider: this.smsProvider, otpTemplateId: dbOtpTemplate };
      }
    } catch {
      // Safe fallback to boot-time injected provider
    }
    return { provider: this.smsProvider };
  }

  async sendSms(to: string, body: string, options?: SendSmsOptions): Promise<SmsSendResult> {
    const { provider } = await this.resolveRuntimeSmsProvider();
    return provider.sendSms({
      to,
      body,
      ...(options?.templateId ? { templateId: options.templateId } : {}),
      ...(options?.variables ? { variables: options.variables } : {}),
    });
  }
  /// Sends an SMS to the driver when an admin rejects one of their documents.
  /// Uses AIRTEL_DRIVER_DOC_REJECTED_TEMPLATE_ID / AIRTEL_DRIVER_DOC_REJECTED_MESSAGE.
  /// The registered DLT template body is fixed text — the env var must match it exactly.
  /// Falls back to a detailed plain message (includes docType + reason) when the
  /// template is not configured, e.g. dev / mock environment.
  async sendDriverDocRejectedSms(
    to: string,
    docType: string,
    reason: string,
  ): Promise<SmsSendResult> {
    const templateId = this.notificationConfig.driverDocRejectedTemplateId;
    // When the env var is set it MUST match the registered DLT body exactly.
    // When unset (dev / mock) we send a richer message for debugging.
    const body =
      this.notificationConfig.driverDocRejectedMessage ??
      `Your document ${docType} has been rejected. Reason: ${reason}. Please re-upload in the Zaroorat Partner App.`;
    return this.sendSms(to, body, templateId ? { templateId } : undefined);
  }

  /// Sends an SMS to the driver when their profile is verified and activated by an admin.
  /// Uses AIRTEL_DRIVER_ACTIVATED_TEMPLATE_ID / AIRTEL_DRIVER_ACTIVATED_MESSAGE.
  async sendDriverActivatedSms(to: string): Promise<SmsSendResult> {
    const templateId = this.notificationConfig.driverActivatedTemplateId;
    const body =
      this.notificationConfig.driverActivatedMessage ??
      'Congratulations! Your Zaroorat Driver profile is now verified and activated. You can start accepting rides.';
    return this.sendSms(to, body, templateId ? { templateId } : undefined);
  }

  /// Sends an SMS when an admin finally rejects a driver application.
  /// Uses AIRTEL_DRIVER_APPLICATION_REJECTED_TEMPLATE_ID / _MESSAGE. The doc-rejected
  /// template asks the driver to resubmit, so it is never reused here. A delivering provider
  /// without a registered template sends nothing — an unregistered body would not pass DLT —
  /// and reports a permanent failure for the caller to record.
  async sendDriverApplicationRejectedSms(to: string): Promise<SmsSendResult> {
    const templateId = this.notificationConfig.driverApplicationRejectedTemplateId;
    const body =
      this.notificationConfig.driverApplicationRejectedMessage ??
      (this.notificationConfig.smsProvider === 'mock'
        ? 'Your Zaroorat Driver application was not approved. Please contact Zaroorat support for details.'
        : undefined);
    if (!body) {
      return {
        accepted: false,
        provider: this.smsProvider.name,
        retryable: false,
        error: 'TEMPLATE_NOT_CONFIGURED: AIRTEL_DRIVER_APPLICATION_REJECTED_MESSAGE is not set',
      };
    }
    return this.sendSms(to, body, templateId ? { templateId } : undefined);
  }

  async sendOtp(to: string, code: string, options?: SendOtpOptions): Promise<SmsSendResult> {
    const { provider, otpTemplateId: dbOtpTemplate } = await this.resolveRuntimeSmsProvider();
    const isDriver = options?.userType === 'driver';
    const templateId =
      options?.templateId ||
      dbOtpTemplate ||
      (isDriver
        ? (this.notificationConfig.driverOtpTemplateId ?? this.notificationConfig.otpTemplateId)
        : (this.notificationConfig.customerOtpTemplateId ?? this.notificationConfig.otpTemplateId));

    const rawTemplate =
      options?.message ||
      (isDriver
        ? this.notificationConfig.driverOtpMessage?.trim()
        : this.notificationConfig.customerOtpMessage?.trim());

    const body = rawTemplate
      ? rawTemplate.replace(/\{otp\}/g, code).replace(/\{#var#\}/g, code)
      : `Your OTP is ${code}. Do not share it with anyone.`;

    return provider.sendSms({
      to,
      body,
      variables: { otp: code },
      ...(templateId ? { templateId } : {}),
    });
  }

  async prepareLoginOtp(
    app: LoginOtpApp,
    code: string,
    platform?: AppPlatform,
  ): Promise<LoginOtpTemplate> {
    const { otpTemplateId } = await this.resolveRuntimeSmsProvider();
    const template = selectLoginOtpTemplate(this.notificationConfig, app, platform, otpTemplateId);
    renderLoginOtp(template, code);
    return template;
  }

  async sendLoginOtp(
    to: string,
    code: string,
    template: LoginOtpTemplate,
    claimDelivery: () => Promise<boolean>,
  ): Promise<SmsSendResult | null> {
    const { provider } = await this.resolveRuntimeSmsProvider();
    if (template.mode === 'android_retriever' && !this.notificationConfig.smsRetrieverEnabled) {
      return {
        accepted: false,
        provider: provider.name,
        retryable: false,
        error: 'RETRIEVER_DISABLED',
      };
    }
    const body = renderLoginOtp(template, code);
    if (!(await claimDelivery())) return null;
    return provider.sendSms({
      to,
      body,
      ...(template.templateId ? { templateId: template.templateId } : {}),
    });
  }
}

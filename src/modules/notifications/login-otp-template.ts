import type { LoginOtpApp } from '@core/cache/stores/OtpStore.js';
import type { AppPlatform } from '@core/database/types';
import type { NotificationConfig } from './notification.config';

export interface LoginOtpTemplate {
  mode: 'android_retriever' | 'application' | 'legacy';
  templateId?: string;
  message: string;
  appHash?: string;
}

export class LoginOtpTemplateError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'LoginOtpTemplateError';
  }
}

const OTP_VARIABLE = /\{otp\}|\{#var#\}/g;
const APP_HASH = /^[A-Za-z0-9+/]{11}$/;
const DEFAULT_MESSAGE = 'Your OTP is {otp}. Do not share it with anyone.';

export function selectLoginOtpTemplate(
  config: NotificationConfig,
  app: LoginOtpApp,
  platform?: AppPlatform,
  sharedTemplateId?: string,
): LoginOtpTemplate {
  const isDriver = app === 'driver';
  if (app !== 'admin' && platform === 'ANDROID' && config.smsRetrieverEnabled) {
    const android = isDriver ? config.driverAndroidOtp : config.customerAndroidOtp;
    if (!android?.templateId || !android.message?.trim() || !android.appHash) {
      throw new LoginOtpTemplateError('RETRIEVER_TEMPLATE_NOT_CONFIGURED');
    }
    return {
      mode: 'android_retriever',
      templateId: android.templateId,
      message: android.message,
      appHash: android.appHash,
    };
  }
  const templateId = isDriver ? config.driverOtpTemplateId : config.customerOtpTemplateId;
  const message = isDriver ? config.driverOtpMessage : config.customerOtpMessage;
  if (templateId) {
    if (!message?.trim()) throw new LoginOtpTemplateError('APPLICATION_TEMPLATE_MESSAGE_MISSING');
    return { mode: 'application', templateId, message };
  }
  if (config.otpMessage) {
    if (!config.otpTemplateId) throw new LoginOtpTemplateError('SHARED_TEMPLATE_ID_MISSING');
    return { mode: 'legacy', templateId: config.otpTemplateId, message: config.otpMessage };
  }
  const legacyId = sharedTemplateId || config.otpTemplateId;
  return {
    mode: 'legacy',
    ...(legacyId ? { templateId: legacyId } : {}),
    message: DEFAULT_MESSAGE,
  };
}

export function renderLoginOtp(template: LoginOtpTemplate, code: string): string {
  const otpPlaceholder = /\{otp\}|\{#var#\}/;
  if (!otpPlaceholder.test(template.message)) {
    throw new LoginOtpTemplateError('OTP_TEMPLATE_PLACEHOLDER_MISSING');
  }
  if (template.mode !== 'android_retriever') return template.message.replace(OTP_VARIABLE, code);
  const { appHash, message } = template;
  if (!appHash || !APP_HASH.test(appHash)) {
    throw new LoginOtpTemplateError('RETRIEVER_APP_HASH_INVALID');
  }
  // DLT text may contain the literal hash or use {appHash} in the server configuration.
  const body = message.replace(OTP_VARIABLE, code).replace(/\{appHash\}/g, () => appHash);
  if (!body.split(/\s+/).includes(appHash)) {
    throw new LoginOtpTemplateError('RETRIEVER_APP_HASH_MISSING_FROM_MESSAGE');
  }
  if (Buffer.byteLength(body, 'utf8') > 140) {
    throw new LoginOtpTemplateError('RETRIEVER_MESSAGE_EXCEEDS_140_BYTES');
  }
  return body;
}

import type { AppPlatform, OtpPurpose } from '@core/database/types';
import type { LoginOtpApp } from '@core/cache/stores/OtpStore.js';
import type { LoginOtpTemplate } from '@modules/notifications/login-otp-template.js';
import { JOB_NAMES, otpQueue } from '../queues/index.js';
export interface OtpDeliveryJobData {
  challengeId: string;
  phoneNumber: string;
  code: string;
  purpose: OtpPurpose;
  userType?: 'customer' | 'driver' | string | undefined;
  login?: {
    app: LoginOtpApp;
    template: LoginOtpTemplate;
    platform?: AppPlatform;
    requestId?: string;
  };
}
export async function enqueueOtpDelivery(data: OtpDeliveryJobData): Promise<void> {
  await otpQueue().add(JOB_NAMES.OTP_SEND, data, { jobId: data.challengeId });
}

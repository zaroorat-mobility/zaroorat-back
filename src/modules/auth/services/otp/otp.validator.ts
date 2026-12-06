import type { OtpConfig } from '@config/otp/otp.config';
export class OtpValidator {
  private readonly pattern: RegExp;
  constructor(otpConfig: OtpConfig) {
    this.pattern = new RegExp(`^\\d{${otpConfig.codeLength}}$`);
  }
  isValidFormat(code: string, lengthOverride?: number): boolean {
    if (lengthOverride && lengthOverride > 0) {
      return new RegExp(`^\\d{${lengthOverride}}$`).test(code);
    }
    return this.pattern.test(code);
  }
}

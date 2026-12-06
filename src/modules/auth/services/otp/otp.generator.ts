import { randomInt } from 'node:crypto';
import type { OtpConfig } from '@config/otp/otp.config';
export class OtpGenerator {
  private readonly length: number;
  constructor(otpConfig: OtpConfig) {
    this.length = otpConfig.codeLength;
  }
  generate(lengthOverride?: number): string {
    const length = lengthOverride && lengthOverride > 0 ? lengthOverride : this.length;
    let code = '';
    for (let i = 0; i < length; i += 1) {
      code += randomInt(0, 10).toString();
    }
    return code;
  }
}

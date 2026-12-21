import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  renderLoginOtp,
  selectLoginOtpTemplate,
} from '../../../src/modules/notifications/login-otp-template.js';
import type { NotificationConfig } from '../../../src/modules/notifications/notification.config.js';
import { NotificationService } from '../../../src/modules/notifications/notification.service.js';
import type { SmsMessage } from '../../../src/modules/notifications/providers/sms.provider.js';

const customerHash = 'TestOnlyA+/';
const driverHash = 'TestOnlyB+/';
const code = '482913';
const config: NotificationConfig = {
  smsProvider: 'mock',
  airtel: null,
  otpTemplateId: 'shared',
  customerOtpTemplateId: 'customer',
  customerOtpMessage: 'Customer {otp}',
  driverOtpTemplateId: 'driver',
  driverOtpMessage: 'Driver {#var#}',
  customerAndroidOtp: {
    templateId: 'customer-android',
    message: '  Customer {otp}\n{appHash}\n',
    appHash: customerHash,
  },
  driverAndroidOtp: {
    templateId: 'driver-android',
    message: `Driver {#var#}\n${driverHash}`,
    appHash: driverHash,
  },
};

describe('login OTP templates', () => {
  it('selects each application ID together with its approved body ahead of the database setting', () => {
    for (const app of ['customer', 'driver'] as const) {
      const pair = selectLoginOtpTemplate(config, app, 'IOS', 'db-shared');
      assert.equal(pair.templateId, app);
      assert.equal(
        renderLoginOtp(pair, code),
        `${app === 'customer' ? 'Customer' : 'Driver'} ${code}`,
      );
    }
  });

  it('keeps Android on the standard template by default and leaves iOS and WEB on it when enabled', () => {
    assert.equal(selectLoginOtpTemplate(config, 'driver', 'ANDROID').mode, 'application');
    const enabled = { ...config, smsRetrieverEnabled: true };
    assert.equal(selectLoginOtpTemplate(enabled, 'driver', 'IOS').templateId, 'driver');
    assert.equal(selectLoginOtpTemplate(enabled, 'customer', 'WEB').templateId, 'customer');
    assert.equal(selectLoginOtpTemplate(enabled, 'admin', 'ANDROID').templateId, 'customer');
  });

  it('preserves Retriever whitespace and includes each application hash and the OTP', () => {
    const enabled = { ...config, smsRetrieverEnabled: true };
    const customer = selectLoginOtpTemplate(enabled, 'customer', 'ANDROID');
    const driver = selectLoginOtpTemplate(enabled, 'driver', 'ANDROID');
    assert.equal(customer.templateId, 'customer-android');
    assert.equal(driver.templateId, 'driver-android');
    assert.equal(renderLoginOtp(customer, code), `  Customer ${code}\n${customerHash}\n`);
    assert.equal(renderLoginOtp(driver, code), `Driver ${code}\n${driverHash}`);
  });

  it('rejects invalid hashes and bodies missing the OTP variable or configured app hash', () => {
    const pair = selectLoginOtpTemplate(
      { ...config, smsRetrieverEnabled: true },
      'driver',
      'ANDROID',
    );
    assert.throws(() => renderLoginOtp({ ...pair, appHash: 'wrong!' }, code), /APP_HASH_INVALID/);
    assert.throws(
      () => renderLoginOtp({ ...pair, appHash: customerHash }, code),
      /APP_HASH_MISSING/,
    );
    assert.throws(
      () => renderLoginOtp({ ...pair, message: driverHash }, code),
      /PLACEHOLDER_MISSING/,
    );
  });

  it('enforces a 140 UTF-8 byte limit after rendering', () => {
    const pair = selectLoginOtpTemplate(
      { ...config, smsRetrieverEnabled: true },
      'customer',
      'ANDROID',
    );
    const message = `${'é'.repeat(60)}x {otp}\n{appHash}`;
    assert.equal(Buffer.byteLength(renderLoginOtp({ ...pair, message }, code)), 140);
    assert.throws(
      () => renderLoginOtp({ ...pair, message: `é${message}` }, code),
      /EXCEEDS_140_BYTES/,
    );
  });

  it('refuses incomplete Android or application template configuration', () => {
    assert.throws(
      () =>
        selectLoginOtpTemplate(
          {
            smsProvider: 'mock',
            airtel: null,
            smsRetrieverEnabled: true,
          },
          'driver',
          'ANDROID',
        ),
      /RETRIEVER_TEMPLATE_NOT_CONFIGURED/,
    );
    assert.throws(
      () =>
        selectLoginOtpTemplate(
          {
            smsProvider: 'mock',
            airtel: null,
            driverOtpTemplateId: 'driver',
          },
          'driver',
          'IOS',
        ),
      /APPLICATION_TEMPLATE_MESSAGE_MISSING/,
    );
  });

  it('pairs a custom shared body only with its configured ID and keeps the generic fallback', () => {
    const plain: NotificationConfig = { smsProvider: 'mock', airtel: null };
    const legacy = selectLoginOtpTemplate(plain, 'driver', undefined, 'db-shared');
    assert.equal(legacy.templateId, 'db-shared');
    assert.equal(renderLoginOtp(legacy, code), `Your OTP is ${code}. Do not share it with anyone.`);
    const pair = selectLoginOtpTemplate(
      {
        ...plain,
        otpTemplateId: 'env-shared',
        otpMessage: 'Shared {otp}',
      },
      'driver',
      undefined,
      'db-shared',
    );
    assert.equal(pair.templateId, 'env-shared');
    assert.equal(renderLoginOtp(pair, code), `Shared ${code}`);
  });

  it('delivers the queued ID and body as a pair and honors a disabled Retriever flag', async () => {
    const sent: SmsMessage[] = [];
    const currentConfig = {
      ...config,
      smsRetrieverEnabled: true,
      driverAndroidOtp: {
        ...config.driverAndroidOtp,
        templateId: 'rotated-id',
        message: 'Rotated {otp}\n{appHash}',
      },
    };
    const service = new NotificationService(
      {
        name: 'mock',
        sendSms: async (sms) => {
          sent.push(sms);
          return { accepted: true, provider: 'mock' };
        },
      },
      () => {
        throw new Error('unexpected push');
      },
      currentConfig,
    );
    const queued = selectLoginOtpTemplate(
      { ...config, smsRetrieverEnabled: true },
      'driver',
      'ANDROID',
    );
    const to = '+919000000001';
    assert.equal((await service.sendLoginOtp(to, code, queued, async () => true))?.accepted, true);
    assert.deepEqual(sent, [
      { to, templateId: 'driver-android', body: `Driver ${code}\n${driverHash}` },
    ]);
    currentConfig.smsRetrieverEnabled = false;
    const result = await service.sendLoginOtp(to, code, queued, async () => {
      throw new Error('disabled template must not claim delivery');
    });
    assert.equal(result?.error, 'RETRIEVER_DISABLED');
    assert.equal(sent.length, 1);
  });
});

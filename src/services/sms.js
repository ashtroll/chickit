'use strict';
/**
 * Delivery of one-time codes (WhatsApp or SMS). The code is generated and checked by
 * services/otp.js; providers only deliver it.
 *
 *  - console: development only. Writes the code to the server log (and the
 *    API returns it when NODE_ENV is not production). Refused in production.
 *  - whatsapp: WhatsApp Cloud API (Meta). Sends an approved "authentication"
 *    template whose body and copy-code button both carry the code. Meta bills
 *    each authentication message (in India roughly 12-15 paise).
 *  - msg91:   MSG91 OTP API (India). Needs a DLT-approved template whose OTP
 *    variable MSG91 fills with the code we pass.
 *  - twilio:  Twilio Programmable Messaging. Indian numbers also need DLT
 *    registration on the Twilio side.
 */
const { AppError } = require('../lib/errors');

const TIMEOUT_MS = 10_000;
const maskPhone = (phone) => `******${String(phone).slice(-4)}`;

function smsFailed(logger, provider, detail) {
  logger.error('sms send failed', { provider, ...detail });
  return new AppError(502, 'SMS_FAILED', 'We could not send the code right now. Please try again in a minute.');
}

/** Reasons a WhatsApp code cannot reach this number at all (not worth retrying). */
const WHATSAPP_NOT_ON_WHATSAPP = new Set([131026, 1013]);

function createSmsSender(config, logger) {
  if (config.smsProvider === 'console') {
    return {
      name: 'console',
      async sendOtp(phone, code) {
        logger.warn('OTP code (console SMS provider, development only)', { phone: maskPhone(phone), code });
      },
    };
  }

  if (config.smsProvider === 'whatsapp') {
    const url = `https://graph.facebook.com/${config.whatsappApiVersion}/${config.whatsappPhoneNumberId}/messages`;
    return {
      name: 'whatsapp',
      async sendOtp(phone, code) {
        const body = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: `91${phone}`,
          type: 'template',
          template: {
            name: config.whatsappTemplate,
            language: { code: config.whatsappTemplateLang },
            components: [
              { type: 'body', parameters: [{ type: 'text', text: code }] },
              // Authentication templates have a copy-code button that also needs the code.
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
            ],
          },
        };
        let res;
        try {
          res = await fetch(url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${config.whatsappToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch (err) {
          throw smsFailed(logger, 'whatsapp', { reason: err.name });
        }
        const payload = await res.json().catch(() => null);
        if (!res.ok || !payload?.messages?.[0]?.id) {
          const error = payload?.error || {};
          const failure = smsFailed(logger, 'whatsapp', {
            status: res.status,
            code: error.code,
            subcode: error.error_subcode,
            message: String(error.message || '').slice(0, 200),
          });
          if (WHATSAPP_NOT_ON_WHATSAPP.has(error.code)) {
            throw new AppError(422, 'NOT_ON_WHATSAPP', 'We could not reach this number on WhatsApp. Check the number, or call the shop to order.');
          }
          throw failure;
        }
      },
    };
  }

  if (config.smsProvider === 'msg91') {
    return {
      name: 'msg91',
      async sendOtp(phone, code) {
        const url = new URL('https://control.msg91.com/api/v5/otp');
        url.searchParams.set('template_id', config.msg91TemplateId);
        url.searchParams.set('mobile', `91${phone}`);
        url.searchParams.set('otp', code);
        let res;
        try {
          res = await fetch(url, {
            method: 'POST',
            headers: { authkey: config.msg91AuthKey, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: '{}',
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch (err) {
          throw smsFailed(logger, 'msg91', { reason: err.name });
        }
        const payload = await res.json().catch(() => null);
        if (!res.ok || payload?.type !== 'success') {
          throw smsFailed(logger, 'msg91', { status: res.status, message: String(payload?.message || '').slice(0, 200) });
        }
      },
    };
  }

  if (config.smsProvider === 'twilio') {
    return {
      name: 'twilio',
      async sendOtp(phone, code) {
        const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.twilioAccountSid)}/Messages.json`;
        const form = new URLSearchParams({
          To: `+91${phone}`,
          Body: `${code} is your ${config.shopName} verification code. It expires in 5 minutes. Do not share it with anyone.`,
        });
        // TWILIO_FROM may be a phone number or a Messaging Service SID (MG...).
        form.set(config.twilioFrom.startsWith('MG') ? 'MessagingServiceSid' : 'From', config.twilioFrom);
        let res;
        try {
          res = await fetch(url, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form,
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch (err) {
          throw smsFailed(logger, 'twilio', { reason: err.name });
        }
        if (!res.ok) {
          const payload = await res.json().catch(() => null);
          throw smsFailed(logger, 'twilio', { status: res.status, code: payload?.code, message: String(payload?.message || '').slice(0, 200) });
        }
      },
    };
  }

  throw new Error(`Unknown SMS provider: ${config.smsProvider}`);
}

module.exports = { createSmsSender };

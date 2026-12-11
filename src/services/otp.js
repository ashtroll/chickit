'use strict';
/**
 * Phone verification with one-time codes.
 *
 *   send(phone)                      -> { challengeId, expiresAt, resendAfter }
 *   verify(challengeId, phone, code) -> { verificationToken, expiresAt }
 *   isVerified(token, phone)         -> true while the token is valid for that phone
 *
 * Security:
 *  - 6-digit codes from crypto.randomInt; only an HMAC (server secret +
 *    challenge id + phone) is stored, so a database leak reveals no codes.
 *  - 5 wrong guesses lock a code; a new code at most every 30 s and 5 per
 *    hour per phone; a daily cap on all sends limits SMS cost if abused
 *    (per-IP limits are applied by the routes).
 *  - Codes expire after 5 minutes and work once. A successful check returns a
 *    random verification token (only its hash is stored), valid for 30 minutes
 *    so a customer can place another order soon after without a new code.
 */
const crypto = require('node:crypto');
const { AppError } = require('../lib/errors');
const { istDayBounds } = require('../lib/time');

const CODE_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_SENDS_PER_HOUR = 5;
const MAX_ATTEMPTS = 5;
const VERIFICATION_TTL_MS = 30 * 60 * 1000;
const KEEP_ROWS_MS = 2 * 24 * 60 * 60 * 1000;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const invalidCode = (message, code = 'OTP_INVALID', details) => new AppError(400, code, message, details);

function createOtpService(db, config, sms, logger) {
  const codeHash = (challengeId, phone, code) =>
    crypto.createHmac('sha256', config.sessionSecret).update(`otp|${challengeId}|${phone}|${code}`).digest('hex');

  const stmt = {
    recentForPhone: db.prepare('SELECT created_at FROM otp_challenges WHERE phone = ? AND created_at > ? ORDER BY created_at DESC'),
    sentSince: db.prepare('SELECT COUNT(*) FROM otp_challenges WHERE created_at >= ?').pluck(),
    insert: db.prepare(
      'INSERT INTO otp_challenges (id, phone, code_hash, created_at, expires_at) VALUES (@id, @phone, @hash, @now, @expires)',
    ),
    byId: db.prepare('SELECT * FROM otp_challenges WHERE id = ?'),
    countAttempt: db.prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND verified_at IS NULL'),
    markVerified: db.prepare('UPDATE otp_challenges SET verified_at = ? WHERE id = ? AND verified_at IS NULL'),
    insertVerification: db.prepare(
      'INSERT INTO phone_verifications (token_hash, phone, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ),
    verification: db.prepare('SELECT phone, expires_at FROM phone_verifications WHERE token_hash = ?'),
    purgeChallenges: db.prepare('DELETE FROM otp_challenges WHERE created_at < ?'),
    purgeVerifications: db.prepare('DELETE FROM phone_verifications WHERE expires_at < ?'),
  };

  // Reserves a send slot atomically so parallel requests cannot exceed the limits.
  const reserve = db.transaction((phone, now) => {
    const recent = stmt.recentForPhone.all(phone, now - 60 * 60 * 1000);
    if (recent.length && now - recent[0].created_at < RESEND_COOLDOWN_MS) {
      const wait = Math.ceil((RESEND_COOLDOWN_MS - (now - recent[0].created_at)) / 1000);
      throw new AppError(429, 'OTP_COOLDOWN', `Please wait ${wait} seconds before asking for another code.`, { retryAfterSeconds: wait });
    }
    if (recent.length >= MAX_SENDS_PER_HOUR) {
      throw new AppError(429, 'OTP_LIMIT', 'Too many codes requested for this number. Please try again in an hour, or call the shop.');
    }
    if (stmt.sentSince.get(istDayBounds(now).start) >= config.otpDailyLimit) {
      logger.error('daily OTP limit reached', { limit: config.otpDailyLimit });
      throw new AppError(503, 'OTP_UNAVAILABLE', 'We cannot send codes right now. Please call the shop to place your order.');
    }
    const id = crypto.randomBytes(16).toString('base64url');
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    stmt.insert.run({ id, phone, hash: codeHash(id, phone, code), now, expires: now + CODE_TTL_MS });
    return { id, code };
  });

  return {
    async send(phone, now = Date.now()) {
      stmt.purgeChallenges.run(now - KEEP_ROWS_MS);
      stmt.purgeVerifications.run(now);
      const { id, code } = reserve.immediate(phone, now);
      // A failed send still counts towards the limits, so a broken or abused
      // provider cannot be hammered; the customer can retry after the cooldown.
      await sms.sendOtp(phone, code);
      logger.info('otp sent', { provider: sms.name });
      const result = { challengeId: id, expiresAt: now + CODE_TTL_MS, resendAfter: now + RESEND_COOLDOWN_MS };
      // Local development only: lets you test checkout without an SMS account.
      if (sms.name === 'console' && !config.isProduction) result.devCode = code;
      return result;
    },

    verify(challengeId, phone, code, now = Date.now()) {
      const row = typeof challengeId === 'string' && challengeId.length <= 40 ? stmt.byId.get(challengeId) : null;
      if (!row || row.phone !== phone || row.verified_at) {
        throw invalidCode('This code is no longer valid. Tap "Send a new code".', 'OTP_EXPIRED');
      }
      if (now > row.expires_at) throw invalidCode('This code has expired. Tap "Send a new code".', 'OTP_EXPIRED');
      if (stmt.countAttempt.run(challengeId, MAX_ATTEMPTS).changes !== 1) {
        throw invalidCode('Too many wrong attempts. Tap "Send a new code".', 'OTP_LOCKED');
      }
      const expected = Buffer.from(row.code_hash, 'hex');
      const actual = Buffer.from(codeHash(challengeId, phone, code), 'hex');
      if (!crypto.timingSafeEqual(expected, actual)) {
        const left = MAX_ATTEMPTS - row.attempts - 1;
        if (left <= 0) throw invalidCode('Too many wrong attempts. Tap "Send a new code".', 'OTP_LOCKED');
        throw invalidCode(`That code is not right. ${left} attempt${left === 1 ? '' : 's'} left.`, 'OTP_INVALID', { attemptsLeft: left });
      }
      if (stmt.markVerified.run(now, challengeId).changes !== 1) {
        throw invalidCode('This code is no longer valid. Tap "Send a new code".', 'OTP_EXPIRED');
      }
      const token = crypto.randomBytes(32).toString('base64url');
      stmt.insertVerification.run(sha256(token), phone, now, now + VERIFICATION_TTL_MS);
      return { verificationToken: token, expiresAt: now + VERIFICATION_TTL_MS };
    },

    isVerified(token, phone, now = Date.now()) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
      const row = stmt.verification.get(sha256(token));
      return Boolean(row && row.phone === phone && row.expires_at > now);
    },
  };
}

module.exports = { createOtpService, CODE_TTL_MS, RESEND_COOLDOWN_MS, MAX_ATTEMPTS, VERIFICATION_TTL_MS };

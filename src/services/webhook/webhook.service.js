'use strict';

const crypto = require('crypto');

const RETRYABLE_STATUS = new Set([408, 425, 429]);

/**
 * Delivers job results to the WordPress callback URL.
 *
 * Headers:
 *   X-Automation-Token  shared token (same scheme the TechOps plugin already checks)
 *   X-VRT-Event         e.g. "vrt.job.completed"
 *   X-VRT-Delivery      unique id per delivery (use for idempotency)
 *   X-VRT-Timestamp     unix seconds
 *   X-VRT-Signature     "sha256=" + HMAC_SHA256(token, `${timestamp}.${rawBody}`)
 */
class WebhookService {
  constructor({ config, logger, fetchImpl = fetch, sleep = defaultSleep }) {
    this.token = config.auth.apiToken;
    this.timeoutMs = config.webhook.timeoutMs;
    this.maxAttempts = config.webhook.maxAttempts;
    this.logger = logger.child({ component: 'webhook' });
    this.fetch = fetchImpl;
    this.sleep = sleep;
  }

  sign(timestamp, body) {
    return `sha256=${crypto.createHmac('sha256', this.token).update(`${timestamp}.${body}`).digest('hex')}`;
  }

  async deliver(url, event, payload) {
    const body = JSON.stringify({ event, ...payload });
    const deliveryId = crypto.randomUUID();

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      try {
        const res = await this.fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'vrt-automation/1.0',
            'X-Automation-Token': this.token,
            'X-VRT-Event': event,
            'X-VRT-Delivery': deliveryId,
            'X-VRT-Timestamp': timestamp,
            'X-VRT-Signature': this.sign(timestamp, body),
          },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.ok) {
          this.logger.info({ url, event, deliveryId, attempt }, 'Webhook delivered');
          return true;
        }
        if (res.status < 500 && !RETRYABLE_STATUS.has(res.status)) {
          this.logger.error({ url, event, status: res.status }, 'Webhook rejected (not retrying)');
          return false;
        }
        this.logger.warn({ url, event, status: res.status, attempt }, 'Webhook failed');
      } catch (err) {
        this.logger.warn({ url, event, attempt, err: err.message }, 'Webhook error');
      }
      if (attempt < this.maxAttempts) await this.sleep(1000 * 2 ** (attempt - 1));
    }
    this.logger.error({ url, event, deliveryId }, 'Webhook delivery gave up');
    return false;
  }
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { WebhookService };

'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { QueueFullError } = require('../lib/errors');

const FINISHED = new Set(['completed', 'failed']);
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * In-process job queue.
 *
 * - Global concurrency cap (MAX_CONCURRENT_JOBS) protects the shared browser.
 * - `lockKeys` serialise jobs touching the same storage area (e.g. a "before"
 *   and an "after" for the same site+env can never interleave).
 * - Finished jobs are kept for JOB_TTL_MINUTES so clients can poll them, then
 *   evicted. Job records are transient run status only, the durable results
 *   live in storage (Cloudinary) and are re-readable via the GET endpoints.
 *
 * To scale horizontally, replace this class with a Redis/BullMQ-backed
 * implementation exposing the same enqueue/get/list/waitFor/drain surface.
 */
class JobQueue extends EventEmitter {
  constructor({ config, logger, webhook }) {
    super();
    this.maxConcurrent = config.jobs.maxConcurrent;
    this.maxQueueSize = config.jobs.maxQueueSize;
    this.ttlMs = config.jobs.ttlMs;
    this.logger = logger.child({ component: 'queue' });
    this.webhook = webhook;
    this.jobs = new Map();
    this.pending = [];
    this.running = new Set();
    this.heldLocks = new Set();
    this.accepting = true;
    this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS).unref();
  }

  /**
   * @param {object} spec
   * @param {string} spec.type          e.g. "before_after.before"
   * @param {Function} spec.handler     async (ctx) => result
   * @param {string[]} [spec.lockKeys]
   * @param {object} [spec.meta]        echoed in job status (site_id, post_id, env...)
   * @param {string} [spec.callbackUrl]
   */
  enqueue({ type, handler, lockKeys = [], meta = {}, callbackUrl }) {
    if (!this.accepting || this.pending.length >= this.maxQueueSize) throw new QueueFullError();

    const job = {
      id: crypto.randomUUID(),
      type,
      status: 'queued',
      meta,
      callbackUrl,
      lockKeys,
      handler,
      progress: { completed: 0, total: 0, message: null },
      result: null,
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    this.jobs.set(job.id, job);
    this.pending.push(job);
    this.logger.info({ jobId: job.id, type, meta }, 'Job queued');
    setImmediate(() => this.schedule());
    return job;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list({ status, siteId, type, limit = 50 } = {}) {
    return [...this.jobs.values()]
      .filter((j) => (!status || j.status === status) && (!siteId || j.meta.site_ids?.includes(siteId) || j.meta.site_id === siteId) && (!type || j.type === type))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  stats() {
    return { queued: this.pending.length, running: this.running.size, tracked: this.jobs.size, max_concurrent: this.maxConcurrent };
  }

  /** Resolve when the job finishes or `timeoutMs` elapses (whichever first). */
  waitFor(id, timeoutMs) {
    const job = this.get(id);
    if (!job || FINISHED.has(job.status)) return Promise.resolve(job);
    return new Promise((resolve) => {
      const onDone = (finished) => {
        if (finished.id !== id) return;
        cleanup();
        resolve(finished);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(this.get(id));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.off('finished', onDone);
      };
      this.on('finished', onDone);
    });
  }

  schedule() {
    while (this.running.size < this.maxConcurrent) {
      const idx = this.pending.findIndex((j) => j.lockKeys.every((k) => !this.heldLocks.has(k)));
      if (idx === -1) return;
      const [job] = this.pending.splice(idx, 1);
      this.start(job);
    }
  }

  async start(job) {
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    job.lockKeys.forEach((k) => this.heldLocks.add(k));
    this.running.add(job);

    const logger = this.logger.child({ jobId: job.id, type: job.type });
    const ctx = {
      jobId: job.id,
      logger,
      progress: (completed, total, message) => {
        job.progress = { completed, total, message: message ?? job.progress.message };
      },
    };

    logger.info('Job started');
    try {
      job.result = await job.handler(ctx);
      job.status = 'completed';
    } catch (err) {
      job.status = 'failed';
      job.error = { code: err.code || 'JOB_FAILED', message: err.message };
      logger.error({ err }, 'Job failed');
    } finally {
      job.finishedAt = new Date().toISOString();
      job.lockKeys.forEach((k) => this.heldLocks.delete(k));
      this.running.delete(job);
      logger.info({ status: job.status, durationMs: durationMs(job) }, 'Job finished');
      this.emit('finished', job);
      this.notify(job);
      this.schedule();
    }
  }

  notify(job) {
    if (!job.callbackUrl || !this.webhook) return;
    const event = job.status === 'completed' ? 'vrt.job.completed' : 'vrt.job.failed';
    this.webhook.deliver(job.callbackUrl, event, { job: serializeJob(job) }).catch((err) => {
      this.logger.error({ jobId: job.id, err: err.message }, 'Webhook dispatch crashed');
    });
  }

  sweep(now = Date.now()) {
    for (const [id, job] of this.jobs) {
      if (FINISHED.has(job.status) && now - Date.parse(job.finishedAt) > this.ttlMs) this.jobs.delete(id);
    }
  }

  /** Stop accepting work and wait for running jobs (graceful shutdown). */
  async drain(timeoutMs) {
    this.accepting = false;
    clearInterval(this.sweeper);
    const deadline = Date.now() + timeoutMs;
    while ((this.running.size || this.pending.length) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return { unfinished: this.running.size + this.pending.length };
  }
}

function durationMs(job) {
  if (!job.startedAt) return null;
  return Date.parse(job.finishedAt || new Date().toISOString()) - Date.parse(job.startedAt);
}

/** Public JSON view of a job (never exposes handler or callback internals). */
function serializeJob(job, { includeResult = true } = {}) {
  return {
    job_id: job.id,
    type: job.type,
    status: job.status,
    ...job.meta,
    progress: job.progress,
    created_at: job.createdAt,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    duration_ms: durationMs(job),
    result: includeResult ? job.result : undefined,
    error: job.error,
  };
}

module.exports = { JobQueue, serializeJob };

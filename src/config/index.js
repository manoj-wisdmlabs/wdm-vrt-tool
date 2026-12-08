'use strict';

/**
 * Centralised, validated configuration.
 * Every runtime knob is read from the environment exactly once, here.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true });
const { z } = require('zod');

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    PUBLIC_BASE_URL: z.string().url().optional(),

    API_TOKEN: z.string().min(16, 'API_TOKEN must be at least 16 characters'),
    TRUST_PROXY: bool.default('true'),

    STORAGE_DRIVER: z.enum(['cloudinary', 'memory']).default('cloudinary'),
    CLOUDINARY_URL: z.string().optional(),
    CLOUDINARY_CLOUD_NAME: z.string().optional(),
    CLOUDINARY_API_KEY: z.string().optional(),
    CLOUDINARY_API_SECRET: z.string().optional(),
    CLOUDINARY_ROOT_FOLDER: z.string().default('vrt'),

    MAX_CONCURRENT_JOBS: z.coerce.number().int().min(1).default(2),
    PAGE_CONCURRENCY: z.coerce.number().int().min(1).default(3),
    JOB_TTL_MINUTES: z.coerce.number().int().min(1).default(24 * 60),
    MAX_QUEUE_SIZE: z.coerce.number().int().min(1).default(200),
    SYNC_WAIT_TIMEOUT_SEC: z.coerce.number().int().min(5).default(300),

    VIEWPORT_WIDTH: z.coerce.number().int().min(320).default(1440),
    VIEWPORT_HEIGHT: z.coerce.number().int().min(320).default(900),
    PAGE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
    SETTLE_DELAY_MS: z.coerce.number().int().min(0).default(2000),
    MAX_SCREENSHOT_HEIGHT: z.coerce.number().int().min(900).default(10000),
    SCREENSHOT_RETRIES: z.coerce.number().int().min(0).max(5).default(1),
    SCROLL_STEP_DELAY_MS: z.coerce.number().int().min(50).max(2000).default(250),
    IMAGE_WAIT_TIMEOUT_MS: z.coerce.number().int().min(0).max(60000).default(15000),

    THRESHOLD_PASS: z.coerce.number().min(0).max(100).default(1),
    THRESHOLD_FAIL: z.coerce.number().min(0).max(100).default(5),
    PIXELMATCH_THRESHOLD: z.coerce.number().min(0).max(1).default(0.1),

    DAILY_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
    DAILY_HISTORY_DEPTH: z.coerce.number().int().min(1).default(3),
    DAILY_TIMEZONE: z.string().default('Asia/Kolkata'),

    WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(1000).default(10000),
    WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  })
  .superRefine((env, ctx) => {
    const hasCloudinary =
      env.CLOUDINARY_URL ||
      (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);
    if (env.STORAGE_DRIVER === 'cloudinary' && !hasCloudinary) {
      ctx.addIssue({
        code: 'custom',
        message: 'Cloudinary credentials are required (CLOUDINARY_URL or CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET)',
        path: ['CLOUDINARY_URL'],
      });
    }
    if (env.THRESHOLD_PASS > env.THRESHOLD_FAIL) {
      ctx.addIssue({ code: 'custom', message: 'THRESHOLD_PASS must be <= THRESHOLD_FAIL', path: ['THRESHOLD_PASS'] });
    }
  });

function loadConfig(env = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  const e = parsed.data;

  return Object.freeze({
    env: e.NODE_ENV,
    isProduction: e.NODE_ENV === 'production',
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    publicBaseUrl: e.PUBLIC_BASE_URL,
    trustProxy: e.TRUST_PROXY,
    auth: { apiToken: e.API_TOKEN },
    storage: {
      driver: e.STORAGE_DRIVER,
      rootFolder: e.CLOUDINARY_ROOT_FOLDER.replace(/^\/+|\/+$/g, ''),
      cloudinary: {
        url: e.CLOUDINARY_URL,
        cloudName: e.CLOUDINARY_CLOUD_NAME,
        apiKey: e.CLOUDINARY_API_KEY,
        apiSecret: e.CLOUDINARY_API_SECRET,
      },
    },
    jobs: {
      maxConcurrent: e.MAX_CONCURRENT_JOBS,
      pageConcurrency: e.PAGE_CONCURRENCY,
      ttlMs: e.JOB_TTL_MINUTES * 60 * 1000,
      maxQueueSize: e.MAX_QUEUE_SIZE,
      syncWaitTimeoutMs: e.SYNC_WAIT_TIMEOUT_SEC * 1000,
    },
    screenshot: {
      viewport: { width: e.VIEWPORT_WIDTH, height: e.VIEWPORT_HEIGHT },
      timeoutMs: e.PAGE_TIMEOUT_MS,
      settleDelayMs: e.SETTLE_DELAY_MS,
      maxHeight: e.MAX_SCREENSHOT_HEIGHT,
      retries: e.SCREENSHOT_RETRIES,
      scrollStepDelayMs: e.SCROLL_STEP_DELAY_MS,
      imageWaitTimeoutMs: e.IMAGE_WAIT_TIMEOUT_MS,
    },
    compare: {
      thresholds: { pass: e.THRESHOLD_PASS, fail: e.THRESHOLD_FAIL },
      pixelmatchThreshold: e.PIXELMATCH_THRESHOLD,
    },
    daily: {
      retentionDays: e.DAILY_RETENTION_DAYS,
      historyDepth: e.DAILY_HISTORY_DEPTH,
      timezone: e.DAILY_TIMEZONE,
    },
    webhook: {
      timeoutMs: e.WEBHOOK_TIMEOUT_MS,
      maxAttempts: e.WEBHOOK_MAX_ATTEMPTS,
    },
  });
}

module.exports = { loadConfig };

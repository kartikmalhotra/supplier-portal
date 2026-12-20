import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  MONGO_URL: z.string().min(1).default('mongodb://localhost:27017/?replicaSet=rs0'),
  MONGO_DB: z.string().min(1).default('portal'),
  /** Signs the local session tokens. The compose file sets a demo value; production reads a secret. */
  TOKEN_SECRET: z.string().min(32, 'TOKEN_SECRET must be at least 32 characters'),
  TOKEN_TTL_HOURS: z.coerce.number().positive().default(8),
  /** Shared secret on calls to the document service. mTLS in production. */
  DOCSVC_URL: z.string().url().default('http://localhost:8000'),
  DOCSVC_TOKEN: z.string().min(16),
  DOCSVC_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  EXTRACTION_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  FILES_DIR: z.string().min(1).default('./data/files'),
  ASSETS_DIR: z.string().min(1).default('./assets'),
  /** The cost breakdown template and the sample workbooks (repository folder `samples/`). */
  SAMPLES_DIR: z.string().min(1).default('../samples'),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(30),
  /** Demo mode seeds data, exposes the demo accounts on the sign-in page and allows a data reset. */
  DEMO_MODE: bool.default(false),
  /** The simulated clock is a test aid. With it off, business time is wall time. */
  ENABLE_SIM_CLOCK: bool.default(false),
  /** Run the background jobs in this process. Set false on extra API replicas. */
  RUN_JOBS: bool.default(true),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  /** IANA zone and ISO dates used for working-day time limits on internal approvals. */
  BUSINESS_TIMEZONE: z.string().default('Asia/Tokyo'),
  BUSINESS_HOLIDAYS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  APPROVAL_SLA_WORKING_DAYS: z.coerce.number().int().positive().default(2),
  RFQ_RESPONSE_DAYS: z.coerce.number().int().positive().default(21),
  REMINDER_HOURS_BEFORE: z.coerce.number().positive().default(24),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  return parsed.data;
}

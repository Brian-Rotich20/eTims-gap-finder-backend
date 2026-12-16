import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  BETTER_AUTH_SECRET: z.string().min(32, 'BETTER_AUTH_SECRET must be at least 32 characters'),
  BETTER_AUTH_URL: z.string().url(),
  TRUSTED_ORIGINS: z
    .string()
    .default('http://localhost:3000')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  UPLOAD_DIR: z.string().default('./storage/uploads'),
  MAX_UPLOAD_MB: z.coerce.number().positive().max(50).default(10),
  MAX_ROWS_PER_FILE: z.coerce.number().int().positive().max(200_000).default(50_000),
  /** Base64-encoded 32-byte key. When set, uploaded files are encrypted at rest with AES-256-GCM. Required in production. */
  FILE_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine((v) => v == null || v === '' || Buffer.from(v, 'base64').length === 32, 'FILE_ENCRYPTION_KEY must be 32 bytes, base64-encoded'),
  /** Frontend origin, used to build invitation links. Defaults to BETTER_AUTH_URL. */
  APP_URL: z.string().url().optional(),
});

export type Env = z.infer<typeof schema>;

function load(): Env {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  if (parsed.data.NODE_ENV === 'production' && !parsed.data.BETTER_AUTH_URL.startsWith('https://')) {
    throw new Error('BETTER_AUTH_URL must use https in production.');
  }
  if (parsed.data.NODE_ENV === 'production' && !parsed.data.FILE_ENCRYPTION_KEY) {
    throw new Error('FILE_ENCRYPTION_KEY is required in production.');
  }
  return parsed.data;
}

export const env = load();

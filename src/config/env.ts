import { z } from 'zod';

/** A secret of at least `bytes` bytes once decoded as UTF-8 (base64url output is ASCII). */
const secret = (bytes: number) =>
  z
    .string()
    .refine((v) => Buffer.byteLength(v, 'utf8') >= bytes, `must be at least ${bytes} bytes`)
    .refine((v) => !/change[-_]?me|secret|password|123456/i.test(v), 'looks like a placeholder');

const csv = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),

    DATABASE_URL: z
      .string()
      .url()
      .refine((v) => v.startsWith('postgres://') || v.startsWith('postgresql://'), 'must be a postgres URL'),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    /**
     * Direct (unpooled) connection for realtime LISTEN: a transaction-mode pooler
     * (PgBouncer, Neon's "-pooler" host) drops LISTEN. Defaults to DATABASE_URL
     * with Neon's "-pooler" host suffix removed.
     */
    DATABASE_LISTEN_URL: z
      .string()
      .url()
      .refine((v) => v.startsWith('postgres://') || v.startsWith('postgresql://'), 'must be a postgres URL')
      .optional(),
    /** Public origin(s) allowed to open the realtime WebSocket from a browser (the dashboard). Defaults to CORS_ORIGINS. */
    WS_ORIGINS: csv,

    JWT_ACCESS_SECRET: secret(32),
    JWT_ISSUER: z.string().min(1).default('gazal-api'),
    JWT_AUDIENCE: z.string().min(1).default('gazal-app'),
    ACCESS_TOKEN_TTL: z.string().regex(/^\d+[smh]$/).default('15m'),
    REFRESH_TOKEN_TTL: z.string().regex(/^\d+[mhd]$/).default('30d'),
    REFRESH_ABSOLUTE_TTL: z.string().regex(/^\d+[hd]$/).default('90d'),

    OTP_PEPPER: secret(32),
    /** 32 random bytes, base64: AES-256-GCM key for IBANs and national IDs at rest. */
    DATA_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),

    PAYMENT_PROVIDER: z.enum(['mock']).default('mock'),
    PAYMENT_WEBHOOK_SECRET: secret(32),
    SMS_PROVIDER: z.enum(['console', 'authentica']).default('console'),
    /** Required for authentica: the API key from the application's page at https://portal.authentica.sa */
    AUTHENTICA_API_KEY: z.string().min(10).optional(),
    AUTHENTICA_METHOD: z.enum(['sms', 'whatsapp']).default('sms'),
    /** The message template in the Authentica portal; Authentica uses template 1 when unset. */
    AUTHENTICA_TEMPLATE_ID: z.coerce.number().int().positive().optional(),

    CORS_ORIGINS: csv,
    /** Number of reverse-proxy hops in front of the app (0 = none). Wrong values let clients spoof their IP. */
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    UPLOAD_DIR: z.string().min(1).default('./uploads'),
    ENABLE_API_DOCS: z.stringbool().default(false),
    SETTLEMENT_HOURS: z.coerce.number().int().min(0).max(24 * 30).default(24),
    /** Optional: only needed when "enhanced push security" is on in the Expo project. */
    EXPO_ACCESS_TOKEN: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.SMS_PROVIDER === 'authentica' && !env.AUTHENTICA_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['AUTHENTICA_API_KEY'], message: 'authentica SMS needs AUTHENTICA_API_KEY' });
    }
    if (env.NODE_ENV !== 'production') return;
    // Development-only adapters must never run in production.
    if (env.PAYMENT_PROVIDER === 'mock') {
      ctx.addIssue({ code: 'custom', path: ['PAYMENT_PROVIDER'], message: 'mock payments are not allowed in production' });
    }
    if (env.SMS_PROVIDER === 'console') {
      ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'console SMS is not allowed in production' });
    }
    if (env.ENABLE_API_DOCS) {
      ctx.addIssue({ code: 'custom', path: ['ENABLE_API_DOCS'], message: 'API docs must be off in production' });
    }
    if (env.CORS_ORIGINS.some((o) => o === '*' || o.startsWith('http://'))) {
      ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'production origins must be explicit https origins' });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Parses process.env once; prints which variables are wrong (never their values) and exits. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return parsed.data;
}

export const ENV = Symbol('ENV');

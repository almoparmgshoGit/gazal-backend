import { ConsoleLogger, StandardSchemaValidationPipe, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.module.js';
import { safeJsonReviver, securityMiddleware } from './common/security.middleware.js';
import { loadEnv } from './config/env.js';

const env = loadEnv(); // fail fast, before anything listens

const app = await NestFactory.create<NestExpressApplication>(AppModule, {
  bodyParser: false, // configured below with strict limits
  rawBody: true, // webhook signatures are checked over the exact bytes received
  logger: new ConsoleLogger({
    json: env.NODE_ENV === 'production',
    logLevels: env.NODE_ENV === 'production' ? ['log', 'warn', 'error', 'fatal'] : ['log', 'warn', 'error', 'fatal', 'debug'],
    redact: [
      'password',
      'newPassword',
      'currentPassword',
      'authorization',
      'refreshToken',
      'accessToken',
      'verificationToken',
      'code',
      'iban',
      'nationalId',
      'cookie',
    ],
  }),
});

// Proxy hops are explicit: trusting every X-Forwarded-For would let clients pick their own IP (and rate-limit key).
app.set('trust proxy', env.TRUST_PROXY);
app.disable('x-powered-by');
app.set('etag', false);
app.set('query parser', 'simple'); // no nested objects from query strings (?a[b]=1): parameter pollution

app.use(securityMiddleware);
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
    strictTransportSecurity: { maxAge: 63072000, includeSubDomains: true, preload: true },
    frameguard: { action: 'deny' },
  }),
);

app.useBodyParser('json', { limit: '64kb', strict: true, reviver: safeJsonReviver });

// CORS only matters for browsers (Expo web, an admin panel); the mobile app doesn't send Origin.
// Bearer tokens, no cookies: credentials stay off, so CSRF doesn't apply.
app.enableCors({
  origin: (origin, callback) => callback(null, !origin || env.CORS_ORIGINS.includes(origin)),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Request-Id'],
  exposedHeaders: ['X-Request-Id', 'Retry-After'],
  credentials: false,
  maxAge: 600,
});

app.setGlobalPrefix('api', { exclude: ['health', 'ready'] });
app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
app.useGlobalPipes(new StandardSchemaValidationPipe());
// Realtime WebSocket (/api/ws) on the same port. Frames are parsed with the same prototype-pollution-safe reviver as JSON bodies.
app.useWebSocketAdapter(
  new WsAdapter(app, {
    messageParser: (data) => {
      try {
        const msg = JSON.parse(frameText(data), safeJsonReviver) as { event?: unknown; data?: unknown };
        return typeof msg?.event === 'string' ? { event: msg.event, data: msg.data } : undefined;
      } catch {
        return undefined;
      }
    },
    maxConcurrentMessages: 20,
    maxSendBufferSize: 4 * 1024 * 1024,
    gracefulShutdown: true,
    gracePeriod: 5_000,
  }),
);
app.enableShutdownHooks();

if (env.ENABLE_API_DOCS && env.NODE_ENV !== 'production') {
  const { DocumentBuilder, SwaggerModule } = await import('@nestjs/swagger');
  const config = new DocumentBuilder().setTitle('Gazal API').setVersion('1').addBearerAuth().build();
  SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, config));
}

const server = app.getHttpServer();
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000; // slow-body (slowloris) requests are cut off

await app.listen(env.PORT, '0.0.0.0');

function frameText(data: string | Buffer | ArrayBuffer | Buffer[]) {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

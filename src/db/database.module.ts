import { Module } from '@nestjs/common';
import { DrizzleModule } from '@nestjs/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { ENV, type Env } from '../config/env.js';

/**
 * Connection settings shared by the pool and the realtime LISTEN connection.
 * TLS is always verified (`rejectUnauthorized`), whatever the URL's sslmode
 * says. Queries are parameterized by Drizzle; a statement timeout (pool) caps
 * any runaway query so one request can't hold a connection forever.
 */
export function connectionConfig(databaseUrl: string): pg.ClientConfig {
  const url = new URL(databaseUrl);
  const channelBinding = url.searchParams.get('channel_binding') === 'require';
  // Our own TLS settings below replace the URL's; pg would otherwise let the URL override them.
  url.searchParams.delete('sslmode');
  url.searchParams.delete('channel_binding');
  return {
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true },
    enableChannelBinding: channelBinding,
    connectionTimeoutMillis: 10_000,
  };
}

export function createPool(env: Pick<Env, 'DATABASE_URL' | 'DATABASE_POOL_MAX'>) {
  return new pg.Pool({
    ...connectionConfig(env.DATABASE_URL),
    max: env.DATABASE_POOL_MAX,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
    application_name: 'gazal-api',
  });
}

@Module({
  imports: [
    DrizzleModule.forRootAsync({
      inject: [ENV],
      useFactory: (env: Env) => ({ db: drizzle({ client: createPool(env) }) }),
    }),
  ],
})
export class DatabaseModule {}

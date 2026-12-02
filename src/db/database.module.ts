import { Module } from '@nestjs/common';
import { DrizzleModule } from '@nestjs/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { ENV, type Env } from '../config/env.js';
import { connectionConfig } from './connection.js';

export { connectionConfig, isPrivateHost } from './connection.js';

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

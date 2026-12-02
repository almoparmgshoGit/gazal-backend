// Applies drizzle/*/migration.sql to DATABASE_URL with runtime dependencies only (no drizzle-kit),
// so it runs on the server:  npm run db:migrate:prod
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { pgClientConfig } from './pg-connection.mjs';

const client = new pg.Client(pgClientConfig());
await client.connect();
try {
  await migrate(drizzle({ client }), { migrationsFolder: path.join(import.meta.dirname, '..', 'drizzle') });
  console.log('Migrations applied.');
} finally {
  await client.end();
}

import { defineConfig } from 'drizzle-kit';

// Local .env for development; in CI/production the variable comes from the environment.
try {
  process.loadEnvFile('.env');
} catch {
  /* no .env file */
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL! },
});

// pg client settings for the scripts, with the same TLS rule as src/db/connection.ts:
// TLS is always verified, except `sslmode=disable` towards a private host (PostgreSQL on the same server).
export function pgClientConfig(databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) throw new Error('DATABASE_URL is not set');
  const url = new URL(databaseUrl);
  const plaintext = url.searchParams.get('sslmode') === 'disable';
  const host = url.hostname;
  const isPrivate =
    host === 'localhost' || /^[a-z0-9-]+$/i.test(host) || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  if (plaintext && !isPrivate) throw new Error('sslmode=disable is only allowed for a private database host');
  url.searchParams.delete('sslmode');
  url.searchParams.delete('channel_binding');
  return { connectionString: url.toString(), ssl: plaintext ? false : { rejectUnauthorized: true } };
}

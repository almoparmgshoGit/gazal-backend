import type pg from 'pg';

/**
 * Connection settings shared by the pool and the realtime LISTEN connection.
 * TLS is always verified (`rejectUnauthorized`), whatever the URL's sslmode
 * says. Queries are parameterized by Drizzle; a statement timeout (pool) caps
 * any runaway query so one request can't hold a connection forever.
 */
export function connectionConfig(databaseUrl: string): pg.ClientConfig {
  const url = new URL(databaseUrl);
  const channelBinding = url.searchParams.get('channel_binding') === 'require';
  const plaintext = url.searchParams.get('sslmode') === 'disable';
  if (plaintext && !isPrivateHost(url.hostname)) {
    throw new Error('DATABASE_URL: sslmode=disable is only allowed for a private host (localhost, a private IP or a single-label hostname)');
  }
  // Our own TLS settings below replace the URL's; pg would otherwise let the URL override them.
  url.searchParams.delete('sslmode');
  url.searchParams.delete('channel_binding');
  return {
    connectionString: url.toString(),
    // Plain TCP only inside a private network (e.g. PostgreSQL on the same server, never published).
    ssl: plaintext ? false : { rejectUnauthorized: true },
    enableChannelBinding: channelBinding,
    connectionTimeoutMillis: 10_000,
  };
}

/** A host that can't be reached over the internet: localhost, a single-label hostname, or an RFC 1918 / loopback IP. */
export function isPrivateHost(hostname: string): boolean {
  if (hostname === 'localhost' || /^[a-z0-9-]+$/i.test(hostname)) return true;
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname) || hostname === '[::1]';
}

import { connectionConfig, isPrivateHost } from './connection.js';

describe('connectionConfig', () => {
  it('always verifies TLS, whatever the URL says', () => {
    const cfg = connectionConfig('postgresql://u:p@ep-x.neon.tech/db?sslmode=require&channel_binding=require');
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });
    expect(cfg.enableChannelBinding).toBe(true);
    expect(cfg.connectionString).not.toContain('sslmode');
  });

  it('allows plain TCP only to a private host', () => {
    expect(connectionConfig('postgresql://u:p@db:5432/gazal?sslmode=disable').ssl).toBe(false);
    expect(connectionConfig('postgresql://u:p@10.0.0.5/gazal?sslmode=disable').ssl).toBe(false);
    expect(() => connectionConfig('postgresql://u:p@db.example.com/gazal?sslmode=disable')).toThrow(/private host/);
    expect(() => connectionConfig('postgresql://u:p@203.0.113.10/gazal?sslmode=disable')).toThrow(/private host/);
  });

  it('classifies hosts', () => {
    for (const h of ['db', 'localhost', '127.0.0.1', '192.168.1.2', '172.20.0.3']) expect(isPrivateHost(h)).toBe(true);
    for (const h of ['ep-x.neon.tech', '8.8.8.8', '172.32.0.1', '172.15.0.1']) expect(isPrivateHost(h)).toBe(false);
  });
});

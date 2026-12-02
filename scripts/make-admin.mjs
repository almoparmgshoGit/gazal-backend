// Grants (or revokes) the owner/admin role for an existing, registered user.
// There is deliberately no API for this: admin rights are given from the server only.
//
//   npm run admin:grant -- 0551234567
//   npm run admin:grant -- 0551234567 --revoke
import pg from 'pg';

const [rawPhone, flag] = process.argv.slice(2);
const digits = (rawPhone ?? '').replace(/[\s-]/g, '');
const m = /^(?:\+966|00966|966|0)?(5\d{8})$/.exec(digits);
if (!m) {
  console.error('Usage: npm run admin:grant -- <saudi mobile number> [--revoke]');
  process.exit(1);
}
const phone = `+966${m[1]}`;
const makeAdmin = flag !== '--revoke';

const url = new URL(process.env.DATABASE_URL);
url.searchParams.delete('sslmode');
url.searchParams.delete('channel_binding');
const client = new pg.Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: true } });
await client.connect();
try {
  const { rows } = await client.query(`UPDATE users SET is_admin = $1,
       admin_role_id = CASE WHEN $1 THEN (SELECT id FROM admin_roles WHERE is_owner) END,
       staff_since = CASE WHEN $1 THEN coalesce(staff_since, now()) END
     WHERE phone = $2 RETURNING id, username`, [makeAdmin, phone]);
  if (rows.length === 0) {
    console.error(`No user registered with ${phone}. Register in the app first.`);
    process.exitCode = 1;
  } else {
    await client.query(
      `INSERT INTO audit_logs (action, entity_type, entity_id, metadata) VALUES ($1, 'user', $2, $3)`,
      [makeAdmin ? 'cli.admin_granted' : 'cli.admin_revoked', rows[0].id, JSON.stringify({ via: 'scripts/make-admin.mjs' })],
    );
    console.log(`${makeAdmin ? 'Granted' : 'Revoked'} admin for ${rows[0].username} (${phone}).`);
  }
} finally {
  await client.end();
}

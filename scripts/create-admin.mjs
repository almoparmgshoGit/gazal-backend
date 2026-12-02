// Creates (or resets the password of) a dashboard owner (the owner role: every permission). Admin rights are given from the server only.
//
//   npm run admin:create -- <username> <saudi mobile>
//
// The password is asked interactively (not echoed, not taken as an argument, so it never lands in shell history).
import 'reflect-metadata';
import { createInterface } from 'node:readline';
import { PasswordHasher } from '@nestjs/authentication';
import pg from 'pg';

const [username, rawPhone] = process.argv.slice(2);
const m = /^(?:\+966|00966|966|0)?(5\d{8})$/.exec((rawPhone ?? '').replace(/[\s-]/g, ''));
if (!username || !/^[a-z0-9_.]{3,30}$/.test(username) || !m) {
  console.error('Usage: npm run admin:create -- <username: a-z 0-9 _ .> <saudi mobile e.g. 0551234567>');
  process.exit(1);
}
const phone = `+966${m[1]}`;

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.includes(question)) rl.output.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const password = await askHidden('Admin password (min 12 characters, letters and numbers): ');
if (password.length < 12 || password.length > 128 || !/\p{L}/u.test(password) || !/\p{N}/u.test(password)) {
  console.error('Password must be 12-128 characters with letters and numbers.');
  process.exit(1);
}
if ((await askHidden('Repeat password: ')) !== password) {
  console.error('Passwords do not match.');
  process.exit(1);
}

const passwordHash = await new PasswordHasher().hash(password);
const url = new URL(process.env.DATABASE_URL);
url.searchParams.delete('sslmode');
url.searchParams.delete('channel_binding');
const client = new pg.Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: true } });
await client.connect();
try {
  const { rows } = await client.query(
    `INSERT INTO users (phone, username, password_hash, name, is_admin, password_changed_at, admin_role_id, staff_since)
     VALUES ($1, $2, $3, $2, true, now(), (SELECT id FROM admin_roles WHERE is_owner), now())
     ON CONFLICT (phone) DO UPDATE SET username = EXCLUDED.username, password_hash = EXCLUDED.password_hash,
       is_admin = true, admin_role_id = (SELECT id FROM admin_roles WHERE is_owner), staff_since = coalesce(users.staff_since, now()), password_changed_at = now(), failed_login_count = 0, locked_until = NULL
     RETURNING id, (xmax = 0) AS created`,
    [phone, username],
  );
  await client.query(`INSERT INTO audit_logs (action, entity_type, entity_id, metadata) VALUES ($1, 'user', $2, $3)`, [
    'cli.admin_created',
    rows[0].id,
    JSON.stringify({ via: 'scripts/create-admin.mjs', created: rows[0].created }),
  ]);
  console.log(`${rows[0].created ? 'Created' : 'Updated'} admin "${username}" (${phone}). Sign in to the dashboard with the username.`);
} catch (error) {
  if (error.code === '23505') console.error('That username is taken by another account.');
  else console.error('Failed:', error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}

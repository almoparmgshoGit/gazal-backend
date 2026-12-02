// End-to-end + security smoke test against a LOCAL development server.
//
// It creates test users, a provider, bookings and payments, and grants admin
// to a test account directly in the database. Never point it at production.
//
// Usage:
//   1) TRUST_PROXY=1 npm start > server.log 2>&1      (TRUST_PROXY=1 lets the test simulate many client IPs)
//   2) npm run smoke -- server.log                       (reads dev SMS codes from the server log)
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to run the smoke test with NODE_ENV=production');
  process.exit(1);
}
if (!process.argv[2]) {
  console.error('Usage: npm run smoke -- <path to the dev server log>');
  process.exit(1);
}

const BASE = 'http://localhost:3000';
const API = `${BASE}/api/v1`;
const LOG = process.argv[2];
const results = [];
const check = (name, cond, extra = '') => {
  results.push([cond ? 'PASS' : 'FAIL', name, extra]);
  if (!cond) console.log('FAIL', name, extra);
};

let ipSeq = 1;
async function call(method, path, { token, body, headers = {}, raw, ip } = {}) {
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    method,
    headers: {
      ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': ip ?? `10.0.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`,
      ...headers,
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}

const rnd = () => String(Math.floor(10_000_000 + Math.random() * 89_999_999));
const lastCode = (phone) => {
  const log = readFileSync(LOG, 'utf8');
  const re = new RegExp(`dev SMS to \\${phone}\\] .*?(\\d{4})`, 'g');
  let m, code = null;
  while ((m = re.exec(log))) code = m[1];
  return code;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function registerUser(username, password) {
  const phone = `+9665${rnd()}`;
  let r = await call('POST', '/auth/otp/request', { body: { phone: phone.replace('+966', '0'), purpose: 'register' } });
  check(`otp request ${username}`, r.status === 202, JSON.stringify(r.json));
  await sleep(300);
  const code = lastCode(phone);
  r = await call('POST', '/auth/otp/verify', { body: { phone, purpose: 'register', code } });
  check(`otp verify ${username}`, r.status === 200 && r.json.verificationToken, JSON.stringify(r.json));
  const ticket = r.json.verificationToken;
  r = await call('POST', '/auth/register', { body: { verificationToken: ticket, username, password, name: `مستخدم ${username}`, city: 'الرياض' } });
  check(`register ${username}`, r.status === 201 && r.json.accessToken, JSON.stringify(r.json));
  // replaying the same ticket must fail
  const replay = await call('POST', '/auth/register', { body: { verificationToken: ticket, username: username + 'x', password, name: 'x y', city: 'الرياض' } });
  check('verification ticket is single-use', replay.status === 401, String(replay.status));
  return { phone, tokens: r.json };
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

// ── Security headers & HTTP hardening
let r = await call('GET', `${BASE}/health`);
check('health', r.status === 200);
check('helmet CSP', (r.headers.get('content-security-policy') ?? '').includes("default-src 'none'"));
check('HSTS', !!r.headers.get('strict-transport-security'));
check('nosniff', r.headers.get('x-content-type-options') === 'nosniff');
check('no x-powered-by', !r.headers.get('x-powered-by'));
check('no-store', r.headers.get('cache-control') === 'no-store');
check('frame deny', r.headers.get('x-frame-options') === 'DENY');
r = await call('POST', '/auth/login', { raw: 'identifier=a&password=b', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
check('non-JSON body → 415', r.status === 415, String(r.status));
r = await call('POST', '/auth/login', { raw: '{"identifier":', headers: { 'content-type': 'application/json' } });
check('malformed JSON → 400 without internals', r.status === 400 && !JSON.stringify(r.json).includes('at '), JSON.stringify(r.json));
r = await call('POST', '/auth/login', { raw: JSON.stringify({ identifier: 'a'.repeat(70_000), password: 'x' }), headers: { 'content-type': 'application/json' } });
check('oversized body → 413', r.status === 413, String(r.status));
r = await call('PURGE', '/categories');
check('unknown HTTP method refused', r.status === 405 || r.status === 404, String(r.status));
r = await call('GET', '/bookings');
check('no token → 401', r.status === 401);
r = await call('GET', '/categories');
check('public catalog', r.status === 200 && r.json.length === 5);
r = await call('GET', '/providers?sort=rating;DROP TABLE users');
check('sort injection rejected', r.status === 400, String(r.status));
r = await call('GET', `/providers?q=${encodeURIComponent("%' OR 1=1 --")}`);
check('search with SQL metachars is just text', r.status === 200 && Array.isArray(r.json.items));
r = await call('GET', '/providers?category=photographers&category=corners');
check('parameter pollution rejected', r.status === 400, String(r.status));
r = await call('GET', '/providers/../../etc/passwd');
check('path traversal-ish id → 404', r.status === 404, String(r.status));

// ── Accounts
const pw = 'Gazal-Strong-2026';
const customer = await registerUser(`cust${rnd().slice(0, 5)}`, pw);
const providerUser = await registerUser(`prov${rnd().slice(0, 5)}`, pw);
const stranger = await registerUser(`strg${rnd().slice(0, 5)}`, pw);
const adminUser = await registerUser(`adm${rnd().slice(0, 5)}`, pw);

r = await call('POST', '/auth/register', { body: { verificationToken: 'x'.repeat(30), username: 'weakpw', password: '12345678', name: 'aa bb', city: 'الرياض' } });
check('weak password rejected', r.status === 400, JSON.stringify(r.json));

// Enumeration: unknown user and wrong password answer identically
const a = await call('POST', '/auth/login', { body: { identifier: 'no_such_user_zz', password: 'whatever1' } });
const b = await call('POST', '/auth/login', { body: { identifier: customer.phone, password: 'wrong-pass-1' } });
check('login: unknown vs wrong password identical', a.status === 401 && b.status === 401 && a.json.message === b.json.message, `${a.json.message} | ${b.json.message}`);
r = await call('POST', '/auth/otp/request', { body: { phone: `+9665${rnd()}`, purpose: 'reset_password' } });
const r2 = await call('POST', '/auth/otp/request', { body: { phone: stranger.phone, purpose: 'reset_password' } });
// `devCode` is dev-only (NODE_ENV !== production and the console SMS sender, which production refuses to boot with),
// so it is ignored here; every other field must match.
const noDev = ({ devCode, ...rest }) => rest;
check('otp request: unknown vs known phone identical', r.status === 202 && r2.status === 202 && JSON.stringify(noDev(r.json)) === JSON.stringify(noDev(r2.json)), `${r.status} ${JSON.stringify(r.json)} | ${r2.status} ${JSON.stringify(r2.json)}`);
r = await call('POST', '/auth/otp/request', { body: { phone: stranger.phone, purpose: 'reset_password' } });
check('otp resend cooldown', r.status === 429, String(r.status));
// OTP brute force: 5 wrong guesses lock the code
for (let i = 0; i < 5; i++) await call('POST', '/auth/otp/verify', { body: { phone: stranger.phone, purpose: 'reset_password', code: String(100000 + i) } });
await sleep(300);
const realCode = lastCode(stranger.phone);
r = await call('POST', '/auth/otp/verify', { body: { phone: stranger.phone, purpose: 'reset_password', code: realCode } });
check('otp locked after 5 wrong guesses (even the right code fails)', r.status === 401, String(r.status));

const limited = [];
for (let i = 0; i < 7; i++) limited.push((await call('POST', '/auth/login', { body: { identifier: 'nobody_x', password: 'nope-1234' }, ip: '203.0.113.9' })).status);
check('login throttled per client (5/min)', limited.slice(0, 5).every((s) => s === 401) && limited[5] === 429 && limited[6] === 429, limited.join());
let r3 = await call('POST', '/auth/login', { body: { identifier: customer.phone.replace('+966', '0'), password: pw } });
check('login by local phone format', r3.status === 200 && r3.json.refreshToken);

// Refresh rotation and reuse detection
const rt1 = customer.tokens.refreshToken;
r = await call('POST', '/auth/refresh', { body: { refreshToken: rt1 } });
check('refresh rotates', r.status === 200 && r.json.refreshToken !== rt1);
const rt2 = r.json.refreshToken;
// Within the 60 s grace window a second use is a client retry (app reloaded mid-refresh), not theft.
r = await call('POST', '/auth/refresh', { body: { refreshToken: rt1 } });
check('refresh retry within grace window → 200', r.status === 200 && r.json.refreshToken);
// Past the window it is theft: push the first use back, then reuse.
await db.query(`update refresh_tokens set used_at = now() - interval '2 minutes' where id = any($1)`, [
  [createHash('sha256').update(rt1).digest('hex'), createHash('sha256').update(rt1).digest('base64url')],
]);
r = await call('POST', '/auth/refresh', { body: { refreshToken: rt1 } });
check('reused refresh token after grace → 401', r.status === 401);
r = await call('POST', '/auth/refresh', { body: { refreshToken: rt2 } });
check('reuse revokes the whole family', r.status === 401);

// JWT attacks
const cTok = r3.json.accessToken;
const [h, p] = cTok.split('.');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const header = JSON.parse(Buffer.from(h, 'base64url'));
const payload = JSON.parse(Buffer.from(p, 'base64url'));
r = await call('GET', '/me', { token: `${b64({ ...header, alg: 'none' })}.${p}.` });
check('alg=none rejected', r.status === 401);
r = await call('GET', '/me', { token: `${h}.${b64({ ...payload, sub: '00000000-0000-4000-8000-000000000000' })}.${cTok.split('.')[2]}` });
check('tampered claims rejected', r.status === 401);
r = await call('GET', '/me', { token: `${b64({ ...header, typ: 'JWT' })}.${p}.${cTok.split('.')[2]}` });
check('wrong typ / re-signed header rejected', r.status === 401);
check('token has iss/aud/typ', payload.iss === 'gazal-api' && payload.aud === 'gazal-app' && header.typ === 'at+jwt' && header.alg === 'HS256', JSON.stringify({ header, payload }));

r = await call('GET', '/me', { token: cTok });
check('GET /me', r.status === 200 && r.json.availableModes.includes('customer'));
const customerId = r.json.id;
r = await call('PATCH', '/me', { token: cTok, body: { isAdmin: true } });
check('mass assignment isAdmin → 400', r.status === 400, JSON.stringify(r.json));
r = await call('PATCH', '/me', { token: cTok, body: { name: 'نورة\r\nInjected: header', city: 'الرياض' } });
check('CRLF stripped from text', r.status === 200 && !r.json.name.includes('\n'), JSON.stringify(r.json.name));
r = await call('PATCH', '/me', { token: cTok, raw: '{"__proto__":{"isAdmin":true},"city":"جدة"}', headers: { 'content-type': 'application/json' } });
check('__proto__ key dropped', r.status === 200 && r.json.isAdmin === false && r.json.city === 'جدة', JSON.stringify(r.json));

// ── Provider onboarding
const pLogin = await call('POST', '/auth/login', { body: { identifier: providerUser.phone, password: pw } });
const pTok = pLogin.json.accessToken;
const application = {
  category: 'qahwajis_men',
  entityType: 'freelance',
  legalName: 'فهد بن عبدالله القحطاني',
  nationalId: '1087654321',
  displayName: 'أبو خالد للضيافة',
  city: 'الرياض',
  bankName: 'الراجحي',
  accountHolderName: 'فهد عبدالله القحطاني',
  iban: 'SA03 8000 0000 6080 1016 7519',
  pricingModel: 'staff_capacity',
  staffPricing: { qahwajiCapacity: 5, qahwajiUnitPrice: 450, sabbabCapacity: 30, sabbabUnitPrice: 150 },
  addOns: [{ name: 'تمر فاخر', quantityLabel: '٣ كجم', price: 120 }],
};
r = await call('POST', '/provider/application', { token: pTok, body: { ...application, iban: 'SA0380000000608010167518' } });
check('bad IBAN checksum rejected', r.status === 400, JSON.stringify(r.json));
r = await call('POST', '/provider/application', { token: pTok, body: { ...application, status: 'approved' } });
check('self-approval via body rejected', r.status === 400);
r = await call('POST', '/provider/application', { token: pTok, body: application });
check('application submitted (pending)', r.status === 201 && r.json.status === 'pending', JSON.stringify(r.json));
const providerId = r.json.id;
const enc = await db.query('select iban_enc, national_id_enc from providers where id=$1', [providerId]);
check('IBAN & national ID encrypted at rest', !enc.rows[0].iban_enc.includes('SA03') && !enc.rows[0].national_id_enc.includes('1087'));
r = await call('GET', '/provider', { token: pTok });
check('provider sees masked IBAN only', r.status === 200 && !JSON.stringify(r.json).includes('6080 1016') && r.json.bank.ibanMasked.endsWith('7519'));

// Bank change: verified by an SMS code sent to the account's own phone (works with or without a password).
const newBank = { bankName: 'الأهلي', accountHolderName: 'فهد عبدالله القحطاني', iban: 'SA4420000001234567891234' };
r = await call('PUT', '/provider/bank', { token: pTok, body: { ...newBank, currentPassword: pw } });
check('bank change: password alone no longer accepted', r.status === 400, String(r.status));
r = await call('POST', '/provider/bank/otp', { token: pTok, body: { phone: '+966500000000' } });
check('bank otp: request cannot choose the phone', r.status === 400, String(r.status));
r = await call('POST', '/provider/bank/otp', { token: pTok });
check('bank otp sent to own phone, code not in response', r.status === 200 && !('devCode' in r.json) && !('code' in r.json), JSON.stringify(r.json));
await sleep(300);
const bankCode = lastCode(providerUser.phone);
r = await call('PUT', '/provider/bank', { token: pTok, body: { ...newBank, otpCode: bankCode === '000000' ? '111111' : '000000' } });
check('bank change: wrong code → 400 (not 401)', r.status === 400, String(r.status));
r = await call('PUT', '/provider/bank', { token: cTok, body: { ...newBank, otpCode: bankCode } });
check("bank change: another user can't use this code", r.status === 404 || r.status === 400, String(r.status));
r = await call('PUT', '/provider/bank', { token: pTok, body: { ...newBank, otpCode: bankCode } });
check('bank change with the right code', r.status === 200 && r.json.ibanMasked.endsWith('1234'), JSON.stringify(r.json));
r = await call('PUT', '/provider/bank', { token: pTok, body: { ...newBank, iban: 'SA0380000000608010167519', otpCode: bankCode } });
check('bank change: code cannot be reused', r.status === 400 && /expired|request a new/i.test(JSON.stringify(r.json)), JSON.stringify(r.json));
r = await call('GET', '/provider', { token: pTok });
check('reused code changed nothing', r.json.bank.ibanMasked.endsWith('1234'), r.json.bank.ibanMasked);
r = await call('POST', '/auth/otp/verify', { body: { phone: providerUser.phone, purpose: 'login', code: bankCode } });
check('bank code is useless for sign-in', r.status === 401 || r.status === 400, String(r.status));

r = await call('GET', `/providers/${providerId}`);
check('pending provider not public', r.status === 404);

// Admin
r = await call('GET', '/admin/providers', { token: cTok });
check('non-admin → 403 on admin route', r.status === 403, String(r.status));
// Same grant as scripts/make-admin.mjs: an admin needs a staff role (users_staff_role_ck); the owner role has every permission.
await db.query('update users set is_admin=true, admin_role_id=(select id from admin_roles where is_owner) where phone=$1', [adminUser.phone]);
const adminTok = (await call('POST', '/auth/login', { body: { identifier: adminUser.phone, password: pw } })).json.accessToken;
r = await call('GET', '/admin/providers?status=pending', { token: adminTok });
check('admin lists pending', r.status === 200 && r.json.items.some((x) => x.id === providerId));
r = await call('GET', `/admin/providers/${providerId}`, { token: adminTok });
// Admins see the IBAN masked only (last 4): payouts go to the stored account, nobody needs to read it back.
// The bank was changed to the account ending 1234 above.
check('admin sees masked IBAN only', r.status === 200 && !JSON.stringify(r.json).includes('20000001234567') && JSON.stringify(r.json).includes('1234'), JSON.stringify(r.json.bank ?? r.json.iban));
r = await call('POST', `/admin/providers/${providerId}/approve`, { token: adminTok });
check('admin approves', r.status === 200 && r.json.status === 'approved');
r = await call('PATCH', '/admin/config', { token: adminTok, body: { commissionRatePercent: 99 } });
check('admin config bounded', r.status === 400);
r = await call('POST', '/admin/discounts', { token: adminTok, body: { code: `T${rnd()}`, kind: 'fixed', amount: 50, maxUses: 1 } });
const code = r.json.code;
check('discount created', r.status === 201, JSON.stringify(r.json));

// ── Booking
r = await call('GET', `/providers/${providerId}`);
check('approved provider public, no PII', r.status === 200 && !JSON.stringify(r.json).match(/iban|nationalId|legalName|balance|owner/i), JSON.stringify(r.json).slice(0, 200));
const addOnId = r.json.addOns[0].id;
const tomorrow = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);
const bookingBody = {
  providerId,
  eventDate: tomorrow,
  startTime: '19:00',
  qahwajiCount: 1,
  sabbabCount: 4,
  guestCount: 50,
  gender: 'men',
  addOnIds: [addOnId],
  venueName: 'قاعة الأصالة',
  districtName: 'حي الياسمين',
  discountCode: code,
};
r = await call('POST', '/bookings', { token: cTok, body: { ...bookingBody, totalAmount: 1 } });
check('client-sent price rejected', r.status === 400);
r = await call('POST', '/bookings', { token: cTok, body: { ...bookingBody, qahwajiCount: -1 } });
check('negative quantity rejected', r.status === 400);
r = await call('POST', '/bookings', { token: cTok, body: { ...bookingBody, qahwajiCount: 99 } });
check('over capacity rejected', r.status === 400);
r = await call('POST', '/bookings', { token: pTok, body: bookingBody });
check('provider cannot book self', r.status === 400, JSON.stringify(r.json));
r = await call('POST', '/bookings/quote', { token: cTok, body: bookingBody });
// 450 + 4*150 + 120 = 1170 ; fee 90 ; discount 50 ; taxable 1210 ; vat 181.5→ 181.50 ; total 1391.50
check('server-side quote', r.status === 200 && r.json.subtotal === 1170 && r.json.totalAmount === 1391.5, JSON.stringify(r.json));
const idem = `idem_${rnd()}${rnd()}`;
const [c1, c2] = await Promise.all([
  call('POST', '/bookings', { token: cTok, body: bookingBody, headers: { 'idempotency-key': idem } }),
  call('POST', '/bookings', { token: cTok, body: bookingBody, headers: { 'idempotency-key': idem } }),
]);
const winner = c1.status === 201 ? c1 : c2;
const other = winner === c1 ? c2 : c1;
check('parallel same idempotency key → one booking', winner.status === 201 && (other.json.id === winner.json.id || other.status === 409), `${c1.status} ${c2.status}`);
const retry = await call('POST', '/bookings', { token: cTok, body: bookingBody, headers: { 'idempotency-key': idem } });
check('retry with same key returns same booking', retry.json.id === winner.json.id, String(retry.status));
const { rows: [{ n }] } = await db.query('select count(*)::int n from bookings where idempotency_key=$1', [idem]);
check('exactly one row for the key', n === 1, String(n));
const bookingId = winner.json.id;
check('customer view hides commission', winner.json.pricing.platformCommission === undefined && winner.json.pricing.totalAmount === 1391.5);
const used = await db.query('select used_count from discount_codes where code=$1', [code]);
check('discount reserved once', used.rows[0].used_count === 1);

const sTok = (await call('POST', '/auth/login', { body: { identifier: stranger.phone, password: pw } })).json.accessToken;
r = await call('GET', `/bookings/${bookingId}`, { token: sTok });
check('IDOR: stranger gets 404', r.status === 404);
r = await call('POST', `/bookings/${bookingId}/accept`, { token: sTok });
check('BFLA: stranger cannot accept', r.status === 403 || r.status === 404, String(r.status));
r = await call('POST', `/bookings/${bookingId}/accept`, { token: cTok });
check('customer cannot accept own request', r.status === 403 || r.status === 404, String(r.status));
r = await call('GET', `/bookings/${bookingId}/messages`, { token: sTok });
check('IDOR: stranger cannot read chat', r.status === 404);

r = await call('GET', `/bookings/${bookingId}`, { token: pTok });
check('provider view: first name, no phone, has net payout', r.status === 200 && !JSON.stringify(r.json).includes(customer.phone) && r.json.pricing.providerNetPayout === 1053, JSON.stringify(r.json.pricing));

r = await call('POST', `/bookings/${bookingId}/messages`, { token: cTok, body: { text: 'hi' } });
check('chat closed while pending', r.status === 409);
const [acc1, acc2] = await Promise.all([
  call('POST', `/bookings/${bookingId}/accept`, { token: pTok }),
  call('POST', `/bookings/${bookingId}/accept`, { token: pTok }),
]);
check('double accept race: exactly one wins', [acc1.status, acc2.status].sort().join() === '200,409', `${acc1.status},${acc2.status}`);

r = await call('POST', `/bookings/${bookingId}/messages`, { token: cTok, body: { text: 'كلمني على ٠٥٥ ١٢٣ ٤٥٦٧ أو 0551234567' } });
check('phone masked in chat', r.status === 201 && r.json.type === 'masked_phone' && !/\d{7}/.test(r.json.text) && !r.json.text.includes('٤٥٦٧'), JSON.stringify(r.json));

r = await call('POST', `/bookings/${bookingId}/payments`, { token: cTok, body: { method: 'mada', amount: 1 } });
check('client cannot send payment amount', r.status === 400);
r = await call('POST', `/bookings/${bookingId}/payments`, { token: cTok, body: { method: 'mada' } });
check('payment requires Idempotency-Key', r.status === 400);
r = await call('POST', `/bookings/${bookingId}/payments`, { token: cTok, body: { method: 'mada' }, headers: { 'idempotency-key': `pay_${rnd()}${rnd()}` } });
check('payment initiated with server amount', r.status === 201 && r.json.amount === 1391.5, JSON.stringify(r.json));
const paymentId = r.json.id;

// Forged webhook
const forged = JSON.stringify({ id: 'evt_forged_123', type: 'payment.succeeded', data: { gatewayRef: 'mock_x'.padEnd(20, 'x'), amount: 1, currency: 'SAR' } });
r = await call('POST', '/payments/webhook', { raw: forged, headers: { 'content-type': 'application/json', 'x-gazal-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` } });
check('forged webhook → 401', r.status === 401);
r = await call('POST', `/payments/${paymentId}/mock-confirm`, { token: sTok });
check('stranger cannot confirm payment', r.status === 404);
r = await call('POST', `/payments/${paymentId}/mock-confirm`, { token: cTok });
check('signed webhook path confirms', r.status === 200, JSON.stringify(r.json));
r = await call('GET', `/bookings/${bookingId}`, { token: cTok });
check('booking paid', r.json.status === 'paid', r.json.status);
const bal = await db.query('select pending_balance from providers where id=$1', [providerId]);
check('provider pending credited once', bal.rows[0].pending_balance === 105300, String(bal.rows[0].pending_balance));
r = await call('POST', `/payments/${paymentId}/mock-confirm`, { token: cTok });
const bal2 = await db.query('select pending_balance from providers where id=$1', [providerId]);
check('second payment event does not double-credit', bal2.rows[0].pending_balance === 105300);

r = await call('POST', `/bookings/${bookingId}/status`, { token: pTok, body: { status: 'completed' } });
check('cannot skip workflow steps', r.status === 409);
r = await call('POST', `/bookings/${bookingId}/status`, { token: pTok, body: { status: 'onTheWay' } });
check('cannot start before event day', r.status === 409);
r = await call('POST', `/bookings/${bookingId}/rating`, { token: cTok, body: { rating: 5 } });
check('cannot rate before completion', r.status === 409);
r = await call('POST', '/provider/payouts', { token: pTok });
check('payout refused with no available balance', r.status === 400);

// Admin suspends the stranger → their token stops at once
r = await call('POST', `/admin/users/${(await call('GET', '/me', { token: sTok })).json.id}/suspend`, { token: adminTok, body: {} });
check('admin suspends user', r.status === 200);
r = await call('GET', '/me', { token: sTok });
check('suspended user access token rejected immediately', r.status === 401);

// Uploads
const fd = new FormData();
fd.append('purpose', 'avatar');
fd.append('file', new Blob(['<svg onload=alert(1)>'], { type: 'image/png' }), 'x.png');
r = await fetch(`${API}/files`, { method: 'POST', headers: { authorization: `Bearer ${cTok}`, 'x-forwarded-for': '10.9.9.9' }, body: fd });
check('SVG disguised as PNG rejected', r.status === 415, String(r.status));
const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const fd2 = new FormData();
fd2.append('purpose', 'provider_document');
fd2.append('file', new Blob([png], { type: 'image/png' }), '../../etc/passwd');
r = await fetch(`${API}/files`, { method: 'POST', headers: { authorization: `Bearer ${cTok}`, 'x-forwarded-for': '10.9.9.9' }, body: fd2 });
const file = await r.json();
check('real PNG accepted, name ignored', r.status === 201 && file.mimeType === 'image/png', JSON.stringify(file));
r = await call('GET', `/files/${file.id}`, { token: pTok });
check('private document hidden from others', r.status === 404);
r = await call('GET', `/files/${file.id}`, { token: cTok });
check('owner can read own document', r.status === 200 && r.headers.get('content-security-policy')?.includes('sandbox'));

r = await call('GET', `/admin/audit-logs?limit=5`, { token: adminTok });
check('audit log populated', r.status === 200 && r.json.items.length > 0);

// Logout
r = await call('POST', '/auth/logout', { body: { refreshToken: r3.json.refreshToken } });
check('logout', r.status === 204);
r = await call('POST', '/auth/refresh', { body: { refreshToken: r3.json.refreshToken } });
check('refresh after logout → 401', r.status === 401);

await db.end();
const failed = results.filter((x) => x[0] === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

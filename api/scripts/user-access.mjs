import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { pool } from '../dbPool.js';

function parseOptions(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const key = item.slice(2);
    parsed[key] = argv[index + 1] && !argv[index + 1].startsWith('--')
      ? argv[++index]
      : true;
  }
  return parsed;
}

const args = parseOptions(process.argv.slice(2));
const tenantKey = String(args.tenant || '').trim().toLowerCase();
const email = String(args.email || '').trim().toLowerCase();
const activate = args.activate === true;
const resetPassword = args['reset-password'] === true;
const password = String(process.env.SERVICEUP_RESET_PASSWORD || '');

if (!tenantKey || !email) {
  console.error('Usage: npm run user:access -- --tenant asas-research --email user@example.com [--activate] [--reset-password]');
  process.exit(1);
}

if (resetPassword && password.length < 12) {
  console.error('Set SERVICEUP_RESET_PASSWORD to a temporary password of at least 12 characters before using --reset-password.');
  process.exit(1);
}

const client = await pool.connect();
try {
  await client.query('BEGIN');
  const tenantResult = await client.query(
    `select id, slug, name, status
       from tenants
      where lower(slug) = $1 or id::text = $1
      limit 1`,
    [tenantKey],
  );
  const tenant = tenantResult.rows[0];
  if (!tenant) throw new Error(`Tenant “${tenantKey}” was not found.`);

  const userResult = await client.query(
    `select id, email, name, status
       from users
      where lower(email) = $1
      limit 1`,
    [email],
  );
  const user = userResult.rows[0];
  if (!user) throw new Error(`No ServiceUp identity exists for ${email}.`);

  let membershipResult = await client.query(
    `select role, status, created_at, updated_at
       from tenant_users
      where tenant_id = $1 and user_id = $2
      limit 1`,
    [tenant.id, user.id],
  );

  if (activate) {
    await client.query(`update users set status = 'ACTIVE', updated_at = now() where id = $1`, [user.id]);
    await client.query(
      `insert into tenant_users (tenant_id, user_id, role, status)
       values ($1, $2, 'EDITOR', 'active')
       on conflict (tenant_id, user_id)
       do update set status = 'active', updated_at = now()`,
      [tenant.id, user.id],
    );
    membershipResult = await client.query(
      `select role, status, created_at, updated_at
         from tenant_users
        where tenant_id = $1 and user_id = $2
        limit 1`,
      [tenant.id, user.id],
    );
  }

  if (resetPassword) {
    const passwordHash = await bcrypt.hash(password, 10);
    await client.query(
      `update users set password_hash = $1, updated_at = now() where id = $2`,
      [passwordHash, user.id],
    );
  }

  await client.query('COMMIT');
  console.log(JSON.stringify({
    tenant,
    user: { id: user.id, email: user.email, name: user.name, status: activate ? 'ACTIVE' : user.status },
    membership: membershipResult.rows[0] || null,
    actions: { activated: activate, passwordReset: resetPassword },
  }, null, 2));
} catch (error) {
  await client.query('ROLLBACK');
  console.error(`User access check failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}

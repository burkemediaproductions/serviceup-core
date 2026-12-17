import { canContent, requireContent, validStatus, needsPublish } from './lib/contentAccess.js';
import express from 'express';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { pool } from './dbPool.js';
import { supabaseAdmin } from './lib/supabaseAdmin.js';
import { scheduleSiteRebuild } from './lib/sitePublisher.js';
import {
  resolveTenant,
  tenantDatabaseSession,
} from './middleware/tenant.js';
import { IS_SHARED, publicDeploymentInfo } from './lib/deployment.js';
import strictAuth from './middleware/auth.js';

import usersRouter from './routes/users.js';
import taxonomiesRouter from './routes/taxonomies.js';
import rolesRouter from './routes/roles.js';
import permissionsRouter from './routes/permissions.js';
import settingsRouter from './routes/settings.js';
import dashboardRouter from './routes/dashboard.js';
import contentTypesRouter from './routes/contentTypes.js';
import entryViewsRouter from './routes/entryViews.js';
import entryCommentsRouter from './routes/entryComments.js';
import menusRouter from './routes/menus.js';
import listViewsRouter from './routes/listViews.js';
import relatedRecordsRouter from './routes/relatedRecords.js';

import gizmosRouter from './routes/gizmos.js';
import gadgetsRouter from './routes/gadgets.js';
import gizmoPacksRouter from './routes/gizmoPacks.js';
import publicSiteRouter from './routes/publicSite.js';
import integrationsRouter from './routes/integrations.js';
import pixelsRouter from './routes/pixels.js';
import profileRouter from './routes/profile.js';
import activitiesRouter from './routes/activities.js';
import platformRouter from './routes/platform.js';
import tenantTransferRouter from './routes/tenantTransfer.js';

import mountExtraRoutes from './extra-routes.js';
import { mountGizmoPacks } from './gizmos-loader.js';

import {
  normalizeEmail,
  normalizePhoneE164,
  normalizeUrl,
  normalizeAddress,
} from './lib/fieldUtils.js';

dotenv.config();

const JWT_SECRET = String(process.env.JWT_SECRET || '').trim();
const insecureJwtSecrets = new Set(['changeme', 'change-me', 'replace-me', 'secret']);
if (!JWT_SECRET || JWT_SECRET.length < 32 || insecureJwtSecrets.has(JWT_SECRET.toLowerCase())) {
  throw new Error('JWT_SECRET must be configured with at least 32 unpredictable characters.');
}

const app = express();

app.use(helmet({
  // ServiceUp serves JSON while dashboards and public sites live on their own
  // origins. Keep browser protections without blocking cross-origin assets.
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

/* ----------------------- CORS (credentialed) ----------------------- */
const ALLOW = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (ALLOW.length === 0) {
  ALLOW.push('http://localhost:5173', 'http://localhost:5174');
}

app.use(async (req, res, next) => {
  const origin = req.headers.origin;

  // In case any prior middleware set a wildcard, clear it first
  res.removeHeader('Access-Control-Allow-Origin');

  let allowed = !!(origin && ALLOW.includes(origin));
  if (!allowed && origin && IS_SHARED) {
    try {
      const hostname = new URL(origin).hostname.toLowerCase();
      const domain = await pool.query(
        `select 1 from tenant_domains
          where lower(domain) = $1 and is_active = true limit 1`,
        [hostname],
      );
      allowed = domain.rowCount > 0;
    } catch (error) {
      console.warn('[CORS] tenant-domain lookup failed', error?.message || error);
    }
  }
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-ServiceUp-Tenant',
    );
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET,POST,PATCH,PUT,DELETE,OPTIONS'
    );
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
  }

  if (process.env.NODE_ENV !== 'production') {
    console.log('[CORS]', {
      origin,
      allowed,
      sent: res.getHeader('Access-Control-Allow-Origin'),
    });
  }

  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Who-am-I helper to confirm allowlist at runtime
if (process.env.NODE_ENV !== 'production') {
  app.get('/__whoami', (req, res) => {
    res.json({
      ok: true,
      allowEnv: process.env.ALLOWED_ORIGINS || '',
      allowList: ALLOW,
      sawOrigin: req.headers.origin || null,
      willAllow: !!(req.headers.origin && ALLOW.includes(req.headers.origin)),
    });
  });
}

console.log('[BOOT] ServiceUp API starting…');
console.log('[ALLOWLIST]', ALLOW);

/* ----------------------- Crash surfacing --------------------------- */
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

/* ----------------------- Parsers & logging ------------------------- */
const jsonParser = express.json({ limit: "15mb" });

// IMPORTANT:
// Any /api/gizmos/<slug>/webhook route must receive RAW body (for signature verification).
// So we skip JSON parsing on ALL gizmo webhook URLs (scalable; not Stripe-specific).
app.use((req, res, next) => {
  const url = req.originalUrl || req.url || "";

  // generic convention: /api/gizmos/<any>/webhook
  if (/^\/api\/gizmos\/[^/]+\/webhook(\/|$)/.test(url)) {
    return next();
  }

  return jsonParser(req, res, next);
});


app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(
      '[HTTP]',
      req.method,
      req.path,
      '->',
      res.statusCode,
      Date.now() - start + 'ms'
    );
  });
  next();
});

app.locals.pool = pool;

pool.on('error', (err) => {
  console.error('[pg.pool error]', err);
});

// ---------------------------------------------------------------------------
// Title template helpers (server-side)
// ---------------------------------------------------------------------------

function getByPath(obj, path) {
  if (!path) return undefined;
  const parts = String(path)
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);

  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function asPrettyInline(value) {
  if (value == null) return '';
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return String(value);
  }

  if (Array.isArray(value)) {
    return value.map(asPrettyInline).filter(Boolean).join(', ');
  }

  if (typeof value === 'object') {
    // common name-field shapes
    const first = value.first || '';
    const last = value.last || '';
    const middle = value.middle || '';
    const title = value.title || '';
    const suffix = value.suffix || '';

    const looksLikeName =
      Object.prototype.hasOwnProperty.call(value, 'first') ||
      Object.prototype.hasOwnProperty.call(value, 'last') ||
      Object.prototype.hasOwnProperty.call(value, 'middle') ||
      Object.prototype.hasOwnProperty.call(value, 'title') ||
      Object.prototype.hasOwnProperty.call(value, 'suffix');

    if (looksLikeName) {
      const bits = [];
      if (title) bits.push(String(title));
      if (first) bits.push(String(first));
      if (middle) bits.push(String(middle));
      if (last) bits.push(String(last));
      let out = bits.join(' ').trim();
      if (suffix) out = `${out} ${suffix}`.trim();
      return out;
    }

    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  return String(value);
}

function deriveTitleFromTemplate(template, data) {
  const tpl = String(template || '');
  if (!tpl.trim()) return '';

  const out = tpl.replace(/\{([^}]+)\}/g, (_, tokenRaw) => {
    const token = String(tokenRaw || '').trim();
    if (!token) return '';
    const val = getByPath(data, token);
    return asPrettyInline(val);
  });

  return out.replace(/\s+/g, ' ').trim();
}

async function getEffectiveEditorCoreForType(db, contentTypeId, roleUpper) {
  const role = String(roleUpper || '').toUpperCase();
  try {
    const { rows } = await db.query(
      `SELECT config
         FROM entry_editor_views
        WHERE content_type_id = $1
        ORDER BY
          CASE WHEN (config->'default_roles')::jsonb ? $2 THEN 1 ELSE 0 END DESC,
          CASE WHEN is_default THEN 1 ELSE 0 END DESC,
          updated_at DESC NULLS LAST,
          created_at DESC NULLS LAST,
          id ASC
        LIMIT 1`,
      [contentTypeId, role]
    );

    const cfg =
      rows?.[0]?.config && typeof rows[0].config === 'object'
        ? rows[0].config
        : {};
    const core = cfg?.core && typeof cfg.core === 'object' ? cfg.core : {};
    return core;
  } catch (e) {
    console.warn('[getEffectiveEditorCoreForType] failed:', e?.message || e);
    return {};
  }
}

/* ----------------------- Helpers ----------------------------------- */
function listRoutes(appRef) {
  const table = [];
  const stack = appRef._router?.stack || [];
  stack.forEach((layer) => {
    if (layer.route && layer.route.path) {
      const methods = Object.keys(layer.route.methods)
        .map((m) => m.toUpperCase())
        .join(',');
      table.push({ path: layer.route.path, methods });
    } else if (layer.name === 'router' && layer.handle?.stack) {
      layer.handle.stack.forEach((r) => {
        if (r.route) {
          const methods = Object.keys(r.route.methods)
            .map((m) => m.toUpperCase())
            .join(',');
          table.push({ path: r.route.path, methods });
        }
      });
    }
  });
  return table;
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    String(value || '').trim()
  );
}

function normalizeEntryData(fieldDefs, dataIn) {
  try {
    const out = { ...(dataIn || {}) };

    for (const f of fieldDefs || []) {
      const snake = f.key;
      const camel = snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      if (out[camel] !== undefined && out[snake] === undefined) {
        out[snake] = out[camel];
        delete out[camel];
      }
    }

    for (const f of fieldDefs || []) {
      const k = f.key;
      const t = f.type;
      const v = out[k];
      switch (t) {
        case 'email':
          out[k] = normalizeEmail(v);
          break;
        case 'phone':
          out[k] = normalizePhoneE164(v, 'US');
          break;
        case 'url':
          out[k] = normalizeUrl(v);
          break;
        case 'address':
          out[k] = normalizeAddress(v);
          break;
        default:
          break;
      }
    }
    return out;
  } catch {
    return dataIn;
  }
}

/**
 * Option B: auto-expand relation_user fields.
 */
async function attachResolvedUsersToEntries(db, tenantId, typeId, entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  if (!typeId || !list.length) return entries;

  const { rows: userFieldRows } = await db.query(
    `
      SELECT field_key, type, config
      FROM content_fields
      WHERE content_type_id = $1
        AND type = 'relation_user'
    `,
    [typeId]
  );

  if (!userFieldRows.length) return entries;

  const userFields = {};
  for (const f of userFieldRows) {
    const cfg = f.config && typeof f.config === 'object' ? f.config : {};
    userFields[f.field_key] = {
      multiple: !!cfg.multiple,
      display: cfg.display || 'name_email',
      roleFilter: cfg.roleFilter || '',
      onlyActive: cfg.onlyActive === undefined ? true : !!cfg.onlyActive,
    };
  }

  const idsSet = new Set();
  for (const entry of list) {
    const data = entry?.data && typeof entry.data === 'object' ? entry.data : {};
    for (const fieldKey of Object.keys(userFields)) {
      const v = data[fieldKey];
      if (Array.isArray(v)) {
        for (const maybeId of v) {
          if (isUuid(maybeId)) idsSet.add(String(maybeId));
        }
      } else {
        if (isUuid(v)) idsSet.add(String(v));
      }
    }
  }

  const ids = Array.from(idsSet);
  if (!ids.length) {
    for (const entry of list) {
      entry._resolved = entry._resolved || {};
      entry._resolved.userFields = userFields;
      entry._resolved.usersById = entry._resolved.usersById || {};
    }
    return entries;
  }

  const { rows: users } = await db.query(
    `
      SELECT u.id, u.email, u.name, tu.role, tu.status
      FROM public.users u
      JOIN public.tenant_users tu ON tu.user_id = u.id
      WHERE tu.tenant_id = $1
        AND u.id = ANY($2::uuid[])
    `,
    [tenantId, ids]
  );

  const usersById = {};
  for (const u of users) usersById[u.id] = u;

  for (const entry of list) {
    entry._resolved = entry._resolved || {};
    entry._resolved.userFields = userFields;
    entry._resolved.usersById = usersById;
  }

  return entries;
}

/* ----------------------- Debug endpoints --------------------------- */
app.get('/__ping', (_req, res) => res.json({ ok: true, build: Date.now() }));
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, ...publicDeploymentInfo() });
});
if (process.env.NODE_ENV !== 'production') {
  app.get('/__routes', (_req, res) => res.json({ routes: listRoutes(app) }));
  app.get('/__gizmo_public', (_req, res) => {
    res.json({
      gizmoPublicPrefixes: app.locals?.gizmoPublicPrefixes || [],
    });
  });
}

app.use(resolveTenant);
app.use(tenantDatabaseSession);


async function syncSupabaseStorageIdentity(db, user, password) {
  if (!supabaseAdmin) return false;
  try {
    let supabaseId = user.supabase_id || null;

    if (!supabaseId) {
      const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 });
      if (error) throw error;
      supabaseId = data?.users?.find(
        (candidate) => String(candidate.email || '').toLowerCase() === String(user.email || '').toLowerCase()
      )?.id || null;
    }

    if (supabaseId) {
      const { error } = await supabaseAdmin.auth.admin.updateUserById(supabaseId, {
        email: user.email,
        password,
        email_confirm: true,
      });
      if (error) throw error;
    } else {
      const { data, error } = await supabaseAdmin.auth.admin.createUser({
        email: user.email,
        password,
        email_confirm: true,
      });
      if (error) throw error;
      supabaseId = data?.user?.id || null;
    }

    if (!supabaseId) return false;
    if (supabaseId !== user.supabase_id) {
      await db.query('update public.users set supabase_id = $1, updated_at = now() where id = $2', [
        supabaseId,
        user.id,
      ]);
    }
    return true;
  } catch (error) {
    console.warn('[auth/login] Supabase Storage identity sync failed:', error?.message || error);
    return false;
  }
}


/* ----------------------- Auth -------------------------------------- */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many login attempts. Please wait 15 minutes and try again.' },
});

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !password) {
    return res.status(400).json({ error: 'Email and password required' });
  }
  try {
    const { rows } = await req.db.query(
      `SELECT u.*, tu.role AS tenant_role
         FROM users u
         JOIN tenant_users tu ON tu.user_id = u.id
        WHERE lower(u.email) = lower($1)
          AND tu.tenant_id = $2
          AND lower(tu.status) = 'active'
          AND lower(coalesce(u.status, 'active')) = 'active'
        LIMIT 1`,
      [normalizedEmail, req.tenantId],
    );
    if (!rows.length) return res.status(401).json({ error: 'Invalid credentials' });

    const user = rows[0];
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'Invalid credentials' });

    // Keep the matching Supabase Auth identity in sync with the password that
    // just successfully authenticated to ServiceUp. This makes Storage/Pixels
    // available without maintaining a second password lifecycle.
    const storageAuthReady = await syncSupabaseStorageIdentity(req.db, user, password);

    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
        role: user.tenant_role,
        tenant_id: req.tenantId,
      },
      JWT_SECRET,
      { expiresIn: '2d' }
    );

    res.json({
      token,
      tenant: req.tenant,
      storageAuthReady,
      user: { id: user.id, email: user.email, name: user.name || '', role: user.tenant_role },
    });
  } catch (err) {
    console.error('[auth/login]', err);
    res.status(500).json({ error: 'Server error' });
  }
});

function authMiddleware(req, res, next) {
  const url = req.originalUrl || req.url || "";
  const path = req.path || "";

  // Global public paths
  if (path.startsWith("/public/")) return next();

  // ✅ Dynamic public prefixes declared by gizmo packs
  const publicPrefixes =
    app.locals && Array.isArray(app.locals.gizmoPublicPrefixes)
      ? app.locals.gizmoPublicPrefixes
      : [];

  for (const prefix of publicPrefixes) {
    if (url === prefix || url.startsWith(prefix + "/")) {
      return next();
    }
  }

  // Optional fallback convention:
  if (/\/api\/gizmos\/[^/]+\/public(\/|$)/.test(url)) return next();

  return strictAuth(req, res, next);
}

function optionalAuth(req, res, next) {
  if (!req.headers.authorization) return next();
  return strictAuth(req, res, next);
}





/* ----------------------- Entries ----------------------------------- */

function denyRelatedWrite(req,message) {
  req.rollbackContentWrite=true;
  const error=new Error(message);error.code='CONTENT_WRITE_FORBIDDEN';throw error;
}

function relationshipIds(value) {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.map((item) => {
    if (item && typeof item === 'object') return item.id || item.value || '';
    return item || '';
  }).map((item) => String(item).trim()).filter(isUuid))];
}

function relationshipTargetSlug(config = {}) {
  const relation = config?.relation && typeof config.relation === 'object' ? config.relation : {};
  const raw = relation.content_type_slug || relation.contentType || relation.content_type || relation.slug ||
    config.relatedType || config.content_type || config.contentType || config.targetType || config.target;
  return typeof raw === 'object' ? raw.slug || raw.content_type || raw.relatedType : raw;
}

async function createLinkedEntryForRelationship(req, config, sourceEntryId, targetEntryId) {
  const db = req.db;
  const rule = config?.createLinkedEntry || config?.create_linked_entry;
  if (!rule || typeof rule !== 'object') return;
  const contentTypeSlug = String(rule.contentType || rule.content_type || '').trim();
  const sourceField = String(rule.sourceField || rule.source_field || '').trim();
  const targetField = String(rule.targetField || rule.target_field || '').trim();
  if (!/^[a-z0-9-]+$/i.test(contentTypeSlug) || !/^[a-z][\w]*$/i.test(sourceField) || !/^[a-z][\w]*$/i.test(targetField)) return;

  const linkedType = (await db.query('select id from content_types where slug=$1 limit 1', [contentTypeSlug])).rows[0];
  if (!linkedType) return;
  const exists = (await db.query(
    `select id from entries where content_type_id=$1 and data->>$2=$3 and data->>$4=$5 limit 1`,
    [linkedType.id, sourceField, sourceEntryId, targetField, targetEntryId],
  )).rows[0];
  if (exists) return;

  if (!await canContent(req,'read',contentTypeSlug) || !await canContent(req,'create',contentTypeSlug) || !await canContent(req,'publish',contentTypeSlug)) denyRelatedWrite(req,'Permission denied for automatic linked entry');
  const people = (await db.query('select id,title from entries where id=any($1::uuid[])', [[sourceEntryId, targetEntryId]])).rows;
  const sourceTitle = people.find((entry) => entry.id === sourceEntryId)?.title || 'Surrogate';
  const targetTitle = people.find((entry) => entry.id === targetEntryId)?.title || 'Intended Parent';
  const title = String(rule.titleTemplate || rule.title_template || '{source} + {target}')
    .replaceAll('{source}', sourceTitle).replaceAll('{target}', targetTitle);
  const defaults = rule.defaults && typeof rule.defaults === 'object' && !Array.isArray(rule.defaults) ? rule.defaults : {};
  const data = { ...defaults, [sourceField]: sourceEntryId, [targetField]: targetEntryId };
  const slugBase = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'match-journey';
  await db.query(
    `insert into entries (content_type_id,title,slug,status,data)
     values ($1,$2,$3,'published',$4::jsonb)`,
    [linkedType.id, title, `${slugBase}-${Date.now()}`, JSON.stringify(data)],
  );
}

async function syncTwoWayRelationships(req, typeId, entryId, previousData = {}, nextData = {}) {
  const db = req.db;
  const definitions = (await db.query(
    `select field_key,config from content_fields
     where content_type_id=$1 and lower(type) in ('relation','relationship')`,
    [typeId]
  )).rows;

  for (const definition of definitions) {
    const config = definition.config || {};
    const enabled = config.twoWay === true || config.two_way === true;
    const inverseKey = String(config.inverseKey || config.inverse_key || '').trim();
    const targetSlug = String(relationshipTargetSlug(config) || '').trim();
    if (!enabled || !inverseKey || !targetSlug) continue;

    const targetType = (await db.query('select id from content_types where slug=$1 limit 1', [targetSlug])).rows[0];
    if (!targetType) continue;
    const inverseDefinition = (await db.query(
      `select config from content_fields where content_type_id=$1 and field_key=$2
       and lower(type) in ('relation','relationship') limit 1`,
      [targetType.id, inverseKey]
    )).rows[0];
    if (!inverseDefinition) continue;

    const oldIds = relationshipIds(previousData?.[definition.field_key]);
    const newIds = relationshipIds(nextData?.[definition.field_key]);
    const removed = oldIds.filter((id) => !newIds.includes(id));
    const added = newIds.filter((id) => !oldIds.includes(id));
    if (removed.length || added.length) {
      if (!await canContent(req,'read',targetSlug) || !await canContent(req,'update',targetSlug)) denyRelatedWrite(req,'Permission denied for inverse relationship');
      const targets = (await db.query('select status from entries where id=any($1::uuid[]) and content_type_id=$2 for update',[[...removed,...added],targetType.id])).rows;
      if (targets.some(row=>needsPublish(String(row.status||'').toLowerCase(),null)) && !await canContent(req,'publish',targetSlug)) denyRelatedWrite(req,'Permission denied for published inverse relationship');
    }
    const inverseConfig = inverseDefinition.config || {};
    const inverseMultiple = inverseConfig.multiple === true;

    for (const targetId of removed) {
      if (inverseMultiple) {
        await db.query(
          `update entries set data=jsonb_set(coalesce(data,'{}'::jsonb),$1::text[],
             coalesce((select jsonb_agg(value) from jsonb_array_elements(
               case when jsonb_typeof(coalesce(data-> $2,'[]'::jsonb))='array' then coalesce(data-> $2,'[]'::jsonb) else '[]'::jsonb end
             ) value where value <> to_jsonb($3::text)),'[]'::jsonb),true),updated_at=now()
           where id=$4 and content_type_id=$5`,
          [[inverseKey], inverseKey, entryId, targetId, targetType.id]
        );
      } else {
        await db.query(
          `update entries set data=jsonb_set(coalesce(data,'{}'::jsonb),$1::text[],'null'::jsonb,true),updated_at=now()
           where id=$2 and content_type_id=$3 and data->>$4=$5`,
          [[inverseKey], targetId, targetType.id, inverseKey, entryId]
        );
      }
    }

    for (const targetId of added) {
      if (inverseMultiple) {
        await db.query(
          `update entries set data=jsonb_set(coalesce(data,'{}'::jsonb),$1::text[],
             case when coalesce(data-> $2,'[]'::jsonb) @> to_jsonb(array[$3::text])
               then coalesce(data-> $2,'[]'::jsonb)
               else coalesce(data-> $2,'[]'::jsonb) || to_jsonb($3::text) end,true),updated_at=now()
           where id=$4 and content_type_id=$5`,
          [[inverseKey], inverseKey, entryId, targetId, targetType.id]
        );
      } else {
        await db.query(
          `update entries set data=jsonb_set(coalesce(data,'{}'::jsonb),$1::text[],to_jsonb($2::text),true),updated_at=now()
           where id=$3 and content_type_id=$4`,
          [[inverseKey], entryId, targetId, targetType.id]
        );
      }
    }
    // Run for every currently linked record, not only newly added IDs. This
    // safely backfills a missing Match/Journey the next time either record is
    // saved; the helper is idempotent and will not duplicate an existing case.
    for (const targetId of newIds) {
      await createLinkedEntryForRelationship(req, config, entryId, targetId);
    }
  }
}

// List entries for a content type
app.get('/api/content/:slug', optionalAuth, async (req, res) => {
  const { slug } = req.params;

  try {
    const { rows: typeRows } = await req.db.query(
      'SELECT id, public_read_enabled FROM content_types WHERE slug = $1 LIMIT 1',
      [slug]
    );

    if (!typeRows.length) {
      return res.status(404).json({ error: 'Content type not found' });
    }

    const typeId = typeRows[0].id;
    if (!req.user && typeRows[0].public_read_enabled !== true) {
      return res.status(404).json({ error: 'Content type not found' });
    }
    if (req.user && !await requireContent(req,res,'read',slug)) return;
    const { rows: entries } = await req.db.query(
      `SELECT * FROM entries
        WHERE content_type_id = $1
          AND ($2::boolean = true OR lower(coalesce(status, '')) = 'published')
        ORDER BY created_at DESC`,
      [typeId, !!req.user]
    );

    if (req.user) await attachResolvedUsersToEntries(req.db, req.tenantId, typeId, entries);
    res.json(entries);
  } catch (err) {
    console.error('[GET /api/content/:slug] error', err);
    res.status(500).json({ error: 'Server error listing entries', detail: err.message });
  }
});

// Create entry
app.post('/api/content/:slug', authMiddleware, async (req, res) => {
  const typeSlug = req.params.slug;
  let { title, slug: entrySlug, status, data } = req.body || {};

  function slugify(str) {
    return (str || '')
      .toString()
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  try {
    const { rows: ctRows } = await req.db.query(
      'SELECT id FROM content_types WHERE slug = $1 LIMIT 1',
      [typeSlug]
    );
    if (!ctRows.length) return res.status(404).json({ error: 'Content type not found' });

    const typeId = ctRows[0].id;
    if (!await requireContent(req,res,'create',typeSlug)) return;
    if (!await requireContent(req,res,'read',typeSlug)) return;

    const roleUpper = String(req.user?.role || 'VIEWER').toUpperCase();
    const core = await getEffectiveEditorCoreForType(req.db, typeId, roleUpper);

    if (core && String(core.titleMode || '').toLowerCase() === 'template') {
      const derived = deriveTitleFromTemplate(core.titleTemplate || '', data || {});
      if (derived) title = derived;
    }

    const safeTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
    if (!safeTitle) return res.status(400).json({ error: 'Title is required' });

    if ((!entrySlug || !String(entrySlug).trim()) && core?.autoSlugFromTitleIfEmpty !== false) {
      entrySlug = slugify(safeTitle);
    }

    const finalSlug =
      typeof entrySlug === 'string' && entrySlug.trim() ? entrySlug.trim() : slugify(safeTitle);

    const configuredDefaultStatus = ['draft', 'published', 'archived'].includes(String(core?.defaultStatus || '').toLowerCase())
      ? String(core.defaultStatus).toLowerCase()
      : 'draft';
    const finalStatus = typeof status === 'string' && status.trim() ? status.trim().toLowerCase() : configuredDefaultStatus;
    if (!validStatus(finalStatus)) return res.status(400).json({error:'Invalid entry status'});
    if (needsPublish(null,finalStatus) && !await requireContent(req,res,'publish',typeSlug)) return;

    const { rows: fieldsRows } = await req.db.query(
      'SELECT field_key AS key, type FROM content_fields WHERE content_type_id = $1',
      [typeId]
    );

    const normalizedData = normalizeEntryData(fieldsRows, data || {});

    const { rows } = await req.db.query(
      `INSERT INTO entries (content_type_id, title, slug, status, data)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [typeId, safeTitle, finalSlug, finalStatus, normalizedData]
    );

    await syncTwoWayRelationships(req, typeId, rows[0].id, {}, normalizedData);

    await attachResolvedUsersToEntries(req.db, req.tenantId, typeId, rows[0]);
    scheduleSiteRebuild(req.tenant, `created ${typeSlug}/${finalSlug}`);
    res.status(201).json(rows[0]);
  } catch (err) {
    if(err.code==='CONTENT_WRITE_FORBIDDEN') return res.status(403).json({error:err.message});
    console.error('[POST /api/content/:slug] error', err);
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'Slug already exists for this content type',
        code: err.code,
        detail: err.detail || err.message,
      });
    }
    res.status(500).json({
      error: 'Failed to create entry',
      code: err.code || null,
      detail: err.message,
    });
  }
});

// Get single entry (accepts ID or slug)
app.get('/api/content/:slug/:id', authMiddleware, async (req, res) => {
  const { slug: typeSlug, id } = req.params;

  try {
    const { rows: ctRows } = await req.db.query(
      'SELECT id FROM content_types WHERE slug = $1 LIMIT 1',
      [typeSlug]
    );
    if (!ctRows.length) return res.status(404).json({ error: 'Content type not found' });

    const typeId = ctRows[0].id;
    if (!await requireContent(req,res,'read',typeSlug)) return;

    const entryQuery = isUuid(id)
      ? `SELECT * FROM entries WHERE id = $1 AND content_type_id = $2 LIMIT 1`
      : `SELECT * FROM entries WHERE slug = $1 AND content_type_id = $2 LIMIT 1`;
    const entryParams = isUuid(id) ? [id, typeId] : [id, typeId];

    const { rows } = await req.db.query(entryQuery, entryParams);
    if (!rows.length) return res.status(404).json({ error: 'Entry not found' });

    await attachResolvedUsersToEntries(req.db, req.tenantId, typeId, rows[0]);
    res.json(rows[0]);
  } catch (err) {
    console.error('[GET /api/content/:slug/:id] error', err);
    res.status(500).json({ error: 'Failed to fetch entry' });
  }
});

// Update entry (accepts ID or slug)
app.put('/api/content/:slug/:id', authMiddleware, async (req, res) => {
  const { slug: typeSlug, id } = req.params;
  let { title, slug: entrySlug, status, data } = req.body || {};

  function slugify(str) {
    return (str || '')
      .toString()
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  try {
    const { rows: ctRows } = await req.db.query(
      'SELECT id FROM content_types WHERE slug = $1 LIMIT 1',
      [typeSlug]
    );
    if (!ctRows.length) return res.status(404).json({ error: 'Content type not found' });

    const typeId = ctRows[0].id;
    if (!await requireContent(req,res,'read',typeSlug)) return;
    if (!await requireContent(req,res,'update',typeSlug)) return;

    const roleUpper = String(req.user?.role || 'VIEWER').toUpperCase();
    const core = await getEffectiveEditorCoreForType(req.db, typeId, roleUpper);

    if (core && String(core.titleMode || '').toLowerCase() === 'template') {
      const derived = deriveTitleFromTemplate(core.titleTemplate || '', data || {});
      if (derived) title = derived;
    }

    const safeTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
    if (!safeTitle) return res.status(400).json({ error: 'Title is required' });

    if ((!entrySlug || !String(entrySlug).trim()) && core?.autoSlugFromTitleIfEmpty !== false) {
      entrySlug = slugify(safeTitle);
    }

    const finalSlug =
      typeof entrySlug === 'string' && entrySlug.trim() ? entrySlug.trim() : slugify(safeTitle);

    let finalStatus = typeof status === 'string' && status.trim() ? status.trim().toLowerCase() : null;

    const { rows: fieldsRows } = await req.db.query(
      'SELECT field_key AS key, type FROM content_fields WHERE content_type_id = $1',
      [typeId]
    );

    const normalizedData = normalizeEntryData(fieldsRows, data || {});

    const previous = await req.db.query(
      isUuid(id)
        ? 'select id,data,status from entries where id=$1 and content_type_id=$2 limit 1 for update'
        : 'select id,data,status from entries where slug=$1 and content_type_id=$2 limit 1 for update',
      [id, typeId]
    );

    if (!previous.rows.length) return res.status(404).json({error:'Entry not found'});
    finalStatus ??= String(previous.rows[0].status || 'draft').toLowerCase();
    if (!validStatus(finalStatus)) return res.status(400).json({error:'Invalid entry status'});
    if (needsPublish(String(previous.rows[0].status || '').toLowerCase(),finalStatus) &&
        !await requireContent(req,res,'publish',typeSlug)) return;
    const updated = isUuid(id)
      ? await req.db.query(
          `UPDATE entries
           SET title = $1, slug = $2, status = $3, data = $4, updated_at = now()
           WHERE id = $5 AND content_type_id = $6
           RETURNING *`,
          [safeTitle, finalSlug, finalStatus, normalizedData, id, typeId]
        )
      : await req.db.query(
          `UPDATE entries
           SET title = $1, slug = $2, status = $3, data = $4, updated_at = now()
           WHERE slug = $5 AND content_type_id = $6
           RETURNING *`,
          [safeTitle, finalSlug, finalStatus, normalizedData, id, typeId]
        );

    if (!updated.rows.length) return res.status(404).json({ error: 'Entry not found' });

    await syncTwoWayRelationships(
      req,
      typeId,
      updated.rows[0].id,
      previous.rows[0]?.data || {},
      normalizedData
    );

    await attachResolvedUsersToEntries(req.db, req.tenantId, typeId, updated.rows[0]);
    scheduleSiteRebuild(req.tenant, `updated ${typeSlug}/${finalSlug}`);
    res.json(updated.rows[0]);
  } catch (err) {
    if(err.code==='CONTENT_WRITE_FORBIDDEN') return res.status(403).json({error:err.message});
    console.error('[PUT /api/content/:slug/:id] error', err);
    if (err.code === '23505') {
      return res.status(409).json({
        error: 'Slug already exists for this content type',
        code: err.code,
        detail: err.detail || err.message,
      });
    }
    res.status(500).json({
      error: 'Failed to update entry',
      code: err.code || null,
      detail: err.message,
    });
  }
});

/* ----------------------- Deletes ----------------------------------- */

app.delete('/api/content/:slug/:id', authMiddleware, async (req, res) => {
  const { slug, id } = req.params;
  try {
    const typeRes = await req.db.query(
      'SELECT id FROM content_types WHERE slug = $1 LIMIT 1',
      [slug]
    );
    if (!typeRes.rows.length) return res.status(404).json({ error: 'Not found' });
    const typeId = typeRes.rows[0].id;
    if (!await requireContent(req,res,'read',slug) || !await requireContent(req,res,'delete',slug)) return;
    const existing = await req.db.query(
      isUuid(id)
        ? 'select id,data,status from entries where id=$1 and content_type_id=$2 limit 1 for update'
        : 'select id,data,status from entries where slug=$1 and content_type_id=$2 limit 1 for update',
      [id, typeId]
    );
    if (!existing.rows.length) return res.status(404).json({ error: 'Not found' });
    if (needsPublish(String(existing.rows[0].status||'').toLowerCase(),null) && !await requireContent(req,res,'publish',slug)) return;
    await syncTwoWayRelationships(req, typeId, existing.rows[0].id, existing.rows[0].data || {}, {});

    if (isUuid(id)) {
      await req.db.query('DELETE FROM entry_versions WHERE entry_id = $1', [id]);
      const del = await req.db.query(
        'DELETE FROM entries WHERE id = $1 AND content_type_id = $2 RETURNING id',
        [id, typeId]
      );
      if (!del.rows.length) return res.status(404).json({ error: 'Not found' });
    } else {
      const { rows: entryRows } = await req.db.query(
        'SELECT id FROM entries WHERE slug = $1 AND content_type_id = $2 LIMIT 1',
        [id, typeId]
      );
      if (!entryRows.length) return res.status(404).json({ error: 'Not found' });
      const entryId = entryRows[0].id;

      await req.db.query('DELETE FROM entry_versions WHERE entry_id = $1', [entryId]);

      const del = await req.db.query(
        'DELETE FROM entries WHERE id = $1 AND content_type_id = $2 RETURNING id',
        [entryId, typeId]
      );
      if (!del.rows.length) return res.status(404).json({ error: 'Not found' });
    }

    scheduleSiteRebuild(req.tenant, `deleted ${slug}/${id}`);
    res.json({ ok: true });
  } catch (err) {
    if(err.code==='CONTENT_WRITE_FORBIDDEN') return res.status(403).json({error:err.message});
    console.error('[DELETE /api/content/:slug/:id]', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/content/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;
  try {
    const existing = await req.db.query('select e.id,e.content_type_id,e.data,e.status,ct.slug as type_slug from entries e join content_types ct on ct.id=e.content_type_id where e.id=$1 limit 1 for update of e', [id]);
    if (!existing.rows.length) return res.status(404).json({ error: 'Not found' });
    const slug=existing.rows[0].type_slug;
    if (!await requireContent(req,res,'read',slug) || !await requireContent(req,res,'delete',slug)) return;
    if (needsPublish(String(existing.rows[0].status||'').toLowerCase(),null) && !await requireContent(req,res,'publish',slug)) return;
    await syncTwoWayRelationships(
      req,
      existing.rows[0].content_type_id,
      existing.rows[0].id,
      existing.rows[0].data || {},
      {}
    );
    await req.db.query('DELETE FROM entry_versions WHERE entry_id = $1', [id]);
    const del = await req.db.query('DELETE FROM entries WHERE id = $1 RETURNING id', [id]);
    if (!del.rows.length) return res.status(404).json({ error: 'Not found' });
    scheduleSiteRebuild(req.tenant, `deleted entry ${id}`);
    res.json({ ok: true });
  } catch (err) {
    if(err.code==='CONTENT_WRITE_FORBIDDEN') return res.status(403).json({error:err.message});
    console.error('[DELETE /api/content/:id]', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/* ----------------------- Extra routes & settings ------------------- */
mountExtraRoutes(app);

/* ----------------------- Routers ----------------------------------- */

// PUBLIC routes first
app.use('/api', publicSiteRouter);
app.use('/api', profileRouter);

// Admin/CRUD routers
app.use('/api/content-types', authMiddleware, contentTypesRouter);
app.use('/api/users', authMiddleware, usersRouter);
app.use('/api/taxonomies', authMiddleware, taxonomiesRouter);
app.use('/api/roles', authMiddleware, rolesRouter);
app.use('/api/permissions', authMiddleware, permissionsRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/dashboard', authMiddleware, dashboardRouter);
app.use('/api/integrations', authMiddleware, integrationsRouter);
app.use('/api/pixels', authMiddleware, pixelsRouter);
app.use('/api/activities', authMiddleware, activitiesRouter);
app.use('/api/platform', authMiddleware, platformRouter);
app.use('/api/tenant-transfer', authMiddleware, tenantTransferRouter);
// Assigned Entry/List Views are runtime configuration, so every signed-in
// role must be able to read its own views. Their PUT/DELETE routes still use
// manage_content_types inside the routers.
app.use('/api', authMiddleware, entryViewsRouter);
app.use('/api', entryCommentsRouter);
app.use('/api', authMiddleware, listViewsRouter);
app.use('/api', authMiddleware, relatedRecordsRouter);
app.use('/api/menus', authMiddleware, menusRouter);

// Gizmos and Gadgets admin routes (not gizmo packs)
app.use('/api', authMiddleware, gizmosRouter);
app.use('/api', authMiddleware, gadgetsRouter);

// Gizmo Packs admin endpoints
app.use('/api/gizmo-packs', authMiddleware, gizmoPacksRouter);

// redirects
app.get('/content-types', (_req, res) => res.redirect(301, '/api/content-types'));
app.get('/content/:slug', (req, res) => res.redirect(301, `/api/content/${req.params.slug}`));

/* ----------------------- Last-chance error handler ----------------- */
app.use((err, req, res, _next) => {
  console.error('[FATAL]', err);
  const origin = req.headers.origin;
  if (origin && ALLOW.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.status(500).json({ error: 'Server error' });
});

/* ----------------------- Listen ------------------------------------ */
async function start() {
  // Mount gizmo packs BEFORE listening
  await mountGizmoPacks(app);

  // Optional: show only base mount points (Express won’t show nested routes reliably)
  console.log('[BOOT] Gizmo packs mounted (see [GIZMOS] logs above).');

  const PORT = process.env.PORT || 4000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log('[BOOT] ServiceUp API listening on', PORT);
  });
}

start().catch((err) => {
  console.error('[BOOT] Failed to start:', err);
  process.exit(1);
});

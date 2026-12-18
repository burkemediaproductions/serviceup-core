import {DEFAULT_SETTINGS, SyncError, normalizeSettings, validateMapping, VIDEO_ID} from './model.js';

export const SLUG = 'youtube-sync';
export const nowISO = () => new Date().toISOString();
export const credentialKey = () => process.env.SERVICEUP_CREDENTIALS_KEY || '';
export const active = run => ['queued','running'].includes(run?.state);
export const leaseExpired = run => run?.state==='running' && Date.now()-Date.parse(run.started_at)>15*60*1000;

export async function tenantTransaction(tenantId, callback, dbPool) {
  const SERVICEUP_DB_ROLE=process.env.SERVICEUP_DB_ROLE||'serviceup_api';
  const db = await dbPool.connect();
  try {
    if(!/^[a-z_][a-z0-9_]*$/i.test(SERVICEUP_DB_ROLE)) throw new Error('Invalid database role.');
    await db.query('BEGIN');
    await db.query(`SET LOCAL ROLE "${SERVICEUP_DB_ROLE}"`);
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query("SET LOCAL statement_timeout = '30s'");
    const result = await callback(db);
    await db.query('COMMIT');
    return result;
  } catch(error) {
    await db.query('ROLLBACK').catch(()=>{});
    throw error;
  } finally { db.release(); }
}
// Advisory lock serializes config writes and job claims even before a row exists.
export const lock = (db, tenantId) => db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ['serviceup:youtube-sync:'+tenantId]);
export async function readRow(db, tenantId) {
  const {rows} = await db.query(`SELECT is_enabled, config, credentials_encrypted IS NOT NULL AS has_credentials FROM tenant_integrations WHERE tenant_id=$1 AND slug=$2`,[tenantId,SLUG]);
  return rows[0] || null;
}
export function publicState(row) {
  return {configured:!!row, has_credentials:!!row?.has_credentials, encryption_configured:!!credentialKey(),worker_enabled:process.env.SERVICEUP_YOUTUBE_WORKER!=='false',
    is_enabled:!!row?.is_enabled, settings:row?.config?.settings || DEFAULT_SETTINGS,
    run:row?.config?.run || null, history:row?.config?.history || [], next_sync_at:row?.config?.next_sync_at || null};
}
export async function target(db, tenantId, settings) {
  const {rows} = await db.query("SELECT id FROM content_types WHERE tenant_id=$1 AND slug=$2 AND type='content' AND NOT is_system",[tenantId,settings.collection]);
  if(!rows[0]) throw new SyncError('Target content collection was not found.');
  const typeId = rows[0].id;
  const fields = await db.query("SELECT field_key,type,required FROM content_fields WHERE tenant_id=$1 AND content_type_id=$2",[tenantId,typeId]);
  validateMapping(settings,fields.rows);
  return typeId;
}
export async function catalog(db, tenantId) {
  const {rows} = await db.query(`SELECT c.slug,c.label_plural,c.name,
    coalesce(jsonb_agg(jsonb_build_object('key',f.field_key,'label',f.label,'type',f.type,'required',f.required)
      ORDER BY f.order_index,f.field_key) FILTER (WHERE f.id IS NOT NULL),'[]'::jsonb) AS fields
    FROM content_types c LEFT JOIN content_fields f ON f.content_type_id=c.id AND f.tenant_id=c.tenant_id
    WHERE c.tenant_id=$1 AND c.type='content' AND NOT c.is_system
    GROUP BY c.id ORDER BY c.label_plural,c.slug`,[tenantId]);
  return rows;
}
export async function save(db, tenantId, input) {
  const settings=normalizeSettings(input.settings);
  const enabled=input.is_enabled===true;
  const apiKey=typeof input.api_key==='string' ? input.api_key.trim() : '';
  if(apiKey && !/^[A-Za-z0-9_-]{20,200}$/.test(apiKey)) throw new SyncError('Enter a valid Google API key.');
  if(!credentialKey()) throw new SyncError('Set SERVICEUP_CREDENTIALS_KEY on the server before configuring this Gizmo.');
  await lock(db,tenantId);
  const row=await readRow(db,tenantId);
  if(active(row?.config?.run) && !leaseExpired(row.config.run)) throw new SyncError('A sync is queued or running. Wait until it finishes.');
  if(!apiKey&&!row?.has_credentials) throw new SyncError('Enter the YouTube API key.');
  await target(db,tenantId,settings);
  const config={settings,run:row?.config?.run || null, history:row?.config?.history || [],next_sync_at:null};
  if(leaseExpired(config.run)) config.run={...config.run,state:'failed',finished_at:nowISO(),error:'Previous run expired.'};
  const {rows}=await db.query(`INSERT INTO tenant_integrations(tenant_id,slug,is_enabled,config,credentials_encrypted)
    VALUES($1,$2,$3,$4,CASE WHEN $5::text IS NULL THEN NULL ELSE pgp_sym_encrypt($5::text,$6) END)
    ON CONFLICT(tenant_id,slug) DO UPDATE SET is_enabled=excluded.is_enabled,config=excluded.config,
    credentials_encrypted=coalesce(excluded.credentials_encrypted,tenant_integrations.credentials_encrypted), updated_at=now()
    RETURNING is_enabled,config,credentials_encrypted IS NOT NULL AS has_credentials`,
    [tenantId,SLUG,enabled,config,apiKey?JSON.stringify({api_key:apiKey}):null,credentialKey()]);
  return publicState(rows[0]);
}
export async function setConfig(db, tenantId, config) {
  await db.query('UPDATE tenant_integrations SET config=$3,updated_at=now() WHERE tenant_id=$1 AND slug=$2',[tenantId,SLUG,config]);
}
export async function getCredentials(db, tenantId) {
  if(!credentialKey()) throw new SyncError('Server credential encryption key is missing.');
  try {
    const {rows}=await db.query('SELECT pgp_sym_decrypt(credentials_encrypted,$3) AS secret FROM tenant_integrations WHERE tenant_id=$1 AND slug=$2',[tenantId,SLUG,credentialKey()]);
    const key=JSON.parse(rows[0]?.secret || '{}').api_key;
    if(!key) throw new Error();
    return key;
  } catch { throw new SyncError('Could not decrypt the YouTube key. Check the server encryption key or re-save the YouTube API key.'); }
}
export async function existingRows(db,tenantId,typeId,forUpdate=false){
  const {rows}=await db.query('SELECT id,title,slug,status,data FROM entries WHERE tenant_id=$1 AND content_type_id=$2 ORDER BY id LIMIT 5001'+(forUpdate?' FOR UPDATE':''),[tenantId,typeId]);
  if(rows.length>5000) throw new SyncError('Target collection exceeds the 5,000-record limit.');
  return rows;
}
export async function existingIds(db,tenantId,settings){
  const typeId=await target(db,tenantId,settings);
  const rows=await existingRows(db,tenantId,typeId);
  return rows.map(r=>r.data?.[settings.fields.id]).filter(v=>typeof v==='string'&&VIDEO_ID.test(v));
}
export async function applyPlan(db,tenantId,typeId,plan){
  const creates=plan.writes.filter(x=>x.kind==='create');
  const updates=plan.writes.filter(x=>x.kind==='update');
  for(let i=0;i<creates.length;i+=200){
    await db.query(`INSERT INTO entries(tenant_id,content_type_id,title,slug,status,data)
      SELECT $1,$2,src.title,src.slug,src.status,src.data
      FROM jsonb_to_recordset($3::jsonb) AS src(title text,slug text,status text,data jsonb)`,
      [tenantId,typeId,JSON.stringify(creates.slice(i,i+200))]);
  }
  for(let i=0;i<updates.length;i+=200){
    await db.query(`UPDATE entries e SET title=src.title,data=coalesce(e.data,'{}'::jsonb)||src.data,updated_at=now()
      FROM jsonb_to_recordset($3::jsonb) AS src(id uuid,title text,data jsonb)
      WHERE e.tenant_id=$1 AND e.content_type_id=$2 AND e.id=src.id`,
      [tenantId,typeId,JSON.stringify(updates.slice(i,i+200))]);
  }
}

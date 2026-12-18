import {randomUUID} from 'node:crypto';
import {SyncError,normalizeSettings,planSync} from './model.js';
import {tenantTransaction,lock,readRow,setConfig,getCredentials,existingIds,existingRows,target,applyPlan,active,leaseExpired,nowISO} from './storage.js';
import {collectVideos} from './youtube.js';

export function due(row, now=Date.now()) {
  if(!row) return false;
  if(row.config?.run?.state==='queued') return true;
  if(row.config?.run?.state==='running' && !leaseExpired(row.config.run)) return false;
  return !!(row.is_enabled && row.has_credentials && (!row.config.next_sync_at || Date.parse(row.config.next_sync_at)<=now));
}
function finishConfig(config, run, result){
  const completed={...run,...result,finished_at:nowISO()};
  // Keep history limited to counts, rather than duplicating source metadata in every run.
  const summarize=({result,...rest})=>({...rest,...(result?{result:{created:result.created,updated:result.updated,unchanged:result.unchanged,unavailable_count:result.unavailable_count}}:{})});
  return {...config,run:completed,history:[completed,...(config.history||[])].slice(0,10).map(summarize),
    next_sync_at:run.mode==='sync'?new Date(Date.now()+config.settings.interval_minutes*60_000).toISOString():config.next_sync_at||null};
}
export async function queue(db,tenantId,mode,pages){
  if(!['preview','sync'].includes(mode)||!Number.isInteger(pages)||pages<1||pages>20) throw new SyncError('Choose Preview or Import and 1–20 history pages.');
  await lock(db,tenantId);
  const row=await readRow(db,tenantId);
  if(!row?.has_credentials) throw new SyncError('Save the Gizmo settings and API key first.');
  if(active(row.config.run)&&!leaseExpired(row.config.run)) throw new SyncError('A sync is already queued or running.');
  const run={id:randomUUID(),state:'queued',mode,pages,trigger:'manual',queued_at:nowISO()};
  await setConfig(db,tenantId,{...row.config,run});
  return run;
}
async function claim(tenantId,dbPool){
  return tenantTransaction(tenantId,async db=>{
    await lock(db,tenantId);
    const row=await readRow(db,tenantId);
    if(!row) return null;
    let config=row.config;
    if(leaseExpired(config.run)){
      config=finishConfig(config,config.run,{state:'failed',error:'Previous sync expired or was interrupted by a server restart.'});
      await setConfig(db,tenantId,config);
      return null;
    }
    if(!due({...row,config})) return null;
    const settings=normalizeSettings(config.settings);
    const run=config.run?.state==='queued'?config.run:{id:randomUUID(),mode:'sync',pages:settings.pages,trigger:'scheduled',queued_at:nowISO()};
    const claimed={...run,state:'running',started_at:nowISO()};
    await setConfig(db,tenantId,{...config,run:claimed});
    return {run:claimed,settings};
  },dbPool);
}
async function failRun(tenantId,run,error,dbPool){
  await tenantTransaction(tenantId,async db=>{
    await lock(db,tenantId);
    const row=await readRow(db,tenantId);
    if(row?.config?.run?.id!==run.id || row.config.run.state!=='running') return;
    await setConfig(db,tenantId,finishConfig(row.config,run,{state:'failed',error:error instanceof SyncError?error.message:'Unexpected sync failure. No entry changes were committed.'}));
  },dbPool);
}
export async function processTenant(tenant,{dbPool,shared=false,publish=()=>false,fetchImpl=fetch}){
  const claimed=await claim(tenant.id,dbPool);
  if(!claimed) return false;
  const {run,settings}=claimed;
  try{
    const {apiKey,ids}=await tenantTransaction(tenant.id,async db=>({apiKey:await getCredentials(db,tenant.id),ids:await existingIds(db,tenant.id,settings)}),dbPool);
    // Network calls are deliberately outside the database transaction.
    const result=await collectVideos({settings,apiKey,pages:run.pages,existingIds:ids,fetchImpl});
    const finalized=await tenantTransaction(tenant.id,async db=>{
      await lock(db,tenant.id);
      const row=await readRow(db,tenant.id);
      if(row?.config?.run?.id!==run.id || row.config.run.state!=='running') return null;
      const typeId=await target(db,tenant.id,settings);
      const existing=await existingRows(db,tenant.id,typeId,run.mode==='sync');
      const plan=planSync(settings,existing,result.videos);
      if(run.mode==='sync') await applyPlan(db,tenant.id,typeId,plan);
      const report={...result.stats,...plan.counts,unavailable:plan.unavailable,unavailable_count:plan.counts.unavailable,examples:plan.writes.slice(0,12).map(({kind,title,slug})=>({kind,title,...(slug?{slug}:{})}))};
      await setConfig(db,tenant.id,finishConfig(row.config,run,{state:'succeeded',result:report}));
      return {published:run.mode==='sync'&&plan.counts.published_changes>0};
    },dbPool);
    // Existing publisher is called only after successful COMMIT. Never use a global hook in shared mode
    // for another tenant; shared deployments should use SERVICEUP_SITE_BUILD_HOOKS, not NETLIFY_BUILD_HOOK_URL.
    if(finalized?.published) {
      if(shared&&process.env.NETLIFY_BUILD_HOOK_URL) console.warn('[youtube-sync] Shared API has a global Netlify hook; rebuild suppressed. Configure per-tenant hooks.');
      else {
        try { if(!publish(tenant,'YouTube video archive synchronized')) console.warn('[youtube-sync] Published entries changed; no site build hook configured.'); }
        catch { console.warn('[youtube-sync] Published entries changed; site rebuild scheduling failed.'); }
      }
    }
  } catch(error){
    console.warn('[youtube-sync] Run failed for tenant',tenant.id,'code',error instanceof SyncError?'sync-error':'internal-error');
    await failRun(tenant.id,run,error,dbPool).catch(()=>console.error('[youtube-sync] Could not persist run failure.'));
  }
  return true;
}
let started=false,busy=false;
export function startWorker({dbPool,shared,defaultTenantId,publish}){
  if(started || process.env.SERVICEUP_YOUTUBE_WORKER==='false') return;
  started=true;
  async function tick(){
    if(busy) return;
    busy=true;
    try{
      const tenants=shared?(await dbPool.query("SELECT id,slug FROM tenants WHERE status='active' ORDER BY id")).rows:[{id:defaultTenantId}];
      for(const tenant of tenants) {
        try{ await processTenant(tenant,{dbPool,shared,publish}); }
        catch { console.warn('[youtube-sync] Could not process tenant',tenant.id); }
      }
    }catch{console.warn('[youtube-sync] Worker could not load tenants.');}
    finally{busy=false;}
  }
  const timer=setInterval(tick,30_000);timer.unref?.();
  const boot=setTimeout(tick,5000);boot.unref?.();
}

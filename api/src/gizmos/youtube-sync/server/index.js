import {Router} from 'express';
import {pool} from '../../../../dbPool.js';
import {IS_SHARED,DEFAULT_TENANT_ID} from '../../../../lib/deployment.js';
import {scheduleSiteRebuild} from '../../../../lib/sitePublisher.js';
import auth from '../../../../middleware/auth.js';
import {SyncError} from './model.js';
import {readRow,publicState,catalog,save,lock,active,leaseExpired,SLUG} from './storage.js';
import {queue,startWorker} from './worker.js';

const router=Router();
router.use(auth,(req,res,next)=>{
  if(req.user?.role!=='ADMIN') return res.status(403).json({error:'Only a tenant administrator can configure YouTube Sync.'});
  next();
});
function handle(fn){
  return async(req,res)=>{
    try { await fn(req,res); }
    catch(error){
      req.rollbackContentWrite=true;
      if(error instanceof SyncError) return res.status(400).json({error:error.message});
      // Never serialize PostgreSQL error parameters, credentials, or outbound URLs.
      console.error('[youtube-sync] Admin request failed.');
      res.status(500).json({error:'YouTube Sync request failed. Check server configuration.'});
    }
  };
}
router.get('/config',handle(async(req,res)=>{
  res.set('Cache-Control','no-store');
  res.json(publicState(await readRow(req.db,req.tenantId)));
}));
router.get('/collections',handle(async(req,res)=>res.json(await catalog(req.db,req.tenantId))));
router.put('/config',handle(async(req,res)=>{
  res.set('Cache-Control','no-store');
  res.json(await save(req.db,req.tenantId,req.body||{}));
}));
router.post('/run',handle(async(req,res)=>{
  if(process.env.SERVICEUP_YOUTUBE_WORKER==='false') throw new SyncError('The YouTube worker is disabled on this API server.');
  res.status(202).json(await queue(req.db,req.tenantId,req.body?.mode,req.body?.pages));
}));
router.delete('/config',handle(async(req,res)=>{
  await lock(req.db,req.tenantId);
  const row=await readRow(req.db,req.tenantId);
  if(active(row?.config?.run)&&!leaseExpired(row.config.run)) throw new SyncError('Wait until the active run finishes before disconnecting.');
  await req.db.query('DELETE FROM tenant_integrations WHERE tenant_id=$1 AND slug=$2',[req.tenantId,SLUG]);
  res.json({ok:true});
}));
export default {slug:SLUG,register(app){
  app.use('/api/gizmos/youtube-sync',router);
  startWorker({dbPool:pool,shared:IS_SHARED,defaultTenantId:DEFAULT_TENANT_ID,publish:scheduleSiteRebuild});
}};

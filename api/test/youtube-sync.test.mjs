import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_SETTINGS, normalizeSettings, validateMapping, eligibleVideo, planSync} from '../src/gizmos/youtube-sync/server/model.js';
import {collectVideos} from '../src/gizmos/youtube-sync/server/youtube.js';
import {tenantTransaction, publicState} from '../src/gizmos/youtube-sync/server/storage.js';
import {due, queue, processTenant} from '../src/gizmos/youtube-sync/server/worker.js';

const channel='UCtml2g15UhEcjbammeBxjHw', other='UCaaaaaaaaaaaaaaaaaaaaaa';
const settings=normalizeSettings({...DEFAULT_SETTINGS,channels:[channel],collection:'worship-videos',fields:{...DEFAULT_SETTINGS.fields,category:'category'},default_category:'Worship Video'});
const fields=Object.values(settings.fields).filter(Boolean).map(field_key=>({field_key,type:field_key==='source_description'?'textarea':'text',required:false}));
const video=(id,extra={})=>({id,snippet:{title:'Title '+id,channelId:channel,publishedAt:'2026-12-13T18:00:00Z',description:'<plain text>',liveBroadcastContent:'none'},status:{privacyStatus:'public',uploadStatus:'processed',embeddable:true},...extra});
const id='nN-ffWnRgGQ', id2='v5-YdgadrgE';
const old=(id,extra={})=>({id:'a',slug:'manual-slug',title:'Old source',status:'published',data:{youtube_video_id:id,source_title:'Old source',body:'Editorial body',title_override:'Custom title',bulletin_slug:'latest',is_featured:true,category:'Seasonal',thumbnail:{url:'/custom.jpg'}},...extra});

test('Bloom settings match existing field structure; reject invalid channel, mapping and required fields',()=>{
  assert.equal(settings.channels[0],channel);
  validateMapping(settings,fields);
  assert.throws(()=>normalizeSettings({...settings,channels:['bad']}),/valid YouTube/);
  assert.throws(()=>normalizeSettings({...settings,fields:{...settings.fields,id:settings.fields.title}}),/different/);
  assert.throws(()=>validateMapping(settings,fields.map(f=>({...f,type:'image'}))),/compatible/);
  assert.throws(()=>validateMapping(settings,[...fields,{field_key:'manual_body',required:true,type:'rich_text'}]),/unmapped required/);
});
test('creation defaults to draft and existing editorial data, title, slug and status are retained',()=>{
  const record=old(id,{title:'Editorial headline',status:'draft'});
  const plan=planSync(settings,[record],[video(id),video(id2),video(id2)]);
  assert.deepEqual(plan.counts,{created:1,updated:1,unchanged:0,unavailable:0,published_changes:0});
  const update=plan.writes.find(x=>x.kind==='update'), create=plan.writes.find(x=>x.kind==='create');
  assert.equal(update.title,'Editorial headline');
  assert.equal(update.slug,undefined);
  assert.equal(update.status,undefined);
  for(const key of ['body','title_override','bulletin_slug','thumbnail','is_featured','category']) assert.equal(update.data[key],undefined);
  assert.equal(create.slug,'youtube-'+id2);assert.equal(create.status,'draft');assert.equal(create.data.category,'Worship Video');
  const published=planSync({...settings,new_status:'published'},[old(id)],[video(id),video(id2)]);
  assert.equal(published.counts.published_changes,2);
  const updated=published.writes[0];assert.equal(updated.title,'Title '+id);
  const rerun=planSync(settings,[old(id,{title:updated.title,data:{...old(id).data,...updated.data}})],[video(id)]);
  assert.equal(rerun.counts.unchanged,1);assert.equal(rerun.writes.length,0);
});
test('duplicate IDs and slug conflicts fail before writes; unavailable remains review-only',()=>{
  assert.throws(()=>planSync(settings,[old(id),old(id,{id:'b'})],[video(id)]),/Duplicate/);
  assert.throws(()=>planSync(settings,[old(id,{slug:'youtube-'+id2})],[video(id2)]),/conflicts/);
  const p=planSync(settings,[old(id)],[]);
  assert.equal(p.counts.unavailable,1); assert.equal(p.writes.length,0);
});
test('only public processed embeddable videos; reject livestreams, premieres and other channels',()=>{
  const v=video(id);assert.equal(eligibleVideo(v,[channel]),true);
  for(const x of [
    {...v,status:{...v.status,privacyStatus:'unlisted'}},{...v,status:{...v.status,privacyStatus:'private'}},
    {...v,status:{...v.status,uploadStatus:'uploaded'}},{...v,status:{...v.status,embeddable:false}},
    {...v,snippet:{...v.snippet,liveBroadcastContent:'live'}},{...v,snippet:{...v.snippet,liveBroadcastContent:'upcoming'}},
    {...v,liveStreamingDetails:{actualStartTime:'x'}},{...v,snippet:{...v.snippet,channelId:other}}
  ]) assert.equal(eligibleVideo(x,[channel]),false);
});
test('YouTube fetch uses fixed host, header-only secret, pagination and existing archive refresh',async()=>{
  const calls=[];
  const fetchImpl=async(url,options)=>{
    assert.equal(new URL(url).host,'www.googleapis.com');assert.equal(options.headers['x-goog-api-key'],'private-test-key');
    assert.ok(!url.includes('private-test-key'));assert.equal(options.redirect,'error');
    const u=new URL(url);calls.push(u);
    if(u.pathname.endsWith('channels'))return {ok:true,json:async()=>({items:[{id:channel,contentDetails:{relatedPlaylists:{uploads:'uploads'}}}]})};
    if(u.pathname.endsWith('playlistItems'))return {ok:true,json:async()=>({items:[{contentDetails:{videoId:id2}}],nextPageToken:'next'})};
    assert.deepEqual(new Set(u.searchParams.get('id').split(',')),new Set([id,id2]));
    return {ok:true,json:async()=>({items:[video(id),video(id2,{status:{...video(id2).status,privacyStatus:'private'}})]})};
  };
  const r=await collectVideos({settings,apiKey:'private-test-key',pages:2,existingIds:[id],fetchImpl});
  assert.equal(r.videos.length,1);assert.equal(r.stats.checked,2);assert.equal(r.stats.skipped,1);assert.equal(r.stats.more_history,true);
  assert.equal(calls.length,4);assert.equal(calls[2].searchParams.get('pageToken'),'next');
  await assert.rejects(collectVideos({settings,apiKey:'private-test-key',pages:1,fetchImpl:async()=>{throw Error('private-test-key');}}),e=>!e.message.includes('private-test-key')&&/reach YouTube/.test(e.message));
});
test('tenant transaction sets role and tenant, commits or rolls back and releases',async()=>{
  const calls=[];const db={query:async(...args)=>{calls.push(args);return {rows:[]};},release(){calls.push(['release']);}};
  await tenantTransaction('tenant-a',async()=>42,{connect:async()=>db});
  assert.deepEqual(calls.find(x=>x[0].includes('set_config'))[1],['tenant-a']);
  assert.equal(calls.at(-2)[0],'COMMIT');assert.equal(calls.at(-1)[0],'release');
  await assert.rejects(tenantTransaction('tenant-b',async()=>{throw Error('bad');},{connect:async()=>db}));
  assert.equal(calls.at(-2)[0],'ROLLBACK');assert.equal(calls.at(-1)[0],'release');
});
test('scheduler honors enabled state, due dates, queued manual runs and in-progress lease',()=>{
  const row={is_enabled:true,has_credentials:true,config:{settings}};
  assert.equal(due(row),true);
  assert.equal(due({...row,is_enabled:false}),false);
  assert.equal(due({...row,config:{...row.config,next_sync_at:'2099-01-01'}}),false);
  assert.equal(due({...row,is_enabled:false,config:{...row.config,run:{state:'queued'}}}),true);
  assert.equal(due({...row,config:{...row.config,run:{state:'running',started_at:new Date().toISOString()}}}),false);
  assert.equal(publicState({...row,credentials_encrypted:'SECRET'}).credentials_encrypted,undefined);
});
test('mocked worker: tenant-scoped preview, apply, idempotency and failed fetch without content changes',async()=>{
  const tenant='00000000-0000-0000-0000-000000000099', type='00000000-0000-0000-0000-000000000088';
  let row={is_enabled:false,has_credentials:true,config:{settings}}, records=[], writeCount=0, fail=false, seq=0, ids=[id], lastCommit=false, builds=0;
  const previousSecret=process.env.SERVICEUP_CREDENTIALS_KEY;
  const pool={};
  process.env.SERVICEUP_CREDENTIALS_KEY='local-test-key';
  pool.connect=async()=>{
    let scoped;return {release(){},query:async(sql,args=[])=>{
      if(sql.includes('set_config')){scoped=args[0];return {rows:[]};}
      if(/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)){if(sql==='BEGIN')lastCommit=false;if(sql==='COMMIT')lastCommit=true;return {rows:[]};}
      assert.equal(scoped,tenant);
      if(sql.includes('pg_advisory_xact_lock')){assert.ok(args[0].endsWith(tenant));return {rows:[]};}
      assert.equal(args[0],tenant);
      if(sql.includes('credentials_encrypted IS NOT NULL'))return {rows:[structuredClone(row)]};
      if(sql.includes('pgp_sym_decrypt'))return {rows:[{secret:'{"api_key":"test-secret"}'}]};
      if(sql.includes('UPDATE tenant_integrations')){row.config=structuredClone(args[2]);return {rows:[]};}
      if(sql.includes('FROM content_types'))return {rows:[{id:type}]};
      if(sql.includes('FROM content_fields'))return {rows:fields};
      if(sql.includes('SELECT id,title,slug,status,data FROM entries'))return {rows:structuredClone(records)};
      if(sql.includes('INSERT INTO entries')){writeCount++;records.push(...JSON.parse(args[2]).map(v=>({...v,id:String(++seq)})));return {rows:[]};}
      if(sql.includes('UPDATE entries')){writeCount++;for(const x of JSON.parse(args[2])){const r=records.find(e=>e.id===x.id);r.title=x.title;r.data={...r.data,...x.data};}return {rows:[]};}
      throw Error('Unexpected SQL');
    }};
  };
  const fetchImpl=async(url)=>{
    if(fail) return {ok:false,status:403};
    if(url.includes('/channels?'))return {ok:true,json:async()=>({items:[{id:channel,contentDetails:{relatedPlaylists:{uploads:'u'}}}]})};
    if(url.includes('/playlistItems?'))return {ok:true,json:async()=>({items:ids.map(videoId=>({contentDetails:{videoId}}))})};
    return {ok:true,json:async()=>({items:ids.map(v=>video(v))})};
  };
  try{
    const q=mode=>tenantTransaction(tenant,db=>queue(db,tenant,mode,1),pool);
    await q('preview');await processTenant({id:tenant},{dbPool:pool,fetchImpl});assert.equal(row.config.run.state,'succeeded');assert.equal(row.config.run.result.created,1);assert.equal(writeCount,0);
    await q('sync');await processTenant({id:tenant},{dbPool:pool,fetchImpl});assert.equal(row.config.run.state,'succeeded');assert.equal(writeCount,1);assert.equal(records.length,1);assert.equal(records[0].status,'draft');
    await q('sync');await processTenant({id:tenant},{dbPool:pool,fetchImpl});assert.equal(row.config.run.result.unchanged,1);assert.equal(writeCount,1);
    fail=true;await q('sync');await processTenant({id:tenant},{dbPool:pool,fetchImpl});assert.equal(row.config.run.state,'failed');assert.equal(writeCount,1);assert.match(row.config.run.error,/HTTP 403/);
    fail=false;ids=[id,id2];row.config.settings={...settings,new_status:'published'};
    await q('sync');await processTenant({id:tenant},{dbPool:pool,fetchImpl,publish(t){assert.equal(t.id,tenant);assert.equal(lastCommit,true);builds++;return true;}});
    assert.equal(records.length,2);assert.equal(records[0].status,'draft');assert.equal(records[1].status,'published');assert.equal(builds,1);
  }finally{if(previousSecret===undefined)delete process.env.SERVICEUP_CREDENTIALS_KEY;else process.env.SERVICEUP_CREDENTIALS_KEY=previousSecret;}
});

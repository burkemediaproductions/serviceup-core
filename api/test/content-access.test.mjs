import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {contentAllowed,needsPublish,validStatus,requireContent,permissionDefinitions} from '../lib/contentAccess.js';
import permissions from '../routes/permissions.js';
const empty=new Map();
test('old EDITOR/ADMIN keep defaults; VIEWER is read-only; custom roles start denied',()=>{
  for(const action of ['read','create','update','publish','delete']){
    assert.equal(contentAllowed('ADMIN',empty,action,'page'),true);
    assert.equal(contentAllowed('EDITOR',empty,action,'page'),true);
    assert.equal(contentAllowed('VIEWER',empty,action,'page'),action==='read');
    assert.equal(contentAllowed('AUTHOR',empty,action,'page'),false);
  }
});
test('explicit denial overrides editor; grants are collection-specific',()=>{
  const grants=new Map([['entries.read:page',false],['entries.create:bulletins',true],['entries.read:bulletins',true]]);
  assert.equal(contentAllowed('EDITOR',grants,'read','page'),false);
  assert.equal(contentAllowed('AUTHOR',grants,'create','bulletins'),true);
  assert.equal(contentAllowed('AUTHOR',grants,'create','page'),false);
  assert.equal(contentAllowed('AUTHOR',grants,'publish','bulletins'),false);
});
test('draft edits cannot alter or delete a published or archived record',()=>{
  for(const [before,after,result] of [[null,'draft',false],['draft','draft',false],['draft','published',true],['published','draft',true],['published','published',true],['published',null,true],['archived','draft',true],['draft',null,false]])assert.equal(needsPublish(before,after),result);
  for(const status of ['PUBLIC','private','',null])assert.equal(validStatus(status),false);
});
test('request-scoped permissions are isolated by tenant and grant checks fail closed',async()=>{
  const db={query:async(_sql,p)=>({rows:p[0]==='one'?[{permission_slug:'entries.read:page',allowed:true}]:[]})};
  const result={statusCode:200,status(n){this.statusCode=n;return this},json(v){this.body=v}};
  assert.equal(await requireContent({db,tenantId:'one',user:{role:'AUTHOR'}},result,'read','page'),true);
  assert.equal(await requireContent({db,tenantId:'two',user:{role:'AUTHOR'}},result,'read','page'),false);
  assert.equal(result.statusCode,403);
});
test('permissions endpoint exposes collection permissions with correct defaults and tenant-local grants',async()=>{
  const rows=[{role_slug:'AUTHOR',permission_slug:'entries.read:bulletins',allowed:true}];
  const types=[{slug:'bulletins',label_plural:'Sunday Bulletins'},{slug:'page',label_plural:'Pages'}];
  const app=express();app.use(express.json());app.use((req,res,next)=>{
    req.tenantId='t1';req.user={role:req.headers.role||'ADMIN'};req.db={query:async(sql,params)=>{
      if(/from content_types/i.test(sql))return {rows:types};
      if(/from public.permissions/i.test(sql))return {rows:[]};
      if(/from public.role_permissions/i.test(sql))return {rows:params?rows.filter(r=>r.role_slug===params[0]):rows};
      if(/from public.roles/i.test(sql))return {rows:['ADMIN','EDITOR','VIEWER','AUTHOR'].map(slug=>({slug,label:slug}))};
      throw Error('unexpected SQL '+sql);
    }};next();
  });app.use('/permissions',permissions);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.on('listening',r));const url='http://127.0.0.1:'+server.address().port+'/permissions';
  try{
    const all=await (await fetch(url)).json();assert.equal(all.permissions.length,10);
    assert.equal(all.effective_role_permissions.find(p=>p.role_slug==='EDITOR'&&p.permission_slug==='entries.publish:page').allowed,true);
    const own=await (await fetch(url+'/by-role/AUTHOR',{headers:{role:'AUTHOR'}})).json();
    assert.equal(own.find(p=>p.slug==='entries.read:bulletins').allowed,true);
    assert.equal(own.find(p=>p.slug==='entries.read:page').allowed,false);
    assert.equal((await fetch(url+'/by-role/ADMIN',{headers:{role:'AUTHOR'}})).status,403);
  }finally{await new Promise(r=>server.close(r))}
});

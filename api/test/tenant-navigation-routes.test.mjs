import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import router from '../routes/tenantTransfer.js';

// Real router and existing guard; all persistence is an in-memory tenant mock.
// No database, credentials, or real rebuild hook needed.
test('tenant transfer routes validate, dry run, import and round-trip grouped navigation without changing another tenant', async () => {
  const previousDirect = process.env.NETLIFY_BUILD_HOOK_URL;
  const previousMap = process.env.SERVICEUP_SITE_BUILD_HOOKS;
  delete process.env.NETLIFY_BUILD_HOOK_URL;
  delete process.env.SERVICEUP_SITE_BUILD_HOOKS;
  const original = {
    logoUrl: '/brand.png', theme: { mode: 'reading' }, navSidebar: [{ label:'Old', to:'/admin' }],
    navTopbarButtons: [{ label:'Keep', to:'/admin/my-profile' }], unrelated: { key:'value' },
  };
  const settings = new Map([['tenant-a', structuredClone(original)], ['tenant-b', { navSidebar:[{ label:'Other',to:'/admin' }] }]]);
  const other = structuredClone(settings.get('tenant-b'));
  let imports = 0;
  const writes = [];
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const tenant = req.get('x-test-tenant') || 'tenant-a';
    req.tenant = { slug: tenant, id:tenant };
    req.tenantId = tenant;
    req.user = { id:'test-user',role:req.get('x-test-role') || 'ADMIN' };
    req.db = { query: async (sql, params = []) => {
      const q = sql.trim().toLowerCase();
      if (q.startsWith('select value from app_settings')) return { rows:[{value:structuredClone(settings.get(tenant))}] };
      if (q.startsWith('select')) return { rows:[] }; // empty collections, no role permissions
      if (q.startsWith('savepoint') || q.startsWith('release savepoint')) return {rows:[]};
      if (q.startsWith('insert into app_settings')) {
        assert.equal(params[0], tenant);
        settings.set(tenant, JSON.parse(params[1]));
        writes.push('settings:'+tenant);
        return {rows:[]};
      }
      if (q.startsWith('insert into tenant_imports')) {
        assert.equal(params[0], tenant);
        assert.ok(JSON.parse(params[5]).settings);
        imports++;
        writes.push('history:'+tenant);
        return {rows:[{id:'import-'+imports,created_at:'test'}]};
      }
      throw Error('Unexpected query: '+q);
    }};
    next();
  }, router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject)});
  const base='http://127.0.0.1:'+server.address().port;
  const call=async(path,body,headers={})=>{
    const r=await fetch(base+path,{
      ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)}),
      headers:{'content-type':'application/json',...headers},
    });
    return {status:r.status,value:await r.json()};
  };
  const manifest={
    format:'serviceup-tenant-migration/v1',tenant_slug:'tenant-a',
    dashboard:{sidebar_navigation:[
      {label:'Dashboard',url:'/admin',roles:[]},
      {label:'Content',roles:['ADMIN','EDITOR'],target:'_blank',children:[
        {label:'Pages',url:'/admin/content/page',roles:['EDITOR']},
        {label:'Menus',url:'/admin/menus',roles:['ADMIN'],permission:'menus.manage',target:'_self'},
      ]},
    ]},
  };
  const body={manifest,sections:['dashboard'],dry_run:true};
  try {
    const validated=await call('/validate',{manifest});
    assert.equal(validated.status,200);assert.equal(validated.value.summary.dashboard_navigation,2);assert.equal(validated.value.summary.dashboard_navigation_children,2);
    assert.equal((await call('/validate',{manifest},{'x-test-tenant':'tenant-b'})).status,400);
    assert.equal((await call('/validate',{manifest},{'x-test-role':'VIEWER'})).status,403);
    assert.equal((await call('/validate',{manifest:null})).status,400);
    assert.equal((await call('/import',body)).value.dry_run,true);
    assert.equal(writes.length,0);assert.deepEqual(settings.get('tenant-a'),original);
    const bad=structuredClone(manifest);bad.dashboard.sidebar_navigation[1].children[0].url='javascript:alert(1)';
    assert.equal((await call('/import',{manifest:bad,sections:['dashboard'],dry_run:false})).status,400);
    assert.equal(writes.length,0);
    const applied=await call('/import',{...body,dry_run:false});
    assert.equal(applied.status,200,JSON.stringify(applied));assert.equal(applied.value.ok,true);
    assert.deepEqual(writes,['settings:tenant-a','history:tenant-a']);
    const after=settings.get('tenant-a');
    assert.equal(after.navSidebar[1].children[0].to,'/admin/content/page');
    assert.equal(after.navSidebar[1].children[1].permission,'menus.manage');
    assert.deepEqual(after.navSidebar[1].children[0].roles,['EDITOR']);
    assert.deepEqual(after.navTopbarButtons,original.navTopbarButtons);
    assert.deepEqual(after.theme,original.theme);assert.equal(after.logoUrl,original.logoUrl);
    assert.deepEqual(after.unrelated,original.unrelated);assert.deepEqual(settings.get('tenant-b'),other);
    const exported=await call('/export');
    assert.equal(exported.status,200);
    assert.equal(exported.value.dashboard.navigation[1].children[1].url,'/admin/menus');
    assert.equal(exported.value.dashboard.topbar_navigation[0].url,'/admin/my-profile');
    const roundtrip=await call('/import',{manifest:exported.value,sections:['dashboard'],dry_run:false});
    assert.equal(roundtrip.status,200);assert.deepEqual(settings.get('tenant-a'),after);
    // Simulate restoring a historical export with truncated navigation alongside
    // full raw settings. The complete existing child tree must be recovered.
    const historical=structuredClone(exported.value);
    historical.dashboard.navigation=after.navSidebar.map(i=>({label:i.label,url:i.to,roles:i.roles||[]}));
    assert.equal((await call('/import',{manifest:historical,sections:['dashboard'],dry_run:false})).status,200);
    assert.deepEqual(settings.get('tenant-a'),after);
    assert.deepEqual(settings.get('tenant-b'),other);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    if(previousDirect===undefined)delete process.env.NETLIFY_BUILD_HOOK_URL;else process.env.NETLIFY_BUILD_HOOK_URL=previousDirect;
    if(previousMap===undefined)delete process.env.SERVICEUP_SITE_BUILD_HOOKS;else process.env.SERVICEUP_SITE_BUILD_HOOKS=previousMap;
  }
});

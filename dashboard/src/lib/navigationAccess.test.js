import {test} from 'node:test';
import assert from 'node:assert/strict';
import {visibleNav} from './navigationAccess.js';
const editor={role:'EDITOR'},author={role:'AUTHOR'},admin={role:'ADMIN'},p=[{slug:'entries.read:announcements',allowed:true}];
test('menu respects permissions and roles, even if navigation allowed everyone',()=>{
  assert.equal(visibleNav({to:'/admin/content/announcements'},author,p),true);
  assert.equal(visibleNav({to:'/admin/content/page'},author,p),false);
  assert.equal(visibleNav({to:'/admin/settings'},editor,[]),false);
  assert.equal(visibleNav({to:'/admin/content/announcements',roles:['ADMIN']},author,p),false);
  assert.equal(visibleNav({to:'/admin/platform/clients'},admin,[]),false);
  assert.equal(visibleNav({to:'/admin/platform/clients'},{...admin,is_platform_admin:true},[]),true);
});

export function hasPermission(user, permissions, slug) {
  return !!user && (String(user.role).toUpperCase()==='ADMIN' || permissions.some(p=>p.slug===slug && p.allowed===true));
}
export function routePermission(to='') {
  const path=String(to||'').split(/[?#]/)[0].replace(/\/$/,'');
  const content=path.match(/^\/admin\/content\/([^/]+)/);
  if(content) return 'entries.read:'+content[1];
  if(/^\/admin\/settings\/integrations(?:\/|$)|^\/admin\/(gizmos|gadgets|gizmo-packs)(?:\/|$)/.test(path)) return 'integrations.manage';
  if(path==='/admin/settings'||/^\/admin\/(headers|footers)(?:\/|$)/.test(path)) return 'settings.manage';
  if(/^\/admin\/(settings|branding|quick-builder)(?:\/|$)/.test(path)) return 'roles.manage';
  if(path==='/admin/users')return 'users.manage';
  if(path==='/admin/taxonomies')return 'manage_content_types';
  if(path==='/admin/menus')return 'menus.manage';
  if(path==='/admin/profile')return 'profile.manage';
  if(path==='/admin/pixels')return 'pixels.manage';
  if(path==='/admin/activity')return 'activities.manage';
  return '';
}
export function visibleNav(item,user,permissions) {
  if(!user||!item)return false;
  const role=String(user.role||'').toUpperCase();
  if(Array.isArray(item.roles)&&item.roles.length&&!item.roles.some(r=>String(r).toUpperCase()===role))return false;
  if(item.to?.startsWith('/admin/platform/') && user.is_platform_admin!==true)return false;
  return [item.permission,routePermission(item.to)].filter(Boolean).every(p=>hasPermission(user,permissions,p));
}

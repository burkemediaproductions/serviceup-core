// Collection permissions reuse tenant-scoped role_permissions. Explicit collection
// grants override defaults, including explicit denials. No schema migration.
export const contentActions = ['read', 'create', 'update', 'publish', 'delete'];
export const contentPermission = (action, slug) => 'entries.' + action + ':' + slug;
export function contentAllowed(role, grants, action, slug) {
  role = String(role || '').toUpperCase();
  if (role === 'ADMIN') return true;
  if (!role || !contentActions.includes(action)) return false;
  const key = contentPermission(action, slug);
  if (grants.has(key)) return grants.get(key) === true;
  return role === 'EDITOR' || (role === 'VIEWER' && action === 'read');
}
export async function contentGrants(req) {
  if (!req._contentGrants) {
    req._contentGrants = new Map((await req.db.query(
      'select permission_slug, allowed from public.role_permissions where tenant_id=$1 and role_slug=$2',
      [req.tenantId, String(req.user?.role || '').toUpperCase()]
    )).rows.map(row => [row.permission_slug, row.allowed]));
  }
  return req._contentGrants;
}
export async function canContent(req, action, slug) {
  if (String(req.user?.role||'').toUpperCase()==='ADMIN') return true;
  return contentAllowed(req.user?.role, await contentGrants(req), action, slug);
}
export async function requireContent(req, res, action, slug) {
  if (await canContent(req, action, slug)) return true;
  res.status(403).json({error:'You do not have permission to '+action+' entries in this collection.'});
  return false;
}
export function validStatus(status) {
  return ['draft','published','archived'].includes(status);
}
// Editing or removing published entries, archiving, and publishing are all
// publishing privileges, not merely "edit". Draft contributors cannot unpublish.
export function needsPublish(previous, next) {
  return (previous != null && previous !== 'draft') || (next != null && next !== 'draft');
}
export async function permissionDefinitions(db) {
  const {rows} = await db.query('select slug,label_plural from content_types order by label_plural');
  return rows.flatMap(type => contentActions.map(action => ({
    slug:contentPermission(action,type.slug),
    label:({read:'View',create:'Add drafts',update:'Edit drafts',publish:'Publish / change published entries',delete:'Delete'})[action]+' · '+(type.label_plural||type.slug),
    description:'Collection: '+type.slug, collection:type.slug, action
  })));
}
export function effectivePermission(role, grants, definition) {
  return definition.collection ? contentAllowed(role,grants,definition.action,definition.collection)
    : String(role).toUpperCase()==='ADMIN' || grants.get(definition.slug)===true;
}

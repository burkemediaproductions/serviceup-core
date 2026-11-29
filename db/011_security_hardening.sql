-- Explicit public-content visibility and settings authorization.
-- Publishing status alone must never make a CRM content type public.

alter table public.content_types
  add column if not exists public_read_enabled boolean not null default false;

-- Backward compatibility for the established public CMS types. Everything
-- else remains private until an administrator explicitly enables it.
update public.content_types
   set public_read_enabled = true
 where lower(slug) in (
   'page', 'pages', 'article', 'articles', 'story', 'stories',
   'resource', 'resources', 'insight', 'insights'
 );

insert into public.permissions (tenant_id, slug, label, description)
select id, 'settings.manage', 'Manage settings', 'Change tenant-wide ServiceUp settings'
  from public.tenants
on conflict (tenant_id, slug) do update
  set label = excluded.label,
      description = excluded.description;

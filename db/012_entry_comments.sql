create table public.entry_comments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null default public.current_tenant_id() references public.tenants(id) on delete cascade,
  entry_id uuid not null references public.entries(id) on delete cascade,
  author_id uuid references public.users(id) on delete set null,
  body text not null check (char_length(btrim(body)) between 1 and 4000),
  created_at timestamptz not null default now()
);
create index entry_comments_lookup on public.entry_comments (tenant_id, entry_id, created_at desc, id);
alter table public.entry_comments enable row level security;
alter table public.entry_comments force row level security;
create policy tenant_isolation on public.entry_comments
  using (tenant_id = public.current_tenant_id())
  with check (tenant_id = public.current_tenant_id());
grant select, insert on public.entry_comments to serviceup_api;

-- İş Defteri application tables for Supabase.
-- Run once in Supabase Dashboard → SQL Editor using the project owner account.
-- The browser uses only a publishable key and signed-in Auth session. RLS scopes every row to auth.uid().

create table if not exists public.work_projects (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 100),
  scope text not null default 'company' check (scope in ('personal', 'company')),
  description text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, owner_id)
);

create table if not exists public.work_tasks (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title text not null check (length(btrim(title)) between 1 and 140),
  scope text not null default 'personal' check (scope in ('personal', 'company')),
  project_id uuid null,
  assignee text not null default '',
  due_date date null,
  priority text not null default 'medium' check (priority in ('high', 'medium', 'low')),
  status text not null default 'planned' check (status in ('planned', 'in_progress', 'postponed', 'completed', 'closed')),
  postpone_reason text not null default '',
  follow_up_date date null,
  description text not null default '',
  attachment_ids uuid[] not null default '{}'::uuid[],
  attachment_meta jsonb not null default '[]'::jsonb check (jsonb_typeof(attachment_meta) = 'array'),
  history jsonb not null default '[]'::jsonb check (jsonb_typeof(history) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, owner_id),
  constraint work_tasks_project_owner_fk
    foreign key (project_id, owner_id)
    references public.work_projects (id, owner_id),
  constraint work_tasks_postpone_fields_check
    check (status <> 'postponed' or (length(btrim(postpone_reason)) > 0 and follow_up_date is not null))
);

create table if not exists public.work_settings (
  owner_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  morning_time time not null default '09:00',
  evening_time time not null default '19:00',
  updated_at timestamptz not null default now()
);

create index if not exists work_projects_owner_updated_idx on public.work_projects (owner_id, updated_at desc);
create index if not exists work_tasks_owner_updated_idx on public.work_tasks (owner_id, updated_at desc);

alter table public.work_projects enable row level security;
alter table public.work_tasks enable row level security;
alter table public.work_settings enable row level security;

revoke all on table public.work_projects, public.work_tasks, public.work_settings from public, anon;
grant select, insert, update, delete on table public.work_projects, public.work_tasks, public.work_settings to authenticated;
grant usage on schema public to authenticated;

drop policy if exists work_projects_owner_all on public.work_projects;
create policy work_projects_owner_all on public.work_projects
  for all to authenticated
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);

drop policy if exists work_tasks_owner_all on public.work_tasks;
create policy work_tasks_owner_all on public.work_tasks
  for all to authenticated
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);

drop policy if exists work_settings_owner_all on public.work_settings;
create policy work_settings_owner_all on public.work_settings
  for all to authenticated
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);

create or replace function public.is_defteri_set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

revoke all on function public.is_defteri_set_updated_at() from public, anon;
grant execute on function public.is_defteri_set_updated_at() to authenticated;

drop trigger if exists work_projects_set_updated_at on public.work_projects;
create trigger work_projects_set_updated_at before update on public.work_projects
for each row execute function public.is_defteri_set_updated_at();

drop trigger if exists work_tasks_set_updated_at on public.work_tasks;
create trigger work_tasks_set_updated_at before update on public.work_tasks
for each row execute function public.is_defteri_set_updated_at();

drop trigger if exists work_settings_set_updated_at on public.work_settings;
create trigger work_settings_set_updated_at before update on public.work_settings
for each row execute function public.is_defteri_set_updated_at();

-- Private file bucket. Files live under {authenticated-user-id}/{task-id}/{file-id}-{filename}.
insert into storage.buckets (id, name, public)
values ('work-files', 'work-files', false)
on conflict (id) do update set public = false;

drop policy if exists work_files_owner_all on storage.objects;
create policy work_files_owner_all on storage.objects
  for all to authenticated
  using (
    bucket_id = 'work-files'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  )
  with check (
    bucket_id = 'work-files'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

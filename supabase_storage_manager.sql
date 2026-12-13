-- Storage Manager page support. Run once in the Supabase SQL editor.

-- 1) Allow deleting files from the installation-files bucket.
--    Without this policy, Supabase silently deletes nothing. The Storage
--    Manager page runs a preflight check and refuses to delete until this exists.
drop policy if exists "work-order-pdfs delete" on storage.objects;
create policy "work-order-pdfs delete"
  on storage.objects for delete
  using (bucket_id = 'work-order-pdfs');

drop policy if exists "work_order_files delete" on storage.objects;
create policy "work_order_files delete"
  on storage.objects for delete
  to anon, authenticated
  using (bucket_id = 'work_order_files');

drop policy if exists "installation-files delete" on storage.objects;
create policy "installation-files delete"
  on storage.objects for delete
  using (bucket_id = 'installation-files');

-- 2) Read-only usage report (per bucket) for the Storage Manager page.
create or replace function public.get_storage_usage()
returns table (bucket_id text, file_count bigint, total_bytes bigint)
language sql
security definer
set search_path = public, storage
as $$
  select o.bucket_id::text,
         count(*)::bigint,
         coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint
  from storage.objects o
  group by o.bucket_id
  order by 3 desc;
$$;

-- 3) Read-only database size.
create or replace function public.get_database_size()
returns bigint
language sql
security definer
set search_path = public
as $$
  select pg_database_size(current_database())::bigint;
$$;

grant execute on function public.get_storage_usage() to anon, authenticated;
grant execute on function public.get_database_size() to anon, authenticated;

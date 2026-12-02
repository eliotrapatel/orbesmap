-- ORBES Trips — lot « avatar » (photo de profil), Dec 2026.
-- Paste in the Supabase SQL editor (Dashboard → SQL Editor → New query → paste → Run). Safe to run twice, any time
-- after saas-16.sql. Nothing breaks before it runs: choosing a photo answers « La photo de profil n'est pas encore
-- disponible. Réessayez plus tard. » and nothing else changes (no profile is touched, every bubble keeps its initial);
-- the 2 new steps are simply not recorded.
--
-- 1. storage bucket « avatars »: public read by URL (each file has an unguessable random name, a new one on every
--    change), 1 MB at most per file (the app sends well under 150 KB), JPEG and WebP only.
-- 2. storage.objects policies: a signed-in person writes, replaces, deletes and lists only the folder named after
--    their own id (<user id>/<random>.jpg|webp), one level, never another person's folder; no listing for anyone else.
-- 3. event_names: the 2 steps of this lot (avatar_set, avatar_removed), accepted by saas-12's track_event.
-- Nothing else changes. Supabase forbids deleting storage rows by SQL: a deleted account's photo is removed by the app
-- (deleteMyAccount empties avatars/<user id>/ before delete_my_account).

-- 0. saas-16 must have run first (event_names of saas-15, trips_guard_deleted of saas-16)
do $$
begin
  perform 'public.event_names'::regclass;
  perform 'public.trips'::regclass;
  if not exists (select 1 from pg_trigger where tgname = 'trips_guard_deleted' and tgrelid = 'public.trips'::regclass) then
    raise exception 'Lancez d''abord supabase/saas-16.sql, puis ce fichier.';
  end if;
exception when undefined_table then
  raise exception 'Lancez d''abord supabase/saas-16.sql, puis ce fichier.';
end $$;

-- 1. the public bucket « avatars » (unguessable names; 1 MB; images only) ----------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 1048576, array['image/jpeg', 'image/webp'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- 2. only the owner of the folder <user id>/ writes, replaces, deletes, and sees its own list (needed by remove and by
--    the account deletion); a public bucket serves its files by URL without any select policy -------------------------
drop policy if exists "avatars owner read" on storage.objects;
create policy "avatars owner read" on storage.objects for select to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "avatars owner insert" on storage.objects;
create policy "avatars owner insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text
              and array_length(storage.foldername(name), 1) = 1 and lower(storage.extension(name)) in ('jpg', 'webp'));

drop policy if exists "avatars owner update" on storage.objects;
create policy "avatars owner update" on storage.objects for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text
              and array_length(storage.foldername(name), 1) = 1);

drop policy if exists "avatars owner delete" on storage.objects;
create policy "avatars owner delete" on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- 3. the steps of this lot (one row per name; nothing rewritten) ------------------------------------------------------
insert into public.event_names (name, lot) values
  ('avatar_set', 'avatar'),
  ('avatar_removed', 'avatar')
on conflict (name) do nothing;

-- check (optional)
-- select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'avatars';
-- select policyname, cmd, roles from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'avatars %';
-- select name from public.event_names where lot = 'avatar';

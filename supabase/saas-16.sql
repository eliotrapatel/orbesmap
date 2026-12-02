-- ORBES Trips — lot « trips » (renommer, supprimer, quitter, retirer un voyage), Dec 2026.
-- Paste in the Supabase SQL editor (Dashboard → SQL Editor → New query → paste → Run). Safe to run twice, any time
-- after saas-15.sql. Nothing breaks before it runs: the app already renames, deletes (soft delete), restores, leaves
-- and hides; before this file the 5 new steps are simply not recorded, a public link of a trip deleted offline stays
-- readable, and an invitation to a deleted trip can still be joined (the trip stays hidden).
--
-- 1. event_names: the 5 steps of this lot, accepted by saas-12's track_event (no function rewritten for them).
-- 2. trips_guard_deleted: only the owner deletes or restores a trip (the « deleted » / « deletedAt » fields), never
--    the two trips written in the code; covers upsert_trip and a direct write by an editor alike. The service key and
--    the SQL editor (no signed-in user) pass untouched.
-- 3. public_trip: a deleted trip's public link answers nothing (same function as saas-6.sql, one more condition).
-- 4. accept_invites: an invitation to a deleted trip is neither joined nor removed (it works again if the trip is
--    restored); same function as saas-3.sql otherwise.
-- Nothing else changes: no row is ever deleted (no purge after 30 days), and the RLS policies, upsert_trip,
-- upsert_place, trip_locked, my_plan, track_event, invite_preview and invite_claim stay as they are.

-- 0. the earlier files must have run first (event_names of saas-15, the trips and their roles, public links)
do $$
begin
  perform 'public.event_names'::regclass;
  perform 'public.trips'::regclass;
  perform 'public.trip_members'::regclass;
  perform 'public.trip_invites'::regclass;
  perform 'public.trip_links'::regclass;
  perform 'public.trip_role(text)'::regprocedure;
exception when undefined_table or undefined_function then
  raise exception 'Lancez d''abord supabase/saas.sql, saas-3.sql, saas-6.sql et saas-15.sql, puis ce fichier.';
end $$;

-- 1. the steps of this lot (one row per name; nothing rewritten) ------------------------------------------------------
insert into public.event_names (name, lot) values
  ('trip_renamed', 'trips'),
  ('trip_deleted', 'trips'),
  ('trip_restored', 'trips'),
  ('trip_left', 'trips'),
  ('trip_hidden', 'trips')
on conflict (name) do nothing;

-- 2. only the owner deletes / restores a trip; never the two trips of the code -----------------------------------------
-- A refused change of « deleted » / « deletedAt » is put back to what the row had (and its date in fieldsAt), the
-- other fields of the same write go through. The same values sent again (an editor re-sending the merged record) pass.
create or replace function public.trips_guard_deleted()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  k text;
  nfa jsonb;
  ofa jsonb;
begin
  -- the service key (api/prepare.ts, the cron) and the SQL editor
  if auth.uid() is null then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and (new.data -> 'deleted') is not distinct from (old.data -> 'deleted')
     and (new.data -> 'deletedAt') is not distinct from (old.data -> 'deletedAt') then
    return new;
  end if;
  if tg_op = 'INSERT' and not (new.data ? 'deleted') and not (new.data ? 'deletedAt') then
    return new;
  end if;
  if new.id not in ('sha-2026', 'gz-2026')
     and (tg_op = 'INSERT' or coalesce(public.trip_role(new.id) = 'owner', false)) then
    return new;
  end if;
  nfa := coalesce(new.data -> 'fieldsAt', '{}'::jsonb);
  ofa := case when tg_op = 'UPDATE' then coalesce(old.data -> 'fieldsAt', '{}'::jsonb) else '{}'::jsonb end;
  foreach k in array array['deleted', 'deletedAt'] loop
    if tg_op = 'UPDATE' and old.data ? k then
      new.data := jsonb_set(new.data, array[k], old.data -> k, true);
    else
      new.data := new.data - k;
    end if;
    if ofa ? k then
      nfa := jsonb_set(nfa, array[k], ofa -> k, true);
    else
      nfa := nfa - k;
    end if;
  end loop;
  new.data := jsonb_set(new.data, '{fieldsAt}', nfa, true);
  return new;
end;
$$;
revoke all on function public.trips_guard_deleted() from public, anon, authenticated;
drop trigger if exists trips_guard_deleted on public.trips;
create trigger trips_guard_deleted before insert or update on public.trips
  for each row execute function public.trips_guard_deleted();

-- 3. a deleted trip's public link answers nothing (api/preview.ts reads it through this function too) -------------------
create or replace function public.public_trip(p_slug text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'trip', (select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) from jsonb_each(t.data) as e(k, v)
             where k in ('code', 'title', 'subtitle', 'dateLabel', 'start', 'end', 'timezone', 'country', 'lang', 'center', 'days')),
    'places', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.place_id) || (
               select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) from jsonb_each(p.data) as f(k, v)
               where k in ('name', 'nameCn', 'address', 'addressCn', 'lat', 'lng', 'type', 'day', 'slot', 'duration', 'order',
                           'desc', 'why', 'highlights', 'tip', 'metro', 'website', 'hours', 'hoursText', 'price', 'source')))
      from public.places p
      where p.trip_id = t.id
        and coalesce(p.data ->> 'deleted', 'false') <> 'true' and coalesce(p.data ->> 'removed', 'false') <> 'true'
        and coalesce(p.data ->> 'type', '') <> 'hotel'), '[]'::jsonb)
  )
  from public.trip_links l join public.trips t on t.id = l.trip_id
  where l.slug = lower(p_slug) and l.active
    and coalesce(t.data ->> 'deleted', 'false') <> 'true';
$$;
revoke all on function public.public_trip(text) from public;
grant execute on function public.public_trip(text) to anon, authenticated;

-- 4. joining: the invitations of a deleted trip wait (neither joined nor removed) -------------------------------------
create or replace function public.accept_invites()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  n int := 0;
  me text;
begin
  select lower(email) into me from auth.users where id = auth.uid() and email_confirmed_at is not null;
  if me is null then return 0; end if;
  insert into public.trip_members (trip_id, user_id, role)
  select i.trip_id, auth.uid(), i.role from public.trip_invites i
   where lower(i.email) = me
     and not exists (select 1 from public.trips t where t.id = i.trip_id and coalesce(t.data ->> 'deleted', 'false') = 'true')
  on conflict (trip_id, user_id) do nothing;
  get diagnostics n = row_count;
  delete from public.trip_invites i
   where lower(i.email) = me
     and not exists (select 1 from public.trips t where t.id = i.trip_id and coalesce(t.data ->> 'deleted', 'false') = 'true');
  return n;
end;
$$;
revoke all on function public.accept_invites() from public, anon;
grant execute on function public.accept_invites() to authenticated;

-- check (optional): the 5 names are there, the trigger exists
-- select name from public.event_names where lot = 'trips';
-- select tgname from pg_trigger where tgrelid = 'public.trips'::regclass and tgname = 'trips_guard_deleted';

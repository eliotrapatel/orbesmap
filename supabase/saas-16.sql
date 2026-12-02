-- ORBES Trips — lot « trips » (renommer, supprimer, quitter, retirer un voyage), Dec 2026.
-- Paste in the Supabase SQL editor (Dashboard → SQL Editor → New query → paste → Run). Safe to run twice, any time
-- after saas-15.sql. Nothing breaks before it runs: the app already renames, deletes (soft delete), restores, leaves
-- and hides; before this file the 5 new steps are simply not recorded, a public link of a trip deleted offline stays
-- readable until the owner's phone is online again (the app closes it then), an invitation to a deleted trip can
-- still be joined (the trip stays hidden), the admin still counts deleted trips, and an editor could still change the
-- « deleted » field through a hand-made request (the app never offers it to an editor).
--
-- 1. event_names: the 5 steps of this lot, accepted by saas-12's track_event (no function rewritten for them).
-- 2. trips_guard_deleted: only the owner deletes or restores a trip (the « deleted » / « deletedAt » fields), never
--    the two trips written in the code; covers upsert_trip and a direct write by an editor alike. The service key and
--    the SQL editor (no signed-in user) pass untouched. A refused change is put back with a newer date, so the device
--    that sent it takes the row's value at its next sync and never sends it again.
--    upsert_trip: same function as saas.sql, except that it answers the row as saved (after this trigger), not its
--    own merge.
-- 3. trips_close_link_deleted: a trip that becomes deleted has its public link closed (a deletion made offline
--    included); restoring the trip never reopens it.
-- 4. public_trip: a deleted trip's public link answers nothing (same function as saas-6.sql, one more condition).
-- 5. accept_invites: an invitation to a deleted trip is neither joined nor removed (it works again if the trip is
--    restored); same function as saas-3.sql otherwise.
-- 6. admin: admin_overview counts the trips not deleted (same as saas-9.sql otherwise), admin_user marks a deleted
--    trip (« deleted », same as saas-5.sql otherwise), admin_people leaves deleted trips out of a person's travels
--    (same as saas-9.sql otherwise).
-- Nothing else changes: no row is ever deleted (no purge after 30 days), and the RLS policies, upsert_place,
-- trip_locked, my_plan, track_event, invite_preview and invite_claim stay as they are.

-- 0. the earlier files must have run first (event_names of saas-15, the trips and their roles, public links)
do $$
begin
  perform 'public.event_names'::regclass;
  perform 'public.trips'::regclass;
  perform 'public.trip_members'::regclass;
  perform 'public.trip_invites'::regclass;
  perform 'public.trip_links'::regclass;
  perform 'public.trip_role(text)'::regprocedure;
  perform 'public.upsert_trip(text, jsonb)'::regprocedure;
  perform 'public.admin_people(uuid)'::regprocedure;
  perform 'public.prepared_trips'::regclass;
exception when undefined_table or undefined_function then
  raise exception 'Lancez d''abord supabase/saas.sql, saas-3.sql, saas-5.sql, saas-6.sql, saas-9.sql et saas-15.sql, puis ce fichier.';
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
-- A refused change of « deleted » / « deletedAt » is put back to what the row had (false / null when it had none), with
-- a date just after the one sent (never the server's clock, so an owner's later change still wins): the device that
-- sent it takes the row's value (upsert_trip answers it, its own date is now older) instead of sending it again
-- forever. The other fields of the same write go through. The same values sent again (an editor re-sending the merged
-- record) pass.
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
  stamp numeric;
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
      new.data := jsonb_set(new.data, array[k], case when k = 'deleted' then 'false'::jsonb else 'null'::jsonb end, true);
    end if;
    stamp := greatest(
      coalesce(case when jsonb_typeof(ofa -> k) = 'number' then (ofa ->> k)::numeric end, 0),
      coalesce(case when jsonb_typeof(nfa -> k) = 'number' then (nfa ->> k)::numeric end, 0)) + 1;
    nfa := jsonb_set(nfa, array[k], to_jsonb(stamp), true);
  end loop;
  new.data := jsonb_set(new.data, '{fieldsAt}', nfa, true);
  return new;
end;
$$;
revoke all on function public.trips_guard_deleted() from public, anon, authenticated;
drop trigger if exists trips_guard_deleted on public.trips;
create trigger trips_guard_deleted before insert or update on public.trips
  for each row execute function public.trips_guard_deleted();

-- upsert_trip answers the row as saved (a change put back by the trigger above reaches the device that sent it);
-- same function as saas.sql otherwise
create or replace function public.upsert_trip(p_trip text, p_data jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  cur jsonb;
  res jsonb;
  fa jsonb;
  k text;
  v jsonb;
  in_at numeric;
  cur_at numeric;
  saved jsonb;
begin
  select data into cur from public.trips where id = p_trip for update;
  if cur is null then
    insert into public.trips (id, data, updated_at) values (p_trip, p_data, now())
    on conflict (id) do nothing
    returning data into saved;
    if found then return saved; end if;
    select data into cur from public.trips where id = p_trip for update;
    if cur is null then
      raise exception 'no access to this trip' using errcode = '42501';
    end if;
  end if;
  res := cur;
  fa := coalesce(cur -> 'fieldsAt', '{}'::jsonb);
  for k, v in select * from jsonb_each(p_data) loop
    continue when k in ('fieldsAt', 'updatedAt');
    in_at := coalesce((p_data -> 'fieldsAt' ->> k)::numeric, (p_data ->> 'updatedAt')::numeric, 0);
    cur_at := case when cur ? k then coalesce((fa ->> k)::numeric, (cur ->> 'updatedAt')::numeric, 0) else -1 end;
    if in_at >= cur_at then
      res := jsonb_set(res, array[k], v, true);
      fa := jsonb_set(fa, array[k], to_jsonb(in_at), true);
    end if;
  end loop;
  res := jsonb_set(res, '{fieldsAt}', fa, true);
  res := jsonb_set(res, '{updatedAt}', to_jsonb(greatest(coalesce((cur ->> 'updatedAt')::numeric, 0), coalesce((p_data ->> 'updatedAt')::numeric, 0))), true);
  if res is distinct from cur then
    update public.trips set data = res, updated_at = now() where id = p_trip
    returning data into saved;
    if found then return saved; end if;
  end if;
  return res;
end;
$$;
revoke all on function public.upsert_trip(text, jsonb) from public, anon;
grant execute on function public.upsert_trip(text, jsonb) to authenticated;

-- 3. a trip that becomes deleted: its public link closed (whoever's phone sent it, online or offline at the time) -------
create or replace function public.trips_close_link_deleted()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(new.data ->> 'deleted', 'false') = 'true' and coalesce(old.data ->> 'deleted', 'false') <> 'true' then
    update public.trip_links set active = false where trip_id = new.id and active;
  end if;
  return null;
end;
$$;
revoke all on function public.trips_close_link_deleted() from public, anon, authenticated;
drop trigger if exists trips_close_link_deleted on public.trips;
create trigger trips_close_link_deleted after update on public.trips
  for each row execute function public.trips_close_link_deleted();

-- 4. a deleted trip's public link answers nothing (api/preview.ts reads it through this function too) -------------------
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

-- 5. joining: the invitations of a deleted trip wait (neither joined nor removed) -------------------------------------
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

-- 6. admin: deleted trips are not counted (overview), marked on an account's sheet, left out of a person's travels ------
create or replace function public.admin_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'admin only' using errcode = '42501'; end if;
  return jsonb_build_object(
    'accounts', (select count(*) from auth.users),
    'accounts7', (select count(*) from auth.users where created_at > now() - interval '7 days'),
    'trips', (select count(*) from public.trips where coalesce(data ->> 'deleted', 'false') <> 'true'),
    'trips7', (select count(*) from public.trips where created_at > now() - interval '7 days' and coalesce(data ->> 'deleted', 'false') <> 'true'),
    'prepared30', (select count(*) from public.prepared_trips where at > now() - interval '30 days'),
    'pro', (select count(*) from public.pro_grants where until is null or until > now()),
    'waitlist', (select count(*) from public.waitlist),
    'aiToday', (select count(*) from public.ai_usage where at > now() - interval '24 hours'),
    'usdToday', (select coalesce(sum(usd), 0) from public.ai_usage where at > now() - interval '24 hours'),
    'usd30', (select coalesce(sum(usd), 0) from public.ai_usage where at > now() - interval '30 days'),
    'days', coalesce((
      select jsonb_agg(jsonb_build_object('day', d, 'calls', n, 'usd', u) order by d)
      from (select date_trunc('day', at)::date d, count(*) n, sum(usd) u from public.ai_usage
            where at > now() - interval '30 days' group by 1) s), '[]'::jsonb)
  );
end;
$$;
revoke all on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;

create or replace function public.admin_user(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'admin only' using errcode = '42501'; end if;
  return (
    select jsonb_build_object(
      'email', u.email, 'created_at', u.created_at, 'last_seen', u.last_sign_in_at, 'confirmed', u.email_confirmed_at is not null,
      'profile', coalesce((select p.data from public.profiles p where p.id = u.id), '{}'::jsonb),
      'pro', public.is_pro_user(u.id),
      'grant', (select jsonb_build_object('until', g.until, 'source', g.source) from public.pro_grants g where g.user_id = u.id),
      'admin', exists (select 1 from public.admins a where a.user_id = u.id),
      'waitlisted', exists (select 1 from public.waitlist w where w.user_id = u.id),
      'trips', coalesce((
        select jsonb_agg(jsonb_build_object('id', t.id, 'title', t.data ->> 'title', 'dates', t.data ->> 'dateLabel', 'role', m.role,
                                            'status', coalesce(t.data -> 'draft' ->> 'status', ''), 'created_at', t.created_at,
                                            'places', (select count(*) from public.places pl where pl.trip_id = t.id),
                                            'deleted', coalesce(t.data ->> 'deleted', 'false') = 'true')
                         order by t.created_at desc)
        from public.trip_members m join public.trips t on t.id = m.trip_id where m.user_id = u.id), '[]'::jsonb),
      'ai', jsonb_build_object(
        'calls30', (select count(*) from public.ai_usage x where x.user_id = u.id and x.at > now() - interval '30 days'),
        'usd30', (select coalesce(sum(usd), 0) from public.ai_usage x where x.user_id = u.id and x.at > now() - interval '30 days'),
        'calls', (select count(*) from public.ai_usage x where x.user_id = u.id),
        'usd', (select coalesce(sum(usd), 0) from public.ai_usage x where x.user_id = u.id),
        'tasks', coalesce((select jsonb_object_agg(task, n) from (select task, count(*) n from public.ai_usage x where x.user_id = u.id group by task) k), '{}'::jsonb)),
      'firstSeen', (select min(at) from public.events e where e.user_id = u.id),
      'firstRef', (select e.ref from public.events e where e.user_id = u.id and e.name = 'visit' and e.ref is not null order by e.at limit 1),
      'visitsBefore', (select count(*) from public.events e where e.user_id = u.id and e.name = 'visit' and e.at < u.created_at),
      'counts', coalesce((select jsonb_object_agg(name, n) from (select name, count(*) n from public.events e where e.user_id = u.id group by name) c), '{}'::jsonb),
      'events', coalesce((
        select jsonb_agg(jsonb_build_object('at', e.at, 'name', e.name, 'detail', e.detail, 'device', e.device, 'trip', e.trip_id, 'ref', e.ref) order by e.at desc)
        from (select * from public.events e where e.user_id = u.id order by e.at desc limit 200) e), '[]'::jsonb)
    )
    from auth.users u where u.id = p_user
  );
end;
$$;
revoke all on function public.admin_user(uuid) from public, anon;
grant execute on function public.admin_user(uuid) to authenticated;

create or replace function public.admin_people(p_user uuid default null)
returns table (user_id uuid, email text, created_at timestamptz, last_seen timestamptz, profile jsonb, trips jsonb, spend jsonb,
               expenses int, flights jsonb, hotels jsonb, places jsonb, seen jsonb, pro boolean)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then raise exception 'admin only' using errcode = '42501'; end if;
  return query
  with mine as (
    select m.user_id as uid, t.id as tid, t.data as td
    from public.trip_members m join public.trips t on t.id = m.trip_id
    where (p_user is null or m.user_id = p_user)
      and coalesce(t.data ->> 'deleted', 'false') <> 'true'
  ),
  exp as (
    select mi.uid, coalesce(nullif(s.data ->> 'category', ''), 'other') as cat,
           case when s.data ->> 'eur' ~ '^-?\d+(\.\d+)?$' then (s.data ->> 'eur')::numeric
                when s.data ->> 'currency' = 'EUR' and s.data ->> 'amount' ~ '^-?\d+(\.\d+)?$' then (s.data ->> 'amount')::numeric else 0 end as eur
    from mine mi join public.place_states s on s.trip_id = mi.tid
    where s.place_id like '\_exp:%' and coalesce(s.data ->> 'deleted', 'false') <> 'true'
  )
  select u.id, u.email::text, u.created_at, u.last_sign_in_at,
         coalesce(p.data, '{}'::jsonb) - 'fieldsAt',
         coalesce((select jsonb_agg(jsonb_build_object('id', mi.tid, 'title', mi.td ->> 'title', 'country', mi.td ->> 'country',
                   'start', mi.td ->> 'start', 'end', mi.td ->> 'end', 'mode', coalesce(mi.td ->> 'mode', 'leisure'),
                   'days', case when mi.td ->> 'start' ~ '^\d{4}-\d{2}-\d{2}$' and mi.td ->> 'end' ~ '^\d{4}-\d{2}-\d{2}$'
                                then greatest(1, ((mi.td ->> 'end')::date - (mi.td ->> 'start')::date) + 1) else 1 end,
                   'travellers', jsonb_array_length(coalesce(mi.td -> 'travellers', '[]'::jsonb))))
                   from mine mi where mi.uid = u.id), '[]'::jsonb),
         coalesce((select jsonb_object_agg(cat, round(total, 2)) from (select e.cat, sum(e.eur) as total from exp e where e.uid = u.id group by e.cat) x), '{}'::jsonb),
         (select count(*)::int from exp e where e.uid = u.id),
         coalesce((select jsonb_agg(f || jsonb_build_object('trip', mi.tid)) from mine mi, jsonb_array_elements(coalesce(mi.td -> 'flights', '[]'::jsonb)) f where mi.uid = u.id), '[]'::jsonb),
         coalesce((select jsonb_agg((mi.td -> 'hotel') || jsonb_build_object('trip', mi.tid, 'country', mi.td ->> 'country')) from mine mi where mi.uid = u.id and mi.td -> 'hotel' is not null), '[]'::jsonb),
         coalesce((select jsonb_object_agg(typ, n) from (
                   select coalesce(pl.data ->> 'type', 'ajout') as typ, count(*) as n from mine mi join public.places pl on pl.trip_id = mi.tid
                   where mi.uid = u.id and coalesce(pl.data ->> 'deleted', 'false') <> 'true' group by 1) y), '{}'::jsonb),
         jsonb_build_object(
           'cities', coalesce((select jsonb_agg(jsonb_build_object('city', c.city, 'country', c.country, 'n', c.n) order by c.n desc) from (
                     select ev.city, ev.country, count(*) as n from public.events ev where ev.user_id = u.id and ev.city is not null group by 1, 2 order by 3 desc limit 5) c), '[]'::jsonb),
           'os', coalesce((select jsonb_object_agg(o.os, o.n) from (select ev.os, count(*) as n from public.events ev where ev.user_id = u.id and ev.os is not null group by 1) o), '{}'::jsonb),
           'browsers', coalesce((select jsonb_object_agg(b.browser, b.n) from (select ev.browser, count(*) as n from public.events ev where ev.user_id = u.id and ev.browser is not null group by 1) b), '{}'::jsonb),
           'firstRef', (select ev.ref from public.events ev where ev.user_id = u.id and ev.ref is not null order by ev.at limit 1),
           'steps', (select count(*) from public.events ev where ev.user_id = u.id)
         ),
         public.is_pro_user(u.id)
  from auth.users u
  left join public.profiles p on p.id = u.id
  where p_user is null or u.id = p_user
  order by u.created_at desc
  limit 2000;
end;
$$;
revoke all on function public.admin_people(uuid) from public, anon;
grant execute on function public.admin_people(uuid) to authenticated;

-- check (optional): the 5 names are there, the trigger exists
-- select name from public.event_names where lot = 'trips';
-- select tgname from pg_trigger where tgrelid = 'public.trips'::regclass and tgname in ('trips_guard_deleted', 'trips_close_link_deleted');

-- Run once in the Supabase SQL editor, after 006.
-- 1. Friend codes stay visible on the Host tab (stored next to the hash).
-- 2. Removes the Add a friend function.
-- 3. Adds job status (lines, scores, rankings) and a host_status report for the Host tab.
-- Existing codes were stored as hashes only, so they can't be shown. Use New code once
-- per person on the Host tab; from then on the code stays on the table.

alter table public.players add column if not exists code_plain text;

create or replace function public._create_player(p_name text, p_host boolean default false) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare c text;
begin
  c := public._new_code(p_name);
  insert into public.players (name, code_hash, code_plain, is_host)
  values (p_name, crypt(c, gen_salt('bf')), c, p_host);
  return c;
end $$;

create or replace function public.host_list_players(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'host', is_host, 'active', active, 'code', code_plain) order by name)
                   from public.players), '[]'::jsonb);
end $$;

create or replace function public.host_reset_code(p_token uuid, p_player uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  p public.players;
  c text;
begin
  perform public._host(p_token);
  select * into p from public.players where id = p_player;
  if p.id is null then raise exception 'Unknown player'; end if;
  c := public._new_code(p.name);
  update public.players set code_hash = crypt(c, gen_salt('bf')), code_plain = c where id = p.id;
  delete from public.sessions where player_id = p.id;
  return jsonb_build_object('name', p.name, 'code', c);
end $$;

drop function if exists public.host_add_player(uuid, text);

create table if not exists public.sync_status (
  job text primary key,
  ran_at timestamptz not null default now(),
  ok boolean not null,
  detail text,
  credits_remaining int,
  credits_used int
);
alter table public.sync_status enable row level security;

create or replace function public.host_status(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  return jsonb_build_object(
    'jobs', coalesce((select jsonb_agg(jsonb_build_object('job', job, 'ran_at', ran_at, 'ok', ok, 'detail', detail,
                        'credits_remaining', credits_remaining, 'credits_used', credits_used) order by job) from public.sync_status), '[]'::jsonb),
    'db_bytes', pg_database_size(current_database()),
    'games_upcoming', (select count(*) from public.games where kickoff > now()),
    'games_with_lines', (select count(*) from public.games where kickoff > now() and line is not null),
    'players', (select count(*) from public.players where active),
    'picks', (select count(*) from public.picks),
    'rankings', (select count(*) from public.rankings)
  );
end $$;
revoke all on function public.host_status(uuid) from public;
grant execute on function public.host_status(uuid) to anon, authenticated;

notify pgrst, 'reload schema';

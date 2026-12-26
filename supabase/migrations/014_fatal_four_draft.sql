-- Run once in the Supabase SQL editor, after 013. It is safe to run again.
-- Adds two season-long mini games for 2027 and later: Fatal Four and the win-total draft.

-- One row per season. lock_at is the first kickoff of Week 1. The season games job keeps it current until it
-- passes; the date here is a stand-in until the schedule is out.
create table if not exists public.mg_seasons (
  season int primary key,
  lock_at timestamptz not null,
  updated_at timestamptz not null default now()
);
insert into public.mg_seasons (season, lock_at) values (2027, '2027-09-02 12:00 America/New_York') on conflict do nothing;

-- What each team has done in a season, filled by the season games job
create table if not exists public.team_seasons (
  season int not null,
  team text not null,
  w int not null default 0,              -- regular season only, without conference title games
  l int not null default 0,
  cfp_w int not null default 0,
  semi boolean not null default false,   -- reached the playoff semifinals
  champ boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (season, team)
);

-- Fatal Four: one bubble per player per season. changed_at is when the teams or champion last changed.
create table if not exists public.fatal_entries (
  season int not null references public.mg_seasons(season),
  player_id uuid not null references public.players(id) on delete cascade,
  name text not null,
  teams jsonb not null,
  champion text not null,
  changed_at timestamptz not null default now(),
  primary key (season, player_id)
);
-- Every save, kept for good
create table if not exists public.fatal_log (
  id bigint generated always as identity primary key,
  season int not null,
  player_id uuid not null,
  name text not null,
  teams jsonb not null,
  champion text not null,
  at timestamptz not null default now()
);

-- Win-total draft: the order is drawn once, then the picks go out and back (snake)
create table if not exists public.drafts (
  season int primary key references public.mg_seasons(season),
  player_ids uuid[] not null,
  rounds int not null default 8,
  started_at timestamptz not null default now()
);
create table if not exists public.draft_picks (
  season int not null references public.drafts(season) on delete cascade,
  n int not null,                        -- 0 is the first pick
  player_id uuid not null references public.players(id),
  team text not null,
  at timestamptz not null default now(),
  primary key (season, n),
  unique (season, team)
);

alter table public.mg_seasons enable row level security;
alter table public.team_seasons enable row level security;
alter table public.fatal_entries enable row level security;
alter table public.fatal_log enable row level security;
alter table public.drafts enable row level security;
alter table public.draft_picks enable row level security;
revoke all on public.mg_seasons, public.team_seasons, public.fatal_entries, public.fatal_log, public.drafts, public.draft_picks from anon, authenticated;

-- Everything both games show for one season (the latest when p_season is null).
-- Before the lock a player only sees their own bubble, and who else has one.
create or replace function public.get_season_games(p_token uuid, p_season int default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players; s public.mg_seasons; d public.drafts;
begin
  me := public._me(p_token);
  select * into s from public.mg_seasons where p_season is null or season = p_season order by season desc limit 1;
  if s.season is null then raise exception 'No such season'; end if;
  select * into d from public.drafts where season = s.season;
  return jsonb_build_object(
    'season', s.season,
    'seasons', (select jsonb_agg(season order by season desc) from public.mg_seasons),
    'lock_at', s.lock_at,
    'locked', now() >= s.lock_at,
    'players', (select coalesce(jsonb_agg(name order by name), '[]'::jsonb) from public.players where active),
    'teams', (select coalesce(jsonb_agg(jsonb_build_object('team', team, 'w', w, 'l', l, 'cfp_w', cfp_w, 'semi', semi, 'champ', champ) order by team), '[]'::jsonb)
      from public.team_seasons where season = s.season),
    'fatal', (select coalesce(jsonb_agg(
        case when now() >= s.lock_at or f.player_id = me.id
          then jsonb_build_object('player', p.name, 'name', f.name, 'teams', f.teams, 'champion', f.champion, 'at', f.changed_at)
          else jsonb_build_object('player', p.name) end order by f.changed_at, p.name), '[]'::jsonb)
      from public.fatal_entries f join public.players p on p.id = f.player_id where f.season = s.season),
    'draft', case when d.season is null then null else jsonb_build_object(
      'rounds', d.rounds,
      'order', (select jsonb_agg(p.name order by o.i) from unnest(d.player_ids) with ordinality o(id, i) join public.players p on p.id = o.id),
      'picks', (select coalesce(jsonb_agg(jsonb_build_object('player', p.name, 'team', k.team, 'at', k.at) order by k.n), '[]'::jsonb)
        from public.draft_picks k join public.players p on p.id = k.player_id where k.season = d.season)) end);
end $$;

create or replace function public.save_fatal(p_token uuid, p_season int, p_name text, p_teams jsonb, p_champion text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players; v_lock timestamptz; v_n int; v_teams jsonb;
  v_name text := left(coalesce(nullif(trim(p_name), ''), 'My bubble'), 40);
begin
  me := public._me(p_token);
  select lock_at into v_lock from public.mg_seasons where season = p_season for share;
  if v_lock is null then raise exception 'No such season'; end if;
  if clock_timestamp() >= v_lock then raise exception 'Bubbles are locked for the season'; end if;
  if p_teams is null or jsonb_typeof(p_teams) <> 'array' then raise exception 'Pick at least 4 teams'; end if;
  v_n := jsonb_array_length(p_teams);
  if v_n < 4 then raise exception 'Pick at least 4 teams'; end if;
  if (select count(distinct c.team) from jsonb_array_elements_text(p_teams) t join public.team_cards c on c.team = t) <> v_n then
    raise exception 'Each team has to be a different FBS team';
  end if;
  if p_champion is null or not p_teams ? p_champion then raise exception 'Your champion has to be in your bubble'; end if;
  select jsonb_agg(t order by t) into v_teams from jsonb_array_elements_text(p_teams) t;
  insert into public.fatal_entries as f (season, player_id, name, teams, champion, changed_at)
    values (p_season, me.id, v_name, v_teams, p_champion, clock_timestamp())
    on conflict (season, player_id) do update set name = excluded.name, teams = excluded.teams, champion = excluded.champion,
      changed_at = case when f.teams = excluded.teams and f.champion = excluded.champion then f.changed_at else excluded.changed_at end;
  insert into public.fatal_log (season, player_id, name, teams, champion, at) values (p_season, me.id, v_name, v_teams, p_champion, clock_timestamp());
  return jsonb_build_object('ok', true);
end $$;

-- The host starts the draft, which draws a random order from the active players.
create or replace function public.host_start_draft(p_token uuid, p_season int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_lock timestamptz; v_ids uuid[];
begin
  perform public._host(p_token);
  select lock_at into v_lock from public.mg_seasons where season = p_season;
  if v_lock is null then raise exception 'No such season'; end if;
  if now() >= v_lock then raise exception 'The season has already started'; end if;
  select array_agg(id order by gen_random_uuid()) into v_ids from public.players where active;
  if coalesce(array_length(v_ids, 1), 0) < 2 then raise exception 'A draft needs at least 2 players'; end if;
  insert into public.drafts (season, player_ids) values (p_season, v_ids) on conflict do nothing;
  if not found then raise exception 'The draft has already started'; end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.draft_pick(p_token uuid, p_season int, p_n int, p_team text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players; d public.drafts; v_n int; k int; i int;
begin
  me := public._me(p_token);
  select * into d from public.drafts where season = p_season for update;   -- one pick at a time
  if d.season is null then raise exception 'The draft has not started'; end if;
  select count(*) into v_n from public.draft_picks where season = p_season;
  k := array_length(d.player_ids, 1);
  if v_n >= k * d.rounds then raise exception 'The draft is over'; end if;
  i := v_n % k;
  if (v_n / k) % 2 = 1 then i := k - 1 - i; end if;
  if d.player_ids[i + 1] <> me.id then raise exception 'It is not your turn'; end if;
  -- p_n is the pick the player was looking at, so a double tap at the turn cannot use up both picks
  if p_n is distinct from v_n then raise exception 'That pick is already in'; end if;
  if not exists (select 1 from public.team_cards where team = p_team) then raise exception 'Not an FBS team'; end if;
  if exists (select 1 from public.draft_picks where season = p_season and team = p_team) then raise exception 'That team is taken'; end if;
  insert into public.draft_picks (season, n, player_id, team) values (p_season, v_n, me.id, p_team);
  return jsonb_build_object('ok', true);
end $$;

-- Takes back the last pick. With no picks left it cancels the draft, so a new order can be drawn.
create or replace function public.host_undo_draft(p_token uuid, p_season int, p_count int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  perform public._host(p_token);
  perform 1 from public.drafts where season = p_season for update;
  if not found then raise exception 'The draft has not started'; end if;
  select count(*) into v_n from public.draft_picks where season = p_season;
  if p_count is distinct from v_n then raise exception 'The draft has moved on. Try again.'; end if;
  if v_n = 0 then delete from public.drafts where season = p_season;
  else delete from public.draft_picks where season = p_season and n = v_n - 1; end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.get_season_games(uuid, int), public.save_fatal(uuid, int, text, jsonb, text), public.host_start_draft(uuid, int),
  public.draft_pick(uuid, int, int, text), public.host_undo_draft(uuid, int, int) from public;
grant execute on function public.get_season_games(uuid, int), public.save_fatal(uuid, int, text, jsonb, text), public.host_start_draft(uuid, int),
  public.draft_pick(uuid, int, int, text), public.host_undo_draft(uuid, int, int) to anon, authenticated;
grant all on public.mg_seasons, public.team_seasons to service_role;

notify pgrst, 'reload schema';

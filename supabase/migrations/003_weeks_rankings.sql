-- Run once in the Supabase SQL editor, after 002.
-- Adds: lines lock at kickoff for a week, several live weeks, deleting a week, and poll rankings.

alter table public.weeks add column if not exists lines_lock text not null default 'noon'
  check (lines_lock in ('noon','kickoff'));

create table if not exists public.rankings (
  team text primary key,
  rank int not null check (rank between 1 and 25),
  poll text not null check (poll in ('cfp','ap')),
  updated_at timestamptz not null default now()
);
alter table public.rankings enable row level security;

create or replace function public.game_lock_at(k timestamptz, mode text) returns timestamptz
language sql stable as $$
  select case when mode = 'kickoff' then k else least(k, public.line_lock_at(k)) end
$$;

create or replace function public.games_guard() returns trigger
language plpgsql as $$
declare mode text;
begin
  if tg_op = 'INSERT' or new.kickoff is distinct from old.kickoff or new.week_id is distinct from old.week_id then
    select w.lines_lock into mode from public.weeks w where w.id = new.week_id;
    new.line_locks_at := public.game_lock_at(new.kickoff, coalesce(mode, 'noon'));
  end if;
  if tg_op = 'UPDATE' and least(old.kickoff, coalesce(old.line_locks_at, old.kickoff)) <= now() then
    new.line := old.line;
    new.fav_side := old.fav_side;
  end if;
  if new.week_id is not null and (tg_op = 'INSERT' or new.week_id is distinct from old.week_id) then
    if (select count(*) from public.games g where g.week_id = new.week_id and g.id <> new.id) >= 12 then
      raise exception 'A week has at most 12 games';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

create or replace function public.get_week(p_token uuid, p_week uuid default null) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me public.players;
  w public.weeks;
begin
  me := public._me(p_token);
  if p_week is null then
    select * into w from public.weeks where published order by season desc, sort desc limit 1;
  else
    select * into w from public.weeks where id = p_week and published;
  end if;
  if w.id is null then
    return jsonb_build_object('week', null, 'players', '[]'::jsonb, 'games', '[]'::jsonb);
  end if;
  return jsonb_build_object(
    'week', jsonb_build_object('id', w.id, 'label', w.label, 'season', w.season, 'sort', w.sort, 'lines_lock', w.lines_lock),
    'players', (select coalesce(jsonb_agg(name order by name), '[]'::jsonb) from public.players where active),
    'games', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', g.id, 'name', g.name, 'away', g.away, 'home', g.home, 'kickoff', g.kickoff,
        'fav_side', g.fav_side, 'line', g.line,
        'line_lock', g.line_locks_at,
        'line_locked', now() >= least(g.kickoff, coalesce(g.line_locks_at, g.kickoff)),
        'status', case when g.status = 'final' then 'final' when now() >= g.kickoff then 'live' else 'open' end,
        'away_score', g.away_score, 'home_score', g.home_score,
        'period', g.period, 'possession', g.possession,
        'down_distance', g.down_distance, 'field_spot', g.field_spot,
        'mine', (select jsonb_build_object('winner', k.winner, 'spread', k.spread, 'line_seen', k.line_seen,
                                           'fav_seen', k.fav_seen, 'cleared', k.spread_cleared)
                 from public.picks k where k.game_id = g.id and k.player_id = me.id),
        'picked', (select count(*) from public.picks k join public.players pl on pl.id = k.player_id
                   where k.game_id = g.id and pl.active and (k.winner is not null or k.spread is not null)),
        'picks', case when now() >= g.kickoff then (
            select coalesce(jsonb_agg(jsonb_build_object('player', pl.name, 'winner', k.winner, 'spread', k.spread)), '[]'::jsonb)
            from public.picks k join public.players pl on pl.id = k.player_id
            where k.game_id = g.id and pl.active) else null end
      ) order by g.kickoff, g.id)
      from public.games g where g.week_id = w.id), '[]'::jsonb)
  );
end $$;

create or replace function public.list_weeks(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'season', season, 'label', label, 'sort', sort, 'lines_lock', lines_lock)
                                    order by season desc, sort desc)
                   from public.weeks where published), '[]'::jsonb);
end $$;

-- Weeks that still have a game to play. More than one can be live at once.
create or replace function public.live_weeks(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', w.id, 'label', w.label, 'season', w.season, 'sort', w.sort, 'lines_lock', w.lines_lock,
      'live', (select count(*) from public.games g where g.week_id = w.id and g.status <> 'final' and now() >= g.kickoff))
      order by w.season, w.sort)
    from public.weeks w
    where w.published and exists (select 1 from public.games g where g.week_id = w.id and g.status <> 'final')
  ), '[]'::jsonb);
end $$;

-- Switch a week between Friday-noon locks and kickoff locks. Lines that have already locked stay locked.
create or replace function public.host_set_week_options(p_token uuid, p_week uuid, p_lines_lock text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  if p_lines_lock not in ('noon', 'kickoff') then raise exception 'Unknown lock rule'; end if;
  if not exists (select 1 from public.weeks where id = p_week) then raise exception 'Unknown week'; end if;
  update public.weeks set lines_lock = p_lines_lock where id = p_week;
  update public.games set line_locks_at = public.game_lock_at(kickoff, p_lines_lock)
   where week_id = p_week and kickoff > now() and coalesce(line_locks_at, kickoff) > now();
  return jsonb_build_object('ok', true);
end $$;

-- Deletes a week and the picks made on its games. The games return to the feed.
create or replace function public.host_delete_week(p_token uuid, p_week uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  if not exists (select 1 from public.weeks where id = p_week) then raise exception 'Unknown week'; end if;
  delete from public.picks where game_id in (select id from public.games where week_id = p_week);
  delete from public.weeks where id = p_week;
  return jsonb_build_object('ok', true);
end $$;

-- Team ranks for the site: the playoff ranking when it is out, otherwise the AP poll.
create or replace function public.get_rankings(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((select jsonb_object_agg(team, jsonb_build_object('rank', rank, 'poll', poll)) from public.rankings), '{}'::jsonb);
end $$;

-- Existing games take their week's lock rule
update public.games g set line_locks_at = public.game_lock_at(g.kickoff, w.lines_lock)
  from public.weeks w where w.id = g.week_id and g.kickoff > now() and coalesce(g.line_locks_at, g.kickoff) > now();

revoke execute on function public.game_lock_at(timestamptz, text), public.live_weeks(uuid),
  public.host_set_week_options(uuid, uuid, text), public.host_delete_week(uuid, uuid), public.get_rankings(uuid) from public;
grant execute on function public.live_weeks(uuid), public.host_set_week_options(uuid, uuid, text),
  public.host_delete_week(uuid, uuid), public.get_rankings(uuid) to anon, authenticated;

notify pgrst, 'reload schema';

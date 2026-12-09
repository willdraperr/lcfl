-- Run this once in the Supabase SQL editor on a database that already has schema.sql.
-- Adds: lines that lock at noon, a note when a line moves under a pick, and champion removal.

alter table public.picks add column if not exists line_seen numeric(4,1);
alter table public.picks add column if not exists fav_seen text check (fav_seen in ('home','away'));
alter table public.picks add column if not exists spread_cleared boolean not null default false;
alter table public.games add column if not exists line_locks_at timestamptz;

-- When a game's line stops moving: noon Eastern on the game's own day, except Saturday and Sunday
-- games, which lock together at noon Friday. A game that kicks off before then locks at kickoff.
create or replace function public.line_lock_at(k timestamptz) returns timestamptz
language sql stable as $$
  select (date_trunc('day', k at time zone 'America/New_York')
          - case extract(dow from k at time zone 'America/New_York')
              when 6 then interval '1 day' when 0 then interval '2 days' else interval '0' end
          + interval '12 hours') at time zone 'America/New_York'
$$;

-- If the favorite changes before the line locks, spread picks no longer mean what they did.
-- Clear them, keep the winner, and flag the pick so the site can say so.
create or replace function public.games_fav_changed() returns trigger
language plpgsql as $$
begin
  update public.picks
     set spread = null, line_seen = null, fav_seen = null, spread_cleared = true, updated_at = now()
   where game_id = new.id and spread is not null;
  return null;
end $$;

create or replace function public.games_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' or new.kickoff is distinct from old.kickoff then
    new.line_locks_at := least(new.kickoff, public.line_lock_at(new.kickoff));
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

drop trigger if exists games_fav_changed on public.games;
create trigger games_fav_changed after update of fav_side on public.games
for each row when (old.fav_side is distinct from new.fav_side) execute function public.games_fav_changed();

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
    'week', jsonb_build_object('id', w.id, 'label', w.label, 'season', w.season, 'sort', w.sort),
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

create or replace function public.set_pick(p_token uuid, p_game uuid, p_winner text, p_spread text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  me public.players;
  g public.games;
  dog text;
begin
  me := public._me(p_token);
  select * into g from public.games where id = p_game;
  if g.id is null or not exists (select 1 from public.weeks where id = g.week_id and published) then
    raise exception 'This game is not open for picks';
  end if;
  if now() >= g.kickoff then
    raise exception 'This game has kicked off';
  end if;
  if p_winner is not null and p_winner not in ('home', 'away') then
    raise exception 'Winner must be home or away';
  end if;
  if p_spread is not null and p_spread not in ('fav', 'dog', 'ml') then
    raise exception 'Spread must be fav, dog or ml';
  end if;
  if p_spread is not null and g.fav_side is null then
    raise exception 'No line yet for this game';
  end if;
  if g.fav_side is not null then
    dog := case g.fav_side when 'home' then 'away' else 'home' end;
    if p_winner = dog and p_spread is not null and p_spread <> 'ml' then
      raise exception 'Only ML goes with the underdog';
    end if;
    if p_winner = g.fav_side and p_spread = 'ml' then
      raise exception 'ML is for the underdog';
    end if;
  end if;
  if p_winner is null and p_spread is null then
    delete from public.picks where player_id = me.id and game_id = g.id;
  else
    -- line_seen and fav_seen remember the line the player saw when choosing the spread.
    -- Changing only the winner keeps them, so a moved line stays flagged until acknowledged.
    insert into public.picks (player_id, game_id, winner, spread, line_seen, fav_seen, spread_cleared)
    values (me.id, g.id, p_winner, p_spread,
            case when p_spread is null then null else g.line end,
            case when p_spread is null then null else g.fav_side end, false)
    on conflict (player_id, game_id) do update set
      winner = excluded.winner,
      spread = excluded.spread,
      line_seen = case when excluded.spread is null then null
                       when public.picks.spread is not distinct from excluded.spread then public.picks.line_seen
                       else excluded.line_seen end,
      fav_seen = case when excluded.spread is null then null
                      when public.picks.spread is not distinct from excluded.spread then public.picks.fav_seen
                      else excluded.fav_seen end,
      spread_cleared = case when excluded.spread is not null then false else public.picks.spread_cleared end,
      updated_at = now();
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- The player has seen the moved line (or the cleared spread) and keeps their pick as it is.
create or replace function public.ack_line(p_token uuid, p_game uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.players;
  g public.games;
begin
  me := public._me(p_token);
  select * into g from public.games where id = p_game;
  if g.id is null then raise exception 'Unknown game'; end if;
  if now() >= g.kickoff then raise exception 'This game has kicked off'; end if;
  update public.picks
     set line_seen = case when spread is null then null else g.line end,
         fav_seen = case when spread is null then null else g.fav_side end,
         spread_cleared = false
   where player_id = me.id and game_id = g.id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.host_feed(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', g.id, 'name', g.name, 'away', g.away, 'home', g.home, 'kickoff', g.kickoff,
      'fav_side', g.fav_side, 'line', g.line, 'line_locks_at', g.line_locks_at, 'week_id', g.week_id) order by g.kickoff, g.id)
    from public.games g
    where g.week_id is not null or g.kickoff between now() - interval '1 day' and now() + interval '21 days'
  ), '[]'::jsonb);
end $$;

create or replace function public.host_clear_champion(p_token uuid, p_season int) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  delete from public.champions where season = p_season;
  return jsonb_build_object('ok', true);
end $$;

-- Existing games and picks
update public.games set line_locks_at = least(kickoff, public.line_lock_at(kickoff)) where line_locks_at is null;
update public.picks k set line_seen = g.line, fav_seen = g.fav_side
  from public.games g where g.id = k.game_id and k.spread is not null and k.line_seen is null;

revoke execute on function public.line_lock_at(timestamptz), public.games_fav_changed(),
  public.ack_line(uuid, uuid), public.host_clear_champion(uuid, int) from public;
grant execute on function public.ack_line(uuid, uuid), public.host_clear_champion(uuid, int) to anon, authenticated;

-- Make the API pick up the new functions right away
notify pgrst, 'reload schema';

-- Run once in the Supabase SQL editor, after 012. It is safe to run again.
-- Adds the poll history behind the Rankings tab, the saved Top 25 ballots, and the two teams of each
-- game in the season results, which the conference records on the Leaderboard need.

-- Every AP poll and playoff ranking of a season with the games between them, filled by the polls job
create table if not exists public.poll_history (
  season int not null,
  poll text not null check (poll in ('ap','cfp')),
  sort int not null,
  label text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (season, poll, sort)
);
alter table public.poll_history enable row level security;

-- Saved Top 25 ballots, at most three per player
create table if not exists public.ballots (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.players(id) on delete cascade,
  name text not null,
  teams jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.ballots enable row level security;

revoke all on public.poll_history, public.ballots from anon, authenticated;
grant all on public.poll_history to service_role;

create or replace function public.get_poll_history(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object('season', season, 'poll', poll, 'sort', sort, 'label', label, 'data', data) order by poll, sort)
    from public.poll_history where season = (select max(season) from public.poll_history)), '[]'::jsonb);
end $$;

-- Ballots are private: each player only ever sees and changes their own.
create or replace function public.list_ballots(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players;
begin
  me := public._me(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'teams', teams, 'updated_at', updated_at) order by updated_at desc)
    from public.ballots where player_id = me.id), '[]'::jsonb);
end $$;

create or replace function public.save_ballot(p_token uuid, p_id uuid, p_name text, p_teams jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players; v_id uuid; v_name text := left(coalesce(nullif(trim(p_name), ''), 'My Top 25'), 60);
begin
  me := public._me(p_token);
  if p_teams is null or jsonb_typeof(p_teams) <> 'array' or jsonb_array_length(p_teams) <> 25 then
    raise exception 'A ballot needs 25 teams';
  end if;
  if exists (select 1 from jsonb_array_elements(p_teams) t where jsonb_typeof(t) <> 'string' or length(t #>> '{}') not between 1 and 60)
     or (select count(distinct t) from jsonb_array_elements_text(p_teams) t) <> 25 then
    raise exception 'A ballot needs 25 different teams';
  end if;
  if p_id is not null then
    update public.ballots set name = v_name, teams = p_teams, updated_at = now()
      where id = p_id and player_id = me.id returning id into v_id;
    if v_id is null then raise exception 'That ranking no longer exists'; end if;
  else
    perform 1 from public.players where id = me.id for update;   -- two saves at once cannot both take the last place
    if (select count(*) from public.ballots where player_id = me.id) >= 3 then
      raise exception 'You already have 3 saved rankings. Delete one first.';
    end if;
    insert into public.ballots (player_id, name, teams) values (me.id, v_name, p_teams) returning id into v_id;
  end if;
  return jsonb_build_object('id', v_id);
end $$;

create or replace function public.delete_ballot(p_token uuid, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players;
begin
  me := public._me(p_token);
  delete from public.ballots where id = p_id and player_id = me.id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.season_results(p_token uuid, p_season int) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((
    select jsonb_agg(row_to_json(x) order by x.week_sort, x.kickoff, x.game_id, x.player)
    from (
      select w.sort as week_sort, w.label as week_label, g.id as game_id, g.kickoff, g.away, g.home, pl.name as player,
        case when k.winner is null then null
             when k.winner = (case when g.home_score > g.away_score then 'home' else 'away' end) then 'w' else 'l' end as pick,
        -- Spread rules: a favorite that wins by exactly the line is a push for every spread pick, ML included.
        -- Imported past games (no real score) also push when the underdog wins by exactly the line, which is how
        -- the spreadsheet scored them; a real game where the underdog wins by exactly the line is graded normally.
        -- Otherwise ML wins when the underdog wins outright, the favorite's line wins when the favorite covers,
        -- and the underdog's +x line wins only when the underdog covers but still loses the game.
        case when k.spread is null then null
             when abs(m.margin) = g.line and (m.margin > 0 or not g.scores_known) then 'p'
             when k.spread = 'ml' then (case when m.margin < 0 then 'w' else 'l' end)
             when k.spread = 'fav' then (case when m.margin > g.line then 'w' else 'l' end)
             else (case when m.margin > 0 and m.margin < g.line then 'w' else 'l' end) end as spread
      from public.games g
      join public.weeks w on w.id = g.week_id and w.published and w.season = p_season
      cross join public.players pl
      left join public.picks k on k.game_id = g.id and k.player_id = pl.id
      cross join lateral (select case g.fav_side when 'home' then g.home_score - g.away_score
                                                 else g.away_score - g.home_score end as margin) m
      where g.status = 'final' and g.fav_side is not null and pl.active
    ) x), '[]'::jsonb);
end $$;

revoke all on function public.get_poll_history(uuid), public.list_ballots(uuid), public.save_ballot(uuid, uuid, text, jsonb), public.delete_ballot(uuid, uuid) from public;
grant execute on function public.get_poll_history(uuid), public.list_ballots(uuid), public.save_ballot(uuid, uuid, text, jsonb), public.delete_ballot(uuid, uuid) to anon, authenticated;

notify pgrst, 'reload schema';

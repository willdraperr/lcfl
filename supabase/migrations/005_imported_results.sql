-- Run once in the Supabase SQL editor, after 004.
-- Lets past games be imported with only a winner and a cover, and keeps finished weeks out of the Host game list.

alter table public.games add column if not exists scores_known boolean not null default true;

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
        'down_distance', g.down_distance, 'field_spot', g.field_spot, 'scores_known', g.scores_known,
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


create or replace function public.host_feed(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', g.id, 'name', g.name, 'away', g.away, 'home', g.home, 'kickoff', g.kickoff,
      'fav_side', g.fav_side, 'line', g.line, 'line_locks_at', g.line_locks_at, 'week_id', g.week_id) order by g.kickoff, g.id)
    from public.games g
    where g.kickoff between now() - interval '1 day' and now() + interval '120 days'
       or (g.week_id is not null and exists (select 1 from public.games o where o.week_id = g.week_id and o.status <> 'final'))
  ), '[]'::jsonb);
end $$;


notify pgrst, 'reload schema';

-- Run once in the Supabase SQL editor, after 011.
-- A real game where the underdog wins by exactly the line is no longer a push: the favorite's spread pick
-- loses, ML wins, and the underdog +x pick loses. Imported past games keep the spreadsheet's push.

create or replace function public.season_results(p_token uuid, p_season int) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((
    select jsonb_agg(row_to_json(x) order by x.week_sort, x.kickoff, x.game_id, x.player)
    from (
      select w.sort as week_sort, w.label as week_label, g.id as game_id, g.kickoff, pl.name as player,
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

notify pgrst, 'reload schema';

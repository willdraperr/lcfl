-- Run once in the Supabase SQL editor, after 005.
-- Grades spreads the way the spreadsheet does: a margin equal to the line is a push for every spread pick,
-- and an underdog +x pick loses when the underdog wins outright (only ML wins then).

-- One row per player per finished game, for the leaderboard and past weeks.
-- pick and spread are 'w', 'l', 'p' (push) or null when the player made no pick.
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
        -- Spread rules, as the spreadsheet scores them: a final margin equal to the line (either way) is a push
        -- for every spread pick, ML included. Otherwise ML wins when the underdog wins outright, the favorite's
        -- line wins when the favorite covers, and the underdog's +x line wins only when the underdog covers but
        -- still loses the game.
        case when k.spread is null then null
             when abs(m.margin) = g.line then 'p'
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

-- Run once in the Supabase SQL editor, after 003.
-- The Host game list showed only games in the next 21 days. Bowls and playoff games are further out.
create or replace function public.host_feed(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', g.id, 'name', g.name, 'away', g.away, 'home', g.home, 'kickoff', g.kickoff,
      'fav_side', g.fav_side, 'line', g.line, 'line_locks_at', g.line_locks_at, 'week_id', g.week_id) order by g.kickoff, g.id)
    from public.games g
    where g.week_id is not null or g.kickoff between now() - interval '1 day' and now() + interval '120 days'
  ), '[]'::jsonb);
end $$;

notify pgrst, 'reload schema';

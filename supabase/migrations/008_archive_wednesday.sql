-- Run once in the Supabase SQL editor, after 007.
-- A week stays on the Picks tab until Wednesday at noon Eastern after its last game, then it moves to Weeks.
-- The week also stays while any of its games is not final.

create or replace function public.week_archive_at(p_week uuid) returns timestamptz
language sql stable set search_path = public as $$
  select (case when c > l then c else c + interval '7 days' end) at time zone 'America/New_York'
  from (
    select l, ((l::date + ((3 - extract(dow from l)::int + 7) % 7)) + time '12:00') as c
    from (select max(kickoff) at time zone 'America/New_York' as l from public.games where week_id = p_week) m
  ) t
$$;
revoke all on function public.week_archive_at(uuid) from public;

create or replace function public.live_weeks(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', w.id, 'label', w.label, 'season', w.season, 'sort', w.sort, 'lines_lock', w.lines_lock,
      'live', (select count(*) from public.games g where g.week_id = w.id and g.status <> 'final' and now() >= g.kickoff),
      'open', (select count(*) from public.games g where g.week_id = w.id and g.status <> 'final'))
      order by w.season, w.sort)
    from public.weeks w
    where w.published
      and (exists (select 1 from public.games g where g.week_id = w.id and g.status <> 'final')
           or coalesce(public.week_archive_at(w.id) > now(), false))
  ), '[]'::jsonb);
end $$;

notify pgrst, 'reload schema';

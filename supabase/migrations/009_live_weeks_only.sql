-- Run once in the Supabase SQL editor, after 008.
-- 1. The Host game list only offers upcoming games, plus the games of weeks that are still live.
-- 2. Only live weeks can be edited, published, unpublished or deleted. Archived weeks are permanent.
-- A week is live while it has a game that is not final (ignoring games more than 7 days old that never finished),
-- or until Wednesday noon ET after its last game, or while it has no games yet.

create or replace function public.week_is_live(p_week uuid) returns boolean
language sql stable set search_path = public as $$
  select not exists (select 1 from public.games where week_id = p_week)
      or exists (select 1 from public.games where week_id = p_week and status <> 'final' and kickoff > now() - interval '7 days')
      or coalesce(public.week_archive_at(p_week) > now(), false)
$$;
revoke all on function public.week_is_live(uuid) from public;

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
    where w.published and public.week_is_live(w.id)
  ), '[]'::jsonb);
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
    where (g.week_id is null and g.kickoff > now() and g.kickoff <= now() + interval '120 days')
       or (g.week_id is not null and public.week_is_live(g.week_id))
  ), '[]'::jsonb);
end $$;

create or replace function public.host_set_week_games(p_token uuid, p_week uuid, p_games uuid[], p_label text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  perform public._host(p_token);
  if not exists (select 1 from public.weeks where id = p_week) then
    raise exception 'Unknown week';
  end if;
  if not public.week_is_live(p_week) then
    raise exception 'This week is archived and can''t be changed';
  end if;
  if cardinality(coalesce(p_games, '{}')) > 12 then
    raise exception 'A week has at most 12 games';
  end if;
  if exists (select 1 from public.games where id = any(coalesce(p_games, '{}')) and week_id is distinct from p_week and kickoff <= now()) then
    raise exception 'Only upcoming games can be added to a week';
  end if;
  update public.games set week_id = null where week_id = p_week and not (id = any(coalesce(p_games, '{}')));
  update public.games set week_id = p_week
    where id = any(coalesce(p_games, '{}')) and (week_id is null or week_id = p_week);
  select count(*) into n from public.games where week_id = p_week;
  if n <> cardinality(coalesce(p_games, '{}')) then
    raise exception 'Some games are already in another week';
  end if;
  if p_label is not null then
    update public.weeks set label = p_label where id = p_week;
  end if;
  return jsonb_build_object('ok', true, 'games', n);
end $$;

create or replace function public.host_publish_week(p_token uuid, p_week uuid, p_published boolean default true) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  if not public.week_is_live(p_week) then
    raise exception 'This week is archived and can''t be changed';
  end if;
  if p_published and not exists (select 1 from public.games where week_id = p_week) then
    raise exception 'Add games before publishing';
  end if;
  update public.weeks set published = p_published where id = p_week;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.host_delete_week(p_token uuid, p_week uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  if not exists (select 1 from public.weeks where id = p_week) then raise exception 'Unknown week'; end if;
  if not public.week_is_live(p_week) then
    raise exception 'This week is archived and can''t be deleted';
  end if;
  delete from public.picks where game_id in (select id from public.games where week_id = p_week);
  delete from public.weeks where id = p_week;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.host_set_week_options(p_token uuid, p_week uuid, p_lines_lock text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  if p_lines_lock not in ('noon', 'kickoff') then raise exception 'Unknown lock rule'; end if;
  if not exists (select 1 from public.weeks where id = p_week) then raise exception 'Unknown week'; end if;
  if not public.week_is_live(p_week) then
    raise exception 'This week is archived and can''t be changed';
  end if;
  update public.weeks set lines_lock = p_lines_lock where id = p_week;
  update public.games set line_locks_at = public.game_lock_at(kickoff, p_lines_lock)
   where week_id = p_week and kickoff > now() and coalesce(line_locks_at, kickoff) > now();
  return jsonb_build_object('ok', true);
end $$;

notify pgrst, 'reload schema';

-- Lawrence College Football League: database schema
-- Run this once in the Supabase SQL editor.
--
-- Security model: every table is locked (row level security on, no policies), so the
-- public anon key cannot read or write any table directly. The site only talks to the
-- functions at the bottom, which check a login token, hide other people's picks until
-- a game kicks off, and refuse picks after kickoff. Lines and scores are written by the
-- scheduled job with the service role key, which bypasses row level security.

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------- tables ----------

create table public.players (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  code_hash text not null,
  code_plain text,
  is_host boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
-- exactly one host at a time
create unique index players_one_host on public.players (is_host) where is_host;

create table public.sessions (
  token uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.players(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '21 days'
);

create table public.login_attempts (
  at timestamptz not null default now(),
  ok boolean not null
);

create table public.weeks (
  id uuid primary key default gen_random_uuid(),
  season int not null,            -- start year, 2026 for 2026-27
  label text not null,            -- 'Week 13', 'Bowls', ...
  sort int not null,
  published boolean not null default false,
  lines_lock text not null default 'noon' check (lines_lock in ('noon','kickoff')),
  created_at timestamptz not null default now(),
  unique (season, sort)
);

create table public.games (
  id uuid primary key default gen_random_uuid(),
  external_id text unique,        -- id from the odds feed
  week_id uuid references public.weeks(id) on delete set null,
  name text,                      -- optional, for bowl games
  away text not null,
  home text not null,
  kickoff timestamptz not null,
  line_locks_at timestamptz,      -- the line stops moving here, see line_lock_at()
  fav_side text check (fav_side in ('home','away')),
  line numeric(4,1) check (line >= 0),   -- points the favorite gives
  status text not null default 'scheduled' check (status in ('scheduled','live','final')),
  away_score int,
  home_score int,
  period text,                    -- '2nd'
  possession text check (possession in ('home','away')),
  down_distance text,             -- '2nd & 6'
  field_spot text,                -- 'ALA 41'
  scores_known boolean not null default true,  -- false for imported past games that only have a winner and a cover
  updated_at timestamptz not null default now()
);
create index games_week on public.games (week_id);
create index games_kickoff on public.games (kickoff);

create table public.picks (
  player_id uuid not null references public.players(id) on delete cascade,
  game_id uuid not null references public.games(id) on delete cascade,
  winner text check (winner in ('home','away')),
  spread text check (spread in ('fav','dog','ml')),
  line_seen numeric(4,1),         -- the line the player saw when choosing the spread
  fav_seen text check (fav_seen in ('home','away')),
  spread_cleared boolean not null default false,  -- the favorite changed and the spread was cleared
  updated_at timestamptz not null default now(),
  primary key (player_id, game_id)
);

create table public.champions (
  season int primary key,
  player_id uuid not null references public.players(id)
);

create table public.rankings (
  team text primary key,
  rank int not null check (rank between 1 and 25),
  poll text not null check (poll in ('cfp','ap')),
  updated_at timestamptz not null default now()
);

alter table public.players enable row level security;
alter table public.sessions enable row level security;
alter table public.login_attempts enable row level security;

create table public.sync_status (
  job text primary key,
  ran_at timestamptz not null default now(),
  ok boolean not null,
  detail text,
  credits_remaining int,
  credits_used int
);
alter table public.sync_status enable row level security;

-- Team cards for the Top 25 builder (SP+ ratings and results), refreshed by the cards job
create table public.team_cards (
  team text primary key,
  sp_rank int,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.team_cards enable row level security;

-- Every AP poll and playoff ranking of a season with the games between them, filled by the polls job
create table public.poll_history (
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
create table public.ballots (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.players(id) on delete cascade,
  name text not null,
  teams jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.ballots enable row level security;

alter table public.weeks enable row level security;
alter table public.games enable row level security;
alter table public.picks enable row level security;
alter table public.champions enable row level security;
alter table public.rankings enable row level security;

-- ---------- game rules enforced in the database ----------

-- When a game's line stops moving: noon Eastern on the game's own day, except Saturday and Sunday
-- games, which lock together at noon Friday. A game that kicks off before then locks at kickoff.
create function public.line_lock_at(k timestamptz) returns timestamptz
language sql stable as $$
  select (date_trunc('day', k at time zone 'America/New_York')
          - case extract(dow from k at time zone 'America/New_York')
              when 6 then interval '1 day' when 0 then interval '2 days' else interval '0' end
          + interval '12 hours') at time zone 'America/New_York'
$$;

-- Once a game's line has locked its line and favorite are frozen, no matter who writes.
-- A week holds at most 12 games.
create function public.game_lock_at(k timestamptz, mode text) returns timestamptz
language sql stable as $$
  select case when mode = 'kickoff' then k else least(k, public.line_lock_at(k)) end
$$;

create function public.games_guard() returns trigger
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

create trigger games_guard before insert or update on public.games
for each row execute function public.games_guard();

-- If the favorite changes before the line locks, spread picks no longer mean what they did.
-- Clear them, keep the winner, and flag the pick so the site can say so.
create function public.games_fav_changed() returns trigger
language plpgsql as $$
begin
  update public.picks
     set spread = null, line_seen = null, fav_seen = null, spread_cleared = true, updated_at = now()
   where game_id = new.id and spread is not null;
  return null;
end $$;

create trigger games_fav_changed after update of fav_side on public.games
for each row when (old.fav_side is distinct from new.fav_side) execute function public.games_fav_changed();

-- ---------- internal helpers (not callable from the site) ----------

create function public._me(p_token uuid) returns public.players
language plpgsql security definer set search_path = public, extensions as $$
declare r public.players;
begin
  select p.* into r
  from public.sessions s join public.players p on p.id = s.player_id
  where s.token = p_token and s.expires_at > now() and p.active;
  if r.id is null then
    raise exception 'Not signed in' using errcode = '28000';
  end if;
  return r;
end $$;

create function public._host(p_token uuid) returns public.players
language plpgsql security definer set search_path = public, extensions as $$
declare r public.players;
begin
  r := public._me(p_token);
  if not r.is_host then
    raise exception 'Host only' using errcode = '42501';
  end if;
  return r;
end $$;

-- Code looks like DRA-7K4Q9M: three letters from the name, six random characters
-- from an alphabet with no look-alikes.
create function public._new_code(p_name text) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare
  alphabet constant text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  prefix text := upper(left(regexp_replace(p_name, '[^A-Za-z]', '', 'g'), 3));
  suffix text := '';
begin
  if length(prefix) < 3 then prefix := rpad(prefix, 3, 'X'); end if;
  for i in 1..6 loop
    suffix := suffix || substr(alphabet, 1 + (get_byte(gen_random_bytes(1), 0) % 32), 1);
  end loop;
  return prefix || '-' || suffix;
end $$;

-- Creates a player and returns the code. The hash is used to sign in; the code is kept so the host can show it.
create function public._create_player(p_name text, p_host boolean default false) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare c text;
begin
  c := public._new_code(p_name);
  insert into public.players (name, code_hash, code_plain, is_host)
  values (p_name, crypt(c, gen_salt('bf')), c, p_host);
  return c;
end $$;

revoke execute on function public._me(uuid), public._host(uuid), public._new_code(text),
  public._create_player(text, boolean) from public, anon, authenticated;

-- ---------- functions the site calls ----------

create function public.login(p_code text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  r public.players;
  t uuid;
  c text := upper(btrim(coalesce(p_code, '')));
begin
  delete from public.login_attempts where at < now() - interval '1 day';
  if (select count(*) from public.login_attempts where at > now() - interval '10 minutes' and not ok) >= 30 then
    return jsonb_build_object('error', 'Too many attempts, try again in a few minutes');
  end if;
  select * into r from public.players where active and code_hash = crypt(c, code_hash);
  if r.id is null then
    insert into public.login_attempts (ok) values (false);
    return jsonb_build_object('error', 'Code not recognized');
  end if;
  insert into public.login_attempts (ok) values (true);
  insert into public.sessions (player_id) values (r.id) returning token into t;
  return jsonb_build_object('token', t,
    'player', jsonb_build_object('id', r.id, 'name', r.name, 'host', r.is_host));
end $$;

create function public.logout(p_token uuid) returns void
language sql security definer set search_path = public as $$
  delete from public.sessions where token = p_token;
$$;

-- A published week with its games. p_week null means the latest published week.
-- Other players' picks only appear once a game has kicked off.
create function public.get_week(p_token uuid, p_week uuid default null) returns jsonb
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

create function public.list_weeks(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'season', season, 'label', label, 'sort', sort, 'lines_lock', lines_lock)
                                    order by season desc, sort desc)
                   from public.weeks where published), '[]'::jsonb);
end $$;


-- Pick rules: the winner can be home or away. With the underdog as winner only ML is allowed.
-- With the favorite as winner ML is not allowed. Both null clears the pick.
create function public.set_pick(p_token uuid, p_game uuid, p_winner text, p_spread text) returns jsonb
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
create function public.ack_line(p_token uuid, p_game uuid) returns jsonb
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

-- One row per player per finished game, for the leaderboard and past weeks.
-- pick and spread are 'w', 'l', 'p' (push) or null when the player made no pick.
create function public.season_results(p_token uuid, p_season int) returns jsonb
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

create function public.get_champions(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((select jsonb_agg(jsonb_build_object('season', c.season, 'name', p.name) order by c.season)
                   from public.champions c join public.players p on p.id = c.player_id), '[]'::jsonb);
end $$;

-- ---------- host only ----------

-- Upcoming games from the odds feed, plus anything already placed in a week.
create function public.host_feed(p_token uuid) returns jsonb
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

create function public.host_create_week(p_token uuid, p_season int, p_label text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare w public.weeks;
begin
  perform public._host(p_token);
  insert into public.weeks (season, label, sort)
  values (p_season, p_label, coalesce((select max(sort) from public.weeks where season = p_season), 0) + 1)
  returning * into w;
  return jsonb_build_object('id', w.id, 'season', w.season, 'label', w.label, 'sort', w.sort);
end $$;

-- Replaces the games of a week. At most 12, and a game can only be in one week.
create function public.host_set_week_games(p_token uuid, p_week uuid, p_games uuid[], p_label text default null) returns jsonb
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

create function public.host_publish_week(p_token uuid, p_week uuid, p_published boolean default true) returns jsonb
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

create function public.host_list_players(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'host', is_host, 'active', active, 'code', code_plain) order by name)
                   from public.players), '[]'::jsonb);
end $$;

create function public.host_reset_code(p_token uuid, p_player uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  p public.players;
  c text;
begin
  perform public._host(p_token);
  select * into p from public.players where id = p_player;
  if p.id is null then raise exception 'Unknown player'; end if;
  c := public._new_code(p.name);
  update public.players set code_hash = crypt(c, gen_salt('bf')), code_plain = c where id = p.id;
  delete from public.sessions where player_id = p.id;
  return jsonb_build_object('name', p.name, 'code', c);
end $$;

create function public.host_set_champion(p_token uuid, p_season int, p_player uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  insert into public.champions (season, player_id) values (p_season, p_player)
  on conflict (season) do update set player_id = excluded.player_id;
  return jsonb_build_object('ok', true);
end $$;

create function public.host_clear_champion(p_token uuid, p_season int) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  delete from public.champions where season = p_season;
  return jsonb_build_object('ok', true);
end $$;

-- Weeks that still have a game to play. More than one can be live at once.
create function public.week_archive_at(p_week uuid) returns timestamptz
language sql stable set search_path = public as $$
  select (case when c > l then c else c + interval '7 days' end) at time zone 'America/New_York'
  from (
    select l, ((l::date + ((3 - extract(dow from l)::int + 7) % 7)) + time '12:00') as c
    from (select max(kickoff) at time zone 'America/New_York' as l from public.games where week_id = p_week) m
  ) t
$$;
revoke all on function public.week_archive_at(uuid) from public;

create function public.week_is_live(p_week uuid) returns boolean
language sql stable set search_path = public as $$
  select not exists (select 1 from public.games where week_id = p_week)
      or exists (select 1 from public.games where week_id = p_week and status <> 'final' and kickoff > now() - interval '7 days')
      or coalesce(public.week_archive_at(p_week) > now(), false)
$$;
revoke all on function public.week_is_live(uuid) from public;

create function public.live_weeks(p_token uuid) returns jsonb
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

-- Switch a week between Friday-noon locks and kickoff locks. Lines that have already locked stay locked.
create function public.host_set_week_options(p_token uuid, p_week uuid, p_lines_lock text) returns jsonb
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

-- Deletes a week and the picks made on its games. The games return to the feed.
create function public.host_delete_week(p_token uuid, p_week uuid) returns jsonb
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

-- Team ranks for the site: the playoff ranking when it is out, otherwise the AP poll.
create function public.get_rankings(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((select jsonb_object_agg(team, jsonb_build_object('rank', rank, 'poll', poll)) from public.rankings), '{}'::jsonb);
end $$;


create function public.get_team_cards(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((select jsonb_agg(data order by sp_rank nulls last, team) from public.team_cards), '[]'::jsonb);
end $$;


create function public.get_poll_history(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object('season', season, 'poll', poll, 'sort', sort, 'label', label, 'data', data) order by poll, sort)
    from public.poll_history where season = (select max(season) from public.poll_history)), '[]'::jsonb);
end $$;

-- Ballots are private: each player only ever sees and changes their own.
create function public.list_ballots(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players;
begin
  me := public._me(p_token);
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'teams', teams, 'updated_at', updated_at) order by updated_at desc)
    from public.ballots where player_id = me.id), '[]'::jsonb);
end $$;

create function public.save_ballot(p_token uuid, p_id uuid, p_name text, p_teams jsonb) returns jsonb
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

create function public.delete_ballot(p_token uuid, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me public.players;
begin
  me := public._me(p_token);
  delete from public.ballots where id = p_id and player_id = me.id;
  return jsonb_build_object('ok', true);
end $$;

-- ---------- permissions ----------

revoke all on all tables in schema public from anon, authenticated;
revoke execute on all functions in schema public from public;

create function public.host_status(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._host(p_token);
  return jsonb_build_object(
    'jobs', coalesce((select jsonb_agg(jsonb_build_object('job', job, 'ran_at', ran_at, 'ok', ok, 'detail', detail,
                        'credits_remaining', credits_remaining, 'credits_used', credits_used) order by job) from public.sync_status), '[]'::jsonb),
    'db_bytes', pg_database_size(current_database()),
    'games_upcoming', (select count(*) from public.games where kickoff > now()),
    'games_with_lines', (select count(*) from public.games where kickoff > now() and line is not null),
    'players', (select count(*) from public.players where active),
    'picks', (select count(*) from public.picks),
    'rankings', (select count(*) from public.rankings)
  );
end $$;
revoke all on function public.host_status(uuid) from public;
grant execute on function public.host_status(uuid) to anon, authenticated;

grant execute on function
  public.login(text), public.logout(uuid), public.get_week(uuid, uuid), public.list_weeks(uuid),
  public.set_pick(uuid, uuid, text, text), public.ack_line(uuid, uuid), public.season_results(uuid, int), public.get_champions(uuid),
  public.host_feed(uuid), public.host_create_week(uuid, int, text),
  public.host_set_week_games(uuid, uuid, uuid[], text), public.host_publish_week(uuid, uuid, boolean),
  public.host_list_players(uuid), public.host_reset_code(uuid, uuid), public.host_status(uuid),
  public.host_set_champion(uuid, int, uuid), public.host_clear_champion(uuid, int),
  public.live_weeks(uuid), public.host_set_week_options(uuid, uuid, text), public.host_delete_week(uuid, uuid), public.get_rankings(uuid), public.get_team_cards(uuid),
  public.get_poll_history(uuid), public.list_ballots(uuid), public.save_ballot(uuid, uuid, text, jsonb), public.delete_ballot(uuid, uuid)
to anon, authenticated;

-- ---------- season-long mini games: Fatal Four and the win-total draft ----------

-- One row per season. lock_at is the first kickoff of Week 1. The season games job keeps it current until it
-- passes; the date here is a stand-in until the schedule is out.
create table public.mg_seasons (
  season int primary key,
  lock_at timestamptz not null,
  updated_at timestamptz not null default now()
);
insert into public.mg_seasons (season, lock_at) values (2027, '2027-09-02 12:00 America/New_York');

-- What each team has done in a season, filled by the season games job
create table public.team_seasons (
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
create table public.fatal_entries (
  season int not null references public.mg_seasons(season),
  player_id uuid not null references public.players(id) on delete cascade,
  name text not null,
  teams jsonb not null,
  champion text not null,
  changed_at timestamptz not null default now(),
  primary key (season, player_id)
);
-- Every save, kept for good
create table public.fatal_log (
  id bigint generated always as identity primary key,
  season int not null,
  player_id uuid not null,
  name text not null,
  teams jsonb not null,
  champion text not null,
  at timestamptz not null default now()
);

-- Win-total draft: the order is drawn once, then the picks go out and back (snake)
create table public.drafts (
  season int primary key references public.mg_seasons(season),
  player_ids uuid[] not null,
  rounds int not null default 8,
  started_at timestamptz not null default now()
);
create table public.draft_picks (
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
create function public.get_season_games(p_token uuid, p_season int default null) returns jsonb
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

create function public.save_fatal(p_token uuid, p_season int, p_name text, p_teams jsonb, p_champion text) returns jsonb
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
create function public.host_start_draft(p_token uuid, p_season int) returns jsonb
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

create function public.draft_pick(p_token uuid, p_season int, p_n int, p_team text) returns jsonb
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
create function public.host_undo_draft(p_token uuid, p_season int, p_count int) returns jsonb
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

-- Make the API pick up the new functions right away
notify pgrst, 'reload schema';

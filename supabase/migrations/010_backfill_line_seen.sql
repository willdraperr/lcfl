-- Run once in the Supabase SQL editor, after 009.
-- Spread picks made before migration 002 have no saved line, so the site can't tell when the line moves under them.
-- This saves the current line as the line they were made on, for games that haven't started.
-- A move that already happened can't be recovered; moves from now on will show the "Line moved" note.

update public.picks k
   set line_seen = g.line, fav_seen = g.fav_side
  from public.games g
 where g.id = k.game_id
   and k.spread in ('fav', 'dog')
   and k.line_seen is null
   and g.line is not null
   and g.kickoff > now();

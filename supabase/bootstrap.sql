-- Run once after schema.sql, in the Supabase SQL editor.
-- It creates the four players and shows each code one time. Copy the codes from the
-- result right away and send each person theirs. Only hashes are stored, so a lost
-- code can't be looked up; the host resets it from the Host tab instead.
-- Do not save this file with real codes in it.

select name, code from (
  select 1 as n, 'W. Draper'     as name, public._create_player('W. Draper', true)      as code
  union all
  select 2,      'S. Srivastava',          public._create_player('S. Srivastava', false)
  union all
  select 3,      'V. Kaushik',             public._create_player('V. Kaushik', false)
  union all
  select 4,      'R. Gavenda',             public._create_player('R. Gavenda', false)
) t order by n;

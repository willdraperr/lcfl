-- Run once in the Supabase SQL editor, after 010.
-- Adds the table and the read function behind the Top 25 builder's team cards.
-- The "Update team data" job in GitHub Actions fills the table.

create table if not exists public.team_cards (
  team text primary key,
  sp_rank int,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.team_cards enable row level security;
revoke all on public.team_cards from anon, authenticated;

create or replace function public.get_team_cards(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public._me(p_token);
  return coalesce((select jsonb_agg(data order by sp_rank nulls last, team) from public.team_cards), '[]'::jsonb);
end $$;
revoke all on function public.get_team_cards(uuid) from public;
grant execute on function public.get_team_cards(uuid) to anon, authenticated;

notify pgrst, 'reload schema';

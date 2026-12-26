# Database setup

1. Create a free project at supabase.com.
2. Open SQL Editor, paste `schema.sql`, run it.
3. Paste `bootstrap.sql`, run it, and copy the four codes it prints. They are shown once.
4. In Project Settings, API, copy the Project URL and the `anon` public key. Both are safe to put in the site.
5. Keep the `service_role` key private. It goes in this repo's GitHub Actions secrets (`SUPABASE_SERVICE_KEY`) for the lines and scores job, never in the site code.

The site only calls functions. Tables are locked to the public key, picks from other players stay hidden until a game kicks off, and the database refuses picks after kickoff, a 13th game in a week, and line changes after kickoff.

## Tests

The rules are tested against an in-memory Postgres:

    cd supabase/tests
    npm init -y && npm i @electric-sql/pglite
    node schema.test.mjs

## Lines and scores

Two GitHub Actions keep the games current. Add these repository secrets first (Settings, Secrets and variables, Actions): `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` and `ODDS_API_KEY`.

- **Update lines** runs every 3 hours and uses 1 Odds API credit per run, about 240 a month of the 500 free. It adds upcoming games, updates their spreads, and sets bowl names from ESPN. A line stops changing at kickoff, and the database refuses changes after that too.
- **Update scores** runs every 10 minutes, does nothing unless a game is on, and then writes score, quarter, possession and down and distance from ESPN's public scoreboard.

To run either one now, open the Actions tab, pick it, and click Run workflow. The log lists what changed.

The spread comes from one sportsbook at a time, in this order: DraftKings, FanDuel, BetMGM, Caesars, ESPN Bet, Bovada, then any other. Tests for the parsing: `node --test scripts/lib.test.mjs`.

## Line locks

A game's line stops moving at noon Eastern on its own day, except Saturday and Sunday games, which lock together at noon Friday. A game that kicks off before noon locks at kickoff. Picks stay open until kickoff.

Each spread pick remembers the line it was made on. If the line moves, the pick stays and the card shows a note with a Got it button. If the favorite changes, the spread pick is cleared, the winner pick stays, and the card says so. Pickem picks never depend on the line.

An existing database needs `migrations/002_line_lock_and_champions.sql` run once in the SQL editor. A new database only needs `schema.sql`.

## Weeks, lock rule and rankings (migration 003)

Run `migrations/003_weeks_rankings.sql` once in the SQL editor, after 002. It adds a lock rule per week
(Friday noon or kickoff), several live weeks at once, deleting a week, and a rankings table. A fresh
install gets all of this from `schema.sql`.

The rankings job (`node scripts/sync.mjs rankings`, workflow "Update rankings") runs every 6 hours. It stores the
College Football Playoff ranking when ESPN has one and the AP poll until then.

## Game list window and imported results (migrations 004 and 005)

Run `004_feed_window.sql` and then `005_imported_results.sql` once each. 004 lets the Host game list reach 120 days
ahead. 005 adds a flag for imported past games and keeps finished weeks out of the Host game list.

To bring past weeks in from the spreadsheet, download the season tab as CSV and run
`node scripts/import-sheet.mjs sheet.csv > import_past_weeks.sql`. The script prints any week where its
totals differ from the sheet. Then run the SQL file once in the SQL editor.

## Spread rules (migration 006)

Run `006_spread_rules.sql` once. It grades spreads the way the spreadsheet does: a final margin equal to the line,
in either direction, is a push for every spread pick (ML included), ML wins when the underdog wins outright, and an
underdog +x pick wins only when the underdog covers but still loses the game.

## Friend codes, job status and Add a friend (migration 007)

Run `007_codes_status.sql` once, after 006. Friend codes now stay on the Host tab. Codes made before this migration were
stored as hashes only and can't be shown, so press New code once per person; after that the code stays on the table.
The migration also removes `host_add_player`, adds a `sync_status` table that each job writes to, and adds `host_status`,
which feeds the System panel on the Host tab (last run of each job, Odds API credits, database size).

Note that the code is stored in the database next to the hash, so anyone with access to your Supabase project can read it.

## Weeks leave Picks on Wednesday at noon (migration 008)

Run `008_archive_wednesday.sql` once, after 007. A week stays on the Picks tab, as its own week button, until Wednesday at
noon Eastern after its last game, and then it appears only under Weeks. A week with any game that is not final stays on
Picks no matter what. The Picks tab opens on the week that still has open games.

## Filler picks for a missing week

If a player's picks are missing from the sheet for a week, `node scripts/import-sheet.mjs sheet.csv --fill "V. Kaushik|Week 2|8|4"`
adds made-up picks for that player and week with that many Pickem and Spread wins (here 8 and 4). The picks are chosen by a
seeded shuffle, so the same command always gives the same picks.

## Only live weeks can be changed (migration 009)

Run `009_live_weeks_only.sql` once, after 008. The Host game list now offers only upcoming games, plus the games of weeks
that are still live. Only a live week can be edited, published, unpublished or deleted; an archived week is permanent and
the database refuses changes to it. A week is live while it has an unfinished game (a game that never finished stops
counting after 7 days), until Wednesday noon ET after its last game, or while it has no games yet. A game that has already
started can't be added to a week.

## Adding filler picks to weeks that are already imported

`node scripts/import-sheet.mjs sheet.csv --fill "V. Kaushik|Week 2|8|4" --patch > filler.sql` writes SQL that adds only
those picks to the existing Week 2. It refuses to run if the player already has picks that week.
Add `--replace` to the same command to delete that player's picks for the week first and put the new filler in their place
(for example to change the counts). It is safe to run more than once.

## Line-moved notes for older picks (migration 010)

Run `010_backfill_line_seen.sql` once, after 009. Spread picks made before migration 002 had no saved line to compare with,
so a move under them showed no note. The migration saves the current line for those picks on games that haven't started.
The lines job now names each change (for example "BYU -1.5 to BYU -2.5") in its log and in the System panel.

## Top 25 team data

`011_team_cards.sql` adds the table behind the Top 25 mini game. The "Update team data" workflow fills it daily from collegefootballdata.com (SP+ ratings and game results). It needs a free API key from that site, saved as the GitHub secret `CFBD_API_KEY`.

## Poll history, Top 25 ballots and conference records (migration 013)

Run `013_polls_ballots.sql` once, after 012. It adds:

- `poll_history`, behind the Rankings tab. The "Update rankings" workflow fills it every 6 hours from collegefootballdata.com
  (`node scripts/sync.mjs polls`, same `CFBD_API_KEY` secret as the team data). It keeps every AP poll and playoff ranking of
  the season with the games played between them, so the chart can say what moved each team.
- `ballots`, the rankings saved in the Top 25 ballot mini game. Three per player at most, and each player only sees their own.
- the two teams of each game in `season_results`, which the conference records on the Leaderboard need.

Slot rules and scoring for the ballot are in `ballot-logic.js`, tested with `node --test scripts/ballot.test.mjs`.

## Fatal Four and the win-total draft (migration 014)

Run `014_fatal_four_draft.sql` once, after 013. It adds the two season-long mini games, starting with 2027.

- `mg_seasons` has one row per season with the lock time, the first kickoff of Week 1. The "Update team data" workflow also runs
  `node scripts/sync.mjs season`, which moves the lock to the real kickoff once the schedule is out, adds the next season
  each February, and fills `team_seasons` with wins, playoff wins, semifinalists and the champion.
- `fatal_entries` holds one bubble per player. The database hides other players' bubbles until the lock and refuses changes after it.
  `fatal_log` keeps every save.
- `drafts` and `draft_picks` hold the snake draft. The host starts it on the page, which draws a random order. The database checks
  whose turn it is. The host can take back the last pick. A draft has to start before the lock but may finish after it.
- Regular-season wins leave out conference title games. Each is worth 1 point, and each playoff win 2.

Standings rules are in `season-logic.js`, tested with `node --test scripts/season.test.mjs`.

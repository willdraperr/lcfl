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

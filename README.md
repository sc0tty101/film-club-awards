# Film Club Awards 2026

A small site for the Film Club End of Year Awards. Members pick their name, nominate films per category, then rank the locked shortlist. Scott (admin) locks categories and reveals each category's results on the night.

## How it works

1. **Nominate.** Each member adds up to 3 nominations per category: 2026 films are suggested, and free text is fine. Duplicates are merged, and nobody sees who nominated what.
2. **Lock.** In Admin, Scott locks a category once everyone has had a go. The nominations become the shortlist. Nominating gives no votes and no extra weight.
3. **Vote.** Everyone ranks the *whole* shortlist, including films they didn't nominate.
4. **Reveal.** In Admin, press Reveal on a category to show its whole podium and full results at once. Everyone's Results tab refreshes by itself.

### Showcase

Eddy Curry, Merrence Talick, Best and Worst Theme Week and Quote of the Year aren't voted on. On the Showcase tab, members share up to 3 entries in each. Those stay private until Scott presses Reveal showcase in Admin, which shows every entry with the names of the people who shared it. In Admin, Scott can also close submissions and remove entries.

### Stats

The Stats tab shows the 2026 club year from the sheet (weekly wins, last places, close votes, films that kept coming back). With TMDB it also shows the watched films: decades, runtimes, ratings, and the actors and directors we saw most. Then come awards nominations, and voting insights such as who's most in tune with the group, the closest finishes and multiple winners. Voting insights only cover revealed awards. Who nominated what stays hidden until Scott ticks "Show who nominated what" in Admin.

### Weeks

The Weeks tab (shareable at `/weeks`) recaps every 2026 week from the sheet, newest first: the films that were up against each other, who picked each, the votes, where each one finished (ties share a place, like =1st) and which one won. Week-off weeks (120, 124, 126, 127 and 129) are listed as "(Week off)". Search by film title to find what a film was up against. It uses only the sheet snapshot and the stored posters, with no TMDB calls, and nothing from the awards.

### Scoring

Borda ranked scoring. With N nominees, a #1 ranking earns N−1 points, #2 earns N−2, and so on down to 0 for last. Most points wins. A tie on points goes to whoever has more #1 votes, then more #2 votes, and so on. The full results also show who would have won under instant-runoff, for comparison.

## Deploy on Railway

1. In your Railway project: **New → GitHub Repo →** `sc0tty101/film-club-awards`.
2. **New → Database → PostgreSQL** in the same project.
3. On the app service, go to **Variables** and add:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}` (a reference to the database)
   - `ADMIN_PIN` = any PIN you like
   - `TMDB_API_KEY` = the same TMDB key the filmclubwithfriends service uses (posters and film details; the site works without it, just with no pictures)
4. Under **Settings → Networking**, click **Generate Domain** and share that link with the club.

Tables are created on first start. Every push to `main` redeploys.

Optional variables: `MEMBERS` (comma-separated, default `Andy,Bels,Camby,Scott,Trung`), `MAX_NOMINATIONS` (default 3), and `PGSSL=1` if you connect over Postgres's public URL.

## Posters and film details

With `TMDB_API_KEY` set, the app looks up every 2026 film on TMDB at start-up, plus each new nomination, and caches the result in the `film_meta` table (TMDB is asked once per title). Posters show in the nomination picker, the shortlists, the ballots, the results and the strip under the header. Performance nominations use the actor's photo where TMDB has one. If a film gets the wrong match, paste the right themoviedb.org link under Admin → Posters.

## Data

`data/cast-2026.json` lists the main cast of each 2026 Film of the Week, with its leads marked. The performance awards suggest from it plus the top-billed TMDB cast (`TMDB_CAST_PER_FILM`, default 12). Scene Stealer leaves out the leads and the top-billed name. `data/films-2026.json` is a snapshot of the 2026 weeks (Week 87 to 136) from the Film Club sheet, taken on 10 Dec 2026. Films watched after that can be added from Admin. `data/weeks-off-2026.json` lists the sheet's week-off weeks with their dates, for the Weeks tab. `data/sheet-extra-2026.json` holds the few sheet rows that name a member but no film (week-off rows); the sheet's member table counts them, so the Stats tab does too, and `npm test` checks the per-member numbers against the sheet. The categories and non-voting awards are listed in `lib/config.js`. They're added to the database on first start, and existing rows are never overwritten.

## Local

```
npm install
DATABASE_URL=postgres://localhost/fca ADMIN_PIN=1234 npm start
npm test
```

Railway builds from the `Dockerfile` (Node 22 on Alpine, `npm ci`), so the build doesn't depend on Railpack.

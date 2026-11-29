# College football live board + Monte Carlo simulator

Two pages served by one small Node server, built for Render.

- `/` is the board. Every game this week, Top 25 by default or all FBS, with score, clock, down and distance, a field strip
  showing the line of scrimmage and the line to gain, ESPN's win probability and the betting line. It refreshes every
  30 seconds and runs no simulations, so it's cheap to leave open.
- The board also ranks live games by **tension** (how close and how late, plus recent swings), flags **upset alerts** (a
  touchdown-plus underdog by the pregame line, or 10+ spots lower in the rankings, now at 35%+ to win), tags **big swings**
  (12%+ win-probability moves in the last 8 minutes), pins **starred teams** to the top, and can send browser
  **notifications** for your teams' scores and new upset alerts while the page is open. Stars, sort order and alerts are
  remembered in the browser.
- `/recap?event=ID` (or `/recap/ID`) is a recap for any game, finished or live: ESPN's win-probability chart, the five biggest
  plays, an excitement index (total win-probability movement), the winner's low point, lead changes, and how it went against
  the line. It has a share button and a one-tap 1200×630 share image drawn in the browser.
- Link previews: when a game or recap link is pasted into iMessage, WhatsApp, Slack, Discord, X and similar apps, their
  preview fetchers get a small page with the live score, win chance and a team logo.
- `/game?event=ID` (or `/game/ID`) is the simulator. It opens on a start screen with the matchup, the current situation and
  a choice of which team's win probability to show. Nothing simulates until you tap Go live. After that it pulls the game
  from ESPN every 30 seconds and re-runs 25,000 sims whenever the state changes.

## Files

```
server.mjs        static files (brotli/gzip, cached in memory) + /api/espn + /healthz. No dependencies.
api/espn.mjs      ESPN proxy. Every ESPN call is memoized for a few seconds, so many viewers cost one upstream request.
public/index.html the board
public/recap.html game recaps (win-probability chart, biggest plays, share image)
public/game.html  the simulator (engine and model tables are inline, ~1 MB raw, ~160 KB compressed)
render.yaml       Render blueprint
```

## Deploy on Render

1. Push this folder to a GitHub repo.
2. In Render: New > Blueprint, pick the repo. `render.yaml` sets up a Node web service with `node server.mjs`
   and a health check on `/healthz`. (Or New > Web Service with build command `npm install` and start command `npm start`.)
3. That's it. Render sets `PORT`; the server reads it.

The free plan sleeps after 15 minutes without traffic, and the first request after that takes 30 to 60 seconds to wake it.
For game days, the cheapest paid instance stays awake.

Run locally with `npm start` and open http://localhost:3000.

## API

`/api/espn` keeps every kind the old Netlify function had (`summary`, `find`, `team`, `list`, and the default
`?event=&date=` scoreboard entry) and adds two:

- `?kind=scoreboard&scope=top|fbs[&date=YYYYMMDD]`: trimmed games for the board, each with `fav` (pregame favourite),
  `progress`, and for live games `tension` (0-100), `wpNow`, `swing` and `upset`; finals get `upset`, `closeFinish` and `overtime`
- `?kind=card&event=ID[&date=YYYYMMDD]`: one game in the same shape, for the start screen

`/.netlify/functions/espn` still answers as an alias, so old bookmarks and cached pages keep working.

## Notes

- Polling is every 30 seconds (`LIVE.every` in game.html). ESPN's situation only carries the most recent play, so when two
  plays happen inside one 30-second window, the play log and model check see only the second. Drop `every` to 5000 if
  that matters more than request volume.
- The Top 25 filter uses ESPN's poll rank. Weeks with no ranked games fall back to all FBS games.
- Memory: ESPN game summaries are 1 to 3 MB each, and the game page's "Go live" asks for both teams' last 12 games. The proxy
  trims every ESPN response to the fields it uses right after parsing, caches only that, fetches at most 8 at a time, and caps the
  cache at 300 entries. (Caching full responses used to run the free 512 MB instance out of memory: exit status 134.)
- Tests can point the proxy at a stand-in for ESPN with the `ESPN_BASE` environment variable.
- Model, data sources and known limits are unchanged from v1.

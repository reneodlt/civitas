# Civitas

Civitas is a city-building game that runs inside a Reddit post. You buy land, zone it for homes, shops, offices and
industry, and lay the roads, rails and bus routes that join it all up. Every citizen is simulated: each has a home, a job
and a way of getting to it, and they go wherever the jobs are and sit in whatever traffic you leave them. Your city grows,
or stalls, from those choices.

**Who it is for:** anyone on Reddit who likes city builders or simulations. It is a single-player game; each player builds
their own city.

**Where it runs:** on a computer, in a desktop browser. The game needs a mouse and a large screen, so on a phone or tablet the
post shows a short note asking you to open it on a computer instead.

## How to play

1. Open a Civitas post. The post shows London as built in Civitas, playing as a short loop, with a **Play** button.
2. Click **Play**. The game opens in Reddit's large view.
3. Your Reddit username is filled in as the mayor's name. Click **Continue** to carry on with your city, or **Start a new
   city**. **New game…** lets you start from an empty map or try a sandbox with every building unlocked and unlimited funds.
4. Build. The top bar has the clock, pause and speed (1×, 2×, 4×), and **saves**. The keys: **Space** pauses, **+** and **-**
   change speed, **Ctrl/Cmd+S** saves. Hover over anything to see what it is; the goals card on the side suggests what to do
   next.
5. Close the large view whenever you like. The city is saved as you play (every 30 seconds, and whenever you close it), and
   is waiting when you come back, on any computer.

## Saves and your data

- If you are logged in to Reddit, your cities are saved with your Reddit account in this app's own storage on Reddit, so they
  survive app updates and follow you between computers. You can keep up to twelve saves; **saves → Saved cities** lists them
  and lets you load, rename, export or delete each one. **Export** downloads a copy of the city as a file, and **Import a file**
  opens one.
- If you are logged out you can still play. Your city is kept in your browser only, and a note suggests logging in to keep it.
- The only things stored are your saved cities (the map and its simulation, compressed) and their names, under your Reddit
  user ID. Civitas does not post, comment or vote for you, does not read your Reddit activity, and does not send any data
  outside Reddit. It makes no network requests to other sites.

## For moderators: setting it up

1. Install Civitas on your community from its page in the Apps directory.
2. Installing creates a first Civitas post. To make another one, open your community's menu (the **…** next to the community
   name) and choose **[Civitas] New Post**.
3. There is nothing to configure. Each player's cities are their own; posts are just ways in.

## Building it (developers)

The game itself is the offline build of [Civitas](https://github.com/reneodlt/civitas) (`packages/client`, local mode: the
whole simulation runs in a Web Worker in the browser). This folder wraps it as a Devvit Web app.

Needs Node 24.

1. At the repository root: `npm run build:local` (the offline build, into `packages/client/dist-local`).
2. Here: `npm run copy:civitas` copies it into `public/play/` (the `game` entry), dropping source maps, the service worker,
   the app manifest and the third-party analytics tag, and adding the `civitas-saves` tag that points saves at this app's
   server.
3. `npm run playtest` builds, uploads and installs on the playtest community; `npm run publish` files a review request.
4. Without Reddit: `npm run build:client && npm run local` serves `public/` at http://localhost:4190/splash.html and answers
   `/api/*` with the real server over an in-memory Redis, as a made-up logged-in player (`npm run local -- --logged-out` for
   the logged-out path).
5. `npm run copy:civitas:probe` instead of `copy:civitas` adds `probe.js` for a playtest: it reports what the webview allows
   (workers, IndexedDB, WebGL), page errors and frame rate to the playtest log. Never publish with it.

- `public/splash.html` + `src/client/splash.ts`: the post (inline view). The London loops in `public/showreel/` are filmed
  by `packages/client/scripts/showreel.mjs --set reddit` from the London sample city.
- `src/server/saves.ts`: the save endpoints (`/api/saves`, `/api/saves/get`, `/api/saves/put`, `/api/saves/remove`), kept in
  Redis per Reddit user. The game's side is `packages/client/src/local/remote.ts`.

Civitas is free software under the GNU AGPL v3 or later (see `LICENSE` at the repository root); its source is at
https://github.com/reneodlt/civitas.

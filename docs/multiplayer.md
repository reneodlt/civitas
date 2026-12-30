# Multiplayer: universes, charters and the server's own mayors

The game server has always run one shared live world that every browser joins. This is what it takes to open one to
the public, and how to run it. In short:

- A **universe** is a shared frontier world with a free charter, a road in and a gate for **every** mayor, where the
  single-player frontier (docs/first-five.md section 0) has one.
- Some of its charters are kept for **mayors the server plays** (bots), spread among the people's, so the first
  person to arrive has towns either side of theirs and not an empty map.
- **Sign-in** (docs/accounts.md) decides who is who. A public deployment can be a read-only showcase of the sample
  cities and an open universe at once.

## Running one

```sh
# dev: a universe with four bots that have six game days' start, and the test sign-in
START=universe BOTS=4 BOT_HEADSTART=6 DEV_AUTH_USERS="ana:test,ben:test" npm run dev

# production (the Dockerfile's image): London as the read-only landing, the universe behind Hanko sign-in
SPECTATE=demos DEFAULT_DEMO=london START=universe MAYORS=16 BOTS=5 BOT_HEADSTART=6 \
  HANKO_API_URL=https://<project-id>.hanko.io HANKO_AUDIENCE=civitas.example npm start
```

| Variable | Meaning |
| --- | --- |
| `START=universe` | A **new** live world is a universe. `START=frontier` is the single-charter frontier; neither: the Commons. The layout is saved with the world, so this only matters when one is made (first start, or after a `RESET`). |
| `MAYORS` | The most mayors it takes, people and bots together. Default 16, at most 64. Saved with the world. |
| `BOTS` | How many mayors the server plays. Default 0. May be raised or lowered between starts (below). |
| `BOT_HEADSTART` | Game days a new universe is played, flat out, before the first person is let in, so its towns are standing. Default 0. `/healthz` shows `ready: false` and the progress meanwhile. |
| `SPECTATE=demos` | The demos are a read-only showcase (as `SPECTATE=1`, docs/demo.md "A public showcase") and the live world is open to mayors who sign in. It needs `HANKO_API_URL` or `DEV_AUTH_USERS`: without sign-in the server says so and stays read-only. |

The page: `/` is the home page, whose Multiplayer section shows this server's world when it can be joined (its
mayors, how many the server plays, charters left) with **Sign in to play**; `/?world` is the live world itself,
whatever `DEFAULT_DEMO` says a bare page opens. `GET /api/universe` is what the home page reads: every mayor's name,
colour, rank, residents and road end, who is a bot, who is on, and the charters left. Nothing private is in it.

A world made before this (a Commons world, or a single frontier) is not turned into a universe: start a new one
(`touch data/RESET`, docs in the README) with `START=universe`.

## The layout

`packages/shared/src/universe.ts` has all of it, as pure functions of `{ pitch, max }`, which the world saves.

```
                 gate   regional road
   x:  -38 .. -34   -31  -30 ......... -20 ............ 11 ........... 65
        strip (nobody's)  |<- held for the charter as it grows (96 a side) ->|
                          |            |<-- charter 32x32 -->|
   row r:  [gate]====+====+============o road end (-10, r x 112)
                     |
                     |  112 tiles of country lane
                     |
   row r+1 [gate]====+=================o
```

- **Slots.** Slot `k` stands on row 0, 1, -1, 2, -2, ... (`slotRow`), `pitch` (112) tiles apart along y. Every slot
  is the origin's frontier moved to its row: the same 32×32 charter, the road end a third of the way in, the gate 14
  tiles west of it. Slot 0 is laid when the world is made; another is laid the moment a mayor is given it
  (`seed.ts openCharter`), so an empty universe is one road and a gate.
- **The regional road.** A country lane at x = -31 (`TRUNK_X`), crossing every road in between its gate and its
  charter. Opening a slot carries it from the nearest open row, so every town is on one road network from its first
  day: citizens look for work along roads, and a neighbour's vacancy can be reached.
- **Dry land.** Terrain is a function of the seed with a rise at the origin so the first charter is never a lake. A
  universe has that rise under every row (`makeTerrainSampler(seed, universe)`), so no mayor is dealt one either.
  The client's world map makes the same terrain from the `universe` in its welcome.
- **Held land.** Each slot's charter grows with rank to 96×96 (docs/ranks.md). That whole square (`slotReserve`) is
  held for the slot's mayor from the start, whoever they turn out to be: nobody else can buy in it, and nobody else
  can change the unclaimed land in it, which includes the mayor's road in. 16 tiles of open country lie between two
  squares; a City may buy there and beyond.
- **The strip.** x from -38 to -31 (`STRIP_X0`, `STRIP_X1`), for every y: the gates and the regional road. Nobody
  buys it and nobody builds on, bulldozes or sets rules on it.

## Joining

`net.ts enter` and `charter`. A newcomer to a universe is given the lowest free slot of their kind: a person the
lowest that is not kept for a bot, a bot the lowest that is. They get the charter as a parcel, `FRONTIER_MONEY`, and
a welcome whose `home` is their own road end, so the goals card, the camera and the rank card all point at their own
town. From there it is the frontier game (goals, camp, ranks, the overdraft) unchanged.

- **Full.** When every slot a person may take is held, a hello is refused ("This world has all the 16 mayors it
  takes") before any player record or account binding is made.
- **Returning.** A mayor who comes back is their player again and gets nothing new. With sign-in the account decides
  which player that is (docs/accounts.md).
- **Bots' names.** A bot's player can never be entered by a person, by name or by claiming it with an account.

## The server's own mayors

`packages/server/src/bots.ts`. A bot is a client. It is seated through `Net.addBot` (no hello, no sign-in), is given
a charter like anyone, and every change it makes is an intent on its own connection, checked and charged by the code
that checks a person's. It has no dev tools and no money a person would not have. It holds no chunk subscriptions,
so it costs the server no streaming: it reads the ground and its own treasury from the world, as a person reads them
off the screen.

- **How it plays.** Bot F's game (`loadtest/botf.ts`, the scripted player the ranks were tuned with): the opening
  street, a camp and six rows of homes, then cover, a park and a library, another builders' yard when lots wait,
  each technology on its list when ready and affordable, a substation per block once two storeys need power, a bus
  line, and the next block or row. It plays that game slowly, a move at a time, so its town grows well behind a keen person's.
- **Only in company.** A bot makes moves only while a person is in the world as a mayor (`Net.mayorsOn`). With
  nobody on it sits still: its town lives on as an absent person's does, and nothing new is laid. The one exception
  is `BOT_HEADSTART`, which is played before anyone can be let in.
- **So that they differ.** A bot's `style` comes from its name: the plan mirrored north to south or not, a move
  every six, nine or twelve game hours (two to four minutes at 1x: slow on purpose, `BOT_PACES`), and how many blocks it lays before it is content (5 to 23). That last one
  also bounds what the bots cost the simulation.
- **Which slots.** With `BOTS=n` the server keeps slots 1, 2, 4, 5, 7, 8, ... for them (`Net.botSlots`): two in
  every three after the first. A person gets 0, 3, 6, ...; on the map that is rows 0, +2, -3, +5, ..., each with a
  bot's row beside it. The people's slots never go to bots, so `MAYORS - BOTS` people fit.
- **Restarts.** The plan is kept on the bot's player record (`Player.plan`), which the snapshot saves, so a bot
  carries on from where it was. Raising `BOTS` seats more on the next start; lowering it leaves the extra towns in
  the world with nobody at the desk (still listed as bots).
- **Always labelled.** `PlayerDTO.bot` and `MayorInfo.bot` mark them wherever mayors are listed: the home page says
  how many of a world's mayors the server plays, and the in-game roster tags each one.

## Towns keep their own balance

Homes grow when there are more jobs than working-age people, and shops when there are more people than jobs
(`Simulation.growth`); newcomers come when there is a vacancy (`spawn`). Those counts were the whole world's, which
is right for one town and wrong for several: a newcomer's first streets would wait on whatever the rest of the world
happened to lack. In a universe each row is a **town** (`townAt`: the nearest row to a tile) with its own count of
jobs, adults and vacancies (`Simulation.towns`), and growth and arrivals read their own town's. A world that is not
a universe has one count, as before, so nothing else is retuned.

The towns share a road but not a labour market: a job search stops at the town's edge, a visitor leaves by the
gate of the town they came to, and an import lorry delivers in the town whose gate it came through. Without that
the regional road fills with people walking a hundred tiles to the next town's shops (measured: two workers in
three, ten game hours door to door). Commuting between towns wants a faster road first: see "Still to do".

## What a stranger cannot do

Beside the land rules above:

- **Public roads beside your land** (every world, not only universes): a road on unclaimed land that touches a
  parcel can be taken up by that parcel's owner, not by a third party. It is how the town is reached.
- **Rate.** One connection may send 40 changes at once and 12 a second after that (`GameConfig.rate`, set by the
  server's index.ts from `RATE_DEFAULT`; a local game and the load tests have none); more are dropped with "Slow down". Looking (subscriptions, inspects) is not limited there. A connection that says hello
  more than 30 times is closed, and a frame over a megabyte closes the socket.
- **Sign-in.** A name is not an identity on a public server: see docs/accounts.md.

## Your own server

Anyone can run the server that runs in public, on their own machine, and play on it. The image is the whole thing:
the client, the offline build and the world on one port.

```sh
# from the published image (.github/workflows/docker.yml pushes it to the GitHub Container Registry on every main)
docker run -d --name civitas -p 127.0.0.1:8080:8080 -v civitas-data:/data \
  -e START=universe -e BOTS=3 ghcr.io/<owner>/<repo>:latest

# or from a checkout: builds the image here and runs it the same way
docker compose up
```

Then open **http://localhost:8080** and choose Multiplayer: with no sign-in set, it asks for a mayor's name and you
are in. The world is in the `civitas-data` volume and outlives the container.

- **What you get** is the software and a new world of your own, not a copy of anyone's running world: a public
  server's world and its accounts stay on that server.
- **Friends.** Publish the port on your network (`-p 8080:8080`) and give them `http://<your-ip>:8080`. Without
  sign-in a name is all it takes to be a mayor, which is fine at home and wrong on the internet: there, set
  `HANKO_API_URL` (docs/accounts.md) and put TLS in front.
- **The home page says so.** A server started with `DOCKER_IMAGE=<image reference>` shows "Run your own server" with
  the `docker run` line for that image (`ServerConfig.image`).
- **Any page, any server.** The client talks to the server it was loaded from. `?ws=host:port` points a page at
  another one, with limits: plain `ws://` only (so not from an https page, and not to a server behind TLS), and only
  a server without sign-in. The plain way is to open the page the server itself serves.
- The source is AGPL-3.0-or-later: a server you change and let others play on must offer them its source.

## Checking it

- `npm run universe:check` (`packages/server/src/universe-check.ts`): slots and their roads, capacity, the land and
  protection rules, the rate limit, save and load, bots, towns.
- `npx tsx packages/server/src/loadtest/universe.ts`: bot F as a newcomer alone, first into an empty universe and
  into one with towns already standing; what the bots' towns do over twenty days; who commutes between towns; tick
  time.

## Still to do

1. **A Hanko project for the public server** and its `HANKO_API_URL` / `HANKO_AUDIENCE` (docs/accounts.md, "Still to
   do" 1 and 2), then `packages/server/servers.json` to `open`.
2. **Admin tools**: kick, ban an account, hand a mayor's town to the server or clear a charter (a mayor who leaves
   for good holds their slot for the life of the world).
3. **Chat and presence** beyond the roster.
4. **More than one column.** Rows run only north and south, so `MAYORS` much over 16 makes a long thin world. A
   second column west of the strip needs the charter's growth mirrored (`charterRing` grows east).
5. **Trade between towns**, and a faster class of regional road than a country lane once towns are big enough to
   commute between in numbers.
6. **Rail, pylons and tunnels across the strip** are refused for now along with everything else there.

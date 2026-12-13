# Fuse Circuit

Fuse Circuit is a browser arcade game by Kritecon. Drop bombs to clear obstacles, dodge chain reactions, and pick up power-ups. Play solo against bots or start an online room for friends.

## Game modes

Classic Arcade, Team Battle, Deathmatch, Coin Collector, Tile Conquest, King of the Hill, Survival, and Capture the Flag. Supported rosters have up to four participants, including bots.

## Run locally

Install Node.js 22 or later. Node.js 24 is recommended for running the test suite.

```sh
npm ci
npm start
```

Open [localhost:8080](http://localhost:8080). Choose **Solo Play** for a match that runs entirely in your browser. The local server also supports room-code multiplayer over HTTP.

For WebSocket multiplayer, leave the frontend server running and start a second terminal.

```sh
npm run dev:multiplayer
```

Open [localhost:8080 with WebSocket multiplayer](http://localhost:8080/?transport=ws) in two browser sessions. Create a room in one session and use Quick Play, the public room browser, or a room code in the other. Room state is simulated on a Cloudflare Durable Object and persisted to SQLite.

## Controls

| Input | Action |
| --- | --- |
| WASD or arrow keys | Move |
| Space | Place a bomb |
| Q | Throw a bomb when equipped |
| E | Remotely detonate eligible bombs when equipped |
| Touch controls | Move, place bombs, and use available abilities |

## Build and test

```sh
npm run build
npm test
npm run test:browser
```

Serve `dist/static/` with a static file server for browser-only Solo. For a hosted WebSocket build, set `FUSE_MULTIPLAYER_URL` to your secure Worker endpoint and `FUSE_HOSTED=1` before building. Configure the Worker to allow your frontend's exact origin. The browser suite expects Chrome or a Chromium executable set through `CHROME_BIN`.

| Area | Documentation |
| --- | --- |
| Gameplay and abilities | [Arcade rules](ARCADE.md) |
| Win conditions and scoring | [Game modes](MODES.md) |
| Lobbies and matchmaking | [Online play](ONLINE.md) |
| Worker and protocol | [Multiplayer architecture](MULTIPLAYER.md) |

The browser uses HTML5 Canvas 2D and Web Audio. Solo and multiplayer share the JavaScript simulation. The original sprite sheets can be regenerated with `python scripts/generate-release-art.py` and Pillow.

# Fuse Circuit

**Drop a bomb, find an escape route, and turn the next blast into a chain reaction.**

[**Play Fuse Circuit on Cloudflare**](https://fuse-circuit-bpx.pages.dev/)

Fuse Circuit is a top-down browser arcade game by **Kritecon**. Break through obstacles, collect power-ups, and outlast your rivals in arenas for up to four participants. Start a Solo match against bots, or create an online room and invite friends.

![Fuse Circuit match showing the arena, scoreboard, and player controls](docs/media/gameplay.png)

## Pick a mode

| Mode | Objective |
| --- | --- |
| Classic Arcade | Be the last pilot standing. |
| Team Battle | Outlast the opposing team. |
| Deathmatch | Score eliminations as pilots respawn. |
| Coin Collector | Collect coins and protect what you’ve earned. |
| Tile Conquest | Claim more of the arena than your rivals. |
| King of the Hill | Hold the control zone to score. |
| Survival | Survive successive waves of opponents. |
| Capture the Flag | Bring the enemy flag back to your base. |

**Keyboard** · Move with **WASD** or the **arrow keys**, place a bomb with **Space**, throw with **Q**, and remotely detonate eligible bombs with **E**. Advanced actions require the corresponding power-up. On a touch screen, use the on-screen movement and action buttons.

## Run locally

Use **Node.js 22+**. Node.js 24 is recommended for development.

```sh
npm ci
npm start
```

Open [localhost:8080](http://localhost:8080). Solo runs entirely in the browser. The local server also supports room-code multiplayer over HTTP.

For the WebSocket lobby, keep the frontend server running and start the Worker in a second terminal.

```sh
npm run dev:multiplayer
```

Open [localhost:8080 with WebSocket multiplayer](http://localhost:8080/?transport=ws). Create a room in one browser and join from another session using Quick Play, the public room browser, or a room code.

## Build and verify

```sh
npm run build
npm test
npm run test:browser
```

The build generates the deployable frontend in `dist/static/`. Serve that directory over HTTP to play Solo without a game server. For hosted multiplayer, build with `FUSE_MULTIPLAYER_URL` set to your secure Worker endpoint and `FUSE_HOSTED=1`, then configure that Worker to allow the frontend’s exact origin. The browser tests use Chrome or a Chromium executable supplied through `CHROME_BIN`.

## Project layout

| Location | What’s there |
| --- | --- |
| `index.html`, `game.js`, `modes.js` | Canvas UI and shared gameplay simulation |
| `multiplayer-worker.js`, `multiplayer-room.js` | WebSocket gateway and SQLite-backed room authority |
| `assets/` | Original pilot, obstacle, and power-up artwork |
| `tests/` | Engine, transport, persistence, and browser tests |
| `benchmarks/` | Simulation, latency, and storage benchmarks |
| `scripts/` | Artwork generation and deployment preparation |
| `docs/` | [Gameplay](docs/ARCADE.md), [modes](docs/MODES.md), [lobbies](docs/ONLINE.md), and [multiplayer architecture](docs/MULTIPLAYER.md) |

The game uses **Canvas 2D**, **Web Audio**, and a shared JavaScript simulation. Online room state and reconnection are managed by Cloudflare Durable Objects.

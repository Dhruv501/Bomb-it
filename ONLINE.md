# Fuse Circuit Online MVP

The WebSocket menu offers Quick Play, Browse Rooms, Create Room, and Join with Code. Players use the existing optional pilot name. The legacy HTTP transport keeps its existing code-based create/join workflow, and Solo remains entirely in the browser.

## Rooms and matchmaking

- Create Room defaults to Private. Private entries have no directory row and use the existing code and invitation flow. Public entries list mode, human and bot counts, open human slots, arena size, and status. The join button uses the existing public room code. Player names, room connections and session credentials stay out of the directory.
- Browse Rooms is request-driven. Each UI refresh has a three-second cooldown. The Worker coalesces directory lookups and caches successful results for three seconds per isolate. The configured room lease limits remain unchanged. Listing results contain at most 16 rooms. The UI may briefly display an out-of-date slot. The room confirms membership authoritatively on join.
- Quick Play searches open public lobbies in the selected game mode, checking up to four candidates in stable order. An unauthenticated upgraded Quick Play socket holds one slot for up to five seconds in the authoritative room. Closing the socket or completing authentication clears the hold. Direct joins respect pending claims, and the room rechecks its status, visibility, mode and capacity at authentication.
- If no candidate accepts the connection, Quick Play can open a new public lobby under the existing creation and resource limits. The host can invite someone, apply lobby bot settings, or choose Solo from the main menu. Independent creation requests can open separate rooms when no public lobby has been published yet. This MVP has no persistent matchmaking queue.
- Lobby settings, occupancy, and match phase changes trigger directory writes only when relevant metadata changes. Movement, bombs, ready toggles, and other gameplay snapshots do not write directory entries. Expired leases are filtered from queries and ordinary room release deletes the row. Listing and matchmaking each have a separate per-source burst window under the existing isolate-local connection protection.

## Lobby and replay

New WebSocket rooms use the ready system. Every connected guest marks ready before a host can start a fresh lobby match. Start serves as the host's confirmation. Applying settings clears readiness. Temporary departures block a fresh lobby start until the reconnect window closes or the player returns. Empty human seats and configured bots are displayed separately. A lone host may start with bots when the selected mode accepts the roster.

The host can apply the existing mode, team, arena and bot settings. Ready and Return to Lobby commands use normal durable outcomes. Play Again uses the existing host-only start and resource check. Returning a completed result to the lobby preserves scores until a fresh match starts. An incomplete series continues using its existing reopen flow. Main Menu leaves the room. The invitation URL carries the room code and deployment transport options only.

## Local verification

Use the pinned baseline workflow in local stabilization review and Node 24. Keep tests local.

```powershell
npm run build
npm test
node online.test.js
$env:FUSE_ONLINE_MVP = '1'
npm run test:browser
Remove-Item Env:FUSE_ONLINE_MVP
./stabilization.g2.run.ps1 -RuntimeManifest audit-results/6-runtime-sha256.json -Prefix 6-rerun -RepeatRooms 4 -RepeatCount 1
./stabilization.g2.run.ps1 -RuntimeManifest audit-results/6-runtime-sha256.json -Prefix 6-rerun -RenderRooms 4
```

The capacity tape preserves the established two four-human Classic and two two-human/two-bot Deathmatch workload. The benchmark and rendering witness are separate from the directory and Quick Play integration probes. These are shared-host local measurements. The approved pilot envelope and the production verification gates remain as documented at Step 5.5H.

## Resource overhead and verification

The isolated local fixture returned 107 JSON payload bytes for one directory entry. In that run public creation through first discovery took 72.1 ms, four parallel warm listing requests took 42.0 ms together, and two concurrent Quick Play handshakes with one existing slot and one fallback creation took 67.1 ms together. These elapsed times include the loopback client and runtime. Each listing is one Worker request. Listings within one three-second cache window share a coordinator read per isolate. Quick Play performs one coordinator search and up to four candidate room calls, with the existing reserve and activate calls only on fallback creation. Public metadata changes use one guarded directory row upsert. There is no directory update on a steady gameplay frame. Provider charges and cache hit rates remain unmeasured.

The local SQLite integration verified private exclusion, code joins, an unapproved origin, cancellation and expiration of pending slots, concurrent final-slot claims, fallback creation, configured admission failure, guest authorization, ready reset, duplicate starts, bot filling, host transfer, reconnect, and cleanup. The Chrome fixture verified discovery, invitation URL, Quick Play, readiness, Return to Lobby, rematch and reconnect. With Wrangler stopped, Solo made zero gameplay HTTP requests and opened zero new WebSockets. Static and legacy Worker builds passed. Earlier harness attempts were retained in the logs. Final acceptance runs use the corrected fixtures.

## Four-room regression result

The 300-second cohort used seed 5501 and 220 ms intention slots. It completed 3,032 ACKs with zero timeouts, rejections or late replies. The render witness used one Tile Conquest browser room and three background rooms, with two to three background rounds active during the sampling window.

| Measurement | 5.5H baseline evidence | Step 6 local run | Target |
|---|---:|---:|---:|
| ACK p50 | 10.64 ms | 11.02 ms | ≤15 ms |
| ACK p95 | 22.34 ms | 24.04 ms | ≤35 ms |
| ACK p99 | 31.73 ms | 32.80 ms | ≤75 ms |
| Browser input-to-canvas p95 | 55.7 ms, 60 frames | 58.9 ms, 12 frames | ≤100 ms |
| Simulation processing p95 | 1 ms, separate resource trace | Below 1 ms at timer resolution, 187 sampled command steps | ≤5 ms |

Classic alone measured 12.74/25.16/32.83 ms p50/p95/p99. Mixed Deathmatch measured 9.52/22.21/32.23 ms. The maximum was 719.95 ms. Four outliers around 714–720 ms occurred together in the two mixed rooms near the first reconnect window and remained in the results. Those commands lacked a sampled server trace, and this run establishes no cause. The run used the unchanged diagnostic tape, without discovery traffic during active matches. The passed percentile gate is one full current cohort compared with five pooled baseline cohorts. Raw traces, preflight and the render witness are under `audit-results/6-scale-*`.

## Completion and known limits

The shared gameplay, HTTP, eight-mode runtime, 1,024 seeded simulations, CTF, delta, budget, persistence and browser regressions passed. The approved profile passed each provisional latency threshold. Local evidence supports moving to visual polish and usability after review. Production latency, admission and metering remain release checks. Discovery is WebSocket-backend only, its listings can be briefly stale, and Quick Play covers four candidate lobbies per request. Older browser bundles should refresh before entering MVP rooms.

Files changed in this milestone are `index.html`, `transport.js`, `protocol.js`, `state-sync.js`, `game.js`, `multiplayer-worker.js`, `multiplayer-room.js`, `multiplayer.browser.test.js`, the new `online.test.js`, `stabilization.g2.run.ps1`, `MULTIPLAYER.md` and this file. The performance script accepts the Step 6 runtime manifest while retaining its original default. The test and benchmark logs are preserved in `audit-results`. Production admission configuration is unchanged.

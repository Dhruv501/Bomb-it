# Fuse Circuit game modes

Select **Game mode** in Solo or Online setup. Classic Arcade is selected by default. The Online host can change mode and setup in the lobby or after a completed series. A two-team mode requires an even roster. Automatic assignments alternate across available team slots and prioritize distributing humans. The host can assign human slots to either team. Invalid rosters or unbalanced explicit assignments block the start.

## Rules and defaults

| Mode | Participants and default time | Objective and result |
|---|---|---|
| Classic Arcade | 2–4, 180 s | Last pilot alive wins. A simultaneous final wipe or multiple survivors at the deadline is a draw. No respawns. |
| Team Battle | 2 or 4, 180 s | Eliminate the opposing team. A wipe on both sides or multiple surviving teams at the deadline is a draw. No respawns. A two-human room starts with two bot slots by default. |
| Deathmatch | 2–4, 180 s | First to 10 credited eliminations, or highest kill total at the deadline. A tie at the target or deadline is a draw. Kills and deaths are tracked separately. |
| Coin Collector | 2–4, 180 s | First to 30 held coins, or most held at the deadline. Equal top totals draw. Seeded coins are placed on open floor and inside destructible obstacles. Every eight seconds, up to three single-coin piles spawn on free floor, limited by the space remaining under 12 loose piles. Drops and hidden coins can still add existing coins to the field. Death drops 25% rounded down by default. The host can choose 0%, 25%, or 50%. |
| Tile Conquest | 2–4, 120 s | Control the most floor at the deadline. Tied leaders draw. Walking onto another pilot's tile transfers control. Forced movement claims each physical step. A portal claims its entry and exit. Blasts expose new floor. Territory remains after a death. |
| King of the Hill | 2–4, 180 s | Gain one point for each accumulated uncontested second inside the central zone. Being alone in the zone accrues time. Contention, absence and elimination stop accrual. First to 60, or highest score at the deadline, wins. Tied leaders draw. |
| Survival | 1–3 humans plus bots, 180 s per wave | Survive five waves by default. Three and seven are also available. A wave timeout, crew wipe, or simultaneous crew and hostile wipe is a defeat. A surviving crew can revive teammates between waves. The default break is five seconds, with three and eight available. |
| Capture the Flag | 2 or 4, 300 s | Bring the opposing flag to your base while your own flag is home. First to three captures, or the higher score at the deadline, wins. Tied scores draw. |

Competitive modes support first-to-one, two, three or five round wins. Draws add no series point. The maximum completed rounds are 1, 7, 9 and 13 respectively, including draws. Reaching the win target ends the series immediately. At the cap, the unique highest eligible series score wins and a tie draws. The completed scoreboard is retained. Competitive round transitions reset combat, objectives and respawn state, while keeping identities and series points. Fresh arena seeds are the default. Repeat arena preserves the seed if configured. Rematches clear scores, and Survival starts again at wave one.

Team Battle, Survival, and CTF disable teammate damage by default. Friendly fire can be enabled. Self-damage still applies. Every chained bomb keeps the ownership of the bomb creating its own blast. When multiple eligible blasts cover a victim, the engine prefers the first foreign owner in deterministic blast order. A point requires an opposing owner still in the round. Self-inflicted and unattributed deaths earn no kill points. A bomb owner can be eliminated before the bomb detonates.

In Deathmatch, Coin Collector, Tile Conquest, King of the Hill and CTF, respawn becomes eligible after three seconds. The engine checks empty floor, living occupants, placed bombs, existing flames and current and projected moving-bomb blast coverage. It prefers the original corner area and retries after 250 ms if no location is safe. Respawn resets combat upgrades and temporary effects. New arrivals receive two seconds of blast protection. Placing a bomb, kicking or throwing it, or remotely detonating it cancels that protection. The HUD shows the respawn countdown and mobile status.

In Survival, human and hostile groups have distinct teams. There are at most four active participants. Solo can start one to three hostiles. Online reserves at least one hostile slot. There are no ordinary in-wave respawns. The break suspends combat and clears bombs and flames. All slots and upgrades reset at the next wave. Difficulty increases on later waves. Hostiles start with range three from wave four and Bomb Kick from wave six.

A CTF flag is at base, carried, or dropped. An elimination or departure drops a carried flag at the last valid tile. A connection in the reconnect grace period retains its pilot and flag. A friendly touch returns a dropped flag. Opponents can recover it. The start of each round resets both flags to opposite bases. An unattended drop returns after 15 seconds by default, configurable to 10, 15 or 25. A portal changes the carrier position without creating a separate flag. A carrier already at home captures if the friendly flag returns while the carrier is still eligible.

All modes support Normal and Large and the existing advanced bombs and environmental tiles. Timed objective modes turn off tile-closing sudden death, so a flag, control area or other objective remains available. Classic and Team Battle end at the configured deadline even with closure off. Configurable round durations are 60, 120, 180 and 300 seconds. Optional sudden death closes one layer at 24 seconds remaining, 12 seconds remaining and at the deadline, if the round is still active.

## Scheduling, bots and room policy

The shared engine calls the mode registry for initialization, movement, destruction, elimination, deadlines, outcomes, and objective preferences. The same hooks run in static Solo, Node HTTP, and Durable Object rooms. Server timestamps drive control awards, respawns, flag returns, coin replenishment and waves. Objective snapshots omit hidden coins and internal scoring clocks. Durable Objects checkpoint acknowledged actions and critical scoring transitions. Territory recovery also retains the original command sequence.

The common bot planner still checks hazards and escape routes. Objective weights favor coins, new territory, the hill, and flags. Team bots exclude teammates from opponent targeting. CTF bots choose a reachable route to the exact objective when the bounded search finds one. A carrier with a safe route home takes it before dropping an ordinary attack bomb. A pair of bots can push together while home is safe. The supporting bot guards a threatened base and retains its defensive role beside a human teammate. Repeating one or two positions across eight safe decisions can start a legal alternative route. The bot follows it for up to six further decisions while it stays viable. Immediate danger, useful attacks and uncontested hill defense retain priority. Step 4's benchmark recorded aggregate activity and did not retain the exact board for the two stationary bots. A deterministic fixture now covers the repeated-position deadlock pattern.

Rooms have five minutes of lobby inactivity, two minutes between rounds, a 30-second reconnect grace period, and a two-hour default absolute lifetime. Admission still bounds active rooms and daily creations. Starting or advancing a series checks its remaining capped round budget, including configured duration and transition allowances. A room without enough time rejects the start with guidance. The hard stop explicitly closes the client session with a time-limit message. Production traffic and quota consumption require separate measurement.

## Local verification commands

- `npm test` runs shared engine, HTTP, protocol and objective regressions.
- `npm run build` builds static Solo and the legacy HTTP Worker.
- `npm run test:runtime` runs the existing real Wrangler and SQLite regressions.
- `npm run test:modes:runtime` checks all new modes over WebSocket, reconnect and territory recovery across a Wrangler restart.
- Build first, then use `npm run test:browser` for two-client Chrome and backend-independent mobile Solo.
- `npm run bench:modes` runs 45-second scripted objective room workloads. Run `node benchmarks/modes.bench.js` for a 45-second simulated Solo Survival workload.

## Step 5 benchmark results

The four WebSocket workloads ran concurrently for 45 seconds on Large arenas with default mode settings. Outgoing bytes count application JSON. SQLite writes are cursor counts and exclude alarm scheduling. Autonomous time is measured inside room timer steps. Solo Survival used a virtual browser clock and includes transport snapshot serialization.

| Workload | Outgoing MB | Peak snapshot B | SQLite writes | Mean command ack ms | Autonomous time |
|---|---:|---:|---:|---:|---:|
| Deathmatch, four humans | 2.69 | 3,645 | 464 | 25.7 | 6 ms / 43 steps |
| Tile Conquest, four humans | 2.49 | 3,646 | 471 | 24.1 | 1 ms / 42 steps |
| King of the Hill, two humans and two bots | 2.94 | 3,693 | 306 | 19.5 | 63 ms / 370 steps |
| Capture the Flag, four humans | 2.90 | 3,843 | 468 | 23.6 | 3 ms / 47 steps |
| Solo Survival, one human and three Hard bots | 0 | 3,757 | 0 | Local | 157.8 ms / 1,285 steps including serialization |

Step 4's four-human workload averaged about 4.68 outgoing MB/min and 1,021 SQLite writes/min. Step 5's four-human workloads used about 3.3–3.9 MB/min and 619–628 writes/min. In the mixed comparison, Hill used about 3.9 MB/min and 408 writes/min, compared with about 2.55 MB/min and 108 writes/min for Step 4 Classic. The tests differ in mode mechanics, run length, concurrency, power-ups and resulting player activity. Use these figures as workload observations. Edge latency, live quota consumption, physical phones, and the full cross-product of modes, arenas, settings and participants remain unverified.


### Departures in Team Battle and Capture the Flag series

A running round can finish after a permanent departure. A subsequent round requires a legal, balanced roster and keeps existing team assignments. The WebSocket host must wait for a temporarily disconnected participant to resume or for the 30-second reservation to expire before advancing an unfinished team series. If a permanent departure leaves an invalid roster, the series ends as incomplete. Earned round scores remain visible and nobody receives a series victory. The host can reopen the lobby for joins and settings, then start a fresh match with scores reset at kickoff. Bots can fill valid configured slots in that fresh match.

### Final stabilization baseline

Keep the seeded 1,024-case suite, bounded-round tests and CTF engagement replay when changing shared rules. The local stabilization review lists the reproducible workflow and the remaining interactive CTF playtesting gate.

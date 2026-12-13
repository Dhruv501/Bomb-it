# Classic Arcade Step 4

All rules run in the same game engine for Solo, Node HTTP, and WebSocket rooms. The defaults preserve Classic Arcade's existing controls and timing. The player or room host can open Match options to enable advanced drops or environmental tiles, independently.

## Bombs and pickups

| Feature | Rule |
|---|---|
| Bomb Kick | Step toward a stationary bomb to kick it. It moves every 120 ms until terrain, a bomb, or a living player blocks it. Its original fuse and blast range remain in effect. |
| Bomb Throw | Press Q or tap Throw after collecting the power-up. Use an owned stationary bomb under the player, or one directly ahead if none is underfoot. Search from four tiles down to one along the facing direction and use the farthest empty, unoccupied landing. The landing is reserved immediately for collision and blast resolution. The bomb cannot be kicked or thrown again during its 120 ms flight. A chain or fuse that goes off in flight detonates at the reserved landing. Throwing keeps the original bomb ID, fuse and capacity cost. |
| Remote Detonation | Press E or tap Detonate. New bombs placed with this ability can be triggered oldest first, by placement ID. They still chain and auto-detonate in eight seconds. Eliminating or disconnecting the owner does not remove their bombs or extend their fuses. |
| Piercing Bomb | New bombs placed after collection destroy destructible blocks and continue through them within the blast range. Permanent walls and sudden-death tiles stop every blast. |
| Bomb Pass | Lasts eight seconds. A player can enter bomb tiles and walk out when the effect expires. Re-entry requires the effect or an ordinary legal move, such as a kick. Pass takes priority over kick during movement. Terrain collisions still apply. |
| Curse | Adds 45 ms to the affected player's movement cooldown for six seconds. Existing speed levels remain intact. The HUD shows the remaining duration. |
| Shield and invincibility | Shield absorbs one hit and retains the existing 450 ms grace, including overlapping blasts. Invincibility lasts five seconds, takes priority over shield and protects against blasts. Sudden-death closure still eliminates pilots with either protection. |
| Uncollected pickups | Blasts leave exposed pickups in place. A pickup revealed under a flame cannot be collected until the flame clears. The first valid movement to collect it consumes it. |

Round-long abilities and held shields do not stack. A newly collected timed effect refreshes its duration. Capacity, range and speed cap at five bombs, six tiles and three upgrades respectively. One pickup is consumed even if the corresponding level is already capped. Advanced abilities can combine. In particular a remote piercing bomb can be thrown and still consume its original capacity slot.

The standard destructible group drop probability is 25%. Match options also offer 0%, 15% and 40%. Base weights in order are Extra Bomb 30, Fire Up 30, Speed Up 20, Kick 10, Shield 7 and Invincibility 3. Enabling the advanced pool adds Throw 5, Remote 5, Piercing 4, Pass 5 and Curse 3. The relative weights are normalized over the enabled pool. Obstacle and loot choices remain seeded.

## Environmental arenas

Normal and Large arenas retain all three layouts. Environmental features occupy mirrored floor positions outside protected spawn routes. The generator reserves the environmental tiles and their exits before placing destructible groups. Spawn validation searches for a reachable tile outside the starting bomb's blast within the fuse. Permanent-wall connectivity is checked separately.

- **Ice** schedules movement in the entry direction every 120 ms until a pilot leaves the ice or the next tile blocks movement. Deliberate turns resume on ordinary floor.
- **Conveyors** move pilots and eligible bombs every 120 ms. Blocking collisions stop a slide. Bombs continue a kick in its original direction until it stops. A conveyor can then engage a stopped bomb. Generated conveyor paths end on ordinary floor.
- **Portals** transport pilots between linked, unblocked, vacant exits. If the exit is blocked, the pilot stays on the entry tile. A successful trip starts a 500 ms cooldown. Bombs stay on their current tile.

## Rounds and settings

The match target is one, two, three or five wins. A win awards exactly one point. Draws earn no points. Series have caps of 1, 7, 9 or 13 completed rounds for those respective targets. Draws count toward the cap. At the cap, a unique eligible score leader wins and equal top scores draw. Round transitions keep player and bot identities and the scoreboard, reset the board and upgrades, and normally reseed obstacles and pickups. The repeat-arena option keeps the current seed within the series. Rematching after match completion starts with a clean scoreboard. A sole remaining participant can take the match by forfeit.

The host can configure slots, bots, difficulty, size, layout, target, time, sudden death, drops and feature toggles before a match or between completed matches. Settings are locked during a series. Round displays support one, two, three or five minutes. Each round ends at its deadline. Multiple survivors at zero draw. Optional sudden death closes one layer at 24, 12 and zero seconds remaining.

## Bots and test coverage

Easy uses a shorter search and slower decision interval. Medium searches further, weighs fuse timing and visible pickups, and can use Throw and Remote in favorable positions. Hard adds bounded chain-deadline propagation, predictive rival positioning, and longer environmental path search. Bot decisions use visible state only. They use the same actions and restrictions as humans.

Run `npm test` for shared engine and HTTP regressions, `npm run test:runtime` for Wrangler and real SQLite recovery, and `npm run build` followed by `npm run test:browser` for headless Chrome. Set `FUSE_ARCADE_BENCHMARK=1` when running `npm run bench:multiplayer` to exercise advanced and environmental matches. These runs are local and use no external backend.

## Local performance

Both Step 4 workloads used a Large arena with advanced drops, environmental tiles, and a first-to-three target. The benchmark includes rematches. Different seeds and bot decisions make this a workload comparison.

| Measurement | 4 humans, 3 min, Step 3 → Step 4 | 2 humans + 2 bots, 5 min, Step 3 → Step 4 |
|---|---:|---:|
| Mean observed command acknowledgement | 19.3 → 18.5 ms | 17.9 → 18.8 ms |
| Outgoing application JSON | 10.29 → 14.03 MB | 9.93 → 12.73 MB |
| Largest snapshot | 2,661 → 3,356 B | 2,668 → 3,753 B |
| SQLite cursor writes | 3,067 → 3,064 | 608 → 542 |
| Alarm invocations | 35 → 36 | 59 → 59 |
| Autonomous simulation wall time | 7 → 10 ms | 639 → 484 ms |

A separate fixed-seed local engine profile across 12 four-participant Large scenarios per difficulty measured p95 simulation steps of 0.057 ms Easy, 0.092 ms Medium, and 0.141 ms Hard. Two Hard survivors remained stationary in the final 30 seconds of that profile. This profile predates bounded round deadlines. These are local measurements. The Step 4 benchmark used the previous 20-minute WebSocket cap. See [MODES.md](MODES.md) for the current room policy.

### Final stabilization baseline

The local stabilization review supersedes older local readiness recommendations. The mode and simulation rules are unchanged by the review. Use the affected engine, protocol or browser checks when changing combat, movement or controls.

# Fuse Circuit WebSocket multiplayer

## Local development

Use Node.js 22 or later for Wrangler and the browser/runtime tests. Install the pinned free development dependencies with `npm ci`. These commands use local fixtures and require no Cloudflare credentials.

| Command | Purpose |
|---|---|
| `npm start` | Serve the normal frontend and legacy HTTP multiplayer on port 8080. The existing temporary tunnel can point here. |
| `npm run dev:multiplayer` | Start the gateway and SQLite-backed Durable Objects through Wrangler on 127.0.0.1:8787. Wrangler stores local development state under `.wrangler`. |
| `npm run build` | Produce `dist/static` for an independent static host and `dist/server/index.js` for the existing HTTP/D1 Worker. |
| `npm test` | Run HTTP, shared gameplay, Solo timing, and protocol tests. |
| `npm run test:multiplayer` | Test an already running local WS backend. Optional `FUSE_TEST_WS` and `FUSE_TEST_ORIGIN` select the address and approved origin. |
| `npm run test:runtime` | Start an isolated local Wrangler runtime, test real rooms and SQLite recovery across a restart, and wait for an abandoned room to expire. |
| `npm run test:browser` | Run two headless Chrome clients against a local Worker and a static-only frontend. Build first. Set `CHROME_BIN` if Chrome has a different path. |
| `npm run bench:multiplayer` | Run the three-minute four-human and five-minute mixed workloads concurrently on an isolated runtime without file watching. |

Open `http://127.0.0.1:8080/?transport=ws` with both development servers running. Use `?transport=http` to select the legacy path. Add `ws=...` to select an alternate development endpoint. For a configured static build, set `FUSE_MULTIPLAYER_URL` to the approved endpoint before `npm run build`. Production endpoints must use HTTPS/WSS. Update the Worker’s `APPROVED_ORIGINS` with the exact frame origins that will host the frontend. The frontend saves online sessions under separate keys for HTTP and each WebSocket endpoint. Invite links carry the room code and transport configuration. Solo is local to the browser and resets on refresh.

## Protocol v1

The gateway accepts WebSocket upgrades at `/v1/create` and `/v1/rooms/{CODE}`. Codes are seven uppercase hexadecimal characters. Each application message is a JSON object with `v: 1`. Incoming frames are limited to 1 KiB of UTF-8 text.

| Direction and type | Fields and behavior |
|---|---|
| Client `hello` | `action` is `create`, `join`, or `resume`. Create/join can include a name. Create can include `arenaSize`, `humanSlots`, `botCount`, `difficulty`, and `sudden`. Resume includes the private `token`. Send within five seconds of upgrade. |
| Server `ready` | Returns `code`, private `token`, the player’s `slot`, and `nextCommand`, followed by a full snapshot. |
| Client `command` | Send the next positive integer `id` and an `action` of `configure`, `start`, `reopen`, movement, bomb and ability actions, or `leave`. Configure accepts lobby fields. The engine validates host ownership, capacity, movement and effects. |
| Server `ack` / `error` | `ack` confirms acceptance of the specified ID, including a valid gameplay no-op. `error` reports rejection. A retained replay returns the original outcome with `duplicate:true` and never reruns the action. An unretained ID at or below the high-water mark returns `409 STALE_COMMAND`. The browser requests a fresh snapshot and never retries that command automatically. Gaps, malformed IDs and unauthenticated commands are rejected. |
| Server `snapshot` | Carries monotonically increasing `revision`, server `now`, and shared public `state`. The client adds its slot from `ready`. Hidden loot, session credentials, and internal bot scheduling fields stay in the room. |
| Client `seen` / `sync` | Only `seen` for the exact outstanding revision releases the one-frame delivery slot. One rate-limited `sync` can queue a refresh, which receives its own monotonic revision once the slot is available. Missing, duplicate, stale or future acknowledgements and sync requests leave the original 15-second deadline intact. A timeout closes the connection with code 4008 and the normal resume window applies. |
| Client `ping` / server `pong` | The canonical heartbeat is auto-answered by the Hibernation API. Browser heartbeats run every ten seconds. |

The adapter sends one outstanding gameplay command at a time. On reconnect it applies the fresh snapshot and uses the server’s next command ID. It does not replay an unacknowledged input. A committed command can therefore appear in the recovered snapshot even if the browser never received its acknowledgement. The browser retries transient disconnects with bounded exponential backoff. Duplicate resume replaces the previous socket. The HTTP adapter is selected explicitly and never used as an in-match fallback.

## Authority and recovery

The gateway validates the exact WebSocket origin and uses a separate SQLite admission object for creation limits and room leases. A room code locates the room. An unguessable token authenticates its player. Per-isolate upgrade throttling supplements shared creation limits. The room bounds authenticated participants, pending sockets, input frequency, and outstanding snapshot delivery. These controls are intended to limit abuse. A public free account can still exhaust its platform quota.

Each room object serializes state mutations in synchronous event handlers and uses the same engine as HTTP and Solo. It schedules the nearest bomb, kick, bot, relevant effect, or sudden-death deadline with an in-memory timer. A durable alarm backs active work and services lifecycle deadlines. There is no per-frame alarm. The current clock is processed before new commands. With no connected humans, the room stops scheduling gameplay timers and holds sessions for reconnection. On resume it processes elapsed timed events. The engine’s existing bot logic takes a due turn and does not replay a long series of missed bot moves. Host privileges transfer after explicit leave or expiry of the previous host’s 30-second grace period. The existing round deadline enables sudden-death closure when configured.

The room checkpoints each processed command and its sequence and outcome before replying. Each session retains its latest 32 outcomes in the existing room checkpoint. Success is implicit within the retained window. Sparse rejection entries preserve the original reason and status. Older checkpoints can still replay an explicitly recorded last rejection. Other unrecorded outcomes return stale. Replays do not trigger an additional command checkpoint. Critical autonomous transitions such as detonations, eliminations, and round completion also checkpoint immediately. Ordinary autonomous state is coalesced on a one-second checkpoint deadline under normal scheduling. That state may roll back to the last checkpoint after a restart. Alarm delivery or runtime failure can extend elapsed recovery time. The room reserves a revision block on each initialization so restored messages advance past revisions from the previous instance. Recovery reuses persisted timers and the engine’s overdue event processing. An expired object closes sockets, releases its admission lease, and deletes its SQLite state and alarm.

## Measurements and capacity

Wrangler logs Worker requests and room admissions. Room JSON logs include connection upgrades, application messages, SQLite query cursor counters, checkpoint and alarm write attempts, snapshot bytes, alarm invocations, bot/timer simulation measurements, and elapsed time with a gameplay or delivery timer armed. Metrics reset when an object instance is reconstructed. Application heartbeat auto-responses may bypass counters. Use room close events for observed room durations and admission events for active lease counts. Cloudflare’s platform metrics remain the source for any live account quota and CPU data.

The synthetic workloads measure round-trip command acknowledgements, including their sampling interval. The browser diagnostic `?metrics=1` exposes `window.fuseMultiplayerMetrics()` with input-to-next-frame timing after the server acknowledgement. This is a presentation latency proxy from foreground Chrome. It does not measure the exact pixel change or an Internet connection.

Workers Free and Durable Objects Free have separate request allowances of 100,000/day. SQLite Durable Objects also have 13,000 GB-seconds/day, five million read rows/day, 100,000 write rows/day, and 5 GB of storage. Estimates count upgrades and alarms separately, incoming application messages at the documented 20:1 request ratio, and an additional SQLite row write per scheduled alarm. Admission RPCs, storage cleanup, retries, and other account workloads add consumption. Admission defaults to 16 concurrent leases, 20 new rooms/day, four creations/minute per source address and a two-hour hard room limit. The current lobby, intermission, and series budget policy is in [MODES.md](MODES.md). Those controls do not track the account’s remaining quota. Long or high-input rooms can consume the write allowance before the room-count cap. The client reports availability failures and Solo remains playable.

[Cloudflare Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

### Recorded local benchmark

These scripted Large-arena workloads ran concurrently against the local Wrangler runtime. Both included rematches. The mixed room spent much of the run with browsers spectating active bots.

| Measurement | 4 humans, 180.15 s | 2 humans + 2 bots, 300.12 s |
|---|---:|---:|
| Rounds started | 52 | 3 |
| Worker upgrades | 4 | 2 |
| Room application messages in / out | 7,476 / 7,479 | 4,456 / 4,457 |
| Snapshots / largest snapshot | 4,487 / 2,661 B | 4,334 / 2,668 B |
| Outgoing application JSON | 10.29 MB | 9.93 MB |
| SQLite cursor rows read / written | 3,069 / 3,067 | 610 / 608 |
| Alarm invocations / setAlarm calls | 35 / 46 | 59 / 61 |
| Time with room timer armed | 138.4 s | 299.9 s |
| Autonomous simulation time observed | 7 ms across 75 steps | 639 ms across 2,334 steps |
| Mean observed acknowledgement / maximum | 19.3 / 246 ms | 17.9 / 46.2 ms |

Applying the documented request ratios to the observed application counters gives roughly 418 and 287 Durable Object requests, including admission calls. Adding scheduled alarm writes gives roughly 3,113 and 669 room writes before admission and cleanup overhead. Assuming the whole room lifetime is billable yields conservative duration estimates of about 23 and 38 GB-seconds at 128 MB. These are estimates based on local workloads. Workload, internet latency, Cloudflare overhead, and shared account traffic will affect live consumption.

The old 135 ms idle polling cadence would generate roughly 5,300 and 4,400 HTTP room requests, respectively, over those durations, before accounting for actual latency and player actions. The WebSocket runs used four and two Worker upgrades with zero polling. Full-snapshot payload usage can still be comparable to polling in a busy room. A foreground Chrome smoke test recorded three client actions with a mean 17.2 ms from input dispatch to the first frame after acknowledgement. This small sample is separate from the workload measurements.

## Step 5.5C multiplayer budgets

The production WebSocket transport uses a SQLite resource ledger in the existing admission Durable Object. Solo, the Node HTTP adapter and the legacy HTTP Worker keep their existing execution paths. The coordinator receives no per-move or per-snapshot accounting writes.

### Provider limits verified 2026-11-25

| Cloudflare Free dimension | Published allowance or metering rule |
|---|---|
| Worker requests | 100,000 per day. The Free Worker CPU ceiling is 10 ms per HTTP invocation. |
| Durable Object requests | 100,000 per day. HTTP upgrades, RPC sessions and alarm invocations count. Incoming application WebSocket messages use a 20:1 request ratio. Outgoing messages and WebSocket protocol pings are excluded. |
| Durable Object duration | 13,000 GB-seconds per day, using the 128 MB allocation during billable wall time. Hibernation eligibility excludes idle duration. |
| SQLite rows read | 5,000,000 per day. |
| SQLite rows written | 100,000 per day. Setting an alarm counts as a write. SQL deletes also count. |
| SQLite stored data | 5 GB total across the Free account. This is a stored-data limit with no daily reset. |

Daily limits reset at 00:00 UTC. The application estimates successful gateway operations, object requests, active elapsed time, SQL operations and recovery overhead. Actual account usage and unrelated traffic remain outside its view. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)

### Budgets and reservations

Set `BUDGET_WORKER`, `BUDGET_REQUESTS`, `BUDGET_COMPUTE` (milli-GB-seconds), `BUDGET_READS` and `BUDGET_WRITES` in Wrangler. The defaults are the published values above. `BUDGET_WARNING_PERCENT` and `BUDGET_STOP_PERCENT` default to 70 and 80. Admission considers the most constrained dimension and adds settled usage to outstanding holds. In the restricted band a grant must use at most 5% of each daily dimension. A new grant may reach 80% and further grants stop there. Existing valid grants can still be used. Storage footprint is indirectly bounded by room count, schema, and cleanup. The application has no live account storage meter.

A pending creation receives a small lobby hold and becomes joinable after the gateway obtains a room upgrade. Pending activation lasts up to ten seconds. Failed or aborted creation is compensated at the gateway where possible and stale pending records are swept on subsequent admission operations. A host start initializes a private candidate first and installs it only after its round grant succeeds. Subsequent rounds and rematches obtain a fresh grant. Survival reserves its configured waves together. Round grants model human and bot count and reserve five seconds of deadline margin. Competitive reservations use the configured round deadline. Optional closure runs inside that deadline. Existing global and per-room limits are retained.

The coordinator atomically replaces the prior hold with the next and settles the prior segment's estimated usage in the same SQLite transaction. At close it reconciles the final segment and releases its hold. An expired hold whose report never arrived is forfeited at full face value when a later admission operation sweeps it. The room code and strictly increasing grant epoch make replacement idempotent across retried starts and restarts. A duplicate release cannot add usage twice. No new grant is accepted during a coordinator failure. A rejected budget approval is durably retained through the existing 32-outcome command policy and subsequent approval requests back off for 15 seconds.

UTC rollover resets settled daily usage and preserves outstanding holds. The next settlement charges its full reported segment to the current ledger day, including any earlier-day use in that segment. This is intentionally conservative around midnight. Backward clock steps cannot reset the stored day. The room persists the grant, previous segment totals, and its local meter in existing checkpoints. Crashes between granting and checkpointing may temporarily leave a hold at the coordinator. A compatible retry reuses it when enough capacity and time remain, otherwise it eventually expires. Recovery adds a small fixed estimate for restarting and reading the room. Abrupt failure and runtime accounting differences can still result in sampling gaps.

### Room lifecycle

The default hard lifetime remains two hours. Waiting lobbies expire after five minutes of inactivity, finished rounds and matches after two minutes, and disconnected players have 30 seconds to resume. The defaults also cap a room at 1,800 active seconds, 30,000 estimated writes and 12,000 estimated requests across starts and rematches. A single grant can cover at most 1,800 planned gameplay seconds. These limits use the `ROOM_ACTIVE_SECONDS`, `ROOM_ESTIMATED_WRITES`, `ROOM_ESTIMATED_REQUESTS`, and `ROOM_GRANT_SECONDS` variables. Pending recovery alarms and the existing snapshot deadline remain in place. Idle lobbies and finished matches have no recurring simulation timer. Abandoned rooms clean up after session expiry.

When a new grant cannot fit, the host receives a match, next-round or rematch-specific message. The current result remains available. If an active room reaches a hard limit, the simulation stops and an explicit resource-limited result is saved with earned scores and no invented match winner. A previously completed result keeps its winner and scores. The room offers a short, at most 30-second window for feedback and exit before cleanup. The existing leave control returns to the menu and Solo remains available.

An active room shows a generic warning as it approaches estimated grant or room limits. The compute estimate includes time pinned by an in-memory room timer outside play as well as active-play wall time. The server sends no usage counters or caps to players.

## Step 5.5D persistence and client input

Only the browser WebSocket input loop suppresses held direction repeats into known terrain. Fresh presses, changes to open paths, dynamic bombs, and all non-movement actions take the ordinary command path. The filter allocates no sequence ID for a suppressed input. It rechecks the latest authoritative board and retries unchanged solid terrain within 900 ms or destructible terrain within 400 ms while held. Resume and round transitions clear local filter state. The server still persists the outcome of every newly processed command, including blocked commands from unfiltered clients.

The room combines a due checkpoint with a synchronous command when both occur in the same handler. It flushes pending changes before publication or an asynchronous start reservation. A failed write resets the room so uncommitted outcomes cannot be acknowledged. Cross-handler batching remains disabled.

SQLite session checkpoints encode retained success implicitly within the latest 32 consumed IDs and store original rejection details sparsely. Existing outcome arrays are accepted on restart. Duplicate responses, stale handling, and session expiry retain their existing behavior. The resource meter follows actual completed checkpoint calls. Room, creation, and global admission limits remain at their pre-optimization levels.

## Step 5.5E state codec negotiation

Protocol v1 and its routes are unchanged. A client can offer `stateCodec:"delta1"` in `hello`. A server that supports it echoes the exact value in `ready`. When the echo is absent the client uses v1 full snapshots. An unsupported codec offer or wire protocol version receives a protocol error. The negotiated codec is scoped to the socket and resume negotiates again. Command IDs, command responses, and error meanings are unchanged.

| Negotiated frame | Fields and rules |
|---|---|
| `snapshot` | Carries `v:1`, `room`, `match`, `revision`, `now`, and the entire authoritative public `state`. A room identity is the room code. The match identity combines round start, round number, seed, and Survival wave. |
| `delta` | Carries the same identity and target revision, plus `base` and `ops`. `base` must equal the exact acknowledged delivery revision. An operation is `[path,value]` for assignment or `[path]` for deletion. Paths use object keys and array indices. Equal-length collections can use indexed edits. A collection whose cardinality changes is replaced atomically. |
| `cues` | Optional bounded transient cues on a catch-up delivery. Entries are `[kind,eventTime,tileOrSlot]` for a missed blast, pickup or elimination. The client uses current state for gameplay and animation bounds. It can play surviving audio or update the elimination notice without animating an already expired hazard. |

The codec consumes only the sanitized public projection, using immutable baselines. The browser checks version, room, match, revision, required public fields, tile bounds, and unique participant and bomb identifiers. Patch application is copy-on-write. An invalid operation leaves the previous state untouched and cannot produce a successful `seen`. The browser pauses movement dispatch during recovery. Reconstructing the latest state also updates the held-movement filter through its ordinary snapshot path.

The server sends a full state on new connections, resume, round or wave changes, lobby entry and resync. An unknown baseline, operation overflow, or delta that is no smaller than its equivalent full frame also sends a full state. The server compares application UTF-8 bytes. Each connection can hold an acknowledged baseline and one pending target, with no per-socket FIFO. The room also holds the newest public state, a bounded cache of up to eight encoded delta variants for that target, and at most 128 transient cues. Nothing in these caches requires an extra SQLite write.

Only an exact `seen` promotes a pending target. Older, duplicate and future acknowledgements leave the active deadline intact. When a client lags, catch-up uses the newest required state and its last acknowledged baseline. A normal `sync` requests one full refresh, subject to the existing rate limit, and can queue behind an outstanding delivery. If reconstruction itself fails, the client sends `{v:1,type:"sync",failed:revision}`. An exact failed revision can be replaced once with a full frame under the original 15-second expiry. The failed revision does not become a baseline. Repeated recovery requests cannot extend that expiry. Runtime restart and socket resume rebuild from a fresh full state. Resync skips replaying old audio.

The server still publishes on the existing gameplay schedule. It suppresses unchanged publications, and the browser avoids duplicate sync requests and health pings during recent inbound traffic. Idle health monitoring, exact state acknowledgements and durable command acknowledgements remain separate. The finite cue journal covers ordinary catch-up within a current round. A reconnect or round change installs current state. Old expired animations and every intermediate pose are outside the recovery contract.


## Bounded gameplay results

Solo, HTTP and WebSocket settle due events through the shared engine. At the cutoff it credits elapsed hill control, applies any due sudden-death ring, advances bombs and their chain reactions, processes eligible forced movement, applies damage and resolves objective state before final ranking. A closing ring retains its existing rule of removing bombs on closed tiles. New gameplay commands at or after the cutoff cannot change the result. A due engine deadline takes precedence over a calculated resource stop in the Durable Object. The absolute expiry fence still governs room retention. Resource stops remain explicit incomplete results when the game has not produced a completed match.

Regular full and delta frames carry the public round and match reason fields when present. Timeout draws and round-cap scores are checkpointed under existing rules. Legacy HTTP also persists due simulation changes when returning a gameplay rejection. Completed results survive departures. See [MODES.md](MODES.md) for score and duration limits.


### Step 5.5G local acceptance

The local concurrency test admitted 16 idle room leases, rejected the next creation, and admitted another lobby after release. The per-source creation rate was raised only inside that test. Gameplay reservations remain an additional limit. The latency targets are not consistently met at admitted capacity. Keep production limits and durability rules unchanged pending investigation. The diagnostic tests do not establish Cloudflare region latency, protocol frame transfer rates, quota behavior or SLA. See local stabilization review for measurements, gaps and capacity assumptions.

## Stabilization operating envelope

The approved local pilot evidence covers four simultaneous rooms with two four-human Classic rooms and two two-human/two-bot Deathmatch rooms. The planning estimate is 16 five-minute match windows per day. Local admission settings remain unchanged and production capacity requires separate verification. See the local stabilization review for the measured thresholds, regression workflow and release gates.

## Essential multiplayer experience

See [ONLINE.md](ONLINE.md) for public and private rooms, Quick Play, readiness, and local verification. The room authority and budget coordinator remain the same. Code-only legacy clients retain their existing entry flow.

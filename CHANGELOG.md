# Changelog

What each release of the stack changed: the module, `@wrathbench/sdk`,
`@wrathbench/mcp` and `@wrathbench/inspector`, which release together at one
version. Versions follow
semantic versioning (`CONTRIBUTING.md`, "Versioning"); before 1.0 any release
may break, and its entry says how. The module's wire
version, `protocol` on `GET /health`, is separate and named where it moves.

## Unreleased

Wire protocol: unchanged, `1`. Every wire change below is an addition but
one: a climb's verdict is `path_incomplete` where it was `drop` (Changed).

### Operators must act

- **`WrathBench.Enable` ships off.** `mod_wrathbench.conf.dist` now sets
  `WrathBench.Enable = 0`, matching the code's default, so a worldserver that
  only has the module built in opens no control port. A deployment that
  relied on the shipped conf's `1` sets it, in its conf or as
  `AC_WRATH_BENCH_ENABLE=1` in the worldserver's environment.
- **Command chat is refused by default.** Without the GM opt-in (below), `say`
  and `raw` `CMSG_MESSAGECHAT` answer `403 chat_command`, with a hint and
  nothing sent, for text the server would run as a command: the core's own
  `.`/`!` prefix test, and the addon channel's command form, whatever the
  account. That closes the gap 0.2.0 left, a player account granted commands
  in `rbac_account_permissions`. A deployment whose sessions send commands on
  purpose opts in; one that never does changes nothing.

- **A browser off loopback signs in to the inspector over TLS.** Its
  sign-in cookie is now `Secure` whenever the bin is bound off loopback,
  where it was only over `https:`, so a browser reaching it over plain HTTP
  (a LAN with no TLS or proxy) drops the cookie and stays at the sign-in.
  Put TLS in front, directly or by a proxy; a bearer header still works
  without it.
- **Local workers serve only trusted grants.** `localWorkers` runs each
  credential's worker as the gateway's own user, beside the port secret, and
  now refuses to start one unless told the grants are the operator's own:
  `localWorkers({ trusted: true })`, or `--trusted-local-workers` on
  `bun run gateway`, which otherwise does not start. `GatewayOptions.workers`
  is required. A deployment for people outside it passes its own provider.
- **The inspector's bearer secret is at least 32 characters**, where it was
  16, the floor the module asks of its port secret. An inspector started
  with a shorter one refuses to start; make a longer one.
- **The hosted gateway needs the module's request rate on.** A gateway with
  a deployment's own worker provider reads `limits.actionRate` from the
  module's `/health` and refuses to start while it is 0 (as
  `WrathBench.ActionRate` ships) or not said, since nothing else bounds what
  a tenant's snippet asks of the world thread; every sweep that later finds
  it 0 logs a warning. Set `WrathBench.ActionRate` (20 for a hosted world).
  `--trusted-local-workers`, the operator's own grants, is exempt
  (`GatewayOptions.allowUnratedModule`).
- **An inspector over a hosted state needs a credential on loopback too.**
  `--hosted-state` with neither `--grants` nor a secret now refuses to start
  whatever the bind, since a proxy on the same machine brings every visitor
  in from loopback. Give it grants or a secret, or `--allow-anonymous` to
  serve every tenant's sessions to whoever reaches the port.
- **The SDK's live examples read `WRATHBENCH_MODULE_URL`,** as the MCP
  server does, where they read `MODULE_HOST` and `MODULE_PORT`; the default
  is `http://127.0.0.1:8086`, where it was `worldserver:8086`. Set
  `WRATHBENCH_MODULE_URL` to run them against a module anywhere else.
- **A store named with `--record-dir` is no longer pruned** by `main.ts`
  unless `--record-retention-days` is given as well; only the default store
  is pruned after three days. Pass the flag to keep the old behaviour.

### Added

- **What a client times cooldowns from**, on the wire: `clientCooldown`, the
  raw Spell.dbc columns of a spellbook row, a pet's spells and an item's use
  effect (with the item's own `cooldownMs`, `category` and
  `categoryCooldownMs`); `castItemGuid` and `triggered` on `SMSG_SPELL_START`
  and `SMSG_SPELL_GO`; `castSpeed` on self; and `SMSG_MODIFY_COOLDOWN`,
  `SMSG_ITEM_COOLDOWN`, `SMSG_SET_FLAT_SPELL_MODIFIER` and
  `SMSG_SET_PCT_SPELL_MODIFIER` (module/PROTOCOL.md, "Spellbook, cooldowns,
  talents"). The modifiers come tens at a login: the SDK keeps them out of its
  retained buffer and `recent_events` folds them, and a host with an event
  window of its own wants to do the same.
- **Arena skirmishes.** The raw allowlist takes `CMSG_BATTLEMASTER_JOIN_ARENA`,
  `CMSG_BATTLEFIELD_PORT`, `CMSG_LEAVE_BATTLEFIELD` and
  `CMSG_BATTLEFIELD_STATUS`, and the module serves the queue and match status,
  the group's join verdict, the final scoreboard and the side's arrivals and
  departures (module/PROTOCOL.md, the arena table). Units carry `pvpFlags`
  and players `arenaFaction`. The SDK has `joinArena`, `acceptArena`,
  `leaveArena` and `state.arena()`. Another player reads `hostile` where both
  of you are marked free-for-all, whatever your factions, and in an arena a
  player who released reads `dead`.
- **What a client shows a crafter and an angler.** On the wire:
  `SMSG_CAST_FAILED` carries `missingItem`, `spellFocus`, `toolItems` and
  `toolCategories`; `SMSG_FISH_NOT_HOOKED` and `SMSG_FISH_ESCAPED` are
  served; trainer rows carry `name`; spellbook rows carry a recipe's
  reagents, tools, focus, product and colour thresholds; and
  `SMSG_GAMEOBJECT_QUERY_RESPONSE` carries `lockSkills`. In the SDK:
  `recipe` on `state.spells()` rows, `requiresSkill` and `hooked` on
  `state.units()` rows, and `learned` on `buySpell`'s result.
  The module does not query the items a book row names: `state.spell(id)` and
  `castSpell` ask for that recipe's, and learning a profession brings no item
  answers. The event line of a learned spell leaves the recipe out.
- **The auction house.** The raw allowlist takes `MSG_AUCTION_HELLO`, the
  three auction lists, `CMSG_AUCTION_SELL_ITEM`, `_PLACE_BID` and
  `_REMOVE_ITEM`, and the module serves every answer and notice a client
  gets (module/PROTOCOL.md, the auction table; at most 200 rows a list). The
  SDK has `openAuctionHouse`, `searchAuctions` (the client's filters, 50 rows
  a page), `myAuctions`, `myBids`, `postAuction`, `bidAuction`,
  `buyoutAuction` and `cancelAuction`, and `state.auctionHouse()` with the
  outbid, won, sold and expired notices. The server drops most bad bids
  without a word, so a call checks what a client can see first and otherwise
  answers `no_answer` with what the silence can mean. An auction house mail
  reads as a sentence where it showed the server's codes, with
  `auction: { kind, bid, deposit, cut, … }` beside it. The session record's
  free-text scrub covers the hex guid such a mail's body starts with.
- **A creature's health in view, recorded (`events` `health`).** Each
  creature of rank 1 or above that the session's client has in view gets a
  row, by guid and entry, at each change of its health in whole percent:
  read off the unit updates the client already holds, a first reading only
  when it is hurt and alive, never a player, a pet or a unit a player owns
  or charms. Until now a creature's health reached the record only as the
  character's selected target, so a program that attacks and casts by guid
  left no reading of the boss it fought. Additive in `wrath-session/1`; the
  readings have a buffer of their own, so a stalled drain never costs a kill
  or a death, and the inspector's event feed leaves them out. Nothing a
  model sees changes, and the module does not.
- **The keyring in `state.bag()`.** `bag().keyring` lists the keys on the
  keyring, which a client shows beside the bags, as rows like `items`' at
  bag 255 and the keyring slot (86-117); they stay out of `items`,
  `freeSlots` and `totalSlots`. `useItem` takes a key there by its name. The
  module already served the slots (`invSlot86`..`117` on self); only a
  collect objective's count and `interact`'s search for a door's key read
  them, so a model never saw the key it held.
- **`state.units({ type: "creature" })`** reads as `type: "unit"`: the core's
  own word for a non-player unit, which models across families reached for
  and were refused. Rows still say `"unit"`; the refusal of an unknown type
  says `"creature" reads as "unit"`.

- **Raids.** The raw allowlist takes `CMSG_GROUP_RAID_CONVERT` (the party
  frame's "Convert to Raid"; a raid map refuses a group that is not one) and
  the raid frame's subgroup moves, `CMSG_GROUP_CHANGE_SUB_GROUP` and
  `CMSG_GROUP_SWAP_SUB_GROUP`. Their answers are the group packets already
  served: `SMSG_PARTY_COMMAND_RESULT` and `SMSG_GROUP_LIST` with the raid
  flag and up to 39 other members. `state.group()` gains `subGroup`, this
  character's own (a member's was already on the member), and
  `partyResultText` names result 25 (a member below the raid level) and,
  given the operation, 14 on a swap (the swap failed). Nothing else needed
  a change for a group past five: the list, the party frames, the kill log
  and the party records held no five-member bound.

- **`killTarget(guid, { range })`.** Fights from up to `range` yards with
  the ranged auto-attack a client's button fires for what the ranged slot
  holds, cast through the ordinary cast path: Auto Shot (75) for a bow, gun
  or crossbow (Shoot, 3018, for a class without it), Shoot (5019) for a
  wand, Throw (2764) for a thrown weapon. It walks until within `range`,
  walks after a target that leaves it, and closer when no shot goes off.
  Inside melee reach, where the server holds Auto Shot and stops Shoot and
  Throw, it swings in melee instead, as a client's auto-attack carries on
  while Auto Shot waits, and shoots again once the target is beyond it; a
  wand keeps shooting there. The result's `attack`, `shots` and `swings`
  say what it used. An empty ranged slot, an attack not in the spellbook, or a bow,
  gun or crossbow with no ammunition set is answered `no_ranged_attack`, a
  new status, with nothing sent. Without `range` the fight is melee as
  before. Earned by a freeplay Hunter that rewrote a ranged loop of its own
  six times while `killTarget` walked it into melee.

- **`state.self.dead`.** A plain boolean, true while the character is dead,
  as a body not yet released (health 0) or as a released ghost (whose health
  reads 1), and false otherwise; `if (state.self.dead)` reads right. A
  freeplay run's revive routine tested this name, read undefined, and took a
  corpse for alive.

- **Logins an hour, per lease.** `POST /lease` takes `loginsPerHour`, set
  only by the port secret's holder and stated afresh by each lease; the
  module then counts every `POST /session` the lease's secret makes and
  refuses one past it in the hour `429 login_limit`, with `limit`. Absent or
  `0` is no limit, as before. The hosted gateway passes its grant's
  `loginsPerHour`, so a session that logs out and in again under its own
  lease is held to it, where only the request rate held it before.

- **Hosted retention.** Hosted sessions' tokens have fingerprints starting
  `0000` (`mcp/src/hosted/tokens.ts`) and the gateway leases no other, so a
  deployment can keep their module audit as long as the person audit. The
  gateway prunes each credential's session records hourly, and removes the
  directory of a credential with no live grant after 30 days unused.
- **Hosted mode for a deployment's own tooling.** Exports
  `@wrathbench/mcp/hosted/gateway` (`runGateway`, `gatewayMain`),
  `/hosted/workers`, `/hosted/worker` (`workerMain`, with `--hello-wait-ms`),
  `/hosted/grants` and `/hosted/grants-cli`, so a deployment can run the
  gateway with a worker provider of its own.
- **The hosted gateway.**### Added

- **The hosted gateway.** `bun run gateway --grants <file> --state <dir>`
  serves the tools over Streamable HTTP (both 2026-07-28 and the
  `initialize` revisions) to the people a grants file names, each with a
  key, a host of their own, a lease ledger, rate, in-flight, login and idle
  limits, and an audit per person (`mcp/README.md`, "The hosted gateway").
  Only the gateway holds the port secret.
- **A worker per credential.** The gateway runs each credential's host in a
  worker of its own (`mcp/src/hosted/worker.ts`), which never holds the port
  secret and asks the gateway for every lease over a channel the gateway
  opens and greets with the worker's secret. Workers start through a
  `WorkerProvider`; `localWorkers` is a process per credential on the
  gateway's machine, and a deployment supplies one for pods.
- **`--program` on the standalone server**: the model's program beside the
  core tools. The host is now `src/host.ts`, shared by `main.ts` and the
  gateway; without `--program` the stdio server is unchanged.
- **`session.json` names the session's world.** An optional `world` label
  beside `owner` and `group` (`SessionWriterOptions.world`), for a host that
  runs more than one worldserver, each over its own characters database: a
  guid is unique within one world only. Additive to `wrath-session/1`;
  absent is the host's one world. The inspector shows it.
- **The module answers a request from the world thread instead of waiting
  for it.** Its HTTP threads (`WrathBench.Threads`, 2) each waited, with the
  connection, for the world thread's reply: at most two requests were in
  flight on the whole module, one world tick apart at best, and one caller's
  slow or many actions held up every other caller's requests, the `/events`
  streams, and `/lease` and `/health`. A request is now queued and its reply
  written when the world thread has it, with the same deadlines (`504
  timeout` after 10 seconds, 20 for a create) and the same replies; a world
  tick serves at most 20 ms of queued requests, in order, so a burst spreads
  over a few ticks. No wire change.
- **The module limits what a caller can make the worldserver hold.** Ahead of
  callers that hold only a lease secret and are not trusted (wrath-mcp#43,
  wrath-mcp#29). Per lease: a request rate (`429 rate_limited`;
  `WrathBench.ActionRate`, off by default, 20 a second with
  `WrathBench.ActionBurst` 40 for a hosted world) over
  `POST /action`, `POST /session`, `DELETE /session` and the `/events`
  upgrade, and concurrent `/events` subscribers (`429 subscriber_limit`;
  `WrathBench.EventsSubscribersPerToken` 4); the port secret is exempt from
  both. On the module: leases held (`429 lease_limit`; `WrathBench.MaxLeases`
  1024), connections (`WrathBench.MaxConnections` 4096,
  `WrathBench.MaxConnectionsPerPeer` off), a request head over 8 KiB (`431
  header_too_large`) or body over 64 KiB (`413 body_too_large`, was a silent
  close at 1 MiB), a 30-second deadline on a reply, a subscriber left more
  than `WrathBench.EventsBacklogBytes` (16 MiB) behind or sending a frame
  over 4 KiB (closed), and TCP keepalive on subscriber sockets. A `move_to`
  or `face` field that is not a finite number within ±100000 is
  `400 invalid_position`, and a cast's ground target likewise
  `400 invalid_dest`. A flown `move_to` reaches 250 yards up or down as it
  does across (`too_far` past it), the straight leg onto or off a transport
  30, and no planned line or route estimate samples more than 256 points on
  the world thread. A caller-written string in an audit record is cut to 255
  bytes with its full length beside it, and `learn_preview_talents` is
  audited as the pairs read. Connections: one that has not authenticated has
  10 seconds for its first request and such connections hold at most half
  the table, a `401` closes its connection, and
  `WrathBench.MaxConnectionsPerLease` (off; `429 connection_limit`) bounds
  what one lease secret holds open. The loopback
  `GET /health` adds `leases` and `limits`. Nothing a session observes or an
  action does changes. The request rate ships off; the other defaults are
  several times what a client sends: a deployment running more than 1024 characters at once, or more
  than 4 lease-secret subscribers on one token, raises the setting
  (`module/PROTOCOL.md`, "Limits").
- **Leasing through an interface.** `Leaser` (`@wrathbench/mcp`): the
  roster (`CharacterRosterOptions.leaser`) and the standalone server's
  shutdown take, end and give back leases through it, so a host that must
  not hold the port secret can be handed one that asks whoever does.
  `portSecretLeaser` is the default and behaves as before.
- **Grants for hosted mode.** `mcp/src/hosted/grants.ts`: a grants file
  (one credential per grant: person, key hashes, accounts, characters at
  once, limits), `authenticate` over `Authorization: Bearer`, and
  `bun run grants` to add, rotate, revoke, disable and list. The loader
  refuses a grant naming `allowGm`, an account in two grants or reserved for
  the operator, and more than 5 characters at once (`mcp/README.md`,
  "Hosted grants").
- **The inspector's user scope for hosted tenants** (wrath-mcp#29).
  `wrath-inspector --hosted-state <dir> --grants <file>` reads every
  credential's session store under a gateway's `tenants/`
  (`hostedSource(stateDir)`). The operator, with the bearer secret, sees all
  of it; a person signs in with the same `wmk_…` key their MCP client holds
  and sees the stores of every credential they hold, by where a session is
  and never by its record's `owner`, which the credential's host writes. A
  sign-in is an opaque cookie re-checked against the grants on every
  request, so a revoked key or a disabled or removed grant loses access at
  the next one, an open tail included; `POST /api/sign-out` and `GET /api/me`
  join it. Given grants, no request is anonymous, on loopback too. The
  grants' read side is a new entry point,
  `@wrathbench/mcp/hosted/grants-read` (`grants.ts` re-exports it), which the
  boundary lets the inspector import and holds to writing nothing. A test
  keeps the inspector's browser code free of HTML sinks (`innerHTML` and its
  kin), since tenant records are hostile strings.
- **Several characters for one client (fan-out).** Off unless the operator
  grants it: `--max-characters <n> --accounts <a,b,…>` on the standalone
  server, `SandboxHostOptions.fanout` with a `CharacterRoster` and
  `fanoutTools` (`@wrathbench/mcp/fanout`) for a harness. A granted client is
  served the core tools with an optional `character` on `run_snippet`,
  `recent_events` and `state_summary`, plus `login_character`,
  `logout_character` and `list_characters`; a snippet sees `chars`; each
  character has its own token, lease and session record, and the inspector
  lists one client's sessions together. Ungranted, nothing a model is served
  changes (`mcp/README.md`, "Several characters").
- **A program.** Off unless a host asks (`SandboxHostOptions.program` with a
  `Workspace`, `@wrathbench/mcp/workspace`): a file workspace rooted at
  `main.ts` whose exported async functions are routines the model starts and
  stops by name, loaded on save, tracked in a registry that survives a
  restart, with facts handed to the harness. `programTools` serves the file
  and routine tools beside the core tools (`docs/ARCHITECTURE.md`, "A
  program"). Without the option nothing a model is served changes. A
  workspace a harness filled before the first start (files carried over from
  another run, `memory.json` among them) is loaded at that start, starting no
  routine; its `loaded` or `load_failed` fact says `by: "carried"`, since
  nothing restarted.
- **A program at fan-out.** One workspace and one program for a client
  granted several characters, with routines per character:
  `programTools(render, { characters: true })` beside
  `fanoutTools(render, fan, { program: true })`, whose `run_snippet` is the
  program's one-off with a `character`. Logging a character out stops the
  routines started for it; in a new process a character's routines start
  again when its seat opens. What a routine dispatches is recorded with a
  `program` origin naming the routine and its character
  (`docs/SESSION-FORMAT.md`, `calls`).
- **Jump.** `sdk.jump()` (in place) and `sdk.jump({ forward: true })` (at the
  run speed along the facing), the `jump` action: `MSG_MOVE_JUMP` with the
  stock client's launch, the arc flown as a client's physics fly it, and
  `MSG_MOVE_FALL_LAND` where it comes down, which the server charges as any
  fall; `jump()` waits for the landing (`WB_SELF_MOVE` cause `jump`) and
  returns where the body came down. Refusals are values with hints
  (`moving`, `falling`, `flying`, `in_flight`, `stunned`, `rooted`,
  `swimming`, `on_transport`, `controlling`). A jump rises about 1.6y, so it does not clear a step
  `moveTo` refuses as a climb.
- **Knockbacks are answered.** `SMSG_MOVE_KNOCK_BACK` for the character is
  acked as a client acks it (`CMSG_MOVE_KNOCK_BACK_ACK` with the launch), and
  the body flies the arc and lands where it comes down, reported as
  `WB_SELF_MOVE` cause `knockback`; the server no longer holds a knocked
  character in place. A walk in progress ends with the new status
  `knocked_back`. Not answered, as before: aboard a transport or a vehicle,
  while the client moves another unit, and during a taxi flight or a
  server spline (a charge).
- **The character flies.** A character the server has told it can fly
  (`SMSG_MOVE_SET_CAN_FLY`: a flying mount, a flight form) is flown as a
  possessed flyer is: a straight line at the z asked for, at its flight
  speed, refused `path_incomplete` where the line runs into terrain or a
  model, `flight: true` on the result. The ground stays the default: a leg
  is flown only when `moveTo(p, { fly: true })` asks (`move_to` `fly`) or
  the body is already in the air; a ground refusal stays a refusal, its
  hint naming `{ fly: true }` for a character that can fly. A flight that
  ends on the ground lands; one that ends in the air hovers there. The
  module serves the state as `WB_FLIGHT_STATE`, read as
  `state.self.canFly` and `state.self.airborne`, and `dismount()` refuses
  while airborne (`status: "airborne"`: land first). When the server takes
  can-fly away in the air (a dismount, a no-fly zone) the body falls as a
  client's does and lands with `MSG_MOVE_FALL_LAND`, which the server
  charges, reported as `WB_SELF_MOVE` with cause `fall`. New move statuses
  `falling` (a move while the body falls) and `cannot_fly` (`fly` without
  can-fly), `face`'s `409 falling`, each with a hint; flown legs carry the
  line's pitch, the Eye of Acherus's included.
- **The GM opt-in, off by default.** The MCP server's `--allow-gm` or
  `WRATHBENCH_ALLOW_GM=1` (`mcp/README.md`, "GM accounts"), and the SDK's
  `connect({ allowGm: true })`, let a GM account in and pass command chat
  through. On the wire it is `allowGm` on `POST /session`, `POST /characters`,
  `POST /character-delete` and `POST /lease`; a leased token's creates take
  the lease's, so only the port secret's holder can opt in, never a snippet.
  `POST /lease` echoes `allowGm`. There is no server conf for it. The
  SDK's opt-in is the client's: `createSession` sends it, and strikes an
  `allowGm` a call passes.
- `gm_account` and `chat_command` in `KNOWN_ERROR_CODES`, each with a hint
  that says how to opt in; the module's replies carry the same as `hint`.
- The server's refusals a client shows, as events: `SMSG_AREA_TRIGGER_MESSAGE`
  (a portal refused in words: a dungeon's level gate, a closed instance, a raid
  without a raid group), `SMSG_QUESTGIVER_QUEST_INVALID` (why a quest cannot be
  taken) and `SMSG_CHAT_PLAYER_NOT_FOUND` (a whisper to nobody online).
  `SMSG_PLAYERBINDERROR` and `SMSG_RESURRECT_FAILED` are never sent by the
  core, so nothing stands in for them.
- The vendor buyback slots: `invSlot74`-`85` and `buybackPrice0`-`11` on self,
  read by `state.buyback()`, the slot being what `CMSG_BUYBACK_ITEM` names.
- Unit reaction: the module serves each unit's FactionTemplate.dbc row beside
  its `faction` (`factionRow*`), and `units()` rows carry `reaction`
  (`"hostile"`, `"neutral"` or `"friendly"`), the client's reading of that row
  against the character's own and its reputation.
- `use_item` takes `glyphSlot` (0-5), the slot a client's glyph frame sends
  with a glyph; `useItem(..., { glyphSlot })` in the SDK.
- Vehicles and possession, the observation and the seat half
  (module/PROTOCOL.md, "Vehicles and possession"). Events:
  `SMSG_CLIENT_CONTROL_UPDATE` (which unit the client moves), the boarding
  spline `SMSG_MONSTER_MOVE_TRANSPORT` (vehicle and seat) and `transportExit`
  on `SMSG_MONSTER_MOVE`; the SDK folds them into `state.self.control`
  (`mover`, `allowMove`) and `state.self.vehicle` (`guid`, `seat`), and the
  controlled unit's bar is `state.pet()` as before, cast from with `petCast`.
  Actions: `vehicle_exit` and `vehicle_change_seat`, which send the
  controlled-vehicle opcode (`CMSG_DISMISS_CONTROLLED_VEHICLE`,
  `CMSG_CHANGE_SEATS_ON_CONTROLLED_VEHICLE`, each with the vehicle's
  MovementInfo) from the driving seat and the passenger one
  (`CMSG_REQUEST_VEHICLE_EXIT`, `CMSG_REQUEST_VEHICLE_SWITCH_SEAT`) from any
  other; `CMSG_SPELLCLICK` and `CMSG_PLAYER_VEHICLE_ENTER` on the raw
  allowlist. In the SDK: `spellClick(target)` (refused `no_spellclick` when
  the unit in view has no spellclick flag), `leaveVehicle()` (`left` on the
  exit spline) and `changeSeat(seat)` (`seated` on the new seat's boarding
  spline). The module answers a control handover as a client does
  (`CMSG_SET_ACTIVE_MOVER`, `CMSG_MOVE_NOT_ACTIVE_MOVER`) and reports the end
  of a boarding or exit spline (`CMSG_MOVE_SPLINE_DONE`), audited as
  `active_mover` and `spline_done`.
- Driving the controlled unit (module/PROTOCOL.md, "Vehicles and
  possession", Driving). While a vehicle's driving seat or a possession
  makes another unit the client's mover, `move_to`, `stop` and `face` are
  that unit's: its guid on every packet, its position, speed, map and water
  the walk's, and `mover` naming it on the progress events and the verdict
  (whose `pos` is the unit's; the SDK folds it onto the unit in view, and
  onto the character too when it sits in that vehicle). A ground unit is
  walked over the mesh as the character is; a flying unit (the Eye of
  Acherus) is flown in a straight line at the z asked for and at its flight
  speed, judged against the map's line of sight and the terrain and refused
  `path_incomplete` at the last clear point when it runs into either
  (`flight: true` on the verdict; `moveTo`'s hint says to fly higher or
  around). The unit's root and movement-state packets are answered with its
  guid and kept as its own state; a seated passenger's root and
  movement-state acks carry the seat's transport block, so an ack during
  the boarding spline no longer takes it off the seat in the server's
  record. The walk's drift guard scales with the pace for a flight or a walk
  of another unit, so a flight is not ended `interrupted` for outrunning a
  runner's tolerance; the character's own walk keeps its 15y. The status
  `controlling` is kept for the one case no packet can drive — the core
  holds a mover that is not in the character's map — and for a walk that
  control changes hands under. Before this change the server silently
  dropped such a walk and it ended `interrupted`.
- `petCast(spell, point)`: a ground target for the controlled unit's bar
  (a vehicle cannon's shot), sent as `CMSG_PET_CAST_SPELL` with
  `TARGET_FLAG_DEST_LOCATION`; a unit target and no target are as before.
- Unit state flags named, from the `unitFlags` and `dynamicFlags` the module
  already serves (no wire change): `units()` rows carry `inCombat`,
  `stunned`, `skinnable`, `lootable`, `tapped` and `tappedByYou` (the client's
  own readings; undefined until a block carried the field), and
  `state.self` carries `inCombat` and `stunned`.
- Stand state and shapeshift form on every unit (`standState`,
  `shapeshiftForm`; `units()` rows carry `sitting` and the form's name,
  `state.self` `standState`, `sitting` and `shapeshiftForm`); our own
  character sheet (stats, armour, resistances, attack power, crit, block,
  dodge and parry; `state.self.stats`) and rested XP (`state.self.restedXp`);
  the glyph slots on
  `SMSG_TALENTS_INFO` (`state.talents().glyphs`); and
  `SMSG_EXPLORATION_EXPERIENCE`.
- Dismount: `state.self.mounted` (`UNIT_FLAG_MOUNT` on self, no wire change)
  and the SDK's `dismount()`, which sends the client's Dismount,
  `CMSG_CANCEL_MOUNT_AURA` (new on the raw allowlist), and answers
  `dismounted` once the flag clears; `not_mounted` and `in_flight` are
  answered from the state cache with nothing sent.
- Items that open for loot: `use_item` on an item with `ITEM_FLAG_HAS_LOOT`
  and no on-use spell or quest (a clam, a satchel, a lockbox) sends
  `CMSG_OPEN_ITEM`, where it answered `item_not_usable`. The SDK's `useItem`
  empties the window under the item's guid as `lootCorpse` empties a corpse's
  and answers `looted`, `none_stored` or `empty` with what reached the bag, or
  `refused` with the `InventoryResult` (a locked lockbox).
- Quest objective areas: `CMSG_QUEST_POI_QUERY` on the raw allowlist and
  `SMSG_QUEST_POI_QUERY_RESPONSE` as an event, the polygons a client's world
  map and quest tracker draw for each quest in the log. The SDK's
  `questAreas()` asks for them and keeps them in `state.questPois`;
  `docs/CONTRACTS.md` records them as served.
- Class resources and the bars a client draws, as events and on
  `state.self`: combo points (`SMSG_UPDATE_COMBO_POINTS`, `comboPoints`); a
  Death Knight's runes (`SMSG_CONVERT_RUNE` and the rune list on
  `SMSG_SPELL_GO`, `runes`); our own channel (`MSG_CHANNEL_START` /
  `MSG_CHANNEL_UPDATE`, and `channelSpell` / `channelObjectGuid` on units,
  `channeling`); totems (`SMSG_TOTEM_CREATED`, `totems`); the breath, fatigue
  and fire bars (`SMSG_START_MIRROR_TIMER` / `SMSG_STOP_MIRROR_TIMER`,
  `mirrorTimers`). The reattach replay re-sends the combo points and any
  converted runes.
- Raw allowlist: `CMSG_SET_AMMO` (with `ammoId`, `PLAYER_AMMO_ID`, on self),
  `CMSG_SELF_RES` (with `selfResSpell`, `PLAYER_SELF_RES_SPELL`, on self),
  `CMSG_DISMISS_CRITTER` and `CMSG_TOTEM_DESTROYED`.
- Replies to allowlisted raw opcodes that answered nothing: `SMSG_NPC_TEXT_UPDATE`
  (a gossip window's body text, for `CMSG_NPC_TEXT_QUERY`),
  `SMSG_TAXINODE_STATUS`, `SMSG_PLAYED_TIME` and `SMSG_QUERY_TIME_RESPONSE`.
- More of what a client is told: `SMSG_NEW_TAXI_PATH`, `SMSG_SET_PROFICIENCY`
  (`state.self.proficiency`, re-sent by the reattach replay),
  `SMSG_SPELLORDAMAGE_IMMUNE`, `SMSG_ENVIRONMENTAL_DAMAGE_LOG` and
  `SMSG_SPELL_DELAYED` (which moves `state.self.casting.endsAt`).
- Item and ground targets on a cast: `cast_spell` and `use_item` take
  `itemTargetGuid` (`TARGET_FLAG_ITEM`, an item the character holds) and
  `destX`/`destY`/`destZ` (`TARGET_FLAG_DEST_LOCATION`, all three or none),
  written into the cast's target block as a client writes it; without them
  the encoding is unchanged. In the SDK, `castSpell(id, target?, { targetItem,
  targetPoint })` and the same two options on `useItem`: an item by name,
  guid or `{ bag, slot }` (worn slots as bag 255), a point `{ x, y, z }` or a
  unit at its position. A point without z is refused with nothing sent. These
  are the target forms Feed Pet, poisons, stones and oils on a weapon,
  enchanting, Disenchant, Prospecting and Milling, and ground-targeted spells
  and items use.
  New module errors `invalid_item_target`, `invalid_dest`, `missing_dest` and
  `no_spell_to_target` (an item that starts a quest or opens for loot takes no
  target). Cast-failure hints name the item or the point and say what the
  item-target codes mean (`wrong_pet_food`, `cant_be_disenchanted`,
  `item_gone`, …).
- Gossip options that take a code. `SMSG_GOSSIP_MESSAGE` options carry
  `coded`, and `boxMoney` (copper) and `boxText` (the confirm text a client
  shows first), each left out when 0 or empty; the menu fold in
  `state.lastGossip(guid).options[]` carries them too. `gossip_select` takes an optional `code`, appended to
  `CMSG_GOSSIP_SELECT_OPTION` as the core reads it for a coded menu item. In
  the SDK `gossipSelect(guid, option, code?)` and
  `gossipSelect(guid, menuId, optionId, code?)`; the by-text form refuses a
  coded option without a code, and a code on one that is not coded, with
  nothing sent.
- Inbound emotes and channel notices: `SMSG_EMOTE` (a unit's one-shot emote),
  `SMSG_TEXT_EMOTE` (a player's text emote, with the target's name as the
  packet carries it) and `SMSG_CHANNEL_NOTIFY` (a channel notice: its type,
  the channel and the type's tail).
- Item odds and ends on the raw allowlist: `CMSG_SOCKET_GEMS`,
  `CMSG_CANCEL_TEMP_ENCHANTMENT`, `CMSG_ITEM_REFUND_INFO`, `CMSG_ITEM_REFUND`,
  `CMSG_REMOVE_GLYPH` and `CMSG_BUY_ITEM_IN_SLOT` (buy into a chosen bag).
  The replies the server sends are events: `SMSG_SOCKET_GEMS_RESULT` (the
  enchantment ids now in the sockets and the bonus),
  `SMSG_ITEM_REFUND_INFO_RESPONSE` and `SMSG_ITEM_REFUND_RESULT`.
- Single-item repair: `repairAll(vendor, item?)` and the `repair_all` action
  take an optional item (a name, guid or `{ bag, slot }`, worn or carried;
  `itemGuid` on the wire) and repair that one item. Without one, repair-all is
  unchanged.
- Instances on the raw allowlist: `CMSG_REQUEST_RAID_INFO`,
  `CMSG_RESET_INSTANCES`, `MSG_SET_DUNGEON_DIFFICULTY` and
  `MSG_SET_RAID_DIFFICULTY`. Their answers are events: the saved instances
  (`SMSG_RAID_INSTANCE_INFO`, read as `state.self.instanceLocks`: map,
  difficulty, instance id, locked, extended, `resetsAt`), each reset or
  failure (`SMSG_INSTANCE_RESET`, `SMSG_INSTANCE_RESET_FAILED`), the
  server's difficulty (both `MSG_SET_*_DIFFICULTY`, read as
  `state.self.dungeonDifficulty` and `raidDifficulty`), and on their own
  `SMSG_UPDATE_INSTANCE_OWNERSHIP`, `SMSG_UPDATE_LAST_INSTANCE`,
  `SMSG_INSTANCE_SAVE_CREATED` and the raid warnings
  `SMSG_RAID_INSTANCE_MESSAGE`. A solo difficulty change the server accepts
  is not answered. The saved-instance list is as of the last reply: a new
  save shows on the next `CMSG_REQUEST_RAID_INFO`.
- World states, weather and the game clock: `SMSG_INIT_WORLD_STATES` and
  `SMSG_UPDATE_WORLD_STATE` (read as `state.self.worldStates`, id → value
  with the map, zone and area the init named), `SMSG_WEATHER`
  (`state.self.weather`, named by `WeatherState`) and
  `SMSG_LOGIN_SETTIMESPEED` (`state.self.gameTime`). Entering a new zone
  clears the last zone's weather until the new zone's own arrives (an
  instance sends none). The reattach replay restates them with the
  difficulty, the raid one on the core's own map-arrival branch. A relog
  clears the new readings and every threat list until the new session
  restates them, all but the dungeon difficulty, which the login sends
  first.
- Threat: `SMSG_THREAT_UPDATE`, `SMSG_HIGHEST_THREAT_UPDATE`,
  `SMSG_THREAT_REMOVE` and `SMSG_THREAT_CLEAR`, read as a `threat` list on
  the creature's `units()` row (each unit's threat, highest first, and
  `topGuid` the one it attacks). The server sends a creature's list at most
  once a second while it fights, to every client in range.
- `SMSG_THREAT_UPDATE`, `SMSG_HIGHEST_THREAT_UPDATE` and
  `SMSG_UPDATE_WORLD_STATE` are folded into state but never retained in the
  SDK's event buffer (`recent()`, a wait's lookback), as the party frames
  are, and the bare MCP's `recent_events` folds them as ambient, as it does
  movement: about one threat list a second per creature fighting in range,
  and three world state changes a second while an outdoor PvP capture slider
  moves. The threat list's removal and clear and the zone's initial world
  states stay ordinary events.
- Own speeds: our own create block carries `speeds` (walk, run, run back,
  swim, swim back, flight, flight back, turn and pitch rate), and each
  `SMSG_FORCE_*_SPEED_CHANGE` is an event as well as acked as before;
  `state.self.speeds` reads them.
- Dispel logs: `SMSG_SPELLDISPELLOG`, `SMSG_SPELLSTEALLOG` and
  `SMSG_DISPEL_FAILED`, with the dispel and each aura named.
- **The session record format, `wrath-session/1`** (`docs/SESSION-FORMAT.md`):
  one directory per session of append-only JSONL segments (`trace`, `events`,
  `calls` and a live-only `nearby` ring), `session.json`, `live.json` and a
  manifest, with a validator (`mcp/src/record/validate.ts`) and fixture
  sessions. Unstable until v1 ships.
- **Sessions are recorded.** `mcp/src/record/` holds the session writer, the
  reader, the store and the recorders (the trace, the character sheet, the
  nearby ring and the death, flight and party watchers, moved here from
  WrathBench's runner, and a new events recorder). A `SandboxHost` given
  `record: { writer }` runs the recorder in its child and drains it on its own
  tick; `ToolSet.call` writes every tool call and result through
  `CoreToolContext.record`. `bun mcp/src/main.ts` records by default into
  `--record-dir` (a `sessions` directory beside the state directory), prunes
  sessions closed more than `--record-retention-days` ago (default 3) from
  that default store, keeps a store named with `--record-dir` unless
  `--record-retention-days` is given too, and `--no-record` turns it off. Players who are not sessions of the same
  deployment are never written (`mcp/src/record/gate.ts`), and free text is
  scrubbed of their guids and names, best-effort. New entry point
  `@wrathbench/mcp/record`.
- **wrath-inspector**, a third package, `@wrathbench/inspector`
  (`inspector/README.md`): read-only JSON and server-sent events over a
  session store (`createInspectorApi(source)`), the trace, nearby and
  track-inventory codecs that pack a session for a map, and the `wrath-inspector --store
  <dir>` bin, which needs a bearer secret to bind anywhere but loopback. It
  reads records through the new `@wrathbench/mcp/record/read` entry point and
  nothing else of the stack, and neither that entry, through everything it
  loads, nor the inspector writes or deletes a file (`scripts/boundary.ts`).
  Its SolidJS views (the live map, the session list and page, the
  character's unit frame, inventory and quest log, the party and the event
  feed) are `@wrathbench/inspector/views`, styled by one stylesheet
  (`@wrathbench/inspector/views/views.css`) over the host page's shell, with
  the pure logic a map plays a session with (the trace player and its clocks,
  a track's cursor maths and route, the transport's arithmetic, movement
  intentions, the camera's fit) and the base shapes of a map's position and
  track feeds; the bin serves a page built from them, with minimap tiles
  from `--tiles <dir>` when it has them.
  Wowhead's tooltip script, a third-party request, is opt-in: the views ask
  for it only on a page that calls `enableWowhead()`, which the bin's page
  does with `--wowhead`.
- **An item's random suffix is named in the record.** The trace's dictionary
  gains `rands`, `[rand, suffix]` for each random property id the sheet's
  `equip` and `inv` rows carry, once per segment like an item's name, so a
  reader shows "Sentry's Leggings of the Bear" where it showed the template's
  name; no row grows. The inspector's trace segments carry it as `rands` and
  its inventory views put it on the item's name.

### Changed

- **`attackStart` selects what it attacks.** A client attacks its selected
  target; the SDK sent the swing alone, so a cast with no target after it
  (Slice and Dice) had no enemy to go by and was refused `bad_targets`. It
  now sends `CMSG_SET_SELECTION` first when the target is not already the
  selection. A friend selected before is no longer: a heal with no target
  then goes to the caster. `killTarget` sends what it did.
- **`state.cooldowns()` lists what the action bar shows as not ready.** It had
  only the cooldowns the server announced, which are few: an ordinary spell's
  is started by the client itself. It now runs them as a client does, from the
  character's own casts: a spell's own cooldown and its category's, under
  talents and glyphs, an item's use (`itemId`), and the global cooldown, whose
  rows come last with `gcd: true`. A spell not listed is off cooldown. One that
  waits for its effect or a fight to end reads `readyAt: Infinity`, where it
  read `undefined` or was not there. Against an older module it reads as
  before. `state.pet().cooldowns` runs the same way, in the same rows
  (`readyAt` in, `categoryCooldownMs` out). A `not_ready` hint now has the time
  left.
- **`state.spells()` starts with the highest ranks.** It was in order of spell
  id, which at level 80 is the ranks of level 10 first. The highest rank of
  each spell that can be cast now comes first, then passives and the rest, then
  the lower ranks. Every row is still there. A program that took the last match
  of a name for the highest rank now gets the lowest.
- **Bun 1.4.5, from 1.4.4**, for its security fixes. No snippet tried reads
  differently on it; `scripts/bun-diff.ts` prints what does between any two Bun
  binaries.
- **`lootCorpse` gathers a herb or a vein** with the character's own
  gathering spell, where it tried the Opening spells and never that one.
- **A refused craft, gathering or cast of a line says why.** The hints name
  the missing reagents, tool or object, the skill a node takes, full bags, a
  node already taken, a bobber used too early and a bite missed.
- **A door's state is on its row, and the rest of the door answers follow
  it.** `state.units()` rows of a door or a button carry `open`, its
  `goState` as every client in range is sent it, so a model sees a door
  standing open without clicking it; the row's documentation says a click
  on an open door shuts it unless an earlier use still holds it open.
  `interact` on a button answers as on a door, `open`, `autoCloseMs` and a
  note ("is pressed now; it resets on its own after 3s"). A door or button
  the client already holds open with `GO_FLAG_IN_USE` on its flags, which
  the core sets while a use holds it, is answered at once ("open already,
  held by an earlier use, so your use changed nothing") rather than after
  the 1.5-second wait for a change that cannot come. `useItem` of an item
  aimed at a door or button (a key at its door) is waited out as
  `interact` waits a carried key's: the ack with `open`, `note` and
  `autoCloseMs`, or `cast_failed` / `refused` with the interrupt or refusal,
  where it answered at the cast's start.
- **`interact` on a door says how it stands after the use, and when it
  closes again.** A plain use answered the ack alone, so a model clicking a
  gate that the server shuts again three seconds later could not tell it
  had opened, or that a second click on one already open did nothing (a
  click toggles a door at rest and changes nothing on one a use holds,
  `GameObject::UseDoorOrButton`). The answer on a door now waits up to
  1.5 seconds for the door's `goState`, as every client in range is sent
  it, and adds `open`, a one-sentence `note` (open now, shut by the use,
  open already, or still closed) and `autoCloseMs`. The time is the door's
  auto-close field from the template data a client's game object query is
  answered with: the module now serves those 24 raw fields as `data` on
  `SMSG_GAMEOBJECT_QUERY_RESPONSE` (additive on wire protocol `1`), and
  `state.gameObjects` carries a door's or a button's as `autoCloseMs`. The
  note says "closes again on its own after 3s, so go through at once", and
  in a party that anyone not through by then finds it shut again; an auto-close
  time of 0, which the core never resets, says nothing about closing. A
  key's or Pick Lock's open note and a shut door's `path_incomplete` hint
  ("Open it with interact(guid) (it closes again after 3s), or find what
  opens it.") say the same time where the client has it. Module change
  (uncompiled here; proven by a release).
- **A climb is refused as `path_incomplete`, not `drop`.** A route the drop
  guard refuses for a step up (a positive `dz`) is answered `path_incomplete`
  with the same `reachedPos` (the edge), `dz` and `target`, on the ack's
  verdict and on a walk the guard stops alike; `drop` is left to the ledge
  `force` walks off. Its hint is the climb's, as before. A party in a
  flooded temple read `drop` on a 4.8-yard step up out of the water beside a
  hint about a climb and kept re-asking. Breaking for a consumer that keyed a
  climb on `drop` with `dz > 0`.
- **A jump is answered by what ended it.** `jump` waits the arc's own time
  to its landing from the module's ack (`etaMs`, plus two seconds, never
  under the old five), and its whole span (30 seconds) when the module found
  no ground under it, and ends on the character's own death (`interrupted`,
  moveTo's death hint) or a port (`teleported`, with `position`) as well as
  the landing; a landing far enough down to hurt waits up to 1.5 seconds for
  the server's charge of the fall, which follows the landing's report, and
  is `interrupted` when it kills. A jump off an edge into the void was answered `unconfirmed`
  at five seconds, pointing at a stale position, while the server killed the
  character nine to eleven seconds in.
- **A cast at a door is answered when it has ended.** `interact` on a locked
  door or button with its key carried resolved at the key's cast start, and
  `castSpell` at one (a rogue's Pick Lock) at dispatch; the cast runs about
  five seconds, moving cancels it, and the door stands open a few seconds
  after it, so models read `ok` as open, walked, and opened every keyed door
  two to four times. Both now wait the cast out as `unstuck` waits Stuck's:
  the server's first word, then within the start's cast time its go or its
  failure, then the door's own `goState` as every client in range is sent it.
  The answer adds `open` and a one-sentence `note` (open now, and closing
  again on its own) to the ack, or is `cast_failed` with the reason and a
  hint naming the key or spell and the door: `already_open` said as such
  rather than the interrupt the core sends after it, and an interrupt after a
  move this client sent during the cast said as the move. A refusal after the
  go (the lock checked again in the spell's effect) is a failure too.
  `castSpell` at a door or button no longer feeds that cast to the verdict
  watch: the call's own result and hint report it, once. A cast at anything
  else is unchanged. `useItem` of a key is unchanged (the answer at the start).
- **A shut door's move hint says what opens it from what the client holds.**
  The `path_incomplete` door hint ended "Open it with interact(guid), or find
  what opens it." whatever the lock. It now reads the door's flags and the
  lock a `409 locked` answer named for it: a door a client cannot click
  (`GO_FLAG_NOT_SELECTABLE`) is not sent to `interact`; a known lock says
  the key you carry, or what it takes (`only its key (item N, not carried)
  or lockpicking N (Pick Lock)`), or that no key or lockpicking opens it; a
  door flagged locked whose lock is not yet known says `interact` uses its
  key if carried or names what opens it. A lock learned while the door was
  flagged is dropped once the flag is gone (an instance script cleared it).
  Nothing about levers or scripts is said.
- **`acceptGroupInvite` with no invitation pending answers instead of
  throwing**: `{ ok: false, status: "no_offer", inGroup, hint }`, nothing
  sent, as `acceptResurrection` answers with no offer, and the hint says when
  `state.group()` already shows you in a group (a party formed before the
  run). A caller that read the result as `GroupState` narrows it first.
- **`target_aurastate`'s hint** read "e.g. low enough health" alone, which
  misled for a Power Word: Shield on a target with Weakened Soul; it now
  names both sides as `caster_aurastate` does, with the health threshold an
  execute's aura state is, and points at the target's auras.

- **The steep re-plan goes round ground steeper than the client walks.**
  The 3.3.5a client walks up nothing steeper than 50 degrees (the drop
  guard's 1.2 ramp, unchanged), while the server's mmaps are built walkable
  to 60, so the mesh planned routes up hillsides the guard then refused
  (`drop`). Every re-plan under a `drop` now weights the cost through each
  mesh polygon by the share of its surface steeper than 50 degrees, and the
  first bars nothing, so a route goes round the face where the mesh has a
  way: more such moves arrive, by a longer walk. `move_replan_steep`'s
  `excluded` is 0 after a first re-plan, and its first round is never
  `skipped` for `nothing_to_exclude`.
- **Closed vocabularies accept any letter case.** `state.units()`'s `type`,
  `role`, `questGiver` and `reaction`, `say`'s `type` and `lootRoll`'s
  `choice` resolve a value in any letter case to its documented spelling, so
  `{ type: "gameobject" }` is `{ type: "gameObject" }`; anything else is still
  refused, and the `state.units()` refusals say "(any letter case)" where they
  said "(exact, case-sensitive)". Names, filter keys and every other argument
  are unchanged.

- **`killTarget` says it only auto-attacks.** Its doc comment and reference
  row state that it casts nothing but its auto-attack, and that `castSpell`
  from the model's own code runs alongside it while it fights.
- **Options in a guid's place are named as such.** A strict guid argument
  given an object with no `guid` key, most often the call's options, now
  says what it received instead of "pass the .guid field", which pointed
  the wrong way, and `reclaimCorpse({ timeout })` names its real signature,
  `reclaimCorpse(undefined, { timeout })`. An object with a `guid` key keeps
  the `.guid` fix. A freeplay run retried the first form four times.
- **An accept carries the quest's objective areas.** A successful
  `acceptQuestFrom` sends the `CMSG_QUEST_POI_QUERY` a client sends for a
  quest entering its log and returns the answer as `areas`, the `pois`
  `questAreas(questId)` gives, waiting at most a second for it. An answer
  that does not come back leaves `areas` off with a `hint` naming
  `questAreas(questId)`; the accept still succeeds. Earned by a freeplay run
  that asked for the areas once, before taking the quest, and spent over an
  hour without finding its objective.
- **`unstuck()` is named once per stretch.** The sentence a `path_incomplete`
  and a climb's `drop` end on is carried by the first such refusal and left
  off the later ones until a move arrives (or a portal or teleport ends one);
  a harness line that holds the first keeps it. A run that only probed met it
  hundreds of times.
- **An NPC interaction from out of reach fails fast.** The core drops an
  out-of-range interaction without a word, so these helpers used to wait out
  their whole timeout. When the cached positions put the NPC beyond any NPC's
  reach (30y: 5.5y, both combat reaches, the largest NPC in the pinned world
  and slack), or a mailbox beyond its own, they now send nothing and answer at
  once with the distance and "the trainer is 35y away — interact range is ~5y;
  moveTo it first": `trainerList`, `buySpell`, `resetTalents`,
  `bindAtInnkeeper`, `spiritHealerActivate`, `bankDeposit`, `bankWithdraw`,
  `sendMail`, `takeMailMoney`, `takeMailItem` and `deleteMail` as
  `{ ok: false, status: "too_far", distance, hint }`, and `showTaxiNodes`,
  `openBank`, `openMailbox` and `mailList`, which return a window, as a thrown
  error with the same text. `TrainerListResult` and `BindResult` become unions
  for it. A call the cache cannot judge still goes out: no observed position, a
  player, a creature riding a transport, a game object other than a mailbox,
  or any call while the character sits in a vehicle. The game object case
  narrows the quest helpers' check, which judged a questgiver object too,
  though its reach is its model's box.

- **What a model is told, in a few places.** `run_snippet` states the
  snippet time limit (`SNIPPET_TIME_LIMIT_MS`, 30 seconds, the hosts'
  default), and an abandoned snippet that was awaiting an SDK wait whose
  `timeout` was the limit or longer says so, as one awaiting such a `sleep`
  already did (`EventAbortedError.timeoutMs`). `start_routine`'s `args` is
  described as a JSON object (its schema stays untyped), and a string there,
  the object's JSON text, is refused
  with "must be a JSON object, not a string"; any other value passes as
  before. A `ReferenceError` naming a tool (`stop_routine is
  not defined`) in a snippet's or a routine tool's result gets a line saying
  it is a tool. `read_file` serves the SDK
  reference as `API.md`, whole or by line range, unless the workspace has a
  file of that name. The `moveTo` `superseded` hint states only that a newer
  move replaced this one, and the `character_bound` hint covers a create
  still in flight. `state.units()` and `closest()` take `reaction`, and an
  array method that fails on what the code names a bag (`state.bag().map`)
  says `state.bag()`'s shape.
- **A routine refusal at fan-out names the client's character.** Above
  fan-out 1, a refusal fact carries `seat`, the character whose client was
  refused, and its signature's character is that one, as the hint a tool
  result carries is, so a routine started for no character no longer folds
  every character's refusals into one signature.

- **The full `GET /health` view is the port secret's.** Which view a caller
  gets is decided by its credential, no longer by its address: a lease
  secret gets the liveness view even from loopback, where on one host every
  lease holder is, and the port secret gets the session and lease counts,
  the limits, the drop census and the world-load counts from anywhere. A
  tool that passes a port-secret `/health` body on whole now passes those
  too; the stack's own readers take `build`, `protocol` and `startedAtMs`
  alone.

- **The sandbox child's sockets and resources are confined too.** Beside
  the Landlock ruleset, `confine.ts` installs a seccomp filter: the child may
  open IPv4 and IPv6 TCP sockets, unix stream socketpairs, and UDP sockets
  only when the module URL names a host to resolve; every other family
  (pathname and abstract unix sockets, netlink, raw, packet), SCTP and MPTCP
  are `EACCES`, and io_uring is `ENOSYS`. It also sets resource limits
  (`SandboxLimits`, `SandboxHostOptions.limits`, the gateway's
  `sandboxLimits` and `--limit-as`/`--limit-cpu`/`--limit-fsize`): a 1 GiB
  file size and no core dumps by default, and address-space and CPU caps that
  are off unless set (an address-space cap below about 12 GiB stops every
  child from starting: Bun reserves 6 GiB, 10 GiB while starting). Nothing a
  session legitimately does reaches the defaults. The sandbox now also needs x86-64 or arm64 and a container that
  permits `prctl(PR_SET_SECCOMP)` (the default profiles do), and refuses to
  start otherwise.
- **The hosted gateway's audit and leases are bounded.** Every string in a
  person audit line is cut at 256 characters with a marker; refused
  requests are written off the event loop, one line per kind and address a
  minute and a `refused-summary` count for the rest; lease caps are checked
  and reserved before the module is asked, so concurrent asks cannot all
  pass them; a host that fails to open tells the person a reference, and
  the detail goes to the gateway's log and audit.
- **A session record's `call` rows are cut past what a real call carries**
  (`docs/SESSION-FORMAT.md`, "calls"): a string at 32,768 characters, a
  call's strings at 98,304 together, the tool name at 128.
- **The inspector is hardened.** `--secure-cookie` marks the sign-in cookie
  `Secure` behind a TLS proxy on loopback; sign-in bodies are capped, an
  address is refused after ten failed sign-ins a minute, and one credential
  holds at most 32 sign-ins; every response carries a content security
  policy, `nosniff` and no framing; the bin caps request bodies at 64 KiB
  and closes idle connections after 30 seconds, event-stream tails apart.
- **The inspector's sign-in cookie is an opaque id, not the secret.** It
  stands for a sign-in the bin holds in memory for at most twelve hours, so
  a restart signs browsers out, and a browser holding the old cookie signs in
  once more. It is `Secure` off loopback as well as over TLS. For an
  embedder: `SessionScope`'s user is `{ kind: "user", person, credentials }`
  (the grant ids it may read) where it was `{ owner }`; `inScope(session,
  scope)` keeps its signature and grants a user nothing, since a record's
  labels are its writer's; `credentialInScope(credential, scope)` is the
  check a source that places sessions under credentials makes; and
  `bearerScope` is replaced by `inspectorAuth({ secret, grants })`.
- **A stun is told apart from a root.** While the unit the client moves
  carries `UNIT_FLAG_STUNNED` (`state.self.stunned` for the character), a
  `move_to` is refused, and a walk ends, with the new status `stunned` where
  it said `rooted`, and `face` is refused `409 stunned` with nothing sent: a
  stunned client neither moves nor turns, a rooted one still turns. A caller
  that matched `rooted` for a stun matches `stunned` too. `stunned` joins
  `MOVE_STATUSES` and `KNOWN_ERROR_CODES`; the `rooted` hints now speak of a
  root alone, and `killTarget`'s re-face shrugs off `stunned` as it does
  `moving`.
- The `opcode_not_allowed` hint and `activateTaxi`'s already-mounted refusal
  point at `dismount()` rather than a raw `CMSG_CANCEL_AURA`.

- Versioning: before 1.0 any release may break, and the changelog says how
  (`CONTRIBUTING.md`, "Versioning").
- `LeaseOutcome` from `leaseSessionSecret`/`leaseRunSecret` carries
  `allowGm`, the module's word on the opt-in (false from a module that
  predates it).
- `acceptQuestFrom` settles on `SMSG_QUESTGIVER_QUEST_INVALID` with
  `status: "refused"`, the reason and a hint, where it waited out its timeout;
  `useItem` on a quest-start item likewise answers `status: "quest_refused"`.
- `waitForTransfer` settles on `SMSG_AREA_TRIGGER_MESSAGE` with
  `status: "refused"` and the server's text, where it answered `no_transfer`
  after its timeout, and a `moveTo` that crossed such a portal carries the
  refusal in its hint.
- **Hint and result text from two long single-character runs.** Text a model
  reads, changed where it misled or said nothing:
  - `run_snippet`'s description says the `scratchpad` calls return Promises
    (`await scratchpad.read()`).
  - Cast refusals: `caster_aurastate` no longer gives a warrior's example and
    says an effect the spell needs is missing or one the caster carries rules
    it out; `only_abovewater`, `aura_bounced` and `incorrect_area` have
    meanings where they read "the server refused it". A `not_ready` gives the
    time left on a cooldown the server announced, else when the spell last
    went off and which other cast is inside the global cooldown's reach.
  - An interrupted cast is attributed where this client saw the cause: its
    own loot or `cancelCast` sent during the cast, a stun, a target gone from
    view, or a hit that landed in the same instant, beside its own move and
    death as before. With none of them it says the server names no cause,
    where it said "moving or acting during it".
  - `path_incomplete` hints name the point as `reachedPos`, the field
    `moveTo`'s result already carried and `sdk/API.md` never mentioned;
    `moveToAsync`'s refusal carries `reachedPos` too.
  - A `path_incomplete` and a climb's `drop` end by naming `unstuck()`.
  - `lootCorpse` and an opened item's `none_stored` carry a hint, in the
    result and the harness block: the server's inventory refusal (bags full)
    when it sent one. A loot window that never arrives still throws
    `EventTimeoutError`, now with what the cache shows of the corpse.
  - `sellItem` refuses an item given by name itself, listing the guid the
    bags hold it under, where the module answered `invalid_guid` and named a
    unit; the `invalid_guid` hint speaks of items as well as units.
  - `unstuck()`'s `cast_failed` for `not_mounted` says to dismount first.
  - `char_create_failed_code_48` says the race/class combination is not
    allowed.
  - `sdk/API.md` says areatriggers fire by themselves along walks and flown
    legs, and names `questAreas` where quests are taken and read.
- The harness block shows the same hint from several routines in one result
  as one line that names them, where it repeated the sentence per routine.
- `CoreToolRender.isAmbient` is handed the event's data after its opcode,
  so a harness can fold one kind of an opcode's events out of
  `recent_events` and keep the rest. A render that reads only the opcode is
  unchanged.
- `sdk/API.md` is headed "SDK reference"; it was "WrathBench SDK reference".

### Fixed

- **Own position follows a move the server makes.** `state.self.position`
  stayed where the character was when a fear, a Polymorph, a charge or a
  vehicle exit carried it off, until its next own move: every range and
  distance was then measured from the old spot. It now follows the character's
  own `SMSG_MONSTER_MOVE` as a client draws it, along the spline while it runs
  and at its end after, facing the way it was carried, and the session trace
  samples it. A flight still reads its take-off point until it lands.
- **The Ring of Valor's lifts carry the character.** It hung in the air over
  its lift until the arena teleported it up 20 s after the gates, or fell
  through the rising deck to the shaft's floor when it moved or jumped. It
  now falls onto the deck as a client's does, rides it up, walks on it, and
  steps off when the lift is up (module/PROTOCOL.md, "An arena's start
  lifts"). A `move_to` past the deck's edge is `path_incomplete` there.
- **A move re-sent while walking keeps the ground already covered.** A
  `move_to` that superseded a running one planned and started from the
  server's last heartbeat of the character, up to 500ms behind the stop just
  sent: re-sent every 100 to 350ms it hardly left the spot, and every 600ms
  it lost a seventh of the way. It now starts where the character is, with
  the walk's clock going on, so any rate covers what a single move does and
  never more. The audit log says which point was used (`move_supersede`).
- **Another unit's teleport is seen.** The module serves `MSG_MOVE_TELEPORT`,
  which tells a client that a player or creature in view was moved within the
  map (a blink, a port). Without it the unit stayed where it had been until its
  next step, in `state.units()` and for every range check read from it.
- **Nothing walks while the server holds the character.** A client told it may
  not move (`SMSG_CLIENT_CONTROL_UPDATE` with `allowMove` 0 for its own
  character: a fear, a confusion, the end of an arena match) takes no input
  until it is told it may. The module went on walking. `move_to`, `face` and
  `jump` are now refused with the new status and error `no_control`, and a
  walk the loss of control interrupts ends with it.
- **`lootCorpse` empties the window a spell or a bobber opened.** After a
  skinning it sent a second `CMSG_LOOT`, which closed the skinning's window,
  and answered `empty` while the leather arrived; on a landed fish or a
  disenchanted item it timed out.
- A move walks round a door-type object standing in the open instead of
  being refused at it. The door test refused any route a shut
  `GAMEOBJECT_TYPE_DOOR` model stood across, and not every such object is
  in a doorway: a boss's ice block, summoned on a frozen player for the
  raid to hide behind (entry 181247; another raid's, 201722, is the same), is
  type 0, held shut and standing on open floor, so every move to cover
  behind it answered `path_incomplete` naming it as a closed door to open.
  A route a shut door stops is now first tried round the door's model
  bounds, grown by the body's radius and 0.5y, each leg planned over the
  mesh, a side given up once its walk is the box's width and depth and 5y
  longer than the segment it replaces, and taken only when no segment of it
  runs through the door's own bounds and the unchanged door test passes it
  along its middle and along both sides of the body; the same at walk time
  for a door that shuts across a walk. A door shut across a doorway has no
  such way, so it still ends the route short of it with `door`, as before.
  `move_door` carries `around`, how many were walked round. The `door` on a
  `path_incomplete` carries `createdByGuid` when the object was summoned
  (its `OBJECT_FIELD_CREATED_BY`, as every client is sent it), and the
  SDK's hint for such a door no longer suggests opening it with `interact`;
  a door of the map keeps that sentence. Wire protocol unchanged (an
  addition).
- A move crosses water to ground the mesh does not link to the start's.
  The swims across unlinked water (below) started only from a body already
  swimming and only toward water, so a character on the shore, or a ghost
  back from the graveyard, asking for the Blackfathom instance portal's
  ground from the coast was refused `path_incomplete` at every try: the
  portal's ground and the temple pool's far side are one piece of the mesh,
  the coast and the pool's near side another, and a slab lies on the pool
  between them. When the mesh refuses a move because the point's polygon
  lies on a closed island the start cannot reach, and that island has water
  of its own, the move now walks into the water on the start's side, swims
  across to the island's water (the straight line, or under what stands
  across it, judged as every swim line is) and walks on to the point, as a
  client's character does; a crossing is at most 25y, at most three are
  tried, shortest first, and the mesh's refusal stands when none has every
  leg clean, unless a leg's ledge or a shut door alone refused one, which is
  then the answer (`drop` for `force`, or `door`). The search is held to
  20ms of the world thread, and one that found nothing is not repeated for
  30s. A ghost is swum as before (water walking is still not lived).
  Audited as `move_swim` leg `bridge` with what the search cost (`costUs`).
- A swimmer's `path_incomplete` and `target_off_mesh` hints name the water
  and the shore, not a road, a ramp or a door. `WB_MOVE_RESULT` carries
  `swimming` on the character's own move (the swim flag its own packets
  carry; absent beside `mover` and after a port), `MoveResult` and
  `moveToAsync`'s refusal carry `swimming: true` when it swims, and the
  character's own movement flags (`state.self.fields` `moveFlags`) follow its
  swim flag from each verdict, each landing (`WB_SELF_MOVE`) and each
  same-map port, where they stayed as the login left them.
- A swimmer goes under what stands across its line. The swim across water
  the mesh does not link (below) tried one straight line at the surface
  hold, and in Blackfathom's flooded temple that line is never clear: a slab
  lies on the pool between its two sides with its lip in the water, where a
  line at the hold ends against it at mid-body and the same line half a yard
  lower is open water. When the surface line is not clear the body now goes
  straight down where it is, across, and straight up under the point, each
  line judged as every swim line is, at a depth midway between the lower
  surface hold and the higher bed of the two ends; the mesh's answer stands
  when that is not clear either. The same swim is tried when the mesh would
  end the walk at the reachable mesh nearest a point whose own piece is a
  closed island (`move_end_reachable`): a swimmer bound for water deep
  enough to swim was walked to the edge of its own piece, up to 7y short,
  and told `arrived`. A point that is not such water keeps that answer.
  Audited as `move_swim` leg `across` with `underZ`, and `meshStatus`
  `end_reachable` for the second case.
- A swimmer crosses between pieces of water the mesh does not link. A move
  between two points in water deep enough to swim, neither under the
  surface, took the mesh's route alone, and the mesh's water is its surface
  polygons, which a wall or an arch standing over the water cuts into pieces:
  in Blackfathom's flooded temple a swimmer 17 yards from the next piece of
  its pool was refused `path_incomplete`. When the mesh refuses such a move
  (`path_incomplete` or `target_off_mesh`), the direct leg's own straight
  line is tried to the surface hold over the point, judged as every swim line
  is (the server's liquid read and line of sight), and swum when clear; the
  mesh's refusal stands when it is not. Audited as `move_swim` leg `across`.
- `unstuck()`'s first answer, and CONTRACTS' Stuck sentence, name the
  graveyard the server assigns to the area or zone the character stands in,
  which may not be the nearest one, where they said the nearest: the core
  takes the nearest of the graveyards linked to the area, then the zone
  (`GetClosestGraveyard`), so ghosts a few yards apart across a zone line
  were sent to graveyards 1,300 yards apart.
- An arrival swum at the surface carries no `meshZ`, and `moveTo`'s `meshZ`
  hint reads "ended N yards below" off where the character ended. A swimmer
  held at z -18.1 over a flooded temple's bed at -22.6, asked for -19.5, was
  told the ground was at -22.6 and that it had ended 3.1 yards below, on
  another level; the module had reported the bed under the water, and the
  SDK had measured the gap from it rather than from the character.
- `interact` on a game object the server would ignore for range answers
  `too_far` with the distance and the interaction helpers' hint, nothing
  sent, where it acked `ok` and nothing happened in the world: the core
  drops a `CMSG_GAMEOBJ_USE` from past the object's reach without a word
  (`HandleGameObjectUseOpcode`). The core measures the use by the object's
  model box, at its scale and facing, grown on each axis by the type's
  interaction distance (5y for a door, 5.5y for a button) and the player's
  combat reach (`GameObject::IsInRange3d`). The cache does not hold the
  box, so a use is refused only a yard past the farthest any model of the
  type reaches across the ground in the pinned world (a door's is some
  400y); a gate used from 9y of its origin, which the core accepts, is sent.
  A type no template gives a model is not judged either. Not judged, and
  sent as before: an object flagged locked (the module's lock answer comes
  first, and a key's use has its own reach), a transport or an object on
  one, anything whose type, scale or position is unobserved, and anything
  while in a vehicle. `openMailbox` still sends its use, since the mail
  list's reach is the mailbox's model box.
- A move's `too_far` to a point the caller's object puts on another map (a
  `WorldPosition` such as another character's `state.self.position.value`,
  `map` beside x, y, z) names no distance: the module measures the request
  against where the character stands on its own map, so a point inside an
  instance read thousands of yards from one outside it. The map is read
  only for that; it is never sent, and a point with no map, or on the
  character's own, is answered as before.
- Water is read as the server reads a unit in it. The module read liquid
  with `Map::GetLiquidData`, which takes an indoor model under the point
  first whatever lies between, so a lake bed over a cave with water of its
  own read as dry: at the Coilfang Reservoir a route across the lake ran
  along its bed with those points unraised, and the drop guard refused the
  step back up to the surface ("the route climbs a 42.7-yard step"), forced
  or not. Every liquid read now asks the one the server makes of a unit at
  that position (`Map::GetFullTerrainStatusForPosition`, behind
  `Unit::IsInWater`, the swim auras and the breath timer), which takes the
  water of the floor nearest under the point: the lake's for its bed, and a
  cave's own, or none, for a cave under it. A route point within half a yard
  under the terrain is read on it. Over a hole in the terrain, where the
  read has no bed, a route point is crossed at the surface only where the
  water over it is open up to the surface hold: a drain's grate at the
  surface, its roofed floor where it is.
- A move from under the surface that is refused answers with the direct
  line's last clear point whenever that line was tried. It answered with the
  last leg it tried instead, a dive from the mesh's route's end or the
  mesh's own refusal, at points the line toward the request never passes. A
  ledge to fall from or a door shut across the mesh's route still answers as
  itself; the audit's `move_swim` names the leg that failed (`failedLeg`).
- A swimmer under the surface bound for dry land walks out along the floor
  when the mesh reaches it from where the body is without surfacing, and a
  walker goes back in the same way: out of the Coilfang drain into the dry
  tunnel past it, where the swim straight up ran into the drain's roof, and
  from the tunnel back onto the drain's floor, where the dive from the
  surface over it did. Otherwise it swims up first, or dives from the
  surface, as before (`leg: "walk"` in the audit).
- A flown line refused in the water, where the flight swims, carries
  `swim: true` beside `flight: true`, and `moveTo`'s hint is the swim line's
  ("Swim round it in straight legs …") rather than "Fly higher".
- Movement in water is a client's. A swimmer could not go under the
  surface: a `move_to` to a point below it arrived at the surface (the
  navmesh's water polygons are the surface, and the walker held every
  swimmer there), so a dungeon's way in under a lake was out of reach, and
  a body under the surface was put at it on its next packet. A ground
  `move_to` with an end under the surface of water deep enough to swim is
  now swum in straight lines through open water, from the server's liquid
  read at every 4y and its line of sight: the direct line from water the
  body is in, else the mesh's route between the surfaces, with the swim
  straight up first from under the surface and the dive straight down
  after it to a point below. The body is where the line puts it, pitched
  along it (`MSG_MOVE_SET_PITCH` where the pitch changes), at swim speed,
  with the swimming flag; such a segment is no ledge to the drop guard. A
  line that runs into rock or the bed, or out of the water, refuses the move
  as `path_incomplete` with `reachedPos` where it is clear and `swim: true`
  (additive on wire protocol `1`, and on `MoveResult`), and its hint says to
  swim round in straight legs and that the breath bar runs
  (`state.self.mirrorTimers`, already served), with neither the flight note
  nor the unstuck() pointer; a failed route between the surfaces refuses it
  as the mesh does. Moves at or above the surface are unchanged. Audited as
  `op: "move_swim"`.
- A flight that enters water swims, so the server treats the mount as it
  treats a client's. The character's own flight sent `FLYING` on every
  packet, in the water too, and never the swim flag, so the core's two
  water checks never ran (`Player::SetInWater` runs on the swim flag;
  `Unit::ProcessTerrainStatusUpdate` returns early for a flying unit) and a
  flying mount carried the character down through a lake. Where the flight's
  line is in water the module now sends `MSG_MOVE_START_SWIM` with the swim
  flag and not `FLYING`, and the leg goes on at swim speed; the server then
  removes the auras that end on entering water (a flying mount's, a flight
  form's) and can-fly with them, at no fall cost. A line that rises out of
  the water again flies on while the character can still fly, and otherwise
  stops at the surface, `interrupted`. A flight that ends in water ends
  swimming, not `airborne`: before, the stack held such a character as in
  the air, and refused `dismount` and flew every later move until a relog.
- `jump` while swimming keeps its refusal; its hint now says a swimmer's
  jump key swims up, and to `moveTo` a point above instead.
- A ledge `moveTo` took with force on its own judgement, whose forced walk
  met another refusal (a climb, a foot under the ground), was told in the
  first answer's words: it offered `{ force: true }` again and said the drop
  had been taken. The second refusal is now told in its own words alone.
- Module changes above syntax-checked against the pinned core, not built or
  run here; proven by a release.
- A locked door no longer opens to a character without its key. The core's
  `CMSG_GAMEOBJ_USE` opens a door or presses a button whatever its lock
  (`GameObject::Use`), and accepts an open-hand Opening spell on a lock's
  skill-0 case whatever the object's `GO_FLAG_LOCKED` (`Spell::CanOpenLock`):
  both checks are the client's, and the module made neither, so a party
  member without the key opened a keyed dungeon door by `interact`, and
  `lootCorpse` opened a chest that takes lockpicking for any class. The module now refuses, nothing sent, `409 locked` with the
  object's `entry`, its key items (`keys`) and its lockpicking skill
  (`lockpick`; additive on wire protocol `1`): `interact` on a door or
  button flagged locked, or whose lock no open hand works, and `cast_spell`
  of an open-hand Opening spell at any object flagged locked. `interact`
  then uses a fitting key the character carries, in the bags or on the
  keyring, as a client does (`use_item` of the key aimed at the door, which
  the server checks against the lock), and answers the key's refusal as
  `useItem` does; without one it answers `{ ok: false, status: "locked",
  entry, keys, lockpick, hint }`. `lootCorpse` does the same for a chest
  flagged locked (`status: "locked"`), and `castSpell` rejects as
  `castSpell locked`. A consumable key is spent by its use, as in the game.
  `lootCorpse` on a chest whose window is already open (a rogue's Pick Lock
  cast at it) empties that window and casts nothing.
  Module change (syntax-checked against the pinned core, not built or run
  here; proven by a release).
- A ground `move_to` no longer walks through a door the server holds shut.
  The navmesh is built without game objects, so it routes through a doorway
  whatever the door's state, and nothing on a walked route tested game
  objects (a flown leg, the edge drop and the arcs already did, by line of
  sight). A walked route is now tested at mid-body height against the
  models of the doors near it, `GAMEOBJECT_TYPE_DOOR` only, by the core's
  own `GameObjectModel::intersectRay`, which sees a door while its
  collision is on (shut, spawned, in phase, not switched off by a
  `disables` entry). A move across a shut door answers `path_incomplete`
  with `reachedPos` 1y short of its face, nothing moved, `force` or not; a
  door that shuts across a walk already under way ends it there, after part
  of the walk, `path_incomplete` with that point. Either names the door
  (`door`: guid, entry, position; additive on wire protocol `1`, and on
  `MoveResult` and `moveToAsync`'s refusal), and its hint says a closed door
  stands there and to open it (`interact`) or find what opens it, without
  the mesh's "route around" or the unstuck() pointer, and opens no stretch
  of the refusals that pointer is said once for. A ghost passes shut doors
  and is not tested (operator decision, 2026-12-03). Audited as
  `op: "move_door"`. Module change (uncompiled here; proven by a release).
- A dungeon lift reads `docked` and `periodMs` while the character is at it.
  `WB_TRANSPORT_PROGRESS` reports a car within the map's visibility range of
  the character, and the range was measured to the car's position, which is
  its model's anchor. A lift modelled as a doodad of its instance's WMO is
  anchored at the WMO's origin: The Mechanar's elevator sits at (0.5, -1.4)
  with only its z animating, its deck near (254, 52), so a party on the deck
  was ~250y from it, past the instance's 170y, and got one `inRange: false`
  report and never `docked` or `periodMs` (a party rode it by polling
  its own z). The range is now measured to the box the core keeps around
  the car's model (`GameObjectModel::GetBounds`, the box boarding already
  tests), and to its position only when the model is not loaded. That box
  is axis-aligned around the model turned by its facing, so it is larger
  than the model: a ship turned off the map's axes can be reported in range
  well before its anchor is (up to ~120y for the Skybreaker). In the SDK, a
  car's stops are told apart in 3D, so a lift's top and bottom are two
  `docks` where they were one, and a car's `periodMs` survives its
  leave-range report, which carries none. The car's `pos`, and so its row's
  `x`/`y` and `distance` and every `docks` entry, stay the anchor the client
  is sent: the Mechanar lift's two docks are both at (0.5, -1.4), not at its
  deck, so the SDK's docking hint (a move within 12y of a dock) still never
  fires there. Module change (uncompiled here; proven by a release).
- A knockback in a dungeon that lies under the map's terrain no longer
  throws the character through the floor. The module flies a knockback (and
  a jump, and a fall after can-fly is lost) as an arc that lands on the first
  surface under it, and it took terrain rising over a sample for a hillside
  the body ran into. In Utgarde Keep the heightmap lies 130-150y over the
  halls, so every sample was a "climb", no landing was found, and the arc's
  heartbeats carried the body down through the floor until the server's
  out-of-map check killed it: 11 of 35 deaths in one party run, at z -120
  to -470. Terrain now counts only for a body on or over it; one under the
  heightmap at its last point lands on the floor `Map::GetHeight` finds
  there, as the core's own height read drops terrain over the point it
  looks from. The edge drop's surface reads take the same rule, so in such
  a dungeon a `move_to` toward a point below a ledge, which answered
  `path_incomplete` (the walk on refused as a climb), now answers as the
  edge drop does anywhere else: `drop` with `reachedPos`, `dz` and `target`
  unforced, and with `force` the walk, the fall and the leg below.

- A `move_to` toward a unit whose z sat a hair under its floor no longer
  plans to the terrain under the dungeon. The module read the ground under
  a unit target (`guid`) by looking down from exactly its z, which misses a
  floor the z is under; past the 50y search the answer was the map's
  terrain heightmap, which in Drak'Tharon Keep lies 100y under the rooms and
  carries mesh of its own, so moves to a creature at z 28.58 over a floor at
  28.59 were refused `path_incomplete` from a few yards short, about 30 in
  one boss room, while the mesh routed the z asked for. The ground is now
  read with the lift the core's own height reads use
  (`WorldObject::GetMapHeight`: the mover's collision height, at least 2y,
  over the z), and a unit target whose route to the ground read is refused
  walks the route to the z asked for when the mesh has one. A request
  without `guid` reads the ground the same way after a `target_off_mesh`,
  so a point in a hole of the mesh a hair under its floor now answers
  `target_off_mesh` with `nearest` where it answered `path_incomplete` with
  a `reachedPos` toward the terrain under the floor.

- `module/PROTOCOL.md` said `SMSG_PARTYKILLLOG` reaches only the killer's
  subgroup in a raid. The core sends it to every member: `Unit::Kill` passes
  the subgroup where `Group::BroadcastPacket` takes its battleground flag,
  and the subgroup argument stays "all". For a creature its
  `killerGuid` is the loot recipient, not whoever landed the blow. Documentation only; nothing read
  it the other way.

- A stall of the world's updates no longer ends a walk `interrupted`. The
  walker runs on the world thread, so it stalls with it and sends nothing,
  and the first tick after a stall advanced it by the whole gap: two
  seconds or so mid-walk at run speed put it past the 15y drift guard
  (a 3s stall is 21y), and the walk ended `interrupted` though nothing had
  stopped it (the module-navigation smoke, live). Near the end of a route
  the same tick stopped the walk at its destination in one jump no client
  makes. The walker now advances at most 250ms on any one tick
  (`module/src/WbWalk.h`), as a client that hitches resumes from where it
  was: a stall delays the walk by its length, past its `etaMs`, and the
  stop's 3s confirmation is held back by it too. A knockback, a teleport or
  a server correction still ends the walk as before.

- A routine that ended before its `start_routine` answered (a throw before
  its first await) was shown in that answer as running, and, when its name
  had run before, held as running until the next beat: the end arrived
  first and the start's answer overwrote it, or the end was dropped as an
  older run's. The answer now shows the run ended, as a later listing does.

- Two first creates under one lease naming different characters, made at
  once, could both pass the check that the lease was unbound, leaving its
  token playing one character and bound to the other. The check, and a hold
  on the name while the create is in flight, are now one step under the
  lease's lock: the second is `409 character_bound`, naming the first, until
  the first is answered; a refused create lets the name go.

- A session writer that reopens a session a killed process left continues the
  torn segment of its window, as `docs/SESSION-FORMAT.md` ("Tears") says. Its
  recovery compressed that segment as well, racing its own appends: rows it
  wrote before the compression landed could be lost, and the closed segment
  could end in the torn line, which the validator calls an error. A torn
  segment the first row does not continue is closed with its tear ended.

- `leaseSessionSecret` retries a module it cannot reach for about a minute
  (`LEASE_RETRY_DELAYS_MS`), then throws. It used to return without a secret,
  so a run whose pod started before its network path to the worldserver was
  up played its whole episode unauthenticated: every event-stream connection
  refused, nothing seen. A launch that cannot lease now fails, and is retried
  as an attempt.

- `state.pet().spells` carries the bar's own spell buttons beside the
  packet's `spells` list, and `petCast` sends a button as the bar types it.
  A possessed unit's bar (the Eye of Acherus, `Player::PossessSpellInitialize`)
  and a vehicle's list no spells and put everything castable on the buttons
  — the possess form typed `ACT_PASSIVE`, which the handler casts like any
  other — so `petSpell("Recall Eye of Acherus")` found nothing and the Eye
  could not be recalled (the eye-of-acherus smoke, live).
- `module/PROTOCOL.md` said swap and split are off the raw allowlist; they are
  on it.
- `sdk/API.md`: `raw`'s row said no SDK method sends the talent opcodes, though
  `learnTalent` sends `CMSG_LEARN_TALENT`; `state.self.corpse` is documented;
  `acceptQuestFrom` lists its statuses and `useItem` names `quest_refused`.
- A create block's absent fields read as zero. The core sends only the
  non-zero fields in a create (`Object::BuildValuesUpdate`), and a client
  starts every field at 0, so the cache now states `unitFlags`,
  `dynamicFlags`, `standState` and `shapeshiftForm` (and, for the
  character itself, `playerFlags` and `restedXp`) as 0 when a create block
  leaves them out. A fresh character reads `state.self.standState` stand,
  `sitting` false, `shapeshiftForm` none, `restedXp` 0, and a creature with no
  flags reads `inCombat`, `stunned`, `skinnable`, `sitting` false, where they
  were undefined until the first change. A values block that omits a field
  still means unchanged.
- `castSpell` and `useItem` with a `targetPoint` that names no point (no z, a
  unit or name that is not in view) answer `{ ok: false, status:
  "unknown_target", hint }` with nothing sent, as `moveTo` answers a target it
  cannot place; they threw. A malformed point and an unresolvable `targetItem`
  still throw.
- `zod` 4.4.3 to 4.6.7, for GHSA-mrhx-c7xc-m3w5: before 4.6.6 a schema over a
  large array, set or map built an issue for every failing element, so one
  oversized payload could exhaust memory; 4.6.6 checks the size bounds first,
  and an oversized array now reports the one bound issue where it reported one
  per element as well. The 4.5 release also tightened what a schema accepts:
  string lengths count code points, and `z.iso.datetime()` needs seconds.
- A sandbox killed because its event loop stopped answering no longer blames
  the snippet whose timeout noticed. That snippet was often a bystander parked
  in `sleep` while a routine or the client's own work held the loop; its
  error and the `sandbox_restarted` notice now say the loop was blocked and
  that what blocked it is not known. Every snippet in flight on the killed
  child is told the same (one waiting beside it was told the process
  exited), one stall is one restart (a second snippet timing out during the
  first one's ping could kill the fresh child), and a child's exit fails only
  the requests sent to it.
- `showTaxiNodes` at a flight master not yet visited threw on the first call.
  The server answers that hello by teaching the node (`SMSG_NEW_TAXI_PATH`)
  and sends a menu cut short before its taxi option; the call now greets the
  master once more, as a player clicks again, and returns the window.

## 0.2.0

Wire protocol: unchanged, `1`.

### Operators must act

- **The module binds to loopback by default.** `WrathBench.BindAddress` now
  defaults to `127.0.0.1` (it was `0.0.0.0`). A deployment whose callers are on
  other hosts sets it, for example `AC_WRATH_BENCH_BIND_ADDRESS=0.0.0.0` in the
  worldserver's environment, and keeps the port on a private network.
- **The module refuses GM accounts.** `POST /session`, `POST /characters` and
  `POST /character-delete` answer `403 gm_account` for an account whose
  security level is above player on any realm, before touching any other
  session. Sessions run as players. Use accounts made with `account create`
  that no one has raised.
- **Audit files are named by fingerprint, not token.** A session's audit file
  is `<AuditDir>/<fingerprint>.<YYYY-MM-DD>.jsonl`, the fingerprint being the
  first 16 hex characters of the token's SHA-256, and each record's `session`
  is the session's tag, `tok:` and the first 8 (`module/PROTOCOL.md`, "Audit
  log"). `session_reclaimed` records name the reclaiming session as
  `bySession`, its tag, where they carried its token as `byToken`. Tooling that
  finds a session's files by its token hashes the token first; files written
  before the upgrade keep their old names until retention removes them.
- **The standalone MCP server's state directory moved.** It defaults to
  `$TMPDIR/wrathbench-mcp/<fingerprint>` (it was `<token>`). To resume a session
  kept under the old path, pass `--dir <that path> --token <its token>` once;
  the token is then kept in the directory and `--dir` alone resumes it.

### Added

- `unstuck()` in the SDK: the client's Help → "I'm stuck", the Stuck spell
  (7355), sent on a confirming second call.
- `castSpell(7355)` is sent while dead, as a body or a ghost: Stuck is the one
  spell a dead character may cast, so it is no longer refused with nothing
  sent.
- The MCP server's clean exit (stdin closing, SIGINT, SIGTERM) logs the
  character out and releases its lease, with the port secret and bounded; a
  second signal exits at once.
- The MCP server keeps its token in the state directory (`token`, mode 0600,
  the directory 0700) and resumes it from `--dir` alone; `--token-file <path>`
  names a token without putting it in argv.
- `@wrathbench/mcp/module-auth`: `tokenTag` and `tokenFingerprint`, the
  module's names for a session, and `logoutSession`.

### Changed

- The module is MIT-licensed, as is the rest of the repository; it was
  GPL-2.0-or-later. `module/src/WbNavRecast.cpp` keeps its zlib notice.
- `castSpell`'s refusal while dead says that Stuck is the one spell that goes
  off, and that `unstuck()` sends it.

### Fixed

- No session token in any log, error or file name:
  - the worldserver log names a session by its tag, never the token;
  - `EventStreamClosedError` names the stream's address without its query,
    where it carried `?token=`;
  - the MCP server's stderr names the session by its tag and its state
    directory by fingerprint, where both carried the token.
- `turnInQuest` no longer refuses a complete quest on a stale or gated
  questgiver marker.
- A `move_to` already within the smooth path's slop of its request ends there.
- The sandbox child's Landlock read list is built from where the `mcp` and
  `sdk` packages and their dependencies resolve, so a consumer's install
  layout is confined correctly.

## 0.1.0

The stack's first version, as separated from WrathBench: the module, the SDK
and the MCP server with its sandbox and core tools.
